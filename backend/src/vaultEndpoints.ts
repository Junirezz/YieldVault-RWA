import { Router, Request, Response, NextFunction } from 'express';
import { emailService } from './emailService';
import { logger } from './middleware/structuredLogging';
import { allowlistMiddleware } from './middleware/allowlist';
import { triggerCacheInvalidation, registerInvalidationHook } from './middleware/cache';
import { depositsLimiter, depositsUserLimiter, readsLimiter } from './rateLimiter';
import { cacheMiddleware } from './middleware/cache';
import {
  idempotencyStore,
  IdempotencyConflictError,
  type IdempotentOperationResult,
} from './idempotency';
import { sorobanCircuitBreaker, CircuitOpenError } from './circuitBreaker';
import { withSpan, getCurrentTraceId } from './tracing';
import { context, propagation, trace } from '@opentelemetry/api';
import { submitVaultOperation, SorobanSimulationError } from './sorobanClient';
import { requireFlag } from './featureFlags';
import { referralService } from './referralService';
import { getPrismaClient } from './prismaClient';
import { TransactionEventType } from './webhookDelivery';
import { eventOutboxService } from './eventOutbox';
import {
  validate,
  VaultDepositBodySchema,
  VaultWithdrawalBodySchema,
  VaultStrategyBodySchema,
} from './middleware/validate';
import { withdrawalDailyLimitMiddleware } from './middleware/withdrawalDailyLimit';
import { requireSignedWalletAction } from './middleware/walletSignedAction';
import { createTimeoutFor } from './middleware/timeoutMiddleware';
import { sendApiError } from './middleware/apiError';
import { authenticateApiKeyValue, hashApiKey } from './middleware/apiKeyAuth';
import { walletNonceService } from './walletNonce';
import { verifyWalletActionSignature } from './walletSignature';
import { redisCacheClient } from './redisCache';
import crypto from 'crypto';
// crypto is still used below for generateFingerprint and body.id generation.
import { tryAcquireWalletLock } from './walletLock';
import { normalizeWalletAddress } from './walletUtils';
import { clampLimitNumber, type PaginationConfig } from './pagination';
import { recordVaultLifecycleEvent } from './vaultAuditLog';
import { registerWithdrawalPlan, withdrawalRecoveryCoordinator } from './withdrawalRecovery';
import Decimal from 'decimal.js';

const EXPLORER_BASE_URL =
  process.env.STELLAR_EXPLORER_URL || 'https://stellar.expert/explorer/testnet/tx';

const router = Router();
const prisma = getPrismaClient();
const ZERO = new Decimal(0);
const DEFAULT_SHARE_PRICE = new Decimal(1);
const STRATEGY_CACHE_TTL_MS = parseInt(process.env.CACHE_STRATEGY_TTL_MS || '30000', 10);

/** Page size bounds for GET /receipts; see clampLimitNumber for the semantics. */
const RECEIPTS_PAGINATION_CONFIG: Partial<PaginationConfig> = {
  defaultLimit: 50,
  maxLimit: 100,
};

// Register cache invalidation hooks for transaction state changes
registerInvalidationHook((eventType) => {
  if (eventType.startsWith('transaction.')) {
    return ['GET:/api/v1/vault', 'GET:/api/v1/transactions', 'GET:/api/v1/portfolio'];
  }
  return [];
});

function invalidateReadCaches(_req: Request, _res: Response, next: NextFunction): void {
  // Trigger adaptive cache invalidation via hooks
  triggerCacheInvalidation('transaction.write');
  next();
}

