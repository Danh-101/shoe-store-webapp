import prisma from '../config/db.js';
import { paymentDeadlineForOrder } from './payment-policy.service.js';
import { releaseOrderReservations } from './payment.service.js';

function safeLog(event, fields = {}) {
  console.info(JSON.stringify({ component: 'payment-reconciliation', event, ...fields }));
}

export async function enforcePaymentOrderDeadline(orderId, { now = new Date(), db = prisma } = {}) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "orders" WHERE "id" = ${orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({
      where: { id: orderId },
      include: { paymentAttempts: { orderBy: { sequence: 'desc' } } },
    });
    if (!order || order.paymentMethod !== 'VNPAY' || order.status !== 'PENDING' || order.appliedPaymentAttemptId) {
      return false;
    }
    if (now < paymentDeadlineForOrder(order)) return false;

    await releaseOrderReservations(tx, order.id, now);
    await tx.paymentAttempt.updateMany({
      where: { orderId: order.id, status: 'PENDING' },
      data: { status: 'NEEDS_RECONCILIATION', nextReconcileAt: null },
    });
    await tx.paymentAttempt.updateMany({
      where: { orderId: order.id, nextReconcileAt: { not: null } },
      data: { nextReconcileAt: null },
    });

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

export async function syncGatewayExpiredAttemptsForOrder(orderId, { now = new Date(), db = prisma } = {}) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "orders" WHERE "id" = ${orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({
      where: { id: orderId },
      select: { id: true, status: true, paymentMethod: true, paymentStatus: true, appliedPaymentAttemptId: true },
    });
    if (!order || order.paymentMethod !== 'VNPAY' || order.status !== 'PENDING' || order.appliedPaymentAttemptId) {
      return 0;
    }
    const expired = await tx.paymentAttempt.findMany({
      where: { orderId, status: 'PENDING', gatewayExpiresAt: { lte: now } },
      select: { id: true },
    });
    if (!expired.length) return 0;

    const updated = await tx.paymentAttempt.updateMany({
      where: { id: { in: expired.map((item) => item.id) }, status: 'PENDING' },
      data: { status: 'NEEDS_RECONCILIATION', nextReconcileAt: null },
    });
    if (updated.count > 0) {
      await tx.order.updateMany({
        where: { id: orderId, status: 'PENDING', appliedPaymentAttemptId: null, paymentStatus: 'PENDING' },
        data: { paymentStatus: 'NEEDS_RECONCILIATION' },
      });
      await tx.paymentAuditEvent.createMany({
        data: expired.map((item) => ({
          paymentAttemptId: item.id,
          source: 'SYSTEM',
          eventType: 'GATEWAY_WINDOW_EXPIRED',
        })),
      });
      safeLog('gateway_window_expired', { orderId, count: updated.count });
    }
    return updated.count;
  });
}

export async function syncOrderPaymentStateOnAccess(orderId, { now = new Date(), db = prisma } = {}) {
  const cancelled = await enforcePaymentOrderDeadline(orderId, { now, db });
  if (cancelled) return { cancelled: true, expiredAttempts: 0 };
  const expiredAttempts = await syncGatewayExpiredAttemptsForOrder(orderId, { now, db });
  return { cancelled: false, expiredAttempts };
}

export async function syncPaymentAttemptStateOnAccess(paymentAttemptId, { now = new Date(), db = prisma } = {}) {
  const attempt = await db.paymentAttempt.findUnique({
    where: { id: paymentAttemptId },
    select: { id: true, orderId: true },
  });
  if (!attempt) return { skipped: true, reason: 'NOT_FOUND', cancelled: false };
  return syncOrderPaymentStateOnAccess(attempt.orderId, { now, db });
}

export async function syncMemberPendingVnpayOrders(memberId, { now = new Date(), db = prisma } = {}) {
  const pendingOrders = await db.order.findMany({
    where: {
      userId: memberId,
      paymentMethod: 'VNPAY',
      status: 'PENDING',
      appliedPaymentAttemptId: null,
    },
    select: { id: true },
  });
  for (const order of pendingOrders) {
    await syncOrderPaymentStateOnAccess(order.id, { now, db });
  }
}

export async function runPaymentReconciliationSweep({ now = new Date(), batchSize = 20, db = prisma } = {}) {
  const dueOrders = await db.order.findMany({
    where: {
      paymentMethod: 'VNPAY',
      status: 'PENDING',
      appliedPaymentAttemptId: null,
      paymentDeadlineAt: { not: null, lte: now },
    },
    select: { id: true },
    orderBy: { paymentDeadlineAt: 'asc' },
    take: batchSize,
  });

  let cancelled = 0;
  for (const order of dueOrders) {
    if (await enforcePaymentOrderDeadline(order.id, { now, db })) cancelled += 1;
  }

  const expiredGatewayAttempts = await db.paymentAttempt.findMany({
    where: {
      status: 'PENDING',
      gatewayExpiresAt: { lte: now },
      order: { paymentMethod: 'VNPAY', status: 'PENDING', appliedPaymentAttemptId: null },
    },
    select: { orderId: true },
    distinct: ['orderId'],
    take: batchSize,
  });

  let expiredAttempts = 0;
  for (const item of expiredGatewayAttempts) {
    expiredAttempts += await syncGatewayExpiredAttemptsForOrder(item.orderId, { now, db });
  }

  const summary = {
    deadlineCandidates: dueOrders.length,
    cancelled,
    expiredAttemptOrders: expiredGatewayAttempts.length,
    expiredAttempts,
  };
  if (summary.deadlineCandidates > 0 || summary.expiredAttempts > 0) {
    safeLog('sweep_complete', summary);
  }
  return summary;
}
