import { createPublicKey, verify, type KeyObject } from 'crypto';

export const GOOGLE_WALLET_ROOT_KEYS_URL = 'https://pay.google.com/gp/m/issuer/keys';
const PROTOCOL_VERSION = 'ECv2SigningOnly';
const SENDER_ID = 'GooglePayPasses';
const ROOT_KEYS_CACHE_TTL_MS = 60 * 60 * 1000;
const ROOT_KEYS_MIN_REFRESH_INTERVAL_MS = 60 * 1000;
const ROOT_KEYS_FETCH_TIMEOUT_MS = 5_000;
const ROOT_KEYS_FAILURE_BASE_BACKOFF_MS = 5_000;
const ROOT_KEYS_FAILURE_MAX_BACKOFF_MS = 60_000;
const MAX_EXP_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;
const SEEN_NONCES_MAX_SIZE = 50_000;
const ISSUER_ID_REGEX = /^\d{5,}$/;

export type NonceReservationResult = 'reserved' | 'duplicate' | 'capacity_exceeded';

interface NonceEntry {
  expTimeMillis: number;
  status: 'pending' | 'completed';
}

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
let inFlightRootKeysFetch: Promise<GoogleRootKeyEntry[]> | null = null;
let lastFetchAttemptMs = 0;
let consecutiveFetchFailures = 0;
let nextRetryAllowedAtMs = 0;

let seenNoncesMaxSize = SEEN_NONCES_MAX_SIZE;
const seenNonces = new Map<string, NonceEntry>();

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

export function setSeenNoncesMaxSizeForTests(maxSize: number): void {
  seenNoncesMaxSize = maxSize;
}

export function resetGoogleWalletWebhookVerifierForTests(): void {
  rootKeysFetcher = defaultRootKeysFetcher;
  cachedRootKeys = null;
  inFlightRootKeysFetch = null;
  lastFetchAttemptMs = 0;
  consecutiveFetchFailures = 0;
  nextRetryAllowedAtMs = 0;
  seenNoncesMaxSize = SEEN_NONCES_MAX_SIZE;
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
  const activeCachedKeys = cachedRootKeys !== null
    ? filterActiveRootKeys(cachedRootKeys.keys, nowMs)
    : [];
  const cacheFresh =
    cachedRootKeys !== null && nowMs - cachedRootKeys.fetchedAtMs < ROOT_KEYS_CACHE_TTL_MS;

  if (!forceRefresh && cacheFresh && activeCachedKeys.length > 0) {
    return { keys: activeCachedKeys, refreshed: false };
  }

  if (inFlightRootKeysFetch !== null) {
    const keys = await inFlightRootKeysFetch;
    return { keys: filterActiveRootKeys(keys, Date.now()), refreshed: true };
  }

  if (forceRefresh && nowMs - lastFetchAttemptMs < ROOT_KEYS_MIN_REFRESH_INTERVAL_MS) {
    if (activeCachedKeys.length > 0) {
      return { keys: activeCachedKeys, refreshed: false };
    }
    throw new Error('Google Wallet root keys refresh throttled');
  }

  if (nowMs < nextRetryAllowedAtMs) {
    if (activeCachedKeys.length > 0) {
      return { keys: activeCachedKeys, refreshed: false };
    }
    throw new Error('Google Wallet root keys fetch in backoff');
  }

  lastFetchAttemptMs = nowMs;
  const fetchPromise = rootKeysFetcher()
    .then((fetched) => {
      cachedRootKeys = { keys: fetched, fetchedAtMs: Date.now() };
      consecutiveFetchFailures = 0;
      nextRetryAllowedAtMs = 0;
      return fetched;
    })
    .catch((err) => {
      consecutiveFetchFailures += 1;
      const backoffMs = Math.min(
        ROOT_KEYS_FAILURE_BASE_BACKOFF_MS * (2 ** (consecutiveFetchFailures - 1)),
        ROOT_KEYS_FAILURE_MAX_BACKOFF_MS,
      );
      nextRetryAllowedAtMs = Date.now() + backoffMs;
      throw err;
    })
    .finally(() => {
      if (inFlightRootKeysFetch === fetchPromise) {
        inFlightRootKeysFetch = null;
      }
    });

  inFlightRootKeysFetch = fetchPromise;
  const fetched = await fetchPromise;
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

  let rootKeys = rootKeysResult.keys;
  let intermediateVerified = rootKeys.length > 0 && verifyIntermediateWithRootKeys(
    intermediateBytes,
    envelope.intermediateSignatures,
    rootKeys,
  );

  if (!intermediateVerified && !rootKeysResult.refreshed) {
    try {
      const refreshedResult = await fetchGoogleRootKeys(true);
      if (refreshedResult.refreshed) {
        rootKeys = refreshedResult.keys;
        intermediateVerified = rootKeys.length > 0 && verifyIntermediateWithRootKeys(
          intermediateBytes,
          envelope.intermediateSignatures,
          rootKeys,
        );
      }
    } catch {
      return { ok: false, status: 503, error: 'Unable to refresh Google Wallet signing keys' };
    }
  }

  if (rootKeys.length === 0) {
    return { ok: false, status: 503, error: 'No usable Google Wallet signing keys available' };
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

export function reserveWebhookNonce(nonce: string, expTimeMillis: number): NonceReservationResult {
  const nowMs = Date.now();
  const existing = seenNonces.get(nonce);
  if (existing !== undefined) {
    if (existing.status === 'pending' || nowMs <= existing.expTimeMillis) {
      return 'duplicate';
    }
    seenNonces.delete(nonce);
  }

  if (seenNonces.size >= seenNoncesMaxSize) {
    for (const [key, entry] of seenNonces.entries()) {
      if (entry.status === 'completed' && nowMs > entry.expTimeMillis) {
        seenNonces.delete(key);
      }
    }
  }

  if (seenNonces.size >= seenNoncesMaxSize) {
    return 'capacity_exceeded';
  }

  seenNonces.set(nonce, { expTimeMillis, status: 'pending' });
  return 'reserved';
}

export function completeWebhookNonce(nonce: string, expTimeMillis: number): void {
  seenNonces.set(nonce, { expTimeMillis, status: 'completed' });
}

export function releaseWebhookNonce(nonce: string): void {
  const existing = seenNonces.get(nonce);
  if (existing?.status === 'pending') {
    seenNonces.delete(nonce);
  }
}
