#!/bin/bash
# Проверка лимита гостей на 15 минут (booking-pacing.sql) на локальном PostgreSQL.
# Нужны PGHOST/PGUSER/PGPASSWORD, как для run-local.sh.
set -euo pipefail
cd "$(dirname "$0")"
DB=oryn_pacetest
P="psql -v ON_ERROR_STOP=1 -q"
$P -d postgres -c "drop database if exists $DB" -c "create database $DB" 2>/dev/null
$P -d $DB -f supabase-stub.sql
TMP=$(mktemp)
grep -v 'create extension if not exists pg_net' ../schema.sql > "$TMP"
$P -d $DB -f "$TMP" 2>/dev/null
grep -v 'create extension if not exists pg_net' ../preorders.sql > "$TMP"
$P -d $DB -f "$TMP" 2>/dev/null
grep -v 'create extension if not exists http' ../hardening.sql > "$TMP"
$P -d $DB -f "$TMP" 2>/dev/null
rm -f "$TMP"
$P -d $DB -f ../guest-reschedule.sql
$P -d $DB -f ../booking-pacing.sql
$P -d $DB -f ../booking-pacing.sql && echo "booking-pacing.sql: применился дважды без ошибок"
OUT=$(psql -q -d $DB -f pacing.test.sql)
echo "$OUT"
echo "$OUT" | grep -q "ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ"
