import { describe, expect, it, vi, beforeEach } from 'vitest';

const findUniqueMock = vi.fn();

vi.mock('@prisma/client', () => ({
  MembershipRole: {
    ADMIN: 'ADMIN',
    MEMBER: 'MEMBER',
    PROBATIONARY_MEMBER: 'PROBATIONARY_MEMBER',
    JUNIOR: 'JUNIOR',
  },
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
      findUnique: (...args: unknown[]) => findUniqueMock(...args),
    },
  },
}));

import { MembershipRole, MembershipStatus } from '@prisma/client';
import { ensureAdminForClub, ensureMemberOfClub } from '../../src/utils/clubAccess';

describe('clubAccess', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects undefined, empty, or whitespace IDs without querying prisma', async () => {
    expect(await ensureAdminForClub(undefined as unknown as string, 'club-1')).toBe(false);
    expect(await ensureAdminForClub('user-1', undefined as unknown as string)).toBe(false);
    expect(await ensureAdminForClub('', 'club-1')).toBe(false);
    expect(await ensureAdminForClub('   ', 'club-1')).toBe(false);
    expect(await ensureMemberOfClub(undefined as unknown as string, 'club-1')).toBe(false);
    expect(await ensureMemberOfClub('user-1', '')).toBe(false);
    expect(await ensureMemberOfClub('user-1', '   ')).toBe(false);
    expect(findUniqueMock).not.toHaveBeenCalled();
  });

  it('ensureAdminForClub uses composite findUnique and requires APPROVED ADMIN', async () => {
    findUniqueMock.mockResolvedValueOnce({
      role: MembershipRole.ADMIN,
      status: MembershipStatus.APPROVED,
    });
    expect(await ensureAdminForClub('u1', 'c1')).toBe(true);
    expect(findUniqueMock).toHaveBeenCalledWith({
      where: { userId_clubId: { userId: 'u1', clubId: 'c1' } },
      select: { role: true, status: true },
    });

    findUniqueMock.mockResolvedValueOnce({
      role: MembershipRole.ADMIN,
      status: MembershipStatus.PENDING,
    });
    expect(await ensureAdminForClub('u1', 'c1')).toBe(false);

    findUniqueMock.mockResolvedValueOnce({
      role: MembershipRole.MEMBER,
      status: MembershipStatus.APPROVED,
    });
    expect(await ensureAdminForClub('u1', 'c1')).toBe(false);

    findUniqueMock.mockResolvedValueOnce(null);
    expect(await ensureAdminForClub('u1', 'c1')).toBe(false);
  });

  it('ensureMemberOfClub uses composite findUnique and requires APPROVED status', async () => {
    findUniqueMock.mockResolvedValueOnce({ status: MembershipStatus.APPROVED });
    expect(await ensureMemberOfClub('u1', 'c1')).toBe(true);
    expect(findUniqueMock).toHaveBeenCalledWith({
      where: { userId_clubId: { userId: 'u1', clubId: 'c1' } },
      select: { status: true },
    });

    findUniqueMock.mockResolvedValueOnce({ status: MembershipStatus.PENDING });
    expect(await ensureMemberOfClub('u1', 'c1')).toBe(false);

    findUniqueMock.mockResolvedValueOnce(null);
    expect(await ensureMemberOfClub('u1', 'c1')).toBe(false);
  });
});