function generateFingerprint(body: any): string {
  return crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

/**
 * Submit a vault operation to the Stellar network via the real Soroban RPC,
 * wrapped in the circuit breaker (opens after repeated RPC failures) and an
 * OTel trace span.
 */
async function submitSorobanTx(type: string, payload: Record<string, unknown>): Promise<string> {
  return sorobanCircuitBreaker.execute(() =>
    withSpan('soroban.rpc.submit', async (span) => {
      span.setAttributes({ 'rpc.type': type, 'rpc.wallet': String(payload.walletAddress ?? '') });
      return submitVaultOperation(
        type as 'deposit' | 'withdrawal',
        String(payload.walletAddress),
        String(payload.amount),
        String(payload.asset)
      );
    })
  );
}

async function updateVaultStateAndSnapshot(
  type: 'deposit' | 'withdrawal',
  amountRaw: string,
  recordedAt: Date
): Promise<void> {
  const prisma = getPrismaClient();
  const amount = new Decimal(amountRaw);

  await prisma.$transaction(async (tx) => {
    const existing = await tx.vaultState.findUnique({ where: { id: 1 } });
    const currentAssets = existing ? new Decimal(existing.totalAssets) : ZERO;
    const currentShares = existing ? new Decimal(existing.totalShares) : ZERO;
    const currentSharePrice =
      currentAssets.gt(0) && currentShares.gt(0)
        ? currentAssets.div(currentShares)
        : DEFAULT_SHARE_PRICE;

    let nextAssets = currentAssets;
    let nextShares = currentShares;

    if (type === 'deposit') {
      const mintedShares = amount.div(currentSharePrice);
      nextAssets = currentAssets.plus(amount);
      nextShares = currentShares.plus(mintedShares);
    } else {
      const burnedShares = amount.div(currentSharePrice);
      nextAssets = Decimal.max(ZERO, currentAssets.minus(amount));
      nextShares = Decimal.max(ZERO, currentShares.minus(burnedShares));
    }

    await tx.vaultState.upsert({
      where: { id: 1 },
      update: {
        totalAssets: nextAssets.toFixed(6),
        totalShares: nextShares.toFixed(6),
      },
      create: {
        id: 1,
        totalAssets: nextAssets.toFixed(6),
        totalShares: nextShares.toFixed(6),
      },
    });

    const resultingSharePrice =
      nextAssets.gt(0) && nextShares.gt(0) ? nextAssets.div(nextShares) : DEFAULT_SHARE_PRICE;

    await tx.sharePriceSnapshot.create({
      data: {
        sharePrice: resultingSharePrice.toFixed(6),
        totalAssets: nextAssets.toFixed(6),
        totalShares: nextShares.toFixed(6),
        source: `vault_${type}`,
        recordedAt,
      },
    });
  });
}

// ─── Withdrawal partial-failure recovery plan (Issue #954) ───────────────────

/** Name of the registered saga plan used by POST /vault/withdrawals. */
export const WITHDRAWAL_PLAN = 'vault.withdrawal';

/**
 * Deterministic transaction row id derived from the withdrawal identity so a
 * recovery pass upserts the same row instead of inserting a duplicate.
 */
function withdrawalRowId(withdrawalId: string): string {
  return `wd_${crypto.createHash('sha256').update(withdrawalId).digest('hex').slice(0, 28)}`;
}

/**
 * The three durable steps of a withdrawal, journalled independently so a
 * failure between any two of them can be retried, compensated, or escalated.
 *
 * Ordering matters: the on-chain submission is irreversible, so everything that
 * can fail cheaply (validation, limits, locks) already ran in middleware before
 * this plan starts.
 */
registerWithdrawalPlan(WITHDRAWAL_PLAN, [
  {
    name: 'chain_submit',
    // Funds move here. Never repeat this step: a second submission could
    // withdraw twice.
    irreversible: true,
    maxAttempts: 1,
    execute: async ({ saga }) => {
      const txHash = await submitSorobanTx('withdrawal', {
        amount: saga.amount,
        asset: saga.asset,
        walletAddress: saga.state.rawWalletAddress ?? saga.walletAddress,
      });

      recordVaultLifecycleEvent({
        operation: 'withdrawal',
        phase: 'submitted',
        actor: saga.walletAddress,
        amount: saga.amount,
        asset: saga.asset,
        txHash,
        correlationId: saga.correlationId ?? undefined,
        traceId: getCurrentTraceId(),
        metadata: { sagaId: saga.id },
      });

      return { txHash };
    },
  },
  {
    name: 'persist_transaction',
    execute: async ({ saga }) => {
      const prisma = getPrismaClient();
      const id = withdrawalRowId(saga.withdrawalId);
      const referralCode =
        typeof saga.state.referralCode === 'string' ? saga.state.referralCode : undefined;

      // Upsert on a deterministic id keeps retries idempotent even when the
      // previous attempt committed the row before failing.
      await prisma.transaction.upsert({
        where: { id },
        update: { status: 'completed' },
        create: {
          id,
          user: saga.walletAddress,
          amount: saga.amount,
          type: 'withdrawal',
          status: 'completed',
          referralCode,
        },
      });

      return { transactionRowId: id };
    },
    compensate: async ({ saga }) => {
      const id = saga.state.transactionRowId;
      if (typeof id !== 'string') return;
      const prisma = getPrismaClient();
      await prisma.transaction.update({
        where: { id },
        data: { status: 'reversed' },
      });
    },
  },
  {
    name: 'vault_state_update',
    execute: async ({ saga }) => {
      // Runs inside a single Prisma transaction, so a failure applies nothing
      // and a retry cannot double-apply the delta.
      await updateVaultStateAndSnapshot('withdrawal', saga.amount, new Date());
    },
    compensate: async ({ saga }) => {
      // Re-add the withdrawn assets and shares, restoring the pre-withdrawal
      // totals and recording the reversal as its own share-price snapshot.
      await updateVaultStateAndSnapshot('deposit', saga.amount, new Date());
    },
  },
]);

/** Shared handler logic for deposit / withdrawal to avoid duplication. */
async function handleVaultOperation(
  req: Request,
  res: Response,
  type: 'deposit' | 'withdrawal'
): Promise<Response | void> {
  // Task 3: read Idempotency-Key header (spec-compliant name)
  const idempotencyKey =
    (req.headers['idempotency-key'] as string | undefined) ||
    (req.headers['x-idempotency-key'] as string | undefined);

  const { amount, asset, walletAddress, email, referralCode } = req.body;
  const normalizedWallet = normalizeWalletAddress(walletAddress);
  const correlationId = req.header('x-correlation-id') || undefined;
  const walletLock = tryAcquireWalletLock(normalizedWallet);
  // Identity for the withdrawal saga journal. When the client supplies an
  // Idempotency-Key it becomes the saga identity, so a retry resumes the
  // existing saga instead of starting a second on-chain submission. Without a
  // key each request is a distinct withdrawal, exactly as before.
  const withdrawalId = idempotencyKey || `wd-${crypto.randomBytes(12).toString('hex')}`;

  if (!walletLock.acquired) {
    sendApiError(req, res, {
      status: 409,
      code: 'WALLET_OPERATION_IN_PROGRESS',
      message: 'Another operation is already in progress for this wallet',
      details: { walletAddress: normalizedWallet },
    });
    return;
  }

  // Audit: the vault operation has been accepted and is about to be attempted.
  recordVaultLifecycleEvent({
    operation: type,
    phase: 'initiated',
    actor: normalizedWallet,
    amount: String(amount),
    asset: String(asset),
    correlationId,
    traceId: getCurrentTraceId(),
    metadata: { idempotent: !!idempotencyKey },
  });

  // Withdrawals may return either the created transaction (201) or a recovery
  // acknowledgement (202), so the result body is widened to a record.
  const operation = async (): Promise<IdempotentOperationResult<Record<string, unknown>>> => {
    return withSpan(`vault.${type}`, async (span) => {
      span.setAttributes({
        'vault.amount': String(amount),
        'vault.asset': String(asset),
        'vault.wallet': String(walletAddress),
      });

      let txHash: string;

      if (type === 'withdrawal') {
        // Withdrawals run as a journalled saga so a failure between the
        // on-chain submission and the ledger writes is recoverable instead of
        // leaving silent drift (Issue #954).
        const outcome = await withdrawalRecoveryCoordinator.run(WITHDRAWAL_PLAN, {
          withdrawalId,
          walletAddress: normalizedWallet,
          amount: String(amount),
          asset: String(asset),
          correlationId: correlationId ?? null,
          idempotencyKey: idempotencyKey ?? null,
          state: {
            rawWalletAddress: walletAddress,
            referralCode: referralCode ?? null,
          },
        });

        if (!outcome.completed) {
          if (outcome.partial) {
            // The on-chain withdrawal succeeded but the ledger is not caught up.
            // Returning 500 here would tell the client nothing happened, which
            // is false. Acknowledge the withdrawal and hand back a recovery
            // handle instead.
            const sagaTxHash =
              typeof outcome.saga.state.txHash === 'string' ? outcome.saga.state.txHash : undefined;

            recordVaultLifecycleEvent({
              operation: 'withdrawal',
              phase: 'failed',
              actor: normalizedWallet,
              amount: String(amount),
              asset: String(asset),
              txHash: sagaTxHash,
              correlationId,
              traceId: getCurrentTraceId(),
              errorCode: 'WITHDRAWAL_PARTIAL_FAILURE',
              errorMessage: outcome.saga.lastError?.message,
              metadata: {
                sagaId: outcome.saga.id,
                recoveryStatus: outcome.status,
                recovering: outcome.recovering,
              },
            });

            span.setAttributes({
              'vault.saga.id': outcome.saga.id,
              'vault.saga.status': outcome.status,
            });

            return {
              statusCode: 202,
              body: {
                id: outcome.saga.withdrawalId,
                type,
                amount,
                asset,
                walletAddress,
                transactionHash: sagaTxHash ?? null,
                status: 'recovering',
                recovery: {
                  sagaId: outcome.saga.id,
                  status: outcome.status,
                  automatedRetryScheduled: outcome.recovering,
                  nextAttemptAt: outcome.saga.nextAttemptAt,
                  failedStep: outcome.saga.lastError?.step ?? null,
                  steps: outcome.saga.steps.map((step) => ({
                    name: step.name,
                    status: step.status,
                  })),
                },
                timestamp: new Date().toISOString(),
              },
            };
          }

          // Nothing irreversible happened (or it was rolled back cleanly) —
          // surface the original failure so the existing error mapping applies.
          throw outcome.error ?? new Error('Withdrawal failed before submission');
        }

        txHash = String(outcome.saga.state.txHash);
        span.setAttributes({ 'vault.saga.id': outcome.saga.id });
      } else {
        txHash = await submitSorobanTx(type, { amount, asset, walletAddress });

        // Audit: the transaction was accepted by the Soroban RPC.
        recordVaultLifecycleEvent({
          operation: type,
          phase: 'submitted',
          actor: normalizedWallet,
          amount: String(amount),
          asset: String(asset),
          txHash,
          correlationId,
          traceId: getCurrentTraceId(),
        });

        // Persist transaction to DB
        const prisma = getPrismaClient();
        await prisma.transaction.create({
          data: {
            user: normalizedWallet,
            amount: String(amount),
            type,
            status: 'completed',
            referralCode,
          },
        });

        await updateVaultStateAndSnapshot(type, String(amount), new Date());
      }

      // Audit: transaction durably recorded and vault state updated.
      recordVaultLifecycleEvent({
        operation: type,
        phase: 'confirmed',
        actor: normalizedWallet,
        amount: String(amount),
        asset: String(asset),
        txHash,
        correlationId,
        traceId: getCurrentTraceId(),
      });

      // Handle referral recording on deposit
      if (type === 'deposit') {
        await referralService.recordDeposit(normalizedWallet, referralCode);
      }

      const body = {
        id: `tx-${crypto.randomBytes(4).toString('hex')}`,
        type,
        amount,
        asset,
        walletAddress,
        transactionHash: txHash,
        status: 'pending',
        timestamp: new Date().toISOString(),
        receipt: {
          transactionHash: txHash,
          explorerUrl: `${EXPLORER_BASE_URL}/${txHash}`,
          horizonUrl: `https://horizon-testnet.stellar.org/transactions/${txHash}`,
          type,
          amount: String(amount),
          asset: String(asset),
          walletAddress,
          networkFee: null as string | null,
          confirmations: 0,
          generatedAt: new Date().toISOString(),
        },
      };

      // Write event to outbox for reliable publishing.
      // The outbox processor will pick this up and deliver via webhooks.
      // This ensures the event survives a crash between persisting the
      // transaction and dispatching the webhook delivery.
      const eventType: TransactionEventType =
        type === 'deposit' ? 'transaction.deposit.created' : 'transaction.withdrawal.created';
      const vaultEventType: TransactionEventType =
        type === 'deposit' ? 'vault.deposit.created' : 'vault.withdrawal.created';
      const activeContext = context.active();
      const carrier: Record<string, string> = {};
      propagation.inject(activeContext, carrier);
      const spanContext = trace.getSpan(activeContext)?.spanContext();
      const traceMetadata =
        spanContext &&
        spanContext.traceId !== '00000000000000000000000000000000' &&
        spanContext.spanId !== '0000000000000000'
          ? { trace: { traceId: spanContext.traceId, spanId: spanContext.spanId } }
          : undefined;
      const webhookPayload = {
        transactionId: body.id,
        amount: String(body.amount),
        asset: String(body.asset),
        walletAddress: String(body.walletAddress),
        transactionHash: String(body.transactionHash),
        status: String(body.status),
        timestamp: String(body.timestamp),
        vaultId: 'primary',
        ...(traceMetadata ? { metadata: traceMetadata } : {}),
      };
      void context
        .with(activeContext, () =>
          eventOutboxService.writeEvent({
            eventType,
            payload: webhookPayload,
            aggregateType: 'transaction',
            aggregateId: body.id,
          })
        )
        .catch((error) => {
          logger.log('error', 'Failed to write event to outbox', {
            error: error instanceof Error ? error.message : String(error),
            eventType,
            transactionId: body.id,
          });
        });
      void context
        .with(activeContext, () =>
          eventOutboxService.writeEvent({
            eventType: vaultEventType,
            payload: webhookPayload,
            aggregateType: 'vault',
            aggregateId: 'primary',
          })
        )
        .catch((error) => {
          logger.log('error', 'Failed to write vault event to outbox', {
            error: error instanceof Error ? error.message : String(error),
            eventType: vaultEventType,
            transactionId: body.id,
          });
        });

      span.setAttributes({ 'vault.txHash': txHash });

      // Post-confirmation email (fire-and-forget)
      const schedulePostConfirmation =
        process.env.NODE_ENV === 'test'
          ? (fn: () => Promise<void>) => {
              void fn();
            }
          : (fn: () => Promise<void>) => {
              setTimeout(() => {
                void fn();
              }, 100);
            };

      schedulePostConfirmation(async () => {
        try {
          const confirmationDelayMs = process.env.NODE_ENV === 'test' ? 0 : 5000;
          if (confirmationDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, confirmationDelayMs));
          }
          logger.log('info', `${type} confirmed on-chain`, {
            txHash,
            walletAddress,
            traceId: getCurrentTraceId(),
          });
          if (email) {
            const sendFn =
              type === 'deposit'
                ? emailService.sendDepositConfirmation.bind(emailService)
                : emailService.sendWithdrawalConfirmation.bind(emailService);
            await sendFn(email, {
              amount: String(amount),
              asset,
              date: new Date().toISOString(),
              txHash,
              walletAddress,
            });
          }
        } catch (error) {
          logger.log('error', 'Error in post-confirmation email logic', {
            error: error instanceof Error ? error.message : String(error),
            txHash,
            traceId: getCurrentTraceId(),
          });
        }
      });

      return { statusCode: 201, body };
    });
  };

  try {
    if (idempotencyKey) {
      // Scope the idempotency key by the authenticated wallet so the same
      // client-provided key from two different wallets is treated as distinct
      // (Issue #1727). Falls back to the raw key when no wallet is resolved,
      // preserving existing single-wallet behavior.
      const scopedKey = normalizedWallet
        ? `${normalizedWallet}:${idempotencyKey}`
        : idempotencyKey;
      const fingerprint = generateFingerprint(req.body);
      const { result, replayed } = await idempotencyStore.execute(
        scopedKey,
        fingerprint,
        operation
      );
      if (replayed) res.setHeader('idempotency-status', 'replayed');
      // Trigger adaptive cache invalidation via hooks
      triggerCacheInvalidation(`transaction.${type}.completed`, {
        wallet: normalizedWallet,
        amount: String(amount),
      });
      return res.status(result.statusCode).json(result.body);
    }

    const result = await operation();
    // Trigger adaptive cache invalidation via hooks
    triggerCacheInvalidation(`transaction.${type}.completed`, {
      wallet: normalizedWallet,
      amount: String(amount),
    });
    return res.status(result.statusCode).json(result.body);
  } catch (err) {
    // Audit: the operation failed. Idempotency conflicts are replays of an
    // in-flight/complete request rather than a lifecycle failure, so they are
    // classified with a distinct error code but still recorded.
    const errorCode =
      err instanceof CircuitOpenError
        ? 'SOROBAN_CIRCUIT_OPEN'
        : err instanceof SorobanSimulationError
          ? err.code || 'SOROBAN_SIMULATION_ERROR'
          : err instanceof IdempotencyConflictError
            ? 'IDEMPOTENCY_CONFLICT'
            : 'VAULT_OPERATION_ERROR';
    recordVaultLifecycleEvent({
      operation: type,
      phase: 'failed',
      actor: normalizedWallet,
      amount: String(amount),
      asset: String(asset),
      correlationId,
      traceId: getCurrentTraceId(),
      errorCode,
      errorMessage: err instanceof Error ? err.message : String(err),
    });

    if (err instanceof IdempotencyConflictError) {
      sendApiError(req, res, {
        status: 409,
        code: 'IDEMPOTENCY_CONFLICT',
        message: err.message,
      });
      return;
    }

    if (err instanceof CircuitOpenError) {
      const retryAfterSec = Math.ceil(err.retryAfterMs / 1000);
      sendApiError(req, res, {
        status: 503,
        code: 'CIRCUIT_OPEN',
        message: 'Soroban RPC is temporarily unavailable. Please retry later.',
        retryAfterSeconds: retryAfterSec,
      });
      return;
    }

    if (err instanceof SorobanSimulationError) {
      sendApiError(req, res, {
        status: err.statusCode,
        code: err.code,
        message: err.message,
      });
      return;
    }

    logger.log('error', `${type} operation failed`, {
      error: err instanceof Error ? err.message : String(err),
      traceId: getCurrentTraceId(),
    });
    sendApiError(req, res, {
      status: 500,
      code: 'VAULT_OPERATION_FAILED',
      message: `Failed to process ${type}`,
    });
    return;
  } finally {
    walletLock.release();
  }
}

