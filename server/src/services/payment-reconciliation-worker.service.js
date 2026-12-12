import { hasVnpayConfiguration, getVnpayConfig } from '../config/vnpay.js';
import { runPaymentReconciliationSweep } from './payment-reconciliation.service.js';

export function startPaymentReconciliationWorker({
  env = process.env,
  onError = (error) => console.error('Payment reconciliation sweep failed:', error),
} = {}) {
  if (!hasVnpayConfiguration(env)) return { configured: false, runNow: async () => null, stop() {} };
  const { workerIntervalMs } = getVnpayConfig(env);
  let running = false;
  const run = async () => {
    if (running) return null;
    running = true;
    try {
      return await runPaymentReconciliationSweep({ env });
    } catch (error) {
      onError(error);
      return null;
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(() => void run(), workerIntervalMs);
  timer.unref?.();
  return { configured: true, runNow: run, stop() { clearInterval(timer); } };
}
