import { randomUUID } from 'node:crypto';
import prisma from '../config/db.js';
import { getVnpayConfig } from '../config/vnpay.js';
import { getShippingFee } from '../config/shipping.js';
import { renderOrderCreatedEmail, renderPaymentConfirmedEmail } from '../email/templates.js';
import { AppError } from '../utils/errors.js';
import { generateOrderCode } from '../utils/orderCode.js';
import {
  assertCheckoutOwnership,
  loadOwnedCheckoutIntent,
  persistLatestCheckoutQuote,
  quoteSnapshot,
  sameCheckoutQuote,
} from './checkout-intent.service.js';
import { enqueueEmail } from './email-outbox.service.js';
import { computeCheckoutQuote, normalizeItems, resolveCatalogItems } from './order.service.js';
import { consumeRateLimit } from './security-throttle.service.js';
import { buildVnpayPaymentUrl, verifyVnpayCallback } from './vnpay-gateway.service.js';
import {
  gatewayExpiryForAttempt,
  initialPaymentDeadline,
  parseVnpayBankCode,
  paymentActionsForOrder,
  paymentDeadlineForOrder,
} from './payment-policy.service.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class OnlineStockSignal extends Error {
  constructor(issues, expectedVersion, current) {
    super('Stock changed during VNPAY attempt creation');
    this.issues = issues;
    this.expectedVersion = expectedVersion;
    this.current = current;
  }
}

function validateUuid(value, field = 'paymentAttemptId') {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new AppError(`${field} không hợp lệ.`, 400, 'VALIDATION_ERROR');
  }
  return value;
}

