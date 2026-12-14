import { getVnpayConfig } from '../config/vnpay.js';
import { AppError } from '../utils/errors.js';
import {
  canonicalizeVnpayParams,
  formatVnpayDate,
  signVnpayParams,
  verifyVnpayParams,
} from '../utils/vnpay-signature.js';

function normalizeIp(value) {
  const ip = String(value || '127.0.0.1').replace(/^::ffff:/, '');
  return ip === '::1' ? '127.0.0.1' : ip.slice(0, 45);
}

export function buildVnpayPaymentUrl({ txnRef, amountVnd, bankCode, ipAddress, orderInfo, createdAt, expiresAt }, env) {
  const config = getVnpayConfig(env);
  if (!Number.isSafeInteger(amountVnd) || amountVnd <= 0) {
    throw new AppError('Số tiền thanh toán không hợp lệ.', 500, 'PAYMENT_AMOUNT_INVALID');
  }
  const params = {
    vnp_Version: config.version,
    vnp_Command: 'pay',
    vnp_TmnCode: config.tmnCode,
    vnp_Amount: String(amountVnd * 100),
    vnp_CurrCode: 'VND',
    vnp_TxnRef: txnRef,
    vnp_OrderInfo: orderInfo,
    vnp_OrderType: 'other',
    vnp_Locale: 'vn',
    vnp_ReturnUrl: `${config.publicBaseUrl}/api/payments/vnpay/return`,
    vnp_IpAddr: normalizeIp(ipAddress),
    vnp_CreateDate: formatVnpayDate(createdAt),
    vnp_ExpireDate: formatVnpayDate(expiresAt),
  };
  if (bankCode) params.vnp_BankCode = bankCode;
  const query = canonicalizeVnpayParams(params);
  const secureHash = signVnpayParams(params, config.hashSecret);
  return { paymentUrl: `${config.paymentUrl}?${query}&vnp_SecureHash=${secureHash}`, params };
}

export function verifyVnpayCallback(params, env) {
  const config = getVnpayConfig(env);
  return verifyVnpayParams(params, config.hashSecret);
}
