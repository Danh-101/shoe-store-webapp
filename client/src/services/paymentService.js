function createApiError(response, data) {
  const error = new Error(data?.error?.message || response.statusText || 'Yêu cầu không thành công');
  error.status = response.status;
  error.code = data?.error?.code || 'UNKNOWN_ERROR';
  error.details = data?.error?.details || null;
  return error;
}

async function paymentRequest(path, { method = 'GET', token, guestToken, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (guestToken) headers['X-Checkout-Token'] = guestToken;
  const response = await fetch(`/api${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw createApiError(response, data);
  return data?.data;
}

export function createVnpayPayment(checkoutIntentId, acceptedQuoteVersion, bankCode, credentials = {}) {
  return paymentRequest('/payments/vnpay/create', {
    method: 'POST', body: { checkoutIntentId, acceptedQuoteVersion, bankCode }, ...credentials,
  });
}

export function getPaymentStatus(paymentAttemptId, credentials = {}) {
  return paymentRequest(`/payments/${encodeURIComponent(paymentAttemptId)}/status`, credentials);
}

export function resumeVnpayPayment(paymentAttemptId, credentials = {}) {
  return paymentRequest(`/payments/${encodeURIComponent(paymentAttemptId)}/resume`, {
    method: 'POST', body: {}, ...credentials,
  });
}

export function retryVnpayPayment(paymentAttemptId, bankCode, credentials = {}) {
  return paymentRequest(`/payments/${encodeURIComponent(paymentAttemptId)}/retry`, {
    method: 'POST', body: { bankCode }, ...credentials,
  });
}

export function switchVnpayPaymentToCod(paymentAttemptId, credentials = {}) {
  return paymentRequest(`/payments/${encodeURIComponent(paymentAttemptId)}/switch-cod`, {
    method: 'POST', body: {}, ...credentials,
  });
}
