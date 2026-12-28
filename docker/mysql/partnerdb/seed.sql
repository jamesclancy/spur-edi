-- Tables of the MySQL `database` channel twin (WP-708), the same shape as the PostgreSQL twin
-- (postgres/partnerdb/seed.sql), created in `partnerdb` on first start. `orders_out` is what an
-- inbound channel reads; `orders_in` is what an outbound channel writes. The integration tests
-- in packages/channels run this file against a Testcontainers copy.

CREATE TABLE orders_out (
  id         BIGINT AUTO_INCREMENT PRIMARY KEY,
  order_no   VARCHAR(64) NOT NULL,
  amount     DECIMAL(12, 2) NOT NULL,
  quantity   INT NOT NULL,
  rush       BOOLEAN NOT NULL DEFAULT FALSE,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  exported   BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE orders_in (
  id       BIGINT PRIMARY KEY,
  order_no VARCHAR(64) NOT NULL UNIQUE,
  amount   DECIMAL(12, 2),
  note     TEXT
);

INSERT INTO orders_out (order_no, amount, quantity, rush, created_at) VALUES
  ('PO-1001', 120.50, 3, FALSE, '2026-06-01 08:00:00'),
  ('PO-1002', 99.99, 1, TRUE, '2026-06-01 08:05:00');