function createTxnRef(now = new Date()) {
  return `SL${now.getTime()}${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}

function freshQuoteFromResolved(resolved) {
  const subtotal = resolved.reduce((sum, item) => sum + item.lineTotal, 0);
  const shippingFee = getShippingFee();
  return {
    items: resolved.map((item) => ({
      productSlug: item.productSlug,
      productName: item.productName,
      colorwaySlug: item.colorwaySlug,
      colorwayName: item.colorwayName,
      size: item.size,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      lineTotal: item.lineTotal,
      thumbnail: item.colorwayImage,
    })),
    subtotal,
    shippingFee,
    total: subtotal + shippingFee,
    // Kept for B2 quote compatibility. The selected method is stored on Order.
    paymentMethod: 'COD',
  };
}

function publicAttempt(attempt, { paymentUrl = null, idempotentReplay = false } = {}) {
  const latestAttempt = attempt.order.paymentAttempts?.[0] || attempt;
  const actions = paymentActionsForOrder(attempt.order, latestAttempt);
  return {
    paymentAttemptId: attempt.id,
    orderCode: attempt.order.orderCode,
    orderStatus: attempt.order.status,
    paymentStatus: attempt.order.paymentStatus,
    attemptStatus: attempt.status,
    bankCode: attempt.bankCode,
    amount: Math.round(Number(attempt.amount)),
    gatewayExpiresAt: attempt.gatewayExpiresAt,
    reservationExpiresAt: attempt.reservationExpiresAt,
    paymentDeadlineAt: actions.paymentDeadlineAt,
    paymentCancelReason: attempt.order.paymentCancelReason || null,
    paymentActions: actions,
    paymentUrl,
    idempotentReplay,
  };
}

function paymentUrlForAttempt(attempt, ipAddress, env) {
  if (attempt.status !== 'PENDING') return null;
  return buildVnpayPaymentUrl({
    txnRef: attempt.txnRef,
    amountVnd: Math.round(Number(attempt.amount)),
    ipAddress,
    orderInfo: `Thanh toan don hang ${attempt.order.orderCode}`,
    createdAt: attempt.providerCreatedAt,
    expiresAt: attempt.gatewayExpiresAt,
    bankCode: attempt.bankCode,
  }, env).paymentUrl;
}

async function applyCreateRateLimits(intent, actor, ipAddress) {
  const actorKey = intent.userId === null ? `guest:${intent.id}` : `member:${actor.memberId}`;
  await consumeRateLimit({ scope: 'VNPAY_CREATE_ACTOR', identifier: actorKey, limit: 10, windowMs: 10 * 60_000 });
  await consumeRateLimit({ scope: 'VNPAY_CREATE_IP', identifier: ipAddress || 'unknown', limit: 30, windowMs: 10 * 60_000 });
}

async function preflightCheckoutIntent(intent, acceptedQuoteVersion) {
  if (!intent.verifiedAt || intent.status !== 'EMAIL_VERIFIED') {
    throw new AppError('Email chưa được xác thực cho checkout này.', 409, 'EMAIL_NOT_VERIFIED');
  }
  try {
    const fresh = await computeCheckoutQuote(intent.itemsSnapshot);
    if (!sameCheckoutQuote(intent.quoteSnapshot, fresh)) {
      const latest = await persistLatestCheckoutQuote(intent.id, intent.quoteVersion, fresh);
      throw new AppError('Thông tin đơn hàng đã thay đổi.', 409, 'CHECKOUT_CHANGED', undefined, {
        quote: latest.quoteSnapshot,
        quoteVersion: latest.quoteVersion,
      });
    }
  } catch (error) {
    if (error?.code !== 'CHECKOUT_UNAVAILABLE') throw error;
    const latest = await persistLatestCheckoutQuote(
      intent.id,
      intent.quoteVersion,
      intent.quoteSnapshot,
      error.issues || []
    );
    throw new AppError('Một hoặc nhiều sản phẩm hiện không thể đặt.', 409, 'CHECKOUT_UNAVAILABLE', error.issues, {
      quote: latest.quoteSnapshot,
      quoteVersion: latest.quoteVersion,
    });
  }
  if (!Number.isInteger(acceptedQuoteVersion) || acceptedQuoteVersion !== intent.quoteVersion) {
    throw new AppError('Vui lòng xác nhận báo giá mới nhất.', 409, 'CHECKOUT_CHANGED', undefined, {
      quote: intent.quoteSnapshot,
      quoteVersion: intent.quoteVersion,
    });
  }
}

const ATTEMPT_INCLUDE = {
  order: {
    include: {
      checkoutIntent: true,
      orderItems: true,
      stockReservations: true,
      paymentAttempts: { orderBy: { sequence: 'desc' }, take: 1 },
    },
  },
  stockReservations: true,
};

export async function createVnpayPayment(input, actor, { ipAddress, env = process.env } = {}) {
  const config = getVnpayConfig(env);
  const bankCode = parseVnpayBankCode(input?.bankCode);
  let intent = await loadOwnedCheckoutIntent(input?.checkoutIntentId, actor);
  await applyCreateRateLimits(intent, actor, ipAddress);

  if (intent.status === 'COMPLETED') {
    if (intent.order?.paymentMethod !== 'VNPAY') {
      throw new AppError('Checkout Intent đã được sử dụng cho COD.', 409, 'CHECKOUT_INTENT_ALREADY_USED');
    }
    const existing = await prisma.paymentAttempt.findFirst({
      where: { orderId: intent.order.id },
      orderBy: { sequence: 'desc' },
      include: ATTEMPT_INCLUDE,
    });
    if (!existing) throw new AppError('Không tìm thấy giao dịch thanh toán.', 500, 'PAYMENT_STATE_INVALID');
    return publicAttempt(existing, {
      paymentUrl: paymentUrlForAttempt(existing, ipAddress, env),
      idempotentReplay: true,
    });
  }

  await preflightCheckoutIntent(intent, input?.acceptedQuoteVersion);

  for (let codeAttempt = 0; codeAttempt < 5; codeAttempt += 1) {
    const now = new Date();
    const paymentDeadlineAt = initialPaymentDeadline(now);
    const gatewayExpiresAt = gatewayExpiryForAttempt(now, paymentDeadlineAt, config.expireSeconds);
    const reservationExpiresAt = paymentDeadlineAt;
    const orderCode = generateOrderCode(now);
    const txnRef = createTxnRef(now);
    try {
      const result = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "checkout_intents" WHERE "id" = ${intent.id}::uuid FOR UPDATE`;
        const locked = await tx.checkoutIntent.findUnique({
          where: { id: intent.id },
          include: { order: true },
        });
        if (!locked) throw new AppError('Không tìm thấy Checkout Intent.', 404, 'CHECKOUT_INTENT_NOT_FOUND');
        assertCheckoutOwnership(locked, actor);
        if (locked.status === 'COMPLETED' && locked.order) {
          return { replayOrderId: locked.order.id };
        }
        if (locked.expiresAt <= now) throw new AppError('Checkout Intent đã hết hạn.', 410, 'CHECKOUT_INTENT_EXPIRED');
        if (locked.status !== 'EMAIL_VERIFIED' || !locked.verifiedAt) {
          throw new AppError('Email chưa được xác thực cho checkout này.', 409, 'EMAIL_NOT_VERIFIED');
        }
        if (locked.quoteVersion !== input.acceptedQuoteVersion) {
          return { requote: locked.quoteSnapshot, expectedVersion: locked.quoteVersion };
        }

        const { resolved, issues } = await resolveCatalogItems(normalizeItems(locked.itemsSnapshot), tx);
        if (issues.length) return { unavailable: issues, expectedVersion: locked.quoteVersion, current: locked.quoteSnapshot };
        const fresh = freshQuoteFromResolved(resolved);
        if (!sameCheckoutQuote(locked.quoteSnapshot, fresh)) {
          return { requote: quoteSnapshot(fresh), fresh, expectedVersion: locked.quoteVersion };
        }

        for (const item of resolved) {
          const changed = await tx.variant.updateMany({
            where: { id: item.variantId, stock: { gte: item.quantity } },
            data: { stock: { decrement: item.quantity } },
          });
          if (changed.count !== 1) {
            throw new OnlineStockSignal([{
              productSlug: item.productSlug,
              colorwaySlug: item.colorwaySlug,
              size: item.size,
              requestedQuantity: item.quantity,
              reason: 'INSUFFICIENT_STOCK',
            }], locked.quoteVersion, locked.quoteSnapshot);
          }
        }

        const order = await tx.order.create({
          data: {
            orderCode,
            userId: locked.userId,
            checkoutIntentId: locked.id,
            checkoutEmail: locked.email,
            status: 'PENDING',
            paymentMethod: 'VNPAY',
            paymentStatus: 'PENDING',
            paymentDeadlineAt,
            createdAt: now,
            receiverName: locked.receiverName,
            receiverPhone: locked.receiverPhone,
            receiverAddress: locked.receiverAddress,
            note: locked.note,
            subtotal: fresh.subtotal,
            shippingFee: fresh.shippingFee,
            total: fresh.total,
            orderItems: { create: resolved.map((item) => ({
              variantId: item.variantId,
              productName: item.productName,
              colorwayName: item.colorwayName,
              size: item.size,
              unitPrice: item.unitPrice,
              quantity: item.quantity,
              colorwayImage: item.colorwayImage,
            })) },
            statusHistories: { create: { status: 'PENDING' } },
          },
          include: { orderItems: true },
        });
        const paymentAttempt = await tx.paymentAttempt.create({
          data: {
            orderId: order.id,
            environment: config.environment,
            txnRef,
            sequence: 1,
            amount: fresh.total,
            bankCode,
            providerCreatedAt: now,
            gatewayExpiresAt,
            reservationExpiresAt,
            nextReconcileAt: null,
            stockReservations: {
              create: resolved.map((item) => ({
                orderId: order.id,
                variantId: item.variantId,
                quantity: item.quantity,
                expiresAt: reservationExpiresAt,
              })),
            },
          },
        });
        await tx.paymentAuditEvent.create({
          data: { paymentAttemptId: paymentAttempt.id, source: 'CREATE', eventType: 'ATTEMPT_CREATED' },
        });
        await tx.checkoutIntent.update({
          where: { id: locked.id },
          data: { status: 'COMPLETED', completedAt: now },
        });
        return { paymentAttemptId: paymentAttempt.id };
      });

      if (result.replayOrderId) {
        const replay = await prisma.paymentAttempt.findFirst({
          where: { orderId: result.replayOrderId }, orderBy: { sequence: 'desc' }, include: ATTEMPT_INCLUDE,
        });
        return publicAttempt(replay, {
          paymentUrl: paymentUrlForAttempt(replay, ipAddress, env), idempotentReplay: true,
        });
      }
      if (result.requote) {
        const latest = result.fresh
          ? await persistLatestCheckoutQuote(intent.id, result.expectedVersion, result.fresh)
          : await prisma.checkoutIntent.findUnique({ where: { id: intent.id } });
        throw new AppError('Thông tin đơn hàng đã thay đổi.', 409, 'CHECKOUT_CHANGED', undefined, {
          quote: latest.quoteSnapshot, quoteVersion: latest.quoteVersion,
        });
      }
      if (result.unavailable) {
        const latest = await persistLatestCheckoutQuote(intent.id, result.expectedVersion, result.current, result.unavailable);
        throw new AppError('Một hoặc nhiều sản phẩm hiện không thể đặt.', 409, 'CHECKOUT_UNAVAILABLE', result.unavailable, {
          quote: latest.quoteSnapshot, quoteVersion: latest.quoteVersion,
        });
      }
      const created = await prisma.paymentAttempt.findUnique({ where: { id: result.paymentAttemptId }, include: ATTEMPT_INCLUDE });
      return publicAttempt(created, { paymentUrl: paymentUrlForAttempt(created, ipAddress, env) });
    } catch (error) {
      if (error instanceof OnlineStockSignal) {
        intent = await persistLatestCheckoutQuote(intent.id, error.expectedVersion, error.current, error.issues);
        throw new AppError('Một hoặc nhiều sản phẩm hiện không thể đặt.', 409, 'CHECKOUT_UNAVAILABLE', error.issues, {
          quote: intent.quoteSnapshot, quoteVersion: intent.quoteVersion,
        });
      }
      const collision = error?.code === 'P2002' && (
        error.message?.includes('order_code') || error.message?.includes('txn_ref')
      );
      if (collision && codeAttempt < 4) continue;
      throw error;
    }
  }
  throw new AppError('Không thể tạo mã giao dịch duy nhất.', 500, 'PAYMENT_REFERENCE_GENERATION_FAILED');
}

