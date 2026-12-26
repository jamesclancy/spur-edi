#!/bin/sh
# The `database` channel twin (WP-707): a separate database `partnerdb` owned by its own role
# `partner`, never the configuration database or its roles. It stands in for a partner's
# PostgreSQL server. The password is a dev-only value from docker/.env.example.
set -eu

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v partner_password="${SPUR_PARTNERDB_PASSWORD:-dev-only-partnerdb}" <<'SQL'
CREATE ROLE partner LOGIN PASSWORD :'partner_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE DATABASE partnerdb OWNER partner;
REVOKE ALL ON DATABASE partnerdb FROM PUBLIC;
GRANT CONNECT ON DATABASE partnerdb TO partner;
-- Keep `partner` out of the configuration database: PUBLIC loses CONNECT on `spur` (the owner
-- spur_owner keeps it, and spur_app is granted it). Skipped where `spur` does not exist.
SELECT 'REVOKE CONNECT ON DATABASE spur FROM PUBLIC'
  WHERE EXISTS (SELECT 1 FROM pg_database WHERE datname = 'spur') \gexec
SELECT 'GRANT CONNECT ON DATABASE spur TO spur_app'
  WHERE EXISTS (SELECT 1 FROM pg_database WHERE datname = 'spur')
    AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'spur_app') \gexec
SQL

psql -v ON_ERROR_STOP=1 --username partner --dbname partnerdb -f /spur-partnerdb/seed.sql
