import { AppError } from '../utils/errors.js';

export const ORDER_PAYMENT_WINDOW_MS = 30 * 60_000;
export const MAX_VNPAY_ATTEMPT_WINDOW_MS = 15 * 60_000;
export const MIN_VNPAY_ATTEMPT_WINDOW_MS = 60_000;
export const VNPAY_BANK_CODES = Object.freeze(['VNPAYQR', 'VNBANK']);

export function parseVnpayBankCode(value) {
  if (typeof value !== 'string' || !VNPAY_BANK_CODES.includes(value)) {
    throw new AppError('Phương thức thanh toán VNPAY không hợp lệ.', 400, 'VNPAY_BANK_CODE_INVALID');
  }
  return value;
}

export function paymentDeadlineForOrder(order) {
  if (order?.paymentDeadlineAt) return new Date(order.paymentDeadlineAt);
  return new Date(new Date(order.createdAt).getTime() + ORDER_PAYMENT_WINDOW_MS);
}

export function initialPaymentDeadline(now = new Date()) {
  return new Date(now.getTime() + ORDER_PAYMENT_WINDOW_MS);
}

export function gatewayExpiryForAttempt(now, orderDeadlineAt, configuredSeconds) {
  const configuredMs = Math.min(configuredSeconds * 1000, MAX_VNPAY_ATTEMPT_WINDOW_MS);
  const deadlineMs = new Date(orderDeadlineAt).getTime();
  const expiresAt = new Date(Math.min(now.getTime() + configuredMs, deadlineMs));
  if (expiresAt <= now) {
    throw new AppError('Đơn hàng đã hết thời hạn thanh toán.', 409, 'PAYMENT_DEADLINE_EXPIRED');
  }
  if (expiresAt.getTime() - now.getTime() < MIN_VNPAY_ATTEMPT_WINDOW_MS) {
    throw new AppError(
      'Thời gian giữ đơn còn lại không đủ để tạo phiên thanh toán VNPAY mới.',
      409,
      'PAYMENT_WINDOW_TOO_SHORT'
    );
  }
  return expiresAt;
}

export function paymentActionsForOrder(order, latestAttempt, now = new Date()) {
  const deadlineAt = order.paymentMethod === 'VNPAY' && order.paymentDeadlineAt
    ? new Date(order.paymentDeadlineAt)
    : null;
  const remainingOrderMs = deadlineAt ? deadlineAt.getTime() - now.getTime() : 0;
  const beforeDeadline = Boolean(deadlineAt && remainingOrderMs > 0);
  const hasValidRetryWindow = Boolean(deadlineAt && remainingOrderMs >= MIN_VNPAY_ATTEMPT_WINDOW_MS);
  const activeAttempt = latestAttempt
    && ['PENDING', 'NEEDS_RECONCILIATION'].includes(latestAttempt.status);
  const failedAttempt = latestAttempt?.status === 'FAILED';
  const reservationKnown = Array.isArray(order.stockReservations);
  const hasHeldReservation = !reservationKnown
    || order.stockReservations.some((reservation) => reservation.state === 'HELD');
  const eligibleOrder = order.status === 'PENDING'
    && order.paymentMethod === 'VNPAY'
    && order.paymentStatus !== 'PAID'
    && !order.appliedPaymentAttemptId;

  const gatewayExpiresAt = eligibleOrder && latestAttempt?.gatewayExpiresAt
    ? new Date(latestAttempt.gatewayExpiresAt)
    : null;
  const canResumePendingAttempt = Boolean(
    eligibleOrder
    && beforeDeadline
    && latestAttempt?.status === 'PENDING'
    && gatewayExpiresAt
    && now < gatewayExpiresAt
    && hasHeldReservation
  );
  const canPayNow = Boolean(
    eligibleOrder && hasValidRetryWindow && failedAttempt && !activeAttempt && hasHeldReservation
  );
  const canSwitchToCod = Boolean(
    eligibleOrder && beforeDeadline && failedAttempt && !activeAttempt && hasHeldReservation
  );

  let blockedReason = null;
  if (order.paymentMethod !== 'VNPAY') blockedReason = 'PAYMENT_METHOD_NOT_VNPAY';
  else if (order.status === 'CANCELLED') blockedReason = 'ORDER_CANCELLED';
  else if (order.paymentStatus === 'PAID' || order.appliedPaymentAttemptId) blockedReason = 'ORDER_ALREADY_PAID';
  else if (!beforeDeadline) blockedReason = 'PAYMENT_DEADLINE_EXPIRED';
  else if (activeAttempt) blockedReason = 'PAYMENT_RESULT_UNCERTAIN';
  else if (!failedAttempt) blockedReason = 'PAYMENT_NOT_RETRYABLE';
  else if (!hasHeldReservation) blockedReason = 'PAYMENT_RESERVATION_UNAVAILABLE';
  else if (!hasValidRetryWindow) blockedReason = 'PAYMENT_WINDOW_TOO_SHORT';

  return {
    paymentDeadlineAt: deadlineAt,
    gatewayExpiresAt,
    latestPaymentAttemptId: latestAttempt?.id || null,
    latestAttemptStatus: latestAttempt?.status || null,
    canResumePendingAttempt,
    canPayNow,
    canSwitchToCod,
    blockedReason,
  };
}
