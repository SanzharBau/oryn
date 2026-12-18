#!/bin/bash
# Проверка защиты базы на локальном PostgreSQL (без Supabase и без интернета).
#
#   supabase/tests/run-local.sh            — база на localhost, пользователь postgres
#   PGHOST=… PGPORT=… PGUSER=… supabase/tests/run-local.sh
#
# Создаёт временную базу oryn_sectest, ставит заглушки Supabase (роли anon и
# authenticated, auth.uid(), отправка в Telegram), накатывает schema.sql дважды
# (проверка, что файл можно запускать повторно) и гоняет security.test.sql.
set -euo pipefail
cd "$(dirname "$0")"
DB=oryn_sectest
P="psql -v ON_ERROR_STOP=1 -q"
$P -d postgres -c "drop database if exists $DB" -c "create database $DB" 2>/dev/null
$P -d $DB -f supabase-stub.sql
SCHEMA=$(mktemp)
grep -v 'create extension if not exists pg_net' ../schema.sql > "$SCHEMA"   # pg_net есть только в Supabase
$P -d $DB -f "$SCHEMA" 2>/dev/null
$P -d $DB -f "$SCHEMA" 2>/dev/null && echo "schema.sql: применился дважды без ошибок"
grep -v 'create extension if not exists pg_net' ../preorders.sql > "$SCHEMA"
$P -d $DB -f "$SCHEMA" 2>/dev/null && echo "preorders.sql: применился"
grep -v 'create extension if not exists http' ../hardening.sql > "$SCHEMA"      # http есть только в Supabase
$P -d $DB -f "$SCHEMA" 2>/dev/null
$P -d $DB -f "$SCHEMA" 2>/dev/null && echo "hardening.sql: применился дважды без ошибок"
cp ../preorder-extras.sql "$SCHEMA"
$P -d $DB -f "$SCHEMA" 2>/dev/null
$P -d $DB -f "$SCHEMA" 2>/dev/null && echo "preorder-extras.sql: применился дважды без ошибок"
cp ../table-orders.sql "$SCHEMA"
$P -d $DB -f "$SCHEMA" 2>/dev/null
$P -d $DB -f "$SCHEMA" 2>/dev/null && echo "table-orders.sql: применился дважды без ошибок"
cp ../menu-editor.sql "$SCHEMA"
$P -d $DB -f "$SCHEMA" 2>/dev/null
$P -d $DB -f "$SCHEMA" 2>/dev/null && echo "menu-editor.sql: применился дважды без ошибок"
cp ../site-stats.sql "$SCHEMA"
$P -d $DB -f "$SCHEMA" 2>/dev/null
$P -d $DB -f "$SCHEMA" 2>/dev/null && echo "site-stats.sql: применился дважды без ошибок"
cp ../hall-editor.sql "$SCHEMA"
$P -d $DB -f "$SCHEMA" 2>/dev/null
$P -d $DB -f "$SCHEMA" 2>/dev/null && echo "hall-editor.sql: применился дважды без ошибок"
rm -f "$SCHEMA"
psql -q -d $DB -f security.test.sql
psql -q -d $DB -f hardening.test.sql
psql -q -d $DB -f extras.test.sql
psql -q -d $DB -f table-orders.test.sql
psql -q -d $DB -f menu-editor.test.sql
psql -q -d $DB -f stats-hall.test.sql
