import prisma from '../config/db.js';
import { getVnpayConfig } from '../config/vnpay.js';
import { applyVerifiedVnpayResult, releaseHeldReservations } from './payment.service.js';
import { queryVnpayTransaction } from './vnpay-gateway.service.js';

const QUERYDR_MIN_INTERVAL_MS = 5 * 60_000;

function nextReconcileAt(attempt, now) {
  if (now.getTime() - attempt.createdAt.getTime() >= 24 * 60 * 60_000) return null;
  return new Date(now.getTime() + QUERYDR_MIN_INTERVAL_MS);
}

async function cancelExpiredOrderForAttempt(paymentAttemptId, now, paymentStatus) {
  return prisma.$transaction(async (tx) => {
    const attempt = await tx.paymentAttempt.findUnique({ where: { id: paymentAttemptId } });
    if (!attempt) return false;
    await tx.$queryRaw`SELECT "id" FROM "orders" WHERE "id" = ${attempt.orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({ where: { id: attempt.orderId } });
    if (!order || order.status === 'CANCELLED' || order.appliedPaymentAttemptId) return false;

    const newerValidAttempt = await tx.paymentAttempt.count({
      where: {
        orderId: attempt.orderId,
        sequence: { gt: attempt.sequence },
        OR: [
          { status: { in: ['PENDING', 'NEEDS_RECONCILIATION'] } },
          { status: 'FAILED', reservationExpiresAt: { gt: now } },
          { status: 'PAID' },
        ],
      },
    });
    if (newerValidAttempt > 0) return false;

    await releaseHeldReservations(tx, attempt.id, now);
    const changed = await tx.order.updateMany({
      where: { id: order.id, status: 'PENDING', appliedPaymentAttemptId: null },
      data: {
        status: 'CANCELLED',
        cancelledAt: now,
        stockRestoredAt: now,
        paymentStatus,
        paymentCancelReason: paymentStatus === 'FAILED'
          ? 'PAYMENT_RETRY_WINDOW_EXPIRED'
          : 'PAYMENT_TIMEOUT_UNCONFIRMED',
      },
    });
    if (changed.count === 1) {
      await tx.orderStatusHistory.create({ data: { orderId: order.id, status: 'CANCELLED', changedAt: now } });
      return true;
    }
    return false;
  });
}

export async function reconcilePaymentAttempt(paymentAttemptId, {
  now = new Date(),
  env = process.env,
  queryFn = queryVnpayTransaction,
  db = prisma,
} = {}) {
  const config = getVnpayConfig(env);
  const attempt = await db.paymentAttempt.findUnique({ where: { id: paymentAttemptId } });
  if (!attempt || !['PENDING', 'NEEDS_RECONCILIATION'].includes(attempt.status)) {
    return { skipped: true };
  }

  const eligibleAt = attempt.lastReconciledAt
    ? new Date(attempt.lastReconciledAt.getTime() + QUERYDR_MIN_INTERVAL_MS)
    : null;
  if (eligibleAt && now < eligibleAt) {
    if (!attempt.nextReconcileAt || attempt.nextReconcileAt < eligibleAt) {
      await db.paymentAttempt.updateMany({
        where: { id: attempt.id, status: { in: ['PENDING', 'NEEDS_RECONCILIATION'] } },
        data: { nextReconcileAt: eligibleAt },
      });
    }
    return { skipped: true, reason: 'QUERYDR_MIN_INTERVAL', nextReconcileAt: eligibleAt };
  }

  // Persist the claim before network I/O. This prevents concurrent workers and
  // process restarts from issuing QueryDR repeatedly for the same attempt.
  const cutoff = new Date(now.getTime() - QUERYDR_MIN_INTERVAL_MS);
  const claimed = await db.paymentAttempt.updateMany({
    where: {
      id: attempt.id,
      status: { in: ['PENDING', 'NEEDS_RECONCILIATION'] },
      OR: [
        { lastReconciledAt: null },
        { lastReconciledAt: { lte: cutoff } },
      ],
    },
    data: {
      reconcileCount: { increment: 1 },
      lastReconciledAt: now,
      nextReconcileAt: new Date(now.getTime() + QUERYDR_MIN_INTERVAL_MS),
    },
  });
  if (claimed.count !== 1) {
    return { skipped: true, reason: 'QUERYDR_ALREADY_CLAIMED' };
  }

  let queryResult = null;
  let queryError = null;
  try {
    queryResult = await queryFn(attempt, { env, now });
  } catch (error) {
    queryError = error;
  }

  const verification = queryResult?.verification;
  const verified = verification
    && verification.signatureValid
    && verification.merchantValid
    && verification.referenceValid
    && verification.amountValid;
  const response = queryResult?.body;

  if (verified && response?.vnp_ResponseCode === '00') {
    const applied = await applyVerifiedVnpayResult(response, 'QUERYDR', { env });
    const current = await db.paymentAttempt.findUnique({ where: { id: attempt.id } });
    if (['PAID', 'FAILED'].includes(current?.status)) {
      return { queried: true, applied, status: current.status };
    }
  } else {
    await db.paymentAuditEvent.create({
      data: {
        paymentAttemptId: attempt.id,
        source: 'QUERYDR',
        eventType: queryError ? 'QUERY_FAILED' : 'QUERY_UNVERIFIED',
        signatureValid: verification?.signatureValid ?? null,
        responseCode: response?.vnp_ResponseCode || null,
        transactionStatus: response?.vnp_TransactionStatus || null,
        gatewayTransactionNo: response?.vnp_TransactionNo || null,
      },
    });
  }

  const refreshed = await db.paymentAttempt.findUnique({ where: { id: attempt.id } });
  if (!refreshed || ['PAID', 'FAILED'].includes(refreshed.status)) {
    return { queried: true, status: refreshed?.status || null };
  }
  await db.paymentAttempt.updateMany({
    where: { id: refreshed.id, status: { in: ['PENDING', 'NEEDS_RECONCILIATION'] } },
    data: {
      status: 'NEEDS_RECONCILIATION',
      nextReconcileAt: nextReconcileAt(refreshed, now),
    },
  });
  await db.order.updateMany({
    where: { id: refreshed.orderId, status: 'PENDING', appliedPaymentAttemptId: null },
    data: { paymentStatus: 'NEEDS_RECONCILIATION' },
  });

  let cancelled = false;
  if (now >= refreshed.reservationExpiresAt) {
    cancelled = await cancelExpiredOrderForAttempt(refreshed.id, now, 'NEEDS_RECONCILIATION');
  }
  return { queried: true, status: 'NEEDS_RECONCILIATION', cancelled, queryError: Boolean(queryError), environment: config.environment };
}

export async function runPaymentReconciliationSweep({
  now = new Date(),
  batchSize = 20,
  env = process.env,
  queryFn = queryVnpayTransaction,
} = {}) {
  const due = await prisma.paymentAttempt.findMany({
    where: {
      OR: [
        { status: { in: ['PENDING', 'NEEDS_RECONCILIATION'] }, nextReconcileAt: { not: null, lte: now } },
        { status: 'FAILED', reservationExpiresAt: { lte: now }, order: { status: 'PENDING' } },
      ],
    },
    orderBy: [{ nextReconcileAt: 'asc' }, { createdAt: 'asc' }],
    take: batchSize,
  });

  let reconciled = 0;
  let cancelled = 0;
  for (const attempt of due) {
    if (attempt.status === 'FAILED') {
      if (await cancelExpiredOrderForAttempt(attempt.id, now, 'FAILED')) cancelled += 1;
      continue;
    }
    const result = await reconcilePaymentAttempt(attempt.id, { now, env, queryFn });
    reconciled += result.skipped ? 0 : 1;
    cancelled += result.cancelled ? 1 : 0;
  }
  return { candidates: due.length, reconciled, cancelled };
}
