#!/bin/bash
# Проверка переноса брони (guest-reschedule.sql) на локальном PostgreSQL.
# Нужны PGHOST/PGUSER/PGPASSWORD, как для run-local.sh.
set -euo pipefail
cd "$(dirname "$0")"
DB=oryn_restest
P="psql -v ON_ERROR_STOP=1 -q"
$P -d postgres -c "drop database if exists $DB" -c "create database $DB" 2>/dev/null
$P -d $DB -f supabase-stub.sql
SCHEMA=$(mktemp)
grep -v 'create extension if not exists pg_net' ../schema.sql > "$SCHEMA"
$P -d $DB -f "$SCHEMA" 2>/dev/null
rm -f "$SCHEMA"
$P -d $DB -f ../guest-reschedule.sql
$P -d $DB -f ../guest-reschedule.sql && echo "guest-reschedule.sql: применился дважды без ошибок"
OUT=$(psql -q -d $DB -f reschedule.test.sql)
echo "$OUT"
echo "$OUT" | grep -q "ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ"
