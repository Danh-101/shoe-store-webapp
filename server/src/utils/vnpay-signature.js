import { createHmac, timingSafeEqual } from 'node:crypto';

function encodeVnpayValue(value) {
  return encodeURIComponent(String(value)).replace(/%20/g, '+');
}

export function canonicalizeVnpayParams(params) {
  return Object.entries(params || {})
    .filter(([key, value]) => key.startsWith('vnp_')
      && key !== 'vnp_SecureHash'
      && key !== 'vnp_SecureHashType'
      && value !== undefined
      && value !== null
      && value !== '')
    .sort(([left], [right]) => left.localeCompare(right, 'en'))
    .map(([key, value]) => `${key}=${encodeVnpayValue(value)}`)
    .join('&');
}

export function signVnpayParams(params, secret) {
  return createHmac('sha512', secret).update(canonicalizeVnpayParams(params), 'utf8').digest('hex');
}

export function verifyVnpayParams(params, secret) {
  const supplied = typeof params?.vnp_SecureHash === 'string' ? params.vnp_SecureHash.toLowerCase() : '';
  const expected = signVnpayParams(params, secret);
  if (!/^[a-f0-9]{128}$/.test(supplied)) return false;
  return timingSafeEqual(Buffer.from(supplied, 'hex'), Buffer.from(expected, 'hex'));
}

export function signVnpayPipeData(values, secret) {
  const data = values.map((value) => String(value ?? '')).join('|');
  return createHmac('sha512', secret).update(data, 'utf8').digest('hex');
}

export function constantTimeHexEqual(left, right) {
  if (!/^[a-f0-9]{128}$/i.test(left || '') || !/^[a-f0-9]{128}$/i.test(right || '')) return false;
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

export function formatVnpayDate(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${value.year}${value.month}${value.day}${value.hour}${value.minute}${value.second}`;
}
