import { createHmac, timingSafeEqual } from 'crypto';
import { jwtSecret } from '../config/jwt';

const SIGNED_QR_REGEX = /^membership:([^:]+):([^:]+):([A-Za-z0-9_-]{32})$/;
const LEGACY_CLUB_MEMBER_QR_REGEX = /^club:([^:]+):member:(.+)$/;
const LEGACY_MEMBERSHIP_QR_REGEX = /^membership:([^:]+):([^:]+)$/;

export interface MembershipCardIdentity {
  clubId: string;
  userId: string;
}

function computeSignature(clubId: string, userId: string): string {
  return createHmac('sha256', jwtSecret)
    .update(`membership-card-v1:${clubId}:${userId}`)
    .digest('base64url')
    .slice(0, 32);
}

export function signMembershipCardQr(clubId: string, userId: string): string {
  const sig = computeSignature(clubId, userId);
  return `membership:${clubId}:${userId}:${sig}`;
}

export function verifyMembershipCardQr(qrData: string): MembershipCardIdentity | null {
  const signedMatch = qrData.match(SIGNED_QR_REGEX);
  if (signedMatch) {
    const [, clubId, userId, providedSig] = signedMatch;
    const expectedSig = computeSignature(clubId, userId);
    const providedBuf = Buffer.from(providedSig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf)) {
      return { clubId, userId };
    }
    return null;
  }

  if (!process.env.ALLOW_LEGACY_UNSIGNED_MEMBER_QR || process.env.ALLOW_LEGACY_UNSIGNED_MEMBER_QR == 'true') {
    const legacyMatch = qrData.match(LEGACY_CLUB_MEMBER_QR_REGEX);
    if (legacyMatch) {
      return { clubId: legacyMatch[1], userId: legacyMatch[2] };
    }

    const walletMatch = qrData.match(LEGACY_MEMBERSHIP_QR_REGEX);
    if (walletMatch) {
      return { clubId: walletMatch[1], userId: walletMatch[2] };
    }
  }

  return null;
}
