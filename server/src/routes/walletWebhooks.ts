import { Router, Request, Response } from 'express';
import { MembershipStatus } from '@prisma/client';
import { prisma } from '../prisma';
import { getGoogleWalletService } from '../services/googleWallet';
import {
  completeWebhookNonce,
  releaseWebhookNonce,
  reserveWebhookNonce,
  verifyGoogleWalletWebhookEnvelope,
  type WalletCallbackMessage,
} from '../services/googleWalletWebhookVerifier';

const router = Router();

const ISSUED_PASS_CACHE_MAX_SIZE = 10_000;
const MEMBERSHIP_SCAN_BATCH_SIZE = 500;
const issuedPassMembershipCache = new Map<string, string>();

export function rememberIssuedGooglePass(objectId: string, membershipId: string): void {
  if (!objectId || !membershipId) {
    return;
  }

  if (issuedPassMembershipCache.has(objectId)) {
    issuedPassMembershipCache.delete(objectId);
  }

  while (issuedPassMembershipCache.size >= ISSUED_PASS_CACHE_MAX_SIZE) {
    const oldestKey = issuedPassMembershipCache.keys().next().value;
    if (oldestKey === undefined) break;
    issuedPassMembershipCache.delete(oldestKey);
  }

  issuedPassMembershipCache.set(objectId, membershipId);
}

async function applyWalletCallbackEvent(callbackMessage: WalletCallbackMessage): Promise<void> {
  const objectId = callbackMessage.objectId;

  if (callbackMessage.eventType === 'del') {
    issuedPassMembershipCache.delete(objectId);
    await prisma.clubMembership.updateMany({
      where: { installedPassId: objectId },
      data: { installedPassId: null },
    });
    return;
  }

  const existing = await prisma.clubMembership.findUnique({
    where: { installedPassId: objectId },
    select: { id: true },
  });

  if (existing) {
    return;
  }

  const walletService = getGoogleWalletService();
  const cachedMembershipId = issuedPassMembershipCache.get(objectId);
  if (cachedMembershipId) {
    const candidate = await prisma.clubMembership.findUnique({
      where: { id: cachedMembershipId },
      select: { id: true, userId: true, clubId: true, status: true },
    });

    if (
      candidate
      && candidate.status === MembershipStatus.APPROVED
      && walletService.buildMembershipObjectId(candidate.clubId, candidate.userId) === objectId
    ) {
      await prisma.clubMembership.update({
        where: { id: candidate.id },
        data: { installedPassId: objectId },
      });
      issuedPassMembershipCache.delete(objectId);
      return;
    }

    issuedPassMembershipCache.delete(objectId);
  }

  let cursorId: string | undefined;
  while (true) {
    const batch = await prisma.clubMembership.findMany({
      where: {
        status: MembershipStatus.APPROVED,
        installedPassId: null,
      },
      select: { id: true, userId: true, clubId: true },
      orderBy: { id: 'asc' },
      take: MEMBERSHIP_SCAN_BATCH_SIZE,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
    });

    if (batch.length === 0) {
      break;
    }

    const matchedMembership = batch.find((membership) => {
      const expectedObjectId = walletService.buildMembershipObjectId(membership.clubId, membership.userId);
      return expectedObjectId === objectId;
    });

    if (matchedMembership) {
      await prisma.clubMembership.update({
        where: { id: matchedMembership.id },
        data: { installedPassId: objectId },
      });
      break;
    }

    if (batch.length < MEMBERSHIP_SCAN_BATCH_SIZE) {
      break;
    }

    cursorId = batch[batch.length - 1].id;
  }
}

router.post('/google-wallet', async (req: Request, res: Response) => {
  const issuerId = process.env.GOOGLE_WALLET_ISSUER_ID?.trim() || '';
  const verification = await verifyGoogleWalletWebhookEnvelope(req.body, issuerId);
  if (!verification.ok) {
    res.status(verification.status).json({ error: verification.error });
    return;
  }

  const callbackMessage = verification.message;
  const expMs = Number(callbackMessage.expTimeMillis);
  const reservation = reserveWebhookNonce(callbackMessage.nonce, expMs);
  if (reservation === 'duplicate') {
    res.status(409).json({ error: 'Duplicate webhook nonce' });
    return;
  }
  if (reservation === 'capacity_exceeded') {
    res.status(503).json({ error: 'Webhook replay protection capacity reached' });
    return;
  }

  try {
    await applyWalletCallbackEvent(callbackMessage);
    completeWebhookNonce(callbackMessage.nonce, expMs);
    res.status(200).json({ ok: true });
  } catch (error) {
    releaseWebhookNonce(callbackMessage.nonce);
    console.error('Error handling Google Wallet webhook:', error);
    res.status(500).json({ error: 'Failed to process Google Wallet webhook' });
  }
});

export default router;
