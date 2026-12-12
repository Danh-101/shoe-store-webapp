import { randomUUID } from 'node:crypto';
import prisma from '../config/db.js';
import { getVnpayConfig } from '../config/vnpay.js';
import { getShippingFee } from '../config/shipping.js';
import { renderPaymentConfirmedEmail } from '../email/templates.js';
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
  return {
    paymentAttemptId: attempt.id,
    orderCode: attempt.order.orderCode,
    orderStatus: attempt.order.status,
    paymentStatus: attempt.order.paymentStatus,
    attemptStatus: attempt.status,
    amount: Math.round(Number(attempt.amount)),
    gatewayExpiresAt: attempt.gatewayExpiresAt,
    reservationExpiresAt: attempt.reservationExpiresAt,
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
    },
  },
  stockReservations: true,
};

export async function createVnpayPayment(input, actor, { ipAddress, env = process.env } = {}) {
  const config = getVnpayConfig(env);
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
    const gatewayExpiresAt = new Date(now.getTime() + config.expireSeconds * 1000);
    const reservationExpiresAt = new Date(gatewayExpiresAt.getTime() + config.reservationGraceMs);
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
            providerCreatedAt: now,
            gatewayExpiresAt,
            reservationExpiresAt,
            nextReconcileAt: gatewayExpiresAt,
            stockReservations: {
              create: resolved.map((item) => ({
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

export async function retryVnpayPayment(paymentAttemptId, actor, { ipAddress, env = process.env } = {}) {
  validateUuid(paymentAttemptId);
  const config = getVnpayConfig(env);
  const source = await prisma.paymentAttempt.findUnique({ where: { id: paymentAttemptId }, include: ATTEMPT_INCLUDE });
  if (!source) throw new AppError('Không tìm thấy giao dịch thanh toán.', 404, 'PAYMENT_NOT_FOUND');
  assertCheckoutOwnership(source.order.checkoutIntent, actor);
  await applyCreateRateLimits(source.order.checkoutIntent, actor, ipAddress);

  if (source.status !== 'FAILED') {
    throw new AppError('Giao dịch hiện tại chưa thể thử lại.', 409, 'PAYMENT_RETRY_NOT_ALLOWED');
  }
  const now = new Date();
  if (source.order.status === 'CANCELLED' || now > source.reservationExpiresAt) {
    throw new AppError('Đơn hàng đã hết thời hạn thử lại.', 409, 'PAYMENT_RETRY_EXPIRED');
  }

  const gatewayExpiresAt = new Date(now.getTime() + config.expireSeconds * 1000);
  const reservationExpiresAt = new Date(gatewayExpiresAt.getTime() + config.reservationGraceMs);
  const txnRef = createTxnRef(now);
  const newId = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "orders" WHERE "id" = ${source.orderId} FOR UPDATE`;
    const order = await tx.order.findUnique({
      where: { id: source.orderId },
      include: { orderItems: true, paymentAttempts: { orderBy: { sequence: 'desc' } } },
    });
    if (!order || order.status === 'CANCELLED' || order.paymentMethod !== 'VNPAY') {
      throw new AppError('Đơn hàng không thể được hồi sinh.', 409, 'PAYMENT_RETRY_NOT_ALLOWED');
    }
    if (order.paymentAttempts.some((attempt) => ['PENDING', 'NEEDS_RECONCILIATION'].includes(attempt.status))) {
      throw new AppError('Đơn hàng đang có giao dịch chờ xử lý.', 409, 'PAYMENT_PENDING');
    }
    const latest = order.paymentAttempts[0];
    if (!latest || latest.id !== source.id || latest.status !== 'FAILED' || now > latest.reservationExpiresAt) {
      throw new AppError('Giao dịch không còn hợp lệ để thử lại.', 409, 'PAYMENT_RETRY_NOT_ALLOWED');
    }

    for (const item of order.orderItems) {
      const changed = await tx.variant.updateMany({
        where: { id: item.variantId, stock: { gte: item.quantity } },
        data: { stock: { decrement: item.quantity } },
      });
      if (changed.count !== 1) throw new AppError('Không còn đủ tồn kho để thử lại.', 409, 'INSUFFICIENT_STOCK');
    }

    const attempt = await tx.paymentAttempt.create({
      data: {
        orderId: order.id,
        environment: config.environment,
        txnRef,
        sequence: latest.sequence + 1,
        amount: order.total,
        providerCreatedAt: now,
        gatewayExpiresAt,
        reservationExpiresAt,
        nextReconcileAt: gatewayExpiresAt,
        stockReservations: {
          create: order.orderItems.map((item) => ({
            variantId: item.variantId,
            quantity: item.quantity,
            expiresAt: reservationExpiresAt,
          })),
        },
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

export async function releaseHeldReservations(tx, paymentAttemptId, now = new Date()) {
  const held = await tx.stockReservation.findMany({ where: { paymentAttemptId, state: 'HELD' } });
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

function isPaidResult(params) {
  return params.vnp_ResponseCode === '00' && params.vnp_TransactionStatus === '00';
}

function isUncertainResult(params) {
  return !params.vnp_TransactionStatus || params.vnp_TransactionStatus === '01';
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
      include: { order: { include: { orderItems: true } }, stockReservations: true },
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
      if (locked.order.appliedPaymentAttemptId && locked.order.appliedPaymentAttemptId !== locked.id) {
        await releaseHeldReservations(tx, locked.id, now);
        await tx.paymentAttempt.update({ where: { id: locked.id }, data: baseAttemptData });
        await tx.paymentException.upsert({
          where: { paymentAttemptId_reason: { paymentAttemptId: locked.id, reason: 'DUPLICATE_PAYMENT' } },
          update: {},
          create: { orderId: locked.orderId, paymentAttemptId: locked.id, reason: 'DUPLICATE_PAYMENT', amount: locked.amount },
        });
        return { rspCode: '00', message: 'Confirm Success' };
      }

      const allHeld = locked.stockReservations.length > 0
        && locked.stockReservations.every((reservation) => reservation.state === 'HELD');
      if (locked.order.status === 'CANCELLED' || !allHeld) {
        await releaseHeldReservations(tx, locked.id, now);
        await tx.paymentAttempt.update({ where: { id: locked.id }, data: baseAttemptData });
        await tx.paymentException.upsert({
          where: { paymentAttemptId_reason: { paymentAttemptId: locked.id, reason: 'LATE_PAYMENT' } },
          update: {},
          create: { orderId: locked.orderId, paymentAttemptId: locked.id, reason: 'LATE_PAYMENT', amount: locked.amount },
        });
        await tx.order.update({ where: { id: locked.orderId }, data: { paymentStatus: 'REFUND_REQUIRED' } });
        return { rspCode: '00', message: 'Confirm Success' };
      }

      await tx.stockReservation.updateMany({
        where: { paymentAttemptId: locked.id, state: 'HELD' },
        data: { state: 'SOLD', soldAt: now },
      });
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
          nextReconcileAt: new Date(now.getTime() + 30_000),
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

    await releaseHeldReservations(tx, locked.id, now);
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
  }
  const url = new URL('/payment-result', `${config.appBaseUrl}/`);
  if (attempt) url.searchParams.set('attempt', attempt.id);
  url.searchParams.set('return', signatureValid ? 'verified' : 'invalid');
  return url.toString();
}
