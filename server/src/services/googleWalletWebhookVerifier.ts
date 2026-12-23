import { createPublicKey, verify, type KeyObject } from 'crypto';

export const GOOGLE_WALLET_ROOT_KEYS_URL = 'https://pay.google.com/gp/m/issuer/keys';
const PROTOCOL_VERSION = 'ECv2SigningOnly';
const SENDER_ID = 'GooglePayPasses';
const ROOT_KEYS_CACHE_TTL_MS = 60 * 60 * 1000;
const ROOT_KEYS_MIN_REFRESH_INTERVAL_MS = 60 * 1000;
const ROOT_KEYS_FETCH_TIMEOUT_MS = 5_000;
const MAX_EXP_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;
const SEEN_NONCES_MAX_SIZE = 50_000;
const ISSUER_ID_REGEX = /^\d{5,}$/;

export type WalletEventType = 'save' | 'del';

export interface WalletSignedEnvelope {
  protocolVersion?: unknown;
  signature?: unknown;
  intermediateSigningKey?: {
    signatures?: unknown;
    signedKey?: unknown;
  };
  signedMessage?: unknown;
}

export interface WalletCallbackMessage {
  classId: string;
  objectId: string;
  expTimeMillis: string | number;
  eventType: WalletEventType;
  nonce: string;
}

export interface GoogleRootKeyEntry {
  keyValue: string;
  protocolVersion: string;
  keyExpiration?: string | number;
}

export type VerifyWebhookResult =
  | { ok: true; message: WalletCallbackMessage }
  | { ok: false; status: 400 | 401 | 503; error: string };

type RootKeysFetcher = () => Promise<GoogleRootKeyEntry[]>;

let cachedRootKeys: { keys: GoogleRootKeyEntry[]; fetchedAtMs: number } | null = null;
let lastRefreshAttemptMs = 0;

const seenNonces = new Map<string, number>();

const defaultRootKeysFetcher: RootKeysFetcher = async () => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), ROOT_KEYS_FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(GOOGLE_WALLET_ROOT_KEYS_URL, {
      method: 'GET',
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`Failed to fetch Google Wallet root keys (${response.status})`);
    }

    const body = (await response.json()) as { keys?: unknown };
    if (!body || !Array.isArray(body.keys)) {
      throw new Error('Invalid Google Wallet root keys response');
    }

    return body.keys.filter((entry): entry is GoogleRootKeyEntry => {
      if (!entry || typeof entry !== 'object') return false;
      const candidate = entry as Record<string, unknown>;
      return typeof candidate.keyValue === 'string' && typeof candidate.protocolVersion === 'string';
    });
  } finally {
    clearTimeout(timeout);
  }
};

let rootKeysFetcher: RootKeysFetcher = defaultRootKeysFetcher;

export function setGoogleRootKeysFetcherForTests(fetcher: RootKeysFetcher): void {
  rootKeysFetcher = fetcher;
}

export function resetGoogleWalletWebhookVerifierForTests(): void {
  rootKeysFetcher = defaultRootKeysFetcher;
  cachedRootKeys = null;
  lastRefreshAttemptMs = 0;
  seenNonces.clear();
}

export function lengthPrefixedConcat(parts: string[]): Buffer {
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const data = Buffer.from(part, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32LE(data.length, 0);
    chunks.push(len, data);
  }
  return Buffer.concat(chunks);
}

function parseSpkiPublicKey(base64Key: string): KeyObject | null {
  try {
    const keyBytes = Buffer.from(base64Key, 'base64');
    if (keyBytes.length === 0) return null;
    return createPublicKey({
      key: keyBytes,
      format: 'der',
      type: 'spki',
    });
  } catch {
    return null;
  }
}

function verifyEcdsaSignature(data: Buffer, base64Key: string, base64Signature: string): boolean {
  try {
    const publicKey = parseSpkiPublicKey(base64Key);
    if (!publicKey) return false;
    const signature = Buffer.from(base64Signature, 'base64');
    if (signature.length === 0) return false;
    return verify('sha256', data, publicKey, signature);
  } catch {
    return false;
  }
}