export async function retryVnpayPayment(paymentAttemptId, input, actor, { ipAddress, env = process.env } = {}) {
  validateUuid(paymentAttemptId);
  const config = getVnpayConfig(env);
  const bankCode = parseVnpayBankCode(input?.bankCode);
  const source = await prisma.paymentAttempt.findUnique({ where: { id: paymentAttemptId }, include: ATTEMPT_INCLUDE });
  if (!source) throw new AppError('Không tìm thấy giao dịch thanh toán.', 404, 'PAYMENT_NOT_FOUND');
  assertCheckoutOwnership(source.order.checkoutIntent, actor);
  await applyCreateRateLimits(source.order.checkoutIntent, actor, ipAddress);

  if (source.status !== 'FAILED') {
    throw new AppError('Giao dịch hiện tại chưa thể thử lại.', 409, 'PAYMENT_RETRY_NOT_ALLOWED');
  }
  const now = new Date();
  const paymentDeadlineAt = paymentDeadlineForOrder(source.order);
  if (source.order.status === 'CANCELLED' || now >= paymentDeadlineAt) {
    throw new AppError('Đơn hàng đã hết thời hạn thử lại.', 409, 'PAYMENT_RETRY_EXPIRED');
  }

  const gatewayExpiresAt = gatewayExpiryForAttempt(now, paymentDeadlineAt, config.expireSeconds);
  const txnRef = createTxnRef(now);
  const newId = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "orders" WHERE "id" = ${source.orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({
      where: { id: source.orderId },
      include: {
        orderItems: true,
        stockReservations: true,
        paymentAttempts: { orderBy: { sequence: 'desc' } },
      },
    });
    if (!order || order.status === 'CANCELLED' || order.paymentMethod !== 'VNPAY') {
      throw new AppError('Đơn hàng không thể được hồi sinh.', 409, 'PAYMENT_RETRY_NOT_ALLOWED');
    }
    if (order.paymentAttempts.some((attempt) => ['PENDING', 'NEEDS_RECONCILIATION'].includes(attempt.status))) {
      throw new AppError('Đơn hàng đang có giao dịch chờ xử lý.', 409, 'PAYMENT_PENDING');
    }
    const latest = order.paymentAttempts[0];
    if (!latest || latest.id !== source.id || latest.status !== 'FAILED' || now >= paymentDeadlineForOrder(order)) {
      throw new AppError('Giao dịch không còn hợp lệ để thử lại.', 409, 'PAYMENT_RETRY_NOT_ALLOWED');
    }
    if (!order.stockReservations.length || order.stockReservations.some((reservation) => reservation.state !== 'HELD')) {
      throw new AppError('Tồn kho của đơn không còn được giữ.', 409, 'PAYMENT_RESERVATION_UNAVAILABLE');
    }

    const attempt = await tx.paymentAttempt.create({
      data: {
        orderId: order.id,
        environment: config.environment,
        txnRef,
        sequence: latest.sequence + 1,
        amount: order.total,
        bankCode,
        providerCreatedAt: now,
        gatewayExpiresAt,
        reservationExpiresAt: paymentDeadlineForOrder(order),
        nextReconcileAt: null,
      },
    });
    await tx.order.update({ where: { id: order.id }, data: { paymentStatus: 'PENDING', paymentCancelReason: null } });
    await tx.paymentAuditEvent.create({
      data: { paymentAttemptId: attempt.id, source: 'RETRY', eventType: 'ATTEMPT_CREATED' },
    });
    return attempt.id;
  });

  const created = await prisma.paymentAttempt.findUnique({ where: { id: newId }, include: ATTEMPT_INCLUDE });
  return publicAttempt(created, { paymentUrl: paymentUrlForAttempt(created, ipAddress, env) });
}

