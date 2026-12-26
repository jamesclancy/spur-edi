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
SQL

psql -v ON_ERROR_STOP=1 --username partner --dbname partnerdb -f /spur-partnerdb/seed.sql