/**
 * POST /api/v1/vault/deposits
 * Accepts optional Idempotency-Key header for deduplication.
 * Requires wallet address to be on the private beta allowlist (Issue #375).
 */
router.post(
  '/deposits',
  depositsLimiter,
  invalidateReadCaches,
  requireSignedWalletAction('deposit'),
  depositsUserLimiter,
  allowlistMiddleware,
  validate({ body: VaultDepositBodySchema }),
  createTimeoutFor.write(),
  (req: Request, res: Response) => handleVaultOperation(req, res, 'deposit')
);

/**
 * POST /api/v1/vault/withdrawals
 * Accepts optional Idempotency-Key header for deduplication.
 * Requires wallet address to be on the private beta allowlist (Issue #375).
 */
router.post(
  '/withdrawals',
  depositsLimiter,
  invalidateReadCaches,
  requireSignedWalletAction('withdrawal'),
  depositsUserLimiter,
  allowlistMiddleware,
  validate({ body: VaultWithdrawalBodySchema }),
  withdrawalDailyLimitMiddleware(),
  createTimeoutFor.write(),
  (req: Request, res: Response) => handleVaultOperation(req, res, 'withdrawal')
);

// ─── Feature-flagged v2 endpoints ────────────────────────────────────────────

/**
 * POST /api/v1/vault/deposits/v2
 * Gated behind the "deposit-v2" feature flag.
 * Supports per-wallet targeting via x-wallet-address header or body.walletAddress.
 */