function filterActiveRootKeys(keys: GoogleRootKeyEntry[], nowMs: number): GoogleRootKeyEntry[] {
  return keys.filter((key) => {
    if (key.protocolVersion !== PROTOCOL_VERSION) {
      return false;
    }
    if (key.keyExpiration !== undefined) {
      const expMs = Number(key.keyExpiration);
      if (!Number.isFinite(expMs) || nowMs > expMs) {
        return false;
      }
    }
    return true;
  });
}

async function fetchGoogleRootKeys(forceRefresh = false): Promise<{
  keys: GoogleRootKeyEntry[];
  refreshed: boolean;
}> {
  const nowMs = Date.now();
  const cacheFresh =
    cachedRootKeys !== null && nowMs - cachedRootKeys.fetchedAtMs < ROOT_KEYS_CACHE_TTL_MS;

  if (!forceRefresh && cacheFresh) {
    return { keys: filterActiveRootKeys(cachedRootKeys!.keys, nowMs), refreshed: false };
  }

  if (
    forceRefresh
    && cachedRootKeys !== null
    && nowMs - lastRefreshAttemptMs < ROOT_KEYS_MIN_REFRESH_INTERVAL_MS
  ) {
    return { keys: filterActiveRootKeys(cachedRootKeys.keys, nowMs), refreshed: false };
  }

  lastRefreshAttemptMs = nowMs;
  const fetched = await rootKeysFetcher();
  cachedRootKeys = { keys: fetched, fetchedAtMs: Date.now() };
  return { keys: filterActiveRootKeys(fetched, Date.now()), refreshed: true };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function parseEnvelope(body: unknown): {
  signature: string;
  signedMessage: string;
  signedKey: string;
  intermediateSignatures: string[];
} | null {
  if (!body || typeof body !== 'object') return null;
  const envelope = body as WalletSignedEnvelope;
  if (envelope.protocolVersion !== PROTOCOL_VERSION) return null;
  if (!isNonEmptyString(envelope.signature) || !isNonEmptyString(envelope.signedMessage)) {
    return null;
  }
  const intermediate = envelope.intermediateSigningKey;
  if (!intermediate || typeof intermediate !== 'object') return null;
  if (!isNonEmptyString(intermediate.signedKey)) return null;
  if (
    !Array.isArray(intermediate.signatures)
    || intermediate.signatures.length === 0
    || !intermediate.signatures.every(isNonEmptyString)
  ) {
    return null;
  }

  return {
    signature: envelope.signature,
    signedMessage: envelope.signedMessage,
    signedKey: intermediate.signedKey,
    intermediateSignatures: intermediate.signatures,
  };
}

function parseIntermediateKey(signedKey: string): { keyValue: string; keyExpirationMs: number } | null {
  try {
    const parsed = JSON.parse(signedKey) as { keyValue?: unknown; keyExpiration?: unknown };
    if (!parsed || typeof parsed !== 'object') return null;
    if (!isNonEmptyString(parsed.keyValue)) return null;
    if (typeof parsed.keyExpiration !== 'string' && typeof parsed.keyExpiration !== 'number') {
      return null;
    }
    const keyExpirationMs = Number(parsed.keyExpiration);
    if (!Number.isFinite(keyExpirationMs)) return null;
    return { keyValue: parsed.keyValue, keyExpirationMs };
  } catch {
    return null;
  }
}

function verifyIntermediateWithRootKeys(
  intermediateBytes: Buffer,
  signatures: string[],
  rootKeys: GoogleRootKeyEntry[],
): boolean {
  for (const rootKey of rootKeys) {
    for (const signature of signatures) {
      if (verifyEcdsaSignature(intermediateBytes, rootKey.keyValue, signature)) {
        return true;
      }
    }
  }
  return false;
}

function parseCallbackMessage(signedMessage: string): WalletCallbackMessage | null {
  try {
    const parsed = JSON.parse(signedMessage) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.eventType !== 'save' && parsed.eventType !== 'del') return null;
    if (!isNonEmptyString(parsed.classId) || !isNonEmptyString(parsed.objectId) || !isNonEmptyString(parsed.nonce)) {
      return null;
    }
    if (typeof parsed.expTimeMillis !== 'string' && typeof parsed.expTimeMillis !== 'number') {
      return null;
    }
    return {
      classId: parsed.classId,
      objectId: parsed.objectId,
      expTimeMillis: parsed.expTimeMillis,
      eventType: parsed.eventType,
      nonce: parsed.nonce,
    };
  } catch {
    return null;
  }
}

