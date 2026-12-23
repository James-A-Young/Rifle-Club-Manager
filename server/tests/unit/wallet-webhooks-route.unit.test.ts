import { generateKeyPairSync, sign } from 'crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const updateManyMock = vi.fn();
const findUniqueMock = vi.fn();
const findManyMock = vi.fn();
const updateMock = vi.fn();

vi.mock('@prisma/client', () => ({
  MembershipStatus: {
    PENDING: 'PENDING',
    APPROVED: 'APPROVED',
    REJECTED: 'REJECTED',
    INACTIVE: 'INACTIVE',
  },
}));

vi.mock('../../src/prisma', () => ({
  prisma: {
    clubMembership: {
      updateMany: (...args: unknown[]) => updateManyMock(...args),
      findUnique: (...args: unknown[]) => findUniqueMock(...args),
      findMany: (...args: unknown[]) => findManyMock(...args),
      update: (...args: unknown[]) => updateMock(...args),
    },
  },
}));

vi.mock('../../src/services/googleWallet', () => ({
  getGoogleWalletService: () => ({
    buildMembershipObjectId: (clubId: string, userId: string) => `${ISSUER_ID}.${clubId}-${userId}`,
  }),
}));

import walletWebhooksRouter from '../../src/routes/walletWebhooks';
import {
  lengthPrefixedConcat,
  resetGoogleWalletWebhookVerifierForTests,
  setGoogleRootKeysFetcherForTests,
  setSeenNoncesMaxSizeForTests,
} from '../../src/services/googleWalletWebhookVerifier';

const ISSUER_ID = '3388000000023142553';
const SENDER_ID = 'GooglePayPasses';
const PROTOCOL_VERSION = 'ECv2SigningOnly';

function generateP256KeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  return {
    publicKeyDerBase64: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    privateKey,
  };
}

function buildSignedEnvelope(options: {
  rootPrivateKey: ReturnType<typeof generateP256KeyPair>['privateKey'];
  intermediateKeyPair: ReturnType<typeof generateP256KeyPair>;
  nonce: string;
  eventType?: 'save' | 'del';
}) {
  const signedKey = JSON.stringify({
    keyValue: options.intermediateKeyPair.publicKeyDerBase64,
    keyExpiration: String(Date.now() + 60 * 60 * 1000),
  });
  const intermediateData = lengthPrefixedConcat([SENDER_ID, PROTOCOL_VERSION, signedKey]);
  const intermediateSig = sign('sha256', intermediateData, options.rootPrivateKey).toString('base64');

  const signedMessage = JSON.stringify({
    classId: `${ISSUER_ID}.v1-membership`,
    objectId: `${ISSUER_ID}.club-1-user-1`,
    eventType: options.eventType ?? 'del',
    expTimeMillis: Date.now() + 5 * 60 * 1000,
    nonce: options.nonce,
  });
  const messageData = lengthPrefixedConcat([SENDER_ID, ISSUER_ID, PROTOCOL_VERSION, signedMessage]);
  const messageSig = sign('sha256', messageData, options.intermediateKeyPair.privateKey).toString('base64');

  return {
    protocolVersion: PROTOCOL_VERSION,
    signature: messageSig,
    intermediateSigningKey: {
      signedKey,
      signatures: [intermediateSig],
    },
    signedMessage,
  };
}

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/webhooks', walletWebhooksRouter);
  return app;
}

describe('walletWebhooks route', () => {
  const originalIssuerId = process.env.GOOGLE_WALLET_ISSUER_ID;

  beforeEach(() => {
    vi.clearAllMocks();
    resetGoogleWalletWebhookVerifierForTests();
    process.env.GOOGLE_WALLET_ISSUER_ID = ISSUER_ID;
  });

  afterEach(() => {
    resetGoogleWalletWebhookVerifierForTests();
    if (originalIssuerId === undefined) {
      delete process.env.GOOGLE_WALLET_ISSUER_ID;
    } else {
      process.env.GOOGLE_WALLET_ISSUER_ID = originalIssuerId;
    }
  });

  it('releases nonce on DB error so retry succeeds, then rejects replay with 409', async () => {
    const root = generateP256KeyPair();
    const intermediate = generateP256KeyPair();
    setGoogleRootKeysFetcherForTests(async () => [
      { keyValue: root.publicKeyDerBase64, protocolVersion: PROTOCOL_VERSION },
    ]);

    const app = createTestApp();
    const envelope = buildSignedEnvelope({
      rootPrivateKey: root.privateKey,
      intermediateKeyPair: intermediate,
      nonce: 'retry-nonce-1',
      eventType: 'del',
    });

    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      updateManyMock.mockRejectedValueOnce(new Error('transient db failure'));
      const first = await request(app).post('/api/webhooks/google-wallet').send(envelope);
      expect(first.status).toBe(500);

      updateManyMock.mockResolvedValueOnce({ count: 1 });
      const retry = await request(app).post('/api/webhooks/google-wallet').send(envelope);
      expect(retry.status).toBe(200);
      expect(retry.body).toEqual({ ok: true });

      const replay = await request(app).post('/api/webhooks/google-wallet').send(envelope);
      expect(replay.status).toBe(409);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('returns 503 when nonce store reaches capacity', async () => {
    const root = generateP256KeyPair();
    const intermediate = generateP256KeyPair();
    setGoogleRootKeysFetcherForTests(async () => [
      { keyValue: root.publicKeyDerBase64, protocolVersion: PROTOCOL_VERSION },
    ]);
    setSeenNoncesMaxSizeForTests(1);
    updateManyMock.mockResolvedValue({ count: 1 });

    const app = createTestApp();
    const firstEnvelope = buildSignedEnvelope({
      rootPrivateKey: root.privateKey,
      intermediateKeyPair: intermediate,
      nonce: 'cap-nonce-1',
      eventType: 'del',
    });
    const secondEnvelope = buildSignedEnvelope({
      rootPrivateKey: root.privateKey,
      intermediateKeyPair: intermediate,
      nonce: 'cap-nonce-2',
      eventType: 'del',
    });

    const first = await request(app).post('/api/webhooks/google-wallet').send(firstEnvelope);
    expect(first.status).toBe(200);

    const second = await request(app).post('/api/webhooks/google-wallet').send(secondEnvelope);
    expect(second.status).toBe(503);
  });
});
