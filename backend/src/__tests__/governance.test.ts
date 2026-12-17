import request from 'supertest';
import app from '../index';
import { idempotencyStore } from '../idempotency';
import { getJobMetrics, resetJobGovernance, runJobWithRetry } from '../jobGovernance';
import { clearAdminAuditLogsForTests } from '../adminAudit';
import { registerApiKey } from '../middleware/apiKeyAuth';
import { Keypair } from '@stellar/stellar-base';

describe('Backend governance', () => {
  const adminApiKey = 'admin-test-key';
  const superAdminApiKey = 'super-admin-test-key';
  const targetWallet = 'G234567ABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQ';

  beforeEach(() => {
    idempotencyStore.clear();
    resetJobGovernance();
    clearAdminAuditLogsForTests();
    process.env.ADMIN_AUDIT_LOG_STORAGE = 'memory';
    registerApiKey(adminApiKey);
    registerApiKey(superAdminApiKey, { role: 'super-admin' });
  });

  it('marks unversioned summary route as deprecated while preserving compatibility', async () => {
    const response = await request(app).get('/api/vault/summary');

    expect([200, 301, 308, 429]).toContain(response.status);
    expect(response.headers.deprecation).toBe('true');
  });

  it('replays deposit mutations for the same idempotency key', async () => {
    const payload = {
      amount: 250,
      asset: 'USDC',
      walletAddress: 'G234567ABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQ',
    };

    const first = await request(app)
      .post('/api/v1/vault/deposits')
      .set('x-idempotency-key', 'deposit-key-1')
      .send(payload);

    const second = await request(app)
      .post('/api/v1/vault/deposits')
      .set('x-idempotency-key', 'deposit-key-1')
      .send(payload);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(second.headers['idempotency-status']).toBe('replayed');
  });

  it('rejects conflicting requests that reuse the same idempotency key', async () => {
    const first = await request(app)
      .post('/api/v1/vault/deposits')
      .set('x-idempotency-key', 'deposit-key-2')
      .send({
        amount: 250,
        asset: 'USDC',
        walletAddress: 'G234567ABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQ',
      });

    const second = await request(app)
      .post('/api/v1/vault/deposits')
      .set('x-idempotency-key', 'deposit-key-2')
      .send({
        amount: 300,
        asset: 'USDC',
        walletAddress: 'G234567ABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQ',
      });

    expect(first.status).toBe(201);
    expect(second.status).toBe(409);
  });

  describe('Issue #1727: scope idempotency keys per wallet', () => {
    const sharedKey = 'shared-wallet-key-1';

    const depositPayload = (wallet: string) => ({
      amount: 250,
      asset: 'USDC',
      walletAddress: wallet,
    });

    it('treats the same idempotency key from different wallets as distinct', async () => {
      // Two genuine, checksum-valid Stellar wallets.
      const walletA = Keypair.random().publicKey();
      const walletB = Keypair.random().publicKey();

      // Wallet A executes the operation first under the shared key.
      const firstA = await request(app)
        .post('/api/v1/vault/deposits')
        .set('x-idempotency-key', sharedKey)
        .send(depositPayload(walletA));
      expect(firstA.status).toBe(201);

      // Wallet B reuses the same key: must NOT replay Wallet A's response.
      const firstB = await request(app)
        .post('/api/v1/vault/deposits')
        .set('x-idempotency-key', sharedKey)
        .send(depositPayload(walletB));
      expect(firstB.status).toBe(201);
      expect(firstB.headers['idempotency-status']).not.toBe('replayed');
      expect(firstB.body.id).not.toBe(firstA.body.id);

      // Wallet A reusing its own key replays the original response.
      const replayA = await request(app)
        .post('/api/v1/vault/deposits')
        .set('x-idempotency-key', sharedKey)
        .send(depositPayload(walletA));
      expect(replayA.status).toBe(201);
      expect(replayA.headers['idempotency-status']).toBe('replayed');
      expect(replayA.body).toEqual(firstA.body);
    });
  });

  it('retries jobs according to policy and dead-letters after exhaustion', async () => {
    const sleep = jest.fn().mockResolvedValue(undefined);
    let attempts = 0;

    await expect(
      runJobWithRetry(
        'priceRefresh',
        async () => {
          attempts += 1;
          throw new Error('boom');
        },
        {
          payload: { jobId: 'job-1' },
          sleep,
        }
      )
    ).rejects.toThrow('boom');

    expect(attempts).toBe(3);
    expect(sleep).toHaveBeenCalledTimes(2);

    const metrics = getJobMetrics();
    expect(metrics.totalDeadLetters).toBe(1);
    expect(metrics.failureCounts.priceRefresh).toBe(1);
    expect(metrics.deadLetters[0]).toMatchObject({
      jobName: 'priceRefresh',
      attempts: 3,
    });
  });

  it('exposes a background jobs monitoring dashboard for admins', async () => {
    await expect(
      runJobWithRetry(
        'priceRefresh',
        async () => {
          throw new Error('job failed');
        },
        {
          payload: { source: 'test-suite' },
          sleep: async () => undefined,
        }
      )
    ).rejects.toThrow('job failed');

    const response = await request(app)
      .get('/admin/jobs/metrics')
      .set('Authorization', `ApiKey ${adminApiKey}`);

    expect(response.status).toBe(200);
    expect(response.body).toHaveProperty('summary');
    expect(response.body).toHaveProperty('metrics');
    expect(response.body).toHaveProperty('prisma');
    expect(response.body.metrics.totalDeadLetters).toBeGreaterThanOrEqual(1);
  });

  it('returns admin audit logs for authenticated admins', async () => {
    await request(app)
      .get('/admin/cache/stats')
      .set('Authorization', `ApiKey ${adminApiKey}`)
      .set('x-admin-id', 'ops-user-1');

    const response = await request(app)
      .get('/admin/audit-logs')
      .set('Authorization', `ApiKey ${adminApiKey}`);

    expect(response.status).toBe(200);
    expect(Array.isArray(response.body.data)).toBe(true);
    expect(response.body.data.length).toBeGreaterThan(0);
    expect(response.body.data[0]).toHaveProperty('action');
    expect(response.body.data[0]).toHaveProperty('method');
    expect(response.body.data[0]).toHaveProperty('statusCode');
  });

  it('allows super-admins to impersonate a wallet with the same user-visible data', async () => {
    const [summary, transactions, holdings, history, referralStats, referralCode] = await Promise.all([
      request(app).get('/api/v1/vault/summary'),
      request(app).get('/api/v1/transactions').query({ walletAddress: targetWallet }),
      request(app).get('/api/v1/portfolio/holdings').query({ walletAddress: targetWallet }),
      request(app).get('/api/v1/vault/history'),
      request(app).get(`/api/v1/referrals/${targetWallet}`),
      request(app).get(`/api/v1/referrals/code/${targetWallet}`),
    ]);

    const response = await request(app)
      .get(`/admin/impersonate/${targetWallet}`)
      .set('Authorization', `ApiKey ${superAdminApiKey}`)
      .set('x-admin-id', 'GADMIN000000000000000000000000000000000000000000000001');

    expect(response.status).toBe(200);
    expect(response.body.walletAddress).toBe(targetWallet);
    expect(response.body.summary).toMatchObject({
      totalAssets: summary.body.totalAssets,
      totalShares: summary.body.totalShares,
      apy: summary.body.apy,
    });
    expect(response.body.transactions.data).toEqual(transactions.body.data);
    expect(response.body.transactions.pagination).toEqual(transactions.body.pagination);
    expect(response.body.portfolioHoldings.data).toEqual(holdings.body.data);
    expect(response.body.portfolioHoldings.pagination).toEqual(holdings.body.pagination);
    expect(response.body.vaultHistory.data).toEqual(history.body.data);
    expect(response.body.vaultHistory.pagination).toEqual(history.body.pagination);
    expect(response.body.referralStats).toEqual({
      statusCode: referralStats.status,
      body: referralStats.body,
    });
    expect(response.body.referralCode).toEqual({
      statusCode: referralCode.status,
      body: referralCode.body,
    });

    // The proxied referral stats are synthesized in-process, not proxied over
    // HTTP, so assert the envelope explicitly rather than only via equality —
    // a partial body must fail on its own merits (#1319, #1322).
    for (const key of ['error', 'status', 'code', 'message', 'retryable'] as const) {
      expect(Object.prototype.hasOwnProperty.call(response.body.referralStats.body, key)).toBe(
        true
      );
    }
    expect(response.body.referralStats.statusCode).toBe(404);
    expect(response.body.referralStats.body).toMatchObject({
      error: 'Not Found',
      status: 404,
      code: expect.any(String),
      message: 'No referral activity found for this wallet',
      retryable: false,
    });

    const auditResponse = await request(app)
      .get('/admin/audit/logs')
      .query({ action: 'admin.impersonate', limit: 5 })
      .set('Authorization', `ApiKey ${superAdminApiKey}`);

    expect(auditResponse.status).toBe(200);
    expect(auditResponse.body.logs[0]).toMatchObject({
      action: 'admin.impersonate',
      actor: 'GADMIN000000000000000000000000000000000000000000000001',
      statusCode: 200,
      metadata: {
        actingAdminAddress: 'GADMIN000000000000000000000000000000000000000000000001',
        adminRole: 'super-admin',
        targetWallet,
        impersonation: true,
      },
    });
  });

  it('returns 403 for non-super-admin impersonation attempts and still audits them', async () => {
    const actingAdmin = 'GADMIN000000000000000000000000000000000000000000000002';

    const response = await request(app)
      .get(`/admin/impersonate/${targetWallet}`)
      .set('Authorization', `ApiKey ${adminApiKey}`)
      .set('x-admin-id', actingAdmin);

    expect(response.status).toBe(403);
    expect(response.body.message).toMatch(/insufficient permissions|super-admin/i);

    const auditResponse = await request(app)
      .get('/admin/audit/logs')
      .query({ action: 'admin.impersonate.denied', limit: 5 })
      .set('Authorization', `ApiKey ${adminApiKey}`);

    expect(auditResponse.status).toBe(200);
    expect(auditResponse.body.logs[0]).toMatchObject({
      action: 'admin.impersonate.denied',
      actor: actingAdmin,
      statusCode: 403,
      metadata: {
        actingAdminAddress: actingAdmin,
        adminRole: 'admin',
        targetWallet,
        impersonation: true,
      },
    });
  });
});
