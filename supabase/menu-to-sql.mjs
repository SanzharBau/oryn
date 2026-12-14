#!/usr/bin/env node
// Меню заведения из venues.js → SQL для таблицы public.menu_prices.
// По этой таблице сервер сам считает сумму предзаказа (supabase/hardening.sql).
//
//   node supabase/menu-to-sql.mjs doner > /tmp/menu-doner.sql
//
// Получившийся файл вставить в Supabase → SQL Editor → Run.
// Запускать заново после каждого изменения цен или блюд в venues.js.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const id = process.argv[2];
if (!id) { console.error('Укажите id заведения, например: node supabase/menu-to-sql.mjs doner'); process.exit(1); }

const src = readFileSync(fileURLToPath(new URL('../venues.js', import.meta.url)), 'utf8');
const ctx = {};
vm.runInNewContext(src + '\n;this.venues = venues;', ctx);
const venue = ctx.venues[id];
if (!venue) { console.error('Нет заведения ' + id + ' в venues.js'); process.exit(1); }
if (!Array.isArray(venue.menu) || !venue.menu.length) { console.error('У заведения ' + id + ' нет меню'); process.exit(1); }

const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const rows = [];
const seen = new Set();
for (const section of venue.menu) {
  for (const d of section.items || []) {
    const price = Number(String(d.price).replace(/[^\d]/g, ''));
    if (!d.name || !price || seen.has(d.name)) continue;
    seen.add(d.name);
    rows.push(`  (${q(id)}, ${q(d.name)}, ${price})`);
  }
}

console.log(`-- Меню «${venue.name || id}»: ${rows.length} блюд. Сгенерировано из venues.js ${new Date().toISOString().slice(0, 10)}`);
console.log('begin;');
console.log(`delete from public.menu_prices where venue_id = ${q(id)};`);
console.log('insert into public.menu_prices (venue_id, name, price) values');
console.log(rows.join(',\n') + ';');
console.log('commit;');
