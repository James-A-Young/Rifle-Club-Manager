import { generateKeyPairSync, sign } from 'crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  completeWebhookNonce,
  lengthPrefixedConcat,
  releaseWebhookNonce,
  reserveWebhookNonce,
  resetGoogleWalletWebhookVerifierForTests,
  setGoogleRootKeysFetcherForTests,
  setSeenNoncesMaxSizeForTests,
  verifyGoogleWalletWebhookEnvelope,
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
  issuerId?: string;
  protocolVersion?: string;
  intermediateExpirationMs?: number;
  message?: Record<string, unknown>;
}) {
  const protocolVersion = options.protocolVersion ?? PROTOCOL_VERSION;
  const issuerId = options.issuerId ?? ISSUER_ID;
  const signedKey = JSON.stringify({
    keyValue: options.intermediateKeyPair.publicKeyDerBase64,
    keyExpiration: String(options.intermediateExpirationMs ?? Date.now() + 60 * 60 * 1000),
  });
  const intermediateData = lengthPrefixedConcat([SENDER_ID, protocolVersion, signedKey]);
  const intermediateSig = sign('sha256', intermediateData, options.rootPrivateKey).toString('base64');

  const signedMessage = JSON.stringify(
    options.message ?? {
      classId: `${issuerId}.v1-membership`,
      objectId: `${issuerId}.club-1-user-1`,
      eventType: 'save',
      expTimeMillis: Date.now() + 5 * 60 * 1000,
      nonce: 'nonce-123',
    },
  );
  const messageData = lengthPrefixedConcat([SENDER_ID, issuerId, protocolVersion, signedMessage]);
  const messageSig = sign('sha256', messageData, options.intermediateKeyPair.privateKey).toString('base64');

  return {
    protocolVersion,
    signature: messageSig,
    intermediateSigningKey: {
      signedKey,
      signatures: [intermediateSig],
    },
    signedMessage,
  };
}

