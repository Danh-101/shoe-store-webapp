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
