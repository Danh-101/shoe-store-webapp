import { randomUUID } from 'node:crypto';
import { getVnpayConfig } from '../config/vnpay.js';
import { AppError } from '../utils/errors.js';
import {
  canonicalizeVnpayParams,
  constantTimeHexEqual,
  formatVnpayDate,
  signVnpayParams,
  signVnpayPipeData,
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

const QUERY_RESPONSE_FIELDS = [
  'vnp_ResponseId', 'vnp_Command', 'vnp_ResponseCode', 'vnp_Message', 'vnp_TmnCode',
  'vnp_TxnRef', 'vnp_Amount', 'vnp_BankCode', 'vnp_PayDate', 'vnp_TransactionNo',
  'vnp_TransactionType', 'vnp_TransactionStatus', 'vnp_OrderInfo',
  'vnp_PromotionCode', 'vnp_PromotionAmount',
];

export function verifyQueryDrResponse(response, attempt, env) {
  const config = getVnpayConfig(env);
  const expected = signVnpayPipeData(QUERY_RESPONSE_FIELDS.map((key) => response?.[key]), config.hashSecret);
  const signatureValid = constantTimeHexEqual(response?.vnp_SecureHash, expected);
  const merchantValid = response?.vnp_TmnCode === config.tmnCode;
  const referenceValid = response?.vnp_TxnRef === attempt.txnRef;
  const amountValid = String(response?.vnp_Amount || '') === String(Math.round(Number(attempt.amount)) * 100);
  return { signatureValid, merchantValid, referenceValid, amountValid };
}

function readResponseMeta(response) {
  const rawContentType = typeof response?.headers?.get === 'function'
    ? response.headers.get('content-type')
    : null;
  return {
    httpStatus: Number.isInteger(response?.status) ? response.status : null,
    contentType: rawContentType ? String(rawContentType).split(';')[0].trim().slice(0, 100) : null,
  };
}

function classifyFetchError(error) {
  const networkErrorCode = error?.cause?.code || error?.code || null;
  const isTimeout = error?.name === 'TimeoutError'
    || error?.name === 'AbortError'
    || networkErrorCode === 'ABORT_ERR'
    || networkErrorCode === 'ETIMEDOUT';
  return {
    errorKind: isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR',
    networkErrorCode,
    causeName: error?.name || 'Error',
  };
}

export async function queryVnpayTransaction(attempt, {
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = new Date(),
  ipAddress = '127.0.0.1',
} = {}) {
  const config = getVnpayConfig(env);
  const queryHost = new URL(config.queryDrUrl).hostname;
  const request = {
    vnp_RequestId: randomUUID().replaceAll('-', '').slice(0, 32),
    vnp_Version: config.version,
    vnp_Command: 'querydr',
    vnp_TmnCode: config.tmnCode,
    vnp_TxnRef: attempt.txnRef,
    vnp_OrderInfo: `Truy van giao dich ${attempt.txnRef}`,
    vnp_TransactionDate: formatVnpayDate(attempt.providerCreatedAt),
    vnp_CreateDate: formatVnpayDate(now),
    vnp_IpAddr: normalizeIp(ipAddress),
  };
  request.vnp_SecureHash = signVnpayPipeData([
    request.vnp_RequestId, request.vnp_Version, request.vnp_Command, request.vnp_TmnCode,
    request.vnp_TxnRef, request.vnp_TransactionDate, request.vnp_CreateDate,
    request.vnp_IpAddr, request.vnp_OrderInfo,
  ], config.hashSecret);

  let response;
  try {
    response = await fetchImpl(config.queryDrUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new AppError('Không thể truy vấn VNPAY lúc này.', 503, 'VNPAY_QUERY_UNAVAILABLE', undefined, {
      queryHost,
      httpStatus: null,
      contentType: null,
      ...classifyFetchError(error),
    });
  }
  const meta = { queryHost, ...readResponseMeta(response) };
  if (!response?.ok) {
    throw new AppError('VNPAY QueryDR trả về lỗi.', 503, 'VNPAY_QUERY_UNAVAILABLE', undefined, {
      ...meta,
      errorKind: 'HTTP_ERROR',
    });
  }
  let body;
  try {
    body = await response.json();
  } catch {
    throw new AppError('VNPAY QueryDR trả về dữ liệu không hợp lệ.', 503, 'VNPAY_QUERY_INVALID_JSON', undefined, {
      ...meta,
      errorKind: 'INVALID_JSON',
    });
  }
  return { body, verification: verifyQueryDrResponse(body, attempt, env), meta };
}