export async function resumeVnpayPayment(paymentAttemptId, actor, { ipAddress, env = process.env } = {}) {
  validateUuid(paymentAttemptId);
  getVnpayConfig(env);
  const source = await prisma.paymentAttempt.findUnique({ where: { id: paymentAttemptId }, include: ATTEMPT_INCLUDE });
  if (!source) throw new AppError('Không tìm thấy giao dịch thanh toán.', 404, 'PAYMENT_NOT_FOUND');
  assertCheckoutOwnership(source.order.checkoutIntent, actor);

  const now = new Date();
  const outcome = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "orders" WHERE "id" = ${source.orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({
      where: { id: source.orderId },
      include: {
        stockReservations: true,
        paymentAttempts: { orderBy: { sequence: 'desc' } },
      },
    });
    if (!order || order.status !== 'PENDING' || order.paymentMethod !== 'VNPAY' || order.appliedPaymentAttemptId) {
      throw new AppError('Đơn hàng không còn hợp lệ để tiếp tục thanh toán.', 409, 'PAYMENT_RESUME_NOT_ALLOWED');
    }
    if (now >= paymentDeadlineForOrder(order)) {
      throw new AppError('Đơn hàng đã hết thời hạn thanh toán.', 409, 'PAYMENT_DEADLINE_EXPIRED');
    }
    const latest = order.paymentAttempts[0];
    if (!latest || latest.id !== paymentAttemptId || latest.status !== 'PENDING') {
      throw new AppError('Phiên thanh toán hiện tại không thể tiếp tục.', 409, 'PAYMENT_RESUME_NOT_ALLOWED');
    }
    if (now >= new Date(latest.gatewayExpiresAt)) {
      await tx.paymentAttempt.updateMany({
        where: { id: latest.id, status: 'PENDING' },
        data: { status: 'NEEDS_RECONCILIATION', nextReconcileAt: null },
      });
      await tx.order.updateMany({
        where: { id: order.id, status: 'PENDING', appliedPaymentAttemptId: null, paymentStatus: 'PENDING' },
        data: { paymentStatus: 'NEEDS_RECONCILIATION' },
      });
      return { sessionExpired: true };
    }
    if (!order.stockReservations.length || order.stockReservations.some((reservation) => reservation.state !== 'HELD')) {
      throw new AppError('Tồn kho của đơn không còn được giữ.', 409, 'PAYMENT_RESERVATION_UNAVAILABLE');
    }
    return { attemptId: latest.id };
  });

  if (outcome.sessionExpired) {
    throw new AppError('Phiên thanh toán VNPAY đã hết hạn và đang chờ xác nhận.', 409, 'PAYMENT_SESSION_EXPIRED');
  }

  const current = await prisma.paymentAttempt.findUnique({ where: { id: outcome.attemptId }, include: ATTEMPT_INCLUDE });
  return publicAttempt(current, {
    paymentUrl: paymentUrlForAttempt(current, ipAddress, env),
    idempotentReplay: true,
  });
}