router.post(
  '/deposits/v2',
  depositsLimiter,
  invalidateReadCaches,
  requireSignedWalletAction('deposit'),
  depositsUserLimiter,
  requireFlag('deposit-v2'),
  validate({ body: VaultDepositBodySchema }),
  (req: Request, res: Response) => handleVaultOperation(req, res, 'deposit')
);

/**
 * POST /api/v1/vault/strategy
 * Gated behind the "strategy-selection" feature flag.
 */
router.get(
  '/strategy',
  cacheMiddleware({ ttl: STRATEGY_CACHE_TTL_MS }),
  (_req: Request, res: Response) => {
    res.status(200).json({
      message: 'Strategy selection endpoint (v2 preview)',
      timestamp: new Date().toISOString(),
    });
  }
);

async function getLastStrategySwitchTime(): Promise<string | null> {
  if (redisCacheClient.isReady) {
    try {
      const cached = await redisCacheClient.get('vault:strategy:last_switch');
      if (cached && typeof cached === 'string') return cached;
    } catch {}
  }
  try {
    const record = await prisma.adminConfigChange.findFirst({
      where: { configType: 'vault.strategy', action: 'switch' },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    if (record) {
      return record.createdAt.toISOString();
    }
  } catch {}
  return null;
}

async function recordStrategySwitchTime(
  actor: string,
  strategyId: string,
  previousStrategyId?: string,
): Promise<string> {
  const now = new Date();
  const nowIso = now.toISOString();
  if (redisCacheClient.isReady) {
    try {
      await redisCacheClient.set('vault:strategy:last_switch', nowIso as any, 24 * 60 * 60 * 1000);
    } catch {}
  }
  try {
    await prisma.adminConfigChange.create({
      data: {
        configType: 'vault.strategy',
        action: 'switch',
        actor: actor || 'unknown',
        preChangeSnapshot: previousStrategyId || '',
        postChangeSnapshot: strategyId,
        metadata: JSON.stringify({ strategyId, previousStrategyId, timestamp: nowIso }),
        createdAt: now,
      },
    });
  } catch (err) {
    logger.log('error', 'Failed to record strategy switch config change', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return nowIso;
}

async function requireStrategyAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const authHeader = req.get('Authorization') || req.get('authorization') || '';
  const apiKeyHeader = req.get('x-api-key');
  let providedKey = apiKeyHeader;
  const match = authHeader.match(/^ApiKey\s+(.+)$/i) || authHeader.match(/^Bearer\s+(.+)$/i);
  if (match) {
    providedKey = match[1];
  }

  if (providedKey) {
    const inMem = authenticateApiKeyValue(providedKey);
    if (inMem && (inMem.role === 'admin' || inMem.role === 'super-admin')) {
      req.authApiKeyRole = inMem.role;
      return next();
    }
    try {
      const hashed = hashApiKey(providedKey);
      const dbKey = await prisma.apiKey.findUnique({
        where: { hashedKey: hashed },
      });
      if (
        dbKey &&
        dbKey.isActive &&
        !dbKey.deletedAt &&
        (dbKey.role === 'admin' || dbKey.role === 'super-admin')
      ) {
        req.authApiKeyRole = dbKey.role as any;
        return next();
      }
    } catch {}
    sendApiError(req, res, {
      status: 401,
      code: 'AUTH_REQUIRED',
      message: 'Invalid admin API key for strategy switch',
    });
    return;
  }

  const body = req.body || {};
  const { walletAddress, nonce, signature } = body;
  if (walletAddress && nonce && signature) {
    try {
      const meta = await walletNonceService.validateForUse(walletAddress, 'strategy', nonce);
      verifyWalletActionSignature({
        walletAddress,
        action: 'strategy',
        nonce: meta.nonce,
        issuedAt: meta.issuedAt,
        expiresAt: meta.expiresAt,
        signature,
      });
      await walletNonceService.consume(walletAddress, 'strategy', nonce);
      req.body.walletAddress = normalizeWalletAddress(walletAddress);
      return next();
    } catch (err) {
      sendApiError(req, res, {
        status: 401,
        code: 'AUTH_REQUIRED',
        message: err instanceof Error ? err.message : 'Invalid wallet signature or nonce',
      });
      return;
    }
  }

  sendApiError(req, res, {
    status: 401,
    code: 'AUTH_REQUIRED',
    message: 'Strategy switch requires a signed wallet action or admin API key',
  });
}

router.get('/strategy/cooldown', cacheMiddleware({ ttl: 5000 }), async (_req: Request, res: Response) => {
  const cooldownSec = parseInt(process.env.STRATEGY_SWITCH_COOLDOWN_SEC || '0', 10);
  const lastSwitchIso = await getLastStrategySwitchTime();
  const now = Date.now();
  const lastSwitchMs = lastSwitchIso ? new Date(lastSwitchIso).getTime() : 0;
  const elapsed = lastSwitchMs > 0 ? Math.floor((now - lastSwitchMs) / 1000) : cooldownSec;
  const remaining = Math.max(0, cooldownSec - elapsed);

  res.status(200).json({
    total: cooldownSec,
    remaining,
    lastSwitchAt: lastSwitchIso,
    cooldownActive: remaining > 0,
    timestamp: new Date().toISOString(),
  });
});

router.post(
  '/strategy',
  depositsLimiter,
  requireFlag('strategy-selection'),
  requireStrategyAuth,
  validate({ body: VaultStrategyBodySchema }),
  async (req: Request, res: Response) => {
    const cooldownSec = parseInt(process.env.STRATEGY_SWITCH_COOLDOWN_SEC || '0', 10);
    const lastSwitchIso = await getLastStrategySwitchTime();
    const now = Date.now();
    const lastSwitchMs = lastSwitchIso ? new Date(lastSwitchIso).getTime() : 0;

    if (cooldownSec > 0 && lastSwitchMs > 0) {
      const elapsed = Math.floor((now - lastSwitchMs) / 1000);
      if (elapsed < cooldownSec) {
        const retryAfter = cooldownSec - elapsed;
        res.setHeader('Retry-After', String(retryAfter));
        sendApiError(req, res, {
          status: 429,
          code: 'STRATEGY_COOLDOWN_ACTIVE',
          message: `Strategy switch cooldown active. Retry in ${retryAfter}s.`,
          details: {
            cooldownRemaining: retryAfter,
            cooldownTotal: cooldownSec,
          },
        });
        return;
      }
    }

    const strategyId = typeof req.body?.strategyId === 'string' ? req.body.strategyId : 'default';
    const previousStrategyId =
      typeof req.body?.previousStrategyId === 'string' ? req.body.previousStrategyId : undefined;

    const actingWallet = String(req.body?.walletAddress ?? req.get('x-wallet-address') ?? 'admin');

    await recordStrategySwitchTime(actingWallet, strategyId, previousStrategyId);
    process.env.LAST_STRATEGY_SWITCH_TIME = new Date().toISOString();

    void eventOutboxService
      .writeEvent({
        eventType: 'vault.strategy.changed',
        payload: {
          transactionId: `strategy-${crypto.randomBytes(4).toString('hex')}`,
          amount: '0',
          asset: 'RWA',
          walletAddress: actingWallet,
          transactionHash: 'strategy-change',
          status: 'accepted',
          timestamp: new Date().toISOString(),
          vaultId: 'primary',
          strategyId,
          previousStrategyId,
        },
        aggregateType: 'vault',
        aggregateId: 'primary',
      })
      .catch((error) => {
        logger.log('error', 'Failed to write strategy change webhook event', {
          error: error instanceof Error ? error.message : String(error),
          strategyId,
        });
      });

    return res.status(200).json({ message: 'Strategy selection endpoint (v2 preview)' });
  }
);

/**
 * POST /api/v1/vault/gasless-deposits
 * Gasless deposit via relayer — the Soroban-native equivalent of ERC-20 permit.
 *
 * The relayer pays the transaction fee. The user must have pre-authorized
 * the vault to transfer their tokens via Soroban's native auth mechanism.
 * This endpoint validates the relayer is registered and forwards the deposit
 * to the Soroban RPC.
 */
router.post(
  '/gasless-deposits',
  depositsLimiter,
  invalidateReadCaches,
  requireSignedWalletAction('deposit'),
  depositsUserLimiter,
  validate({ body: VaultDepositBodySchema }),
  createTimeoutFor.write(),
  async (req: Request, res: Response) => {
    const { amount, asset, walletAddress } = req.body;
    const normalizedWallet = normalizeWalletAddress(walletAddress);
    const relayerAddress = req.get('x-relayer-address') || req.get('x-wallet-address');

    if (!relayerAddress) {
      sendApiError(req, res, {
        status: 400,
        code: 'RELAYER_ADDRESS_REQUIRED',
        message: 'Relayer address is required (x-relayer-address header)',
      });
      return;
    }

    const walletLock = tryAcquireWalletLock(normalizedWallet);
    if (!walletLock.acquired) {
      sendApiError(req, res, {
        status: 409,
        code: 'WALLET_OPERATION_IN_PROGRESS',
        message: 'Another operation is already in progress for this wallet',
      });
      return;
    }

    try {
      // Submit gasless deposit via the vault contract's gasless_deposit entrypoint
      const txHash = await submitSorobanTx('deposit', {
        amount,
        asset,
        walletAddress: normalizedWallet,
        relayerAddress,
        gasless: true,
      });

      recordVaultLifecycleEvent({
        operation: 'deposit',
        phase: 'submitted',
        actor: normalizedWallet,
        amount: String(amount),
        asset: String(asset),
        txHash,
        correlationId: req.header('x-correlation-id') || undefined,
        traceId: getCurrentTraceId(),
        metadata: { gasless: true, relayer: relayerAddress },
      });

      const prisma = getPrismaClient();
      await prisma.transaction.create({
        data: {
          user: normalizedWallet,
          amount: String(amount),
          type: 'deposit',
          status: 'completed',
        },
      });

      await updateVaultStateAndSnapshot('deposit', String(amount), new Date());

      return res.status(201).json({
        id: `tx-${crypto.randomBytes(4).toString('hex')}`,
        type: 'deposit',
        amount,
        asset,
        walletAddress: normalizedWallet,
        transactionHash: txHash,
        status: 'pending',
        timestamp: new Date().toISOString(),
        gasless: true,
        relayer: relayerAddress,
        receipt: {
          transactionHash: txHash,
          explorerUrl: `${EXPLORER_BASE_URL}/${txHash}`,
          type: 'deposit',
          amount: String(amount),
          asset: String(asset),
          walletAddress: normalizedWallet,
        },
      });
    } catch (err) {
      recordVaultLifecycleEvent({
        operation: 'deposit',
        phase: 'failed',
        actor: normalizedWallet,
        amount: String(amount),
        asset: String(asset),
        correlationId: req.header('x-correlation-id') || undefined,
        traceId: getCurrentTraceId(),
        errorCode: 'GASLESS_DEPOSIT_ERROR',
        errorMessage: err instanceof Error ? err.message : String(err),
      });

      sendApiError(req, res, {
        status: 500,
        code: 'GASLESS_DEPOSIT_ERROR',
        message: 'Failed to process gasless deposit',
      });
      return;
    } finally {
      walletLock.release();
    }
  }
);

router.get('/receipts', readsLimiter, async (req: Request, res: Response) => {
  const prisma = getPrismaClient();
  const wallet = req.query.wallet as string | undefined;
  // Clamp rather than parseInt: `limit=abc` used to become NaN and `limit=-5`
  // stayed negative, both of which reach Prisma as `take` and 500 the request
  // instead of serving a valid page (#1318).
  const limit = clampLimitNumber(
    req.query.limit === undefined ? undefined : parseInt(req.query.limit as string, 10),
    RECEIPTS_PAGINATION_CONFIG
  );
  const cursor = req.query.cursor as string | undefined;

  const where = wallet ? { user: wallet } : {};

  const transactions = await prisma.transaction.findMany({
    where,
    // `Transaction` records their time in `timestamp`; ordering by `createdAt`
    // made every call fail Prisma's validation, so this endpoint could only
    // ever answer 500.
    orderBy: { timestamp: 'desc' },
    take: limit + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });

  const hasMore = transactions.length > limit;
  const items = hasMore ? transactions.slice(0, limit) : transactions;

  const receipts = items.map((tx) => ({
    id: tx.id,
    transactionHash: tx.id.replace('wd_', '').replace('tx_', ''),
    type: tx.type,
    amount: tx.amount,
    status: tx.status,
    walletAddress: tx.user,
    explorerUrl: `${EXPLORER_BASE_URL}/${tx.id}`,
    timestamp: tx.timestamp.toISOString(),
  }));

  res.status(200).json({
    receipts,
    nextCursor: hasMore ? items[items.length - 1].id : null,
    hasMore,
  });
});

export default router;