export async function verifyGoogleWalletWebhookEnvelope(
  body: unknown,
  issuerId: string,
): Promise<VerifyWebhookResult> {
  if (!ISSUER_ID_REGEX.test(issuerId)) {
    return { ok: false, status: 503, error: 'Google Wallet webhook verification is not configured' };
  }

  const envelope = parseEnvelope(body);
  if (!envelope) {
    return { ok: false, status: 400, error: 'Invalid callback payload' };
  }

  const intermediateKey = parseIntermediateKey(envelope.signedKey);
  if (!intermediateKey) {
    return { ok: false, status: 401, error: 'Invalid intermediate signing key' };
  }

  const nowMs = Date.now();
  if (nowMs > intermediateKey.keyExpirationMs) {
    return { ok: false, status: 401, error: 'Expired intermediate signing key' };
  }

  const intermediateBytes = lengthPrefixedConcat([
    SENDER_ID,
    PROTOCOL_VERSION,
    envelope.signedKey,
  ]);

  let rootKeysResult: { keys: GoogleRootKeyEntry[]; refreshed: boolean };
  try {
    rootKeysResult = await fetchGoogleRootKeys(false);
  } catch {
    return { ok: false, status: 503, error: 'Unable to load Google Wallet signing keys' };
  }

  let intermediateVerified = verifyIntermediateWithRootKeys(
    intermediateBytes,
    envelope.intermediateSignatures,
    rootKeysResult.keys,
  );

  if (!intermediateVerified && !rootKeysResult.refreshed) {
    try {
      const refreshedResult = await fetchGoogleRootKeys(true);
      if (refreshedResult.refreshed) {
        intermediateVerified = verifyIntermediateWithRootKeys(
          intermediateBytes,
          envelope.intermediateSignatures,
          refreshedResult.keys,
        );
      }
    } catch {
      return { ok: false, status: 503, error: 'Unable to refresh Google Wallet signing keys' };
    }
  }

  if (!intermediateVerified) {
    return { ok: false, status: 401, error: 'Invalid intermediate signing key signature' };
  }

  const messageBytes = lengthPrefixedConcat([
    SENDER_ID,
    issuerId,
    PROTOCOL_VERSION,
    envelope.signedMessage,
  ]);

  if (!verifyEcdsaSignature(messageBytes, intermediateKey.keyValue, envelope.signature)) {
    return { ok: false, status: 401, error: 'Invalid callback message signature' };
  }

  const message = parseCallbackMessage(envelope.signedMessage);
  if (!message) {
    return { ok: false, status: 400, error: 'Invalid callback message payload' };
  }

  const expectedPrefix = `${issuerId}.`;
  if (!message.classId.startsWith(expectedPrefix) || !message.objectId.startsWith(expectedPrefix)) {
    return { ok: false, status: 401, error: 'Callback issuer mismatch' };
  }

  const expMs = Number(message.expTimeMillis);
  const checkNowMs = Date.now();
  if (!Number.isFinite(expMs) || checkNowMs > expMs || expMs > checkNowMs + MAX_EXP_FUTURE_SKEW_MS) {
    return { ok: false, status: 400, error: 'Expired or invalid callback expiration timestamp' };
  }

  return { ok: true, message };
}

export function consumeWebhookNonce(nonce: string, expTimeMillis: number): boolean {
  const nowMs = Date.now();
  const existingExp = seenNonces.get(nonce);
  if (existingExp !== undefined) {
    if (nowMs <= existingExp) {
      return false;
    }
    seenNonces.delete(nonce);
  }

  if (seenNonces.size >= SEEN_NONCES_MAX_SIZE) {
    for (const [key, exp] of seenNonces.entries()) {
      if (nowMs > exp) {
        seenNonces.delete(key);
      }
    }
  }

  while (seenNonces.size >= SEEN_NONCES_MAX_SIZE) {
    const oldestKey = seenNonces.keys().next().value;
    if (oldestKey === undefined) break;
    seenNonces.delete(oldestKey);
  }

  seenNonces.set(nonce, expTimeMillis);
  return true;
}
