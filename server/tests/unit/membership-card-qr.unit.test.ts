import { afterEach, describe, expect, it } from 'vitest';
import { signMembershipCardQr, verifyMembershipCardQr } from '../../src/utils/membershipCardQr';

describe('membershipCardQr', () => {
  const originalLegacy = process.env.ALLOW_LEGACY_UNSIGNED_MEMBER_QR;

  afterEach(() => {
    if (originalLegacy === undefined) {
      delete process.env.ALLOW_LEGACY_UNSIGNED_MEMBER_QR;
    } else {
      process.env.ALLOW_LEGACY_UNSIGNED_MEMBER_QR = originalLegacy;
    }
  });

  it('signs and verifies valid membership card QR tokens', () => {
    const qr = signMembershipCardQr('club-1', 'user-2');
    expect(verifyMembershipCardQr(qr)).toEqual({ clubId: 'club-1', userId: 'user-2' });
  });

  it('rejects tampered clubId, userId, or signature', () => {
    const qr = signMembershipCardQr('club-1', 'user-2');
    const [, , , sig] = qr.split(':');
    expect(verifyMembershipCardQr(`membership:club-other:user-2:${sig}`)).toBeNull();
    expect(verifyMembershipCardQr(`membership:club-1:user-other:${sig}`)).toBeNull();
    const tamperedSig = `${sig.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`;
    expect(verifyMembershipCardQr(`membership:club-1:user-2:${tamperedSig}`)).toBeNull();
  });

  it('accepts unsigned legacy formats by default', () => {
    delete process.env.ALLOW_LEGACY_UNSIGNED_MEMBER_QR;
    expect(verifyMembershipCardQr('membership:club-1:user-2')).toEqual({ clubId: 'club-1', userId: 'user-2' });
    expect(verifyMembershipCardQr('club:club-1:member:user-2')).toEqual({ clubId: 'club-1', userId: 'user-2' });
    expect(verifyMembershipCardQr('invalid-qr')).toBeNull();
  });

  it('rejects unsigned legacy formats when ALLOW_LEGACY_UNSIGNED_MEMBER_QR=false and accepts them when true', () => {
    const qr = signMembershipCardQr('club-1', 'user-2');

    process.env.ALLOW_LEGACY_UNSIGNED_MEMBER_QR = 'false';
    expect(verifyMembershipCardQr('membership:club-1:user-2')).toBeNull();
    expect(verifyMembershipCardQr('club:club-1:member:user-2')).toBeNull();
    expect(verifyMembershipCardQr(qr)).toEqual({ clubId: 'club-1', userId: 'user-2' });

    process.env.ALLOW_LEGACY_UNSIGNED_MEMBER_QR = 'true';
    expect(verifyMembershipCardQr('membership:club-1:user-2')).toEqual({ clubId: 'club-1', userId: 'user-2' });
    expect(verifyMembershipCardQr('club:club-1:member:user-2')).toEqual({ clubId: 'club-1', userId: 'user-2' });
    expect(verifyMembershipCardQr('invalid-qr')).toBeNull();
  });
});
