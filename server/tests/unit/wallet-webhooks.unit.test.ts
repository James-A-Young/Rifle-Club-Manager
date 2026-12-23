import { generateKeyPairSync, sign } from 'crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  consumeWebhookNonce,
  lengthPrefixedConcat,
  resetGoogleWalletWebhookVerifierForTests,
  setGoogleRootKeysFetcherForTests,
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

  it('rejects duplicate nonces until expiration', () => {
    const exp = Date.now() + 60_000;
    expect(consumeWebhookNonce('n1', exp)).toBe(true);
    expect(consumeWebhookNonce('n1', exp)).toBe(false);
    expect(consumeWebhookNonce('n2', Date.now() - 10)).toBe(true);
    expect(consumeWebhookNonce('n2', exp)).toBe(true);
  });
});