export async function releaseOrderReservations(tx, orderId, now = new Date()) {
  const held = await tx.stockReservation.findMany({ where: { orderId, state: 'HELD' } });
  for (const reservation of held) {
    const changed = await tx.stockReservation.updateMany({
      where: { id: reservation.id, state: 'HELD' },
      data: { state: 'RELEASED', releasedAt: now },
    });
    if (changed.count === 1) {
      await tx.variant.update({
        where: { id: reservation.variantId },
        data: { stock: { increment: reservation.quantity } },
      });
    }
  }
  return held.length;
}

async function sellOrderReservations(tx, orderId, now = new Date()) {
  return tx.stockReservation.updateMany({
    where: { orderId, state: 'HELD' },
    data: { state: 'SOLD', soldAt: now },
  });
}

function assertPaymentActionAllowed(order, sourceAttempt, now) {
  const latest = order.paymentAttempts[0];
  if (!latest || latest.id !== sourceAttempt.id || latest.status !== 'FAILED') {
    throw new AppError('Giao dịch mới nhất chưa thể được xử lý lại.', 409, 'PAYMENT_RETRY_NOT_ALLOWED');
  }
  if (order.paymentAttempts.some((attempt) => ['PENDING', 'NEEDS_RECONCILIATION'].includes(attempt.status))) {
    throw new AppError('Kết quả giao dịch trước chưa được xác định.', 409, 'PAYMENT_RESULT_UNCERTAIN');
  }
  if (order.status !== 'PENDING' || order.paymentMethod !== 'VNPAY' || order.appliedPaymentAttemptId) {
    throw new AppError('Đơn hàng không thể thay đổi phương thức thanh toán.', 409, 'PAYMENT_ACTION_NOT_ALLOWED');
  }
  if (now >= paymentDeadlineForOrder(order)) {
    throw new AppError('Đơn hàng đã hết thời hạn thanh toán.', 409, 'PAYMENT_DEADLINE_EXPIRED');
  }
  if (!order.stockReservations.length || order.stockReservations.some((reservation) => reservation.state !== 'HELD')) {
    throw new AppError('Tồn kho của đơn không còn được giữ.', 409, 'PAYMENT_RESERVATION_UNAVAILABLE');
  }
}

