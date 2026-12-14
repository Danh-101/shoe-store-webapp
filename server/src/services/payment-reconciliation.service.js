import prisma from '../config/db.js';
import { getVnpayConfig } from '../config/vnpay.js';
import { paymentDeadlineForOrder } from './payment-policy.service.js';
import { applyVerifiedVnpayResult, releaseOrderReservations } from './payment.service.js';
import { queryVnpayTransaction } from './vnpay-gateway.service.js';

export const QUERYDR_MIN_INTERVAL_MS = 5 * 60_000;

function safeLog(event, fields = {}) {
  console.info(JSON.stringify({ component: 'payment-reconciliation', event, ...fields }));
}

function classifyUnverifiedErrorKind(verification) {
  if (!verification?.signatureValid) return 'SIGNATURE_INVALID';
  if (!verification?.merchantValid || !verification?.referenceValid || !verification?.amountValid) {
    return 'RESPONSE_MISMATCH';
  }
  return 'PROVIDER_ERROR';
}

function nextReconcileAt(attempt, now) {
  if (now.getTime() - attempt.createdAt.getTime() >= 24 * 60 * 60_000) return null;
  return new Date(now.getTime() + QUERYDR_MIN_INTERVAL_MS);
}

export async function enforcePaymentOrderDeadline(orderId, { now = new Date(), db = prisma } = {}) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "orders" WHERE "id" = ${orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({
      where: { id: orderId },
      include: { paymentAttempts: { orderBy: { sequence: 'desc' } } },
    });
    if (!order || order.paymentMethod !== 'VNPAY' || order.status !== 'PENDING' || order.appliedPaymentAttemptId) return false;
    if (now < paymentDeadlineForOrder(order)) return false;

    await releaseOrderReservations(tx, order.id, now);
    const latest = order.paymentAttempts[0];
    const paymentStatus = latest?.status === 'FAILED' ? 'FAILED' : 'NEEDS_RECONCILIATION';
    const changed = await tx.order.updateMany({
      where: { id: order.id, status: 'PENDING', appliedPaymentAttemptId: null },
      data: {
        status: 'CANCELLED',
        cancelledAt: now,
        stockRestoredAt: now,
        paymentStatus,
        paymentCancelReason: 'PAYMENT_DEADLINE_EXPIRED',
      },
    });
    if (changed.count === 1) {
      await tx.orderStatusHistory.create({ data: { orderId: order.id, status: 'CANCELLED', changedAt: now } });
      safeLog('deadline_cancelled', { orderId: order.id });
      return true;
    }
    return false;
  });
}

