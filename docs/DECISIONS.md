# Project decisions

## B3.14 — VNPAY order deadline and recovery

Approved on 2026-12-13. This decision supersedes the earlier VNPAY reservation grace rule for new and migrated payment orders.

- A VNPAY Order has one fixed payment deadline: 1,800 seconds from its first creation. Retry never extends this deadline.
- Each VNPAY PaymentAttempt may last at most 900 seconds and must expire no later than the Order deadline.
- Stock is reserved once for the Order. A verified failed attempt does not release stock before the Order deadline.
- After a verified failure and while stock is still held, the customer may retry VNPAY or switch the same Order to COD. Neither action creates another Order or decrements stock again.
- Retry and COD switching are blocked while the latest provider result is still pending or uncertain.
- At the Order deadline, a still-unpaid Order is cancelled and its held stock is released exactly once.
- A payment confirmed after cancellation/deadline is recorded as a payment exception requiring refund/review; it must not revive the Order.
- QueryDR for the same PaymentAttempt is protected by a persistent atomic claim and a minimum interval of 300 seconds.
- Reading an authenticated/authorized payment or order status may trigger due reconciliation and deadline enforcement. No unauthenticated reconciliation command endpoint is exposed.
- VNPAY bank selection is restricted to `VNPAYQR` and `VNBANK`; the selected value is part of the signed VNPAY request.

## B3.25 — IPN-based VNPAY confirmation and QueryDR removal

Approved on 2026-12-14. This decision supersedes the QueryDR reconciliation and recovery provisions of B3.14 and B3.24.

- **QueryDR removed from runtime**: VNPAY Sandbox QueryDR timed out from Render Singapore on both Sandbox domains and returned un-signed `vnp_ResponseCode=99` from local Vietnam. All runtime QueryDR calls, QueryDR-specific signing/verification, `VNP_QUERYDR_URL`, and QueryDR scheduling/claim logic are removed without a feature flag.
- **IPN is the authoritative payment confirmation**: Valid signed VNPAY IPN (`vnp_ResponseCode=00` and `vnp_TransactionStatus=00`, verified against `TmnCode`, `TxnRef`, `Amount`, and `vnp_SecureHash`) confirms payment (`PAID`), marks reservations `SOLD`, and enqueues confirmation email once.
- **Return URL is display-only**: Return URL validates signature for audit logging and moves an unfinalized `PENDING` attempt to `NEEDS_RECONCILIATION` (preventing reuse of an already-returned attempt), but never marks an order `PAID` or `FAILED`.
- **Fixed windows**: Each VNPAY attempt is capped at 900 seconds (`min(900s, remaining order deadline)`), and each Order keeps a fixed 1,800-second stock reservation deadline from initial creation. Retry or resume never extends this deadline. As a STEP/LAB internal policy (`MIN_VNPAY_ATTEMPT_WINDOW_MS=60000`), no new VNPAY attempt is created when remaining order time is below 60 seconds (switching to COD remains available until the Order deadline).
- **Conditional resume of `PENDING` attempt**: While an attempt is still `PENDING`, before its 15-minute `gatewayExpiresAt` and before the 30-minute Order deadline, with `HELD` stock, the owner may resume the exact original payment URL (`POST /api/payments/:attemptId/resume`) using the same `TxnRef`, `Order`, and `StockReservation` without extending timestamps. Note: browser reopening of an already-opened VNPAY URL depends on Sandbox session state and requires live browser verification.
- **Definitive failure vs missing/uncertain IPN**: Only verified IPN results matching `vnp_TransactionStatus === '02'` with an allowlisted definitive non-debited `vnp_ResponseCode` (`09`, `10`, `11`, `12`, `13`, `24`, `51`, `65`, `75`, `79`) unlock retry (`VNBANK` / `VNPAYQR`) or switching the same Order to COD. Missing IPN, expired 15-minute gateway window without IPN, `vnp_ResponseCode='99'`, unknown codes, reversal (`04`), fraud-suspected debit (`07`), refund-in-progress (`05`/`06`/`09`), or unfinished (`01`) remain `NEEDS_RECONCILIATION` and block retry/COD to prevent double payment.
- **Deadline enforcement without QueryDR**: Both the background worker (`runPaymentReconciliationSweep`) and authorized read/action endpoints enforce the 15-minute gateway window (`PENDING` -> `NEEDS_RECONCILIATION`) and 30-minute Order deadline (`CANCELLED`, single reservation release/stock restore, preserving `NEEDS_RECONCILIATION` when payment result was never confirmed), compensating for Render Free sleep delays.
- **Late/duplicate IPN and manual reconciliation limit**: A valid `PAID` IPN arriving after cancellation/deadline or on an already-paid/COD-switched Order records a `PaymentException` (`LATE_PAYMENT` or `DUPLICATE_PAYMENT`) and sets `REFUND_REQUIRED` without reviving the Order or touching stock. Without QueryDR, orders whose IPN is permanently lost remain `NEEDS_RECONCILIATION` for manual Admin review in B4 rather than automated polling.