export async function switchVnpayOrderToCod(paymentAttemptId, actor, { env = process.env } = {}) {
  validateUuid(paymentAttemptId);
  const source = await prisma.paymentAttempt.findUnique({ where: { id: paymentAttemptId }, include: ATTEMPT_INCLUDE });
  if (!source) throw new AppError('Không tìm thấy giao dịch thanh toán.', 404, 'PAYMENT_NOT_FOUND');
  assertCheckoutOwnership(source.order.checkoutIntent, actor);
  const now = new Date();
  const orderId = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "payment_attempts" WHERE "id" = ${source.id}::uuid FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "orders" WHERE "id" = ${source.orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({
      where: { id: source.orderId },
      include: {
        orderItems: true,
        stockReservations: true,
        paymentAttempts: { orderBy: { sequence: 'desc' } },
      },
    });
    if (!order) throw new AppError('Không tìm thấy đơn hàng.', 404, 'ORDER_NOT_FOUND');
    assertPaymentActionAllowed(order, source, now);
    await sellOrderReservations(tx, order.id, now);
    const updated = await tx.order.update({
      where: { id: order.id },
      data: {
        paymentMethod: 'COD',
        paymentStatus: 'NOT_REQUIRED',
        paymentDeadlineAt: null,
        paymentCancelReason: null,
      },
      include: { orderItems: true },
    });
    await tx.paymentAuditEvent.create({
      data: { paymentAttemptId: source.id, source: 'CUSTOMER', eventType: 'SWITCHED_TO_COD' },
    });
    const rendered = renderOrderCreatedEmail({
      order: {
        orderCode: updated.orderCode,
        subtotal: Number(updated.subtotal),
        shippingFee: Number(updated.shippingFee),
        total: Number(updated.total),
        receiverName: updated.receiverName,
        receiverPhone: updated.receiverPhone,
        receiverAddress: updated.receiverAddress,
        items: updated.orderItems.map((item) => ({
          productName: item.productName,
          colorwayName: item.colorwayName,
          size: item.size,
          quantity: item.quantity,
          lineTotal: Number(item.unitPrice) * item.quantity,
        })),
      },
      trackingUrl: `${getVnpayConfig(env).appBaseUrl}/order-lookup?orderCode=${encodeURIComponent(updated.orderCode)}`,
    });
    await enqueueEmail(tx, {
      eventKey: `order.created:${updated.id}`,
      recipient: updated.checkoutEmail,
      ...rendered,
    });
    return updated.id;
  });
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { paymentAttempts: { orderBy: { sequence: 'desc' }, take: 1 } },
  });
  return {
    orderCode: order.orderCode,
    orderStatus: order.status,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    paymentActions: paymentActionsForOrder(order, order.paymentAttempts[0]),
  };
}

const DEFINITIVE_FAILED_RESPONSE_CODES = new Set([
  '09', '10', '11', '12', '13', '24', '51', '65', '75', '79',
]);

function isPaidResult(params) {
  return params.vnp_ResponseCode === '00' && params.vnp_TransactionStatus === '00';
}

function isDefinitiveFailedResult(params) {
  return params.vnp_TransactionStatus === '02'
    && DEFINITIVE_FAILED_RESPONSE_CODES.has(params.vnp_ResponseCode);
}

function isUncertainResult(params) {
  return !isPaidResult(params) && !isDefinitiveFailedResult(params);
}