describe('googleWalletWebhookVerifier', () => {
  beforeEach(() => {
    resetGoogleWalletWebhookVerifierForTests();
  });

  afterEach(() => {
    resetGoogleWalletWebhookVerifierForTests();
  });

  it('accepts a validly signed ECv2SigningOnly webhook envelope', async () => {
    const root = generateP256KeyPair();
    const intermediate = generateP256KeyPair();
    setGoogleRootKeysFetcherForTests(async () => [
      { keyValue: root.publicKeyDerBase64, protocolVersion: PROTOCOL_VERSION },
    ]);

    const envelope = buildSignedEnvelope({
      rootPrivateKey: root.privateKey,
      intermediateKeyPair: intermediate,
    });

    const result = await verifyGoogleWalletWebhookEnvelope(envelope, ISSUER_ID);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.message.eventType).toBe('save');
      expect(result.message.objectId).toBe(`${ISSUER_ID}.club-1-user-1`);
    }
  });

  it('rejects tampered message signature', async () => {
    const root = generateP256KeyPair();
    const intermediate = generateP256KeyPair();
    setGoogleRootKeysFetcherForTests(async () => [
      { keyValue: root.publicKeyDerBase64, protocolVersion: PROTOCOL_VERSION },
    ]);

    const envelope = buildSignedEnvelope({
      rootPrivateKey: root.privateKey,
      intermediateKeyPair: intermediate,
    });
    envelope.signedMessage = JSON.stringify({
      classId: `${ISSUER_ID}.v1-membership`,
      objectId: `${ISSUER_ID}.victim`,
      eventType: 'del',
      expTimeMillis: Date.now() + 5 * 60 * 1000,
      nonce: 'nonce-tampered',
    });

    const result = await verifyGoogleWalletWebhookEnvelope(envelope, ISSUER_ID);
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it('rejects intermediate key signed by untrusted root key', async () => {
    const trustedRoot = generateP256KeyPair();
    const attackerRoot = generateP256KeyPair();
    const intermediate = generateP256KeyPair();
    setGoogleRootKeysFetcherForTests(async () => [
      { keyValue: trustedRoot.publicKeyDerBase64, protocolVersion: PROTOCOL_VERSION },
    ]);

    const envelope = buildSignedEnvelope({
      rootPrivateKey: attackerRoot.privateKey,
      intermediateKeyPair: intermediate,
    });

    const result = await verifyGoogleWalletWebhookEnvelope(envelope, ISSUER_ID);
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it('rejects expired intermediate key', async () => {
    const root = generateP256KeyPair();
    const intermediate = generateP256KeyPair();
    setGoogleRootKeysFetcherForTests(async () => [
      { keyValue: root.publicKeyDerBase64, protocolVersion: PROTOCOL_VERSION },
    ]);

    const envelope = buildSignedEnvelope({
      rootPrivateKey: root.privateKey,
      intermediateKeyPair: intermediate,
      intermediateExpirationMs: Date.now() - 1_000,
    });

    const result = await verifyGoogleWalletWebhookEnvelope(envelope, ISSUER_ID);
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it('rejects expired or far-future expTimeMillis', async () => {
    const root = generateP256KeyPair();
    const intermediate = generateP256KeyPair();
    setGoogleRootKeysFetcherForTests(async () => [
      { keyValue: root.publicKeyDerBase64, protocolVersion: PROTOCOL_VERSION },
    ]);

    const expired = buildSignedEnvelope({
      rootPrivateKey: root.privateKey,
      intermediateKeyPair: intermediate,
      message: {
        classId: `${ISSUER_ID}.v1-membership`,
        objectId: `${ISSUER_ID}.club-1-user-1`,
        eventType: 'save',
        expTimeMillis: Date.now() - 1_000,
        nonce: 'nonce-expired',
      },
    });
    expect(await verifyGoogleWalletWebhookEnvelope(expired, ISSUER_ID)).toMatchObject({ ok: false, status: 400 });

    const farFuture = buildSignedEnvelope({
      rootPrivateKey: root.privateKey,
      intermediateKeyPair: intermediate,
      message: {
        classId: `${ISSUER_ID}.v1-membership`,
        objectId: `${ISSUER_ID}.club-1-user-1`,
        eventType: 'save',
        expTimeMillis: Date.now() + 48 * 60 * 60 * 1000,
        nonce: 'nonce-future',
      },
    });
    expect(await verifyGoogleWalletWebhookEnvelope(farFuture, ISSUER_ID)).toMatchObject({ ok: false, status: 400 });
  });

  it('rejects wrong protocolVersion, issuerId mismatch, or mismatched classId', async () => {
    const root = generateP256KeyPair();
    const intermediate = generateP256KeyPair();
    setGoogleRootKeysFetcherForTests(async () => [
      { keyValue: root.publicKeyDerBase64, protocolVersion: PROTOCOL_VERSION },
    ]);

    const badProtocol = buildSignedEnvelope({
      rootPrivateKey: root.privateKey,
      intermediateKeyPair: intermediate,
      protocolVersion: 'ECv1',
    });
    expect(await verifyGoogleWalletWebhookEnvelope(badProtocol, ISSUER_ID)).toMatchObject({ ok: false, status: 400 });

    const badClass = buildSignedEnvelope({
      rootPrivateKey: root.privateKey,
      intermediateKeyPair: intermediate,
      message: {
        classId: '9999999999.v1-membership',
        objectId: `${ISSUER_ID}.club-1-user-1`,
        eventType: 'save',
        expTimeMillis: Date.now() + 5 * 60 * 1000,
        nonce: 'nonce-bad-class',
      },
    });
    expect(await verifyGoogleWalletWebhookEnvelope(badClass, ISSUER_ID)).toMatchObject({ ok: false, status: 401 });

    const validForOtherIssuer = buildSignedEnvelope({
      rootPrivateKey: root.privateKey,
      intermediateKeyPair: intermediate,
      issuerId: '9999999999',
    });
    expect(await verifyGoogleWalletWebhookEnvelope(validForOtherIssuer, ISSUER_ID)).toMatchObject({ ok: false, status: 401 });
  });

  it('rejects invalid issuerId config with 503', async () => {
    const result = await verifyGoogleWalletWebhookEnvelope({}, '');
    expect(result).toMatchObject({ ok: false, status: 503 });
  });

  it('reserves, releases, and completes nonces without losing replay protection', () => {
    const exp = Date.now() + 60_000;
    expect(reserveWebhookNonce('n1', exp)).toBe('reserved');
    // Pending reservation blocks concurrent duplicates
    expect(reserveWebhookNonce('n1', exp)).toBe('duplicate');

    // Releasing a pending reservation allows retry
    releaseWebhookNonce('n1');
    expect(reserveWebhookNonce('n1', exp)).toBe('reserved');

    // Completing marks the nonce consumed until expiration
    completeWebhookNonce('n1', exp);
    expect(reserveWebhookNonce('n1', exp)).toBe('duplicate');
    // Releasing a completed nonce is a no-op
    releaseWebhookNonce('n1');
    expect(reserveWebhookNonce('n1', exp)).toBe('duplicate');

    // Expired completed nonces can be reused
    const expiredAt = Date.now() - 10;
    expect(reserveWebhookNonce('n2', expiredAt)).toBe('reserved');
    completeWebhookNonce('n2', expiredAt);
    expect(reserveWebhookNonce('n2', exp)).toBe('reserved');
  });

  it('returns capacity_exceeded instead of evicting unexpired nonces', () => {
    setSeenNoncesMaxSizeForTests(2);
    const futureExp = Date.now() + 60_000;
    const pastExp = Date.now() - 10;

    expect(reserveWebhookNonce('a', futureExp)).toBe('reserved');
    completeWebhookNonce('a', futureExp);
    expect(reserveWebhookNonce('b', futureExp)).toBe('reserved');
    completeWebhookNonce('b', futureExp);

    // At capacity with only unexpired nonces: fail closed and keep existing entries
    expect(reserveWebhookNonce('c', futureExp)).toBe('capacity_exceeded');
    expect(reserveWebhookNonce('a', futureExp)).toBe('duplicate');
    expect(reserveWebhookNonce('b', futureExp)).toBe('duplicate');

    // Once an entry expires, capacity frees up
    completeWebhookNonce('a', pastExp);
    expect(reserveWebhookNonce('c', futureExp)).toBe('reserved');
  });

  it('coalesces concurrent root-key fetches on a cold cache', async () => {
    const root = generateP256KeyPair();
    const intermediate = generateP256KeyPair();
    let fetchCount = 0;

    setGoogleRootKeysFetcherForTests(async () => {
      fetchCount += 1;
      await new Promise(resolve => setTimeout(resolve, 25));
      return [{ keyValue: root.publicKeyDerBase64, protocolVersion: PROTOCOL_VERSION }];
    });

    const envelopes = Array.from({ length: 5 }, (_, idx) => buildSignedEnvelope({
      rootPrivateKey: root.privateKey,
      intermediateKeyPair: intermediate,
      message: {
        classId: `${ISSUER_ID}.v1-membership`,
        objectId: `${ISSUER_ID}.club-1-user-${idx}`,
        eventType: 'save',
        expTimeMillis: Date.now() + 5 * 60 * 1000,
        nonce: `nonce-coalesce-${idx}`,
      },
    }));

    const results = await Promise.all(
      envelopes.map(env => verifyGoogleWalletWebhookEnvelope(env, ISSUER_ID)),
    );

    expect(fetchCount).toBe(1);
    expect(results.every(r => r.ok)).toBe(true);
  });

  it('backs off after failed root-key fetches and returns 503', async () => {
    const root = generateP256KeyPair();
    const intermediate = generateP256KeyPair();
    let fetchCount = 0;

    setGoogleRootKeysFetcherForTests(async () => {
      fetchCount += 1;
      throw new Error('upstream unavailable');
    });

    const envelope = buildSignedEnvelope({
      rootPrivateKey: root.privateKey,
      intermediateKeyPair: intermediate,
    });

    const first = await verifyGoogleWalletWebhookEnvelope(envelope, ISSUER_ID);
    const second = await verifyGoogleWalletWebhookEnvelope(envelope, ISSUER_ID);

    expect(first).toMatchObject({ ok: false, status: 503 });
    expect(second).toMatchObject({ ok: false, status: 503 });
    expect(fetchCount).toBe(1);
  });

  it('returns 503 when no usable root keys are returned', async () => {
    const root = generateP256KeyPair();
    const intermediate = generateP256KeyPair();

    setGoogleRootKeysFetcherForTests(async () => [
      { keyValue: root.publicKeyDerBase64, protocolVersion: 'ECv1' },
    ]);

    const envelope = buildSignedEnvelope({
      rootPrivateKey: root.privateKey,
      intermediateKeyPair: intermediate,
    });

    const result = await verifyGoogleWalletWebhookEnvelope(envelope, ISSUER_ID);
    expect(result).toMatchObject({ ok: false, status: 503 });
  });
});
