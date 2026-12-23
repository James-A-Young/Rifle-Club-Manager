import { MembershipRole, MembershipStatus } from '@prisma/client';
import { prisma } from '../prisma';

function isNonEmptyId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export async function ensureAdminForClub(userId: string, clubId: string): Promise<boolean> {
  if (!isNonEmptyId(userId) || !isNonEmptyId(clubId)) {
    return false;
  }

  const membership = await prisma.clubMembership.findUnique({
    where: {
      userId_clubId: { userId, clubId },
    },
    select: {
      role: true,
      status: true,
    },
  });

  return membership?.role === MembershipRole.ADMIN && membership?.status === MembershipStatus.APPROVED;
}

export async function ensureMemberOfClub(userId: string, clubId: string): Promise<boolean> {
  if (!isNonEmptyId(userId) || !isNonEmptyId(clubId)) {
    return false;
  }

  const membership = await prisma.clubMembership.findUnique({
    where: {
      userId_clubId: { userId, clubId },
    },
    select: {
      status: true,
    },
  });

  return membership?.status === MembershipStatus.APPROVED;
}