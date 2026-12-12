import { AppError } from '../utils/errors.js';

const REQUIRED_KEYS = [
  'VNP_TMN_CODE',
  'VNP_HASH_SECRET',
  'VNP_SANDBOX_URL',
  'VNP_QUERYDR_URL',
  'PUBLIC_BASE_URL',
  'APP_BASE_URL',
  'VNP_EXPIRE_SECONDS',
];

function configurationError(message = 'VNPAY Sandbox chưa được cấu hình đầy đủ.') {
  return new AppError(message, 503, 'VNPAY_NOT_CONFIGURED');
}

function parseHttpsUrl(value, key) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw configurationError(`${key} không hợp lệ.`);
  }
  if (url.protocol !== 'https:') throw configurationError(`${key} phải sử dụng HTTPS.`);
  return url.toString().replace(/\/$/, '');
}

export function hasVnpayConfiguration(env = process.env) {
  return REQUIRED_KEYS.every((key) => typeof env[key] === 'string' && env[key].trim());
}

export function getVnpayConfig(env = process.env) {
  if (!hasVnpayConfiguration(env)) throw configurationError();
  if ((env.VNP_ENVIRONMENT || 'SANDBOX').trim().toUpperCase() !== 'SANDBOX') {
    throw configurationError('B3 chỉ cho phép môi trường VNPAY SANDBOX.');
  }

  const expireSeconds = Number.parseInt(env.VNP_EXPIRE_SECONDS, 10);
  if (!Number.isInteger(expireSeconds) || expireSeconds < 60 || expireSeconds > 86_400) {
    throw configurationError('VNP_EXPIRE_SECONDS phải là thời hạn được provider hỗ trợ.');
  }

  const workerIntervalMs = Number.parseInt(env.VNP_RECONCILE_INTERVAL_MS || '10000', 10);
  if (!Number.isInteger(workerIntervalMs) || workerIntervalMs < 1000 || workerIntervalMs > 300_000) {
    throw configurationError('VNP_RECONCILE_INTERVAL_MS không hợp lệ.');
  }

  const tmnCode = env.VNP_TMN_CODE.trim();
  const hashSecret = env.VNP_HASH_SECRET.trim();
  if (!/^[A-Za-z0-9]{1,20}$/.test(tmnCode) || hashSecret.length < 8) throw configurationError();

  return {
    environment: 'SANDBOX',
    version: '2.1.0',
    tmnCode,
    hashSecret,
    paymentUrl: parseHttpsUrl(env.VNP_SANDBOX_URL.trim(), 'VNP_SANDBOX_URL'),
    queryDrUrl: parseHttpsUrl(env.VNP_QUERYDR_URL.trim(), 'VNP_QUERYDR_URL'),
    publicBaseUrl: parseHttpsUrl(env.PUBLIC_BASE_URL.trim(), 'PUBLIC_BASE_URL'),
    appBaseUrl: env.APP_BASE_URL.trim().replace(/\/$/, ''),
    expireSeconds,
    reservationGraceMs: 120_000,
    workerIntervalMs,
  };
}