export async function reconcilePaymentAttempt(paymentAttemptId, {
  now = new Date(), env = process.env, queryFn = queryVnpayTransaction, db = prisma,
} = {}) {
  const config = getVnpayConfig(env);
  const attempt = await db.paymentAttempt.findUnique({ where: { id: paymentAttemptId } });
  if (!attempt || !['PENDING', 'NEEDS_RECONCILIATION'].includes(attempt.status)) {
    return { skipped: true, reason: 'NOT_ACTIVE' };
  }
  if (attempt.nextReconcileAt && now < attempt.nextReconcileAt) {
    return { skipped: true, reason: 'NOT_DUE', nextReconcileAt: attempt.nextReconcileAt };
  }

  const eligibleAt = attempt.lastReconciledAt
    ? new Date(attempt.lastReconciledAt.getTime() + QUERYDR_MIN_INTERVAL_MS)
    : null;
  if (eligibleAt && now < eligibleAt) {
    await db.paymentAttempt.updateMany({
      where: { id: attempt.id, status: { in: ['PENDING', 'NEEDS_RECONCILIATION'] } },
      data: { nextReconcileAt: eligibleAt },
    });
    return { skipped: true, reason: 'QUERYDR_MIN_INTERVAL', nextReconcileAt: eligibleAt };
  }

  const cutoff = new Date(now.getTime() - QUERYDR_MIN_INTERVAL_MS);
  const claimed = await db.paymentAttempt.updateMany({
    where: {
      id: attempt.id,
      status: { in: ['PENDING', 'NEEDS_RECONCILIATION'] },
      nextReconcileAt: { not: null, lte: now },
      OR: [{ lastReconciledAt: null }, { lastReconciledAt: { lte: cutoff } }],
    },
    data: {
      reconcileCount: { increment: 1 },
      lastReconciledAt: now,
      nextReconcileAt: new Date(now.getTime() + QUERYDR_MIN_INTERVAL_MS),
    },
  });
  if (claimed.count !== 1) return { skipped: true, reason: 'QUERYDR_ALREADY_CLAIMED' };
  safeLog('query_claimed', { paymentAttemptId: attempt.id, reconcileCount: attempt.reconcileCount + 1 });

  let queryResult = null;
  let queryError = null;
  try {
    queryResult = await queryFn(attempt, { env, now });
  } catch (error) {
    queryError = error;
    const details = error?.details && typeof error.details === 'object' ? error.details : {};
    safeLog('query_error', {
      paymentAttemptId: attempt.id,
      queryHost: details.queryHost ?? null,
      errorName: error?.name || 'Error',
      errorCode: error?.code || details.networkErrorCode || null,
      errorKind: details.errorKind || (error?.code === 'VNPAY_NOT_CONFIGURED' ? 'CONFIG_ERROR' : 'UNKNOWN'),
      networkErrorCode: details.networkErrorCode || error?.cause?.code || null,
      httpStatus: details.httpStatus ?? null,
      contentType: details.contentType ?? null,
      providerResponseCode: null,
    });
  }

  const verification = queryResult?.verification;
  const verified = verification
    && verification.signatureValid
    && verification.merchantValid
    && verification.referenceValid
    && verification.amountValid;
  const response = queryResult?.body;

  if (verified && response?.vnp_ResponseCode === '00') {
    safeLog('query_verified', {
      paymentAttemptId: attempt.id,
      queryHost: queryResult?.meta?.queryHost ?? null,
      httpStatus: queryResult?.meta?.httpStatus ?? null,
      contentType: queryResult?.meta?.contentType ?? null,
      providerResponseCode: response?.vnp_ResponseCode || null,
      providerTransactionStatus: response?.vnp_TransactionStatus || null,
    });
    const applied = await applyVerifiedVnpayResult(response, 'QUERYDR', { env });
    const current = await db.paymentAttempt.findUnique({ where: { id: attempt.id } });
    if (['PAID', 'FAILED'].includes(current?.status)) {
      if (current.status === 'FAILED') await enforcePaymentOrderDeadline(current.orderId, { now, db });
      return { queried: true, applied, status: current.status };
    }
  } else {
    if (!queryError) {
      safeLog('query_unverified', {
        paymentAttemptId: attempt.id,
        queryHost: queryResult?.meta?.queryHost ?? null,
        httpStatus: queryResult?.meta?.httpStatus ?? null,
        contentType: queryResult?.meta?.contentType ?? null,
        providerResponseCode: response?.vnp_ResponseCode || null,
        providerTransactionStatus: response?.vnp_TransactionStatus || null,
        errorKind: classifyUnverifiedErrorKind(verification),
        signatureValid: verification?.signatureValid ?? null,
        merchantValid: verification?.merchantValid ?? null,
        referenceValid: verification?.referenceValid ?? null,
        amountValid: verification?.amountValid ?? null,
      });
    }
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
  if (!refreshed || ['PAID', 'FAILED'].includes(refreshed.status)) return { queried: true, status: refreshed?.status || null };
  await db.paymentAttempt.updateMany({
    where: { id: refreshed.id, status: { in: ['PENDING', 'NEEDS_RECONCILIATION'] } },
    data: { status: 'NEEDS_RECONCILIATION', nextReconcileAt: nextReconcileAt(refreshed, now) },
  });
  await db.order.updateMany({
    where: { id: refreshed.orderId, status: 'PENDING', appliedPaymentAttemptId: null },
    data: { paymentStatus: 'NEEDS_RECONCILIATION' },
  });
  const cancelled = await enforcePaymentOrderDeadline(refreshed.orderId, { now, db });
  return { queried: true, status: 'NEEDS_RECONCILIATION', cancelled, queryError: Boolean(queryError), environment: config.environment };
}

export async function reconcilePaymentStatusOnAccess(paymentAttemptId, options = {}) {
  const now = options.now || new Date();
  const db = options.db || prisma;
  const attempt = await db.paymentAttempt.findUnique({ where: { id: paymentAttemptId } });
  if (!attempt) return { skipped: true, reason: 'NOT_FOUND' };
  let result = { skipped: true, reason: 'NOT_DUE' };
  if (['PENDING', 'NEEDS_RECONCILIATION'].includes(attempt.status)
      && attempt.nextReconcileAt && attempt.nextReconcileAt <= now) {
    result = await reconcilePaymentAttempt(paymentAttemptId, { ...options, now, db });
  }
  const cancelled = await enforcePaymentOrderDeadline(attempt.orderId, { now, db });
  return { ...result, cancelled: result.cancelled || cancelled };
}

export async function runPaymentReconciliationSweep({
  now = new Date(), batchSize = 20, env = process.env, queryFn = queryVnpayTransaction,
} = {}) {
  const dueAttempts = await prisma.paymentAttempt.findMany({
    where: { status: { in: ['PENDING', 'NEEDS_RECONCILIATION'] }, nextReconcileAt: { not: null, lte: now } },
    orderBy: [{ nextReconcileAt: 'asc' }, { createdAt: 'asc' }],
    take: batchSize,
  });
  const dueOrders = await prisma.order.findMany({
    where: {
      paymentMethod: 'VNPAY', status: 'PENDING', appliedPaymentAttemptId: null,
      paymentDeadlineAt: { not: null, lte: now },
    },
    select: { id: true },
    orderBy: { paymentDeadlineAt: 'asc' },
    take: batchSize,
  });

  let reconciled = 0;
  let cancelled = 0;
  for (const attempt of dueAttempts) {
    const result = await reconcilePaymentAttempt(attempt.id, { now, env, queryFn });
    reconciled += result.skipped ? 0 : 1;
    cancelled += result.cancelled ? 1 : 0;
  }
  for (const order of dueOrders) {
    if (await enforcePaymentOrderDeadline(order.id, { now })) cancelled += 1;
  }
  const summary = { candidates: dueAttempts.length, deadlineCandidates: dueOrders.length, reconciled, cancelled };
  if (summary.candidates > 0 || summary.deadlineCandidates > 0) safeLog('sweep_complete', summary);
  return summary;
}