export async function applyVerifiedVnpayResult(params, source, { env = process.env } = {}) {
  const config = getVnpayConfig(env);
  const attempt = await prisma.paymentAttempt.findUnique({ where: { txnRef: params.vnp_TxnRef } });
  if (!attempt) return { rspCode: '01', message: 'Order not found' };
  if (attempt.environment !== config.environment || params.vnp_TmnCode !== config.tmnCode) {
    return { rspCode: '97', message: 'Invalid signature' };
  }
  if (String(params.vnp_Amount || '') !== String(Math.round(Number(attempt.amount)) * 100)) {
    return { rspCode: '04', message: 'Invalid amount' };
  }

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "payment_attempts" WHERE "id" = ${attempt.id}::uuid FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "orders" WHERE "id" = ${attempt.orderId} FOR UPDATE`;
    const locked = await tx.paymentAttempt.findUnique({
      where: { id: attempt.id },
      include: { order: { include: { orderItems: true, stockReservations: true } } },
    });
    const now = new Date();
    await tx.paymentAuditEvent.create({
      data: {
        paymentAttemptId: locked.id,
        source,
        eventType: 'VERIFIED_RESULT',
        signatureValid: true,
        responseCode: params.vnp_ResponseCode || null,
        transactionStatus: params.vnp_TransactionStatus || null,
        gatewayTransactionNo: params.vnp_TransactionNo || null,
      },
    });

    if (locked.status === 'PAID') return { rspCode: '02', message: 'Order already confirmed' };
    if (isPaidResult(params)) {
      const baseAttemptData = {
        status: 'PAID',
        verifiedSource: source,
        gatewayTransactionNo: params.vnp_TransactionNo || null,
        providerResponseCode: params.vnp_ResponseCode,
        providerTransactionStatus: params.vnp_TransactionStatus,
        paidAt: now,
        finalizedAt: now,
        nextReconcileAt: null,
      };
      if (
        locked.order.paymentMethod === 'COD'
        || (locked.order.appliedPaymentAttemptId && locked.order.appliedPaymentAttemptId !== locked.id)
      ) {
        await tx.paymentAttempt.update({ where: { id: locked.id }, data: baseAttemptData });
        await tx.paymentException.upsert({
          where: { paymentAttemptId_reason: { paymentAttemptId: locked.id, reason: 'DUPLICATE_PAYMENT' } },
          update: {},
          create: { orderId: locked.orderId, paymentAttemptId: locked.id, reason: 'DUPLICATE_PAYMENT', amount: locked.amount },
        });
        return { rspCode: '00', message: 'Confirm Success' };
      }

      const allHeld = locked.order.stockReservations.length > 0
        && locked.order.stockReservations.every((reservation) => reservation.state === 'HELD');
      const deadlineAt = paymentDeadlineForOrder(locked.order);
      if (locked.order.status === 'CANCELLED' || now >= deadlineAt || !allHeld) {
        await releaseOrderReservations(tx, locked.orderId, now);
        await tx.paymentAttempt.update({ where: { id: locked.id }, data: baseAttemptData });
        await tx.paymentException.upsert({
          where: { paymentAttemptId_reason: { paymentAttemptId: locked.id, reason: 'LATE_PAYMENT' } },
          update: {},
          create: { orderId: locked.orderId, paymentAttemptId: locked.id, reason: 'LATE_PAYMENT', amount: locked.amount },
        });
        const cancelled = await tx.order.updateMany({
          where: { id: locked.orderId, status: 'PENDING', appliedPaymentAttemptId: null },
          data: {
            status: 'CANCELLED',
            cancelledAt: now,
            stockRestoredAt: now,
            paymentStatus: 'REFUND_REQUIRED',
            paymentCancelReason: 'LATE_PAYMENT',
          },
        });
        if (cancelled.count === 1) {
          await tx.orderStatusHistory.create({ data: { orderId: locked.orderId, status: 'CANCELLED', changedAt: now } });
        } else {
          await tx.order.update({ where: { id: locked.orderId }, data: { paymentStatus: 'REFUND_REQUIRED' } });
        }
        return { rspCode: '00', message: 'Confirm Success' };
      }

      await sellOrderReservations(tx, locked.orderId, now);
      await tx.paymentAttempt.update({
        where: { id: locked.id }, data: { ...baseAttemptData, appliedToOrderAt: now },
      });
      const order = await tx.order.update({
        where: { id: locked.orderId },
        data: {
          paymentStatus: 'PAID', paidAt: now, appliedPaymentAttemptId: locked.id, paymentCancelReason: null,
        },
        include: { orderItems: true },
      });
      const appBaseUrl = config.appBaseUrl;
      const rendered = renderPaymentConfirmedEmail({
        order: {
          orderCode: order.orderCode,
          subtotal: Number(order.subtotal),
          shippingFee: Number(order.shippingFee),
          total: Number(order.total),
          receiverName: order.receiverName,
          receiverPhone: order.receiverPhone,
          receiverAddress: order.receiverAddress,
          items: order.orderItems.map((item) => ({
            productName: item.productName,
            colorwayName: item.colorwayName,
            size: item.size,
            quantity: item.quantity,
            lineTotal: Number(item.unitPrice) * item.quantity,
          })),
        },
        trackingUrl: `${appBaseUrl}/order-lookup?orderCode=${encodeURIComponent(order.orderCode)}`,
      });
      await enqueueEmail(tx, {
        eventKey: `payment.confirmed:${locked.id}`,
        recipient: order.checkoutEmail,
        ...rendered,
      });
      return { rspCode: '00', message: 'Confirm Success' };
    }

    if (locked.status === 'FAILED') return { rspCode: '02', message: 'Order already confirmed' };
    if (isUncertainResult(params)) {
      await tx.paymentAttempt.update({
        where: { id: locked.id },
        data: {
          status: 'NEEDS_RECONCILIATION',
          verifiedSource: source,
          providerResponseCode: params.vnp_ResponseCode || null,
          providerTransactionStatus: params.vnp_TransactionStatus || null,
          nextReconcileAt: null,
        },
      });
      const newerActive = await tx.paymentAttempt.count({
        where: { orderId: locked.orderId, sequence: { gt: locked.sequence }, status: { in: ['PENDING', 'NEEDS_RECONCILIATION'] } },
      });
      if (newerActive === 0 && locked.order.status !== 'CANCELLED') {
        await tx.order.update({ where: { id: locked.orderId }, data: { paymentStatus: 'NEEDS_RECONCILIATION' } });
      }
      return { rspCode: '00', message: 'Confirm Success' };
    }

    await tx.paymentAttempt.update({
      where: { id: locked.id },
      data: {
        status: 'FAILED', verifiedSource: source,
        gatewayTransactionNo: params.vnp_TransactionNo || null,
        providerResponseCode: params.vnp_ResponseCode || null,
        providerTransactionStatus: params.vnp_TransactionStatus || null,
        finalizedAt: now, nextReconcileAt: null,
      },
    });
    const newerActive = await tx.paymentAttempt.count({
      where: { orderId: locked.orderId, sequence: { gt: locked.sequence }, status: { in: ['PENDING', 'NEEDS_RECONCILIATION'] } },
    });
    if (newerActive === 0 && locked.order.status !== 'CANCELLED') {
      await tx.order.update({ where: { id: locked.orderId }, data: { paymentStatus: 'FAILED' } });
    }
    return { rspCode: '00', message: 'Confirm Success' };
  });
}

export async function processVnpayIpn(params, { env = process.env } = {}) {
  if (!verifyVnpayCallback(params, env)) return { rspCode: '97', message: 'Invalid signature' };
  return applyVerifiedVnpayResult(params, 'IPN', { env });
}

export async function getPaymentStatus(paymentAttemptId, actor) {
  validateUuid(paymentAttemptId);
  const attempt = await prisma.paymentAttempt.findUnique({ where: { id: paymentAttemptId }, include: ATTEMPT_INCLUDE });
  if (!attempt) throw new AppError('Không tìm thấy giao dịch thanh toán.', 404, 'PAYMENT_NOT_FOUND');
  assertCheckoutOwnership(attempt.order.checkoutIntent, actor);
  return publicAttempt(attempt);
}

export async function resolveVnpayReturn(params, { env = process.env } = {}) {
  const config = getVnpayConfig(env);
  const signatureValid = verifyVnpayCallback(params, env);
  const attempt = typeof params.vnp_TxnRef === 'string'
    ? await prisma.paymentAttempt.findUnique({ where: { txnRef: params.vnp_TxnRef } })
    : null;
  if (attempt) {
    await prisma.paymentAuditEvent.create({
      data: {
        paymentAttemptId: attempt.id,
        source: 'RETURN',
        eventType: 'BROWSER_RETURN',
        signatureValid,
        responseCode: typeof params.vnp_ResponseCode === 'string' ? params.vnp_ResponseCode : null,
        transactionStatus: typeof params.vnp_TransactionStatus === 'string' ? params.vnp_TransactionStatus : null,
        gatewayTransactionNo: typeof params.vnp_TransactionNo === 'string' ? params.vnp_TransactionNo : null,
      },
    });
    if (signatureValid && params.vnp_TmnCode === config.tmnCode && attempt.status === 'PENDING') {
      await prisma.paymentAttempt.updateMany({
        where: { id: attempt.id, status: 'PENDING' },
        data: { status: 'NEEDS_RECONCILIATION', nextReconcileAt: null },
      });
      await prisma.order.updateMany({
        where: { id: attempt.orderId, status: 'PENDING', appliedPaymentAttemptId: null, paymentStatus: 'PENDING' },
        data: { paymentStatus: 'NEEDS_RECONCILIATION' },
      });
    }
  }
  const url = new URL('/payment-result', `${config.appBaseUrl}/`);
  if (attempt) url.searchParams.set('attempt', attempt.id);
  url.searchParams.set('return', signatureValid ? 'verified' : 'invalid');
  return url.toString();
}
