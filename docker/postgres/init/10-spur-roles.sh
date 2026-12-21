#!/bin/sh
# Creates the spur database and its two roles on first start (WP-002, REQ-DB-001).
# spur_owner owns the database and runs migrations; spur_app is the application role:
# NOBYPASSRLS and not the owner. WP-005 grants privileges. Passwords are dev-only
# values from docker/.env.example.
set -eu

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v owner_password="$SPUR_DB_OWNER_PASSWORD" \
  -v app_password="$SPUR_DB_APP_PASSWORD" <<'SQL'
CREATE ROLE spur_owner LOGIN PASSWORD :'owner_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE ROLE spur_app LOGIN PASSWORD :'app_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
CREATE DATABASE spur OWNER spur_owner;
SQL
