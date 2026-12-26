-- Tables of the `database` channel twin (WP-707), created in `partnerdb` as the role `partner`.
-- `orders_out` is what an inbound channel reads; `orders_in` is what an outbound channel writes.
-- The integration tests in packages/channels run this file against a Testcontainers copy.

CREATE TABLE orders_out (
  id         bigserial PRIMARY KEY,
  order_no   text NOT NULL,
  amount     numeric(12, 2) NOT NULL,
  quantity   integer NOT NULL,
  rush       boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  exported   boolean NOT NULL DEFAULT false
);

CREATE TABLE orders_in (
  id       bigint PRIMARY KEY,
  order_no text NOT NULL UNIQUE,
  amount   numeric(12, 2),
  note     text
);

INSERT INTO orders_out (order_no, amount, quantity, rush, created_at) VALUES
  ('PO-1001', 120.50, 3, false, '2026-06-01T08:00:00Z'),
  ('PO-1002', 99.99, 1, true, '2026-06-01T08:05:00Z');
