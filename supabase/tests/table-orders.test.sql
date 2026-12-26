-- ============================================================================
-- Проверки table-orders.sql: заказ со стола → официант → кухня.
-- Запуск: supabase/tests/run-local.sh (идёт после extras.test.sql)
-- ============================================================================
\set ON_ERROR_STOP 1
set client_min_messages = warning;
truncate t.results restart identity;
\o /dev/null

create or replace function private.turnstile_verify(p_token text, p_secret text) returns boolean
language sql as $$ select p_token = 'good-token-123' $$;
delete from private.settings where key = 'turnstile_secret';
delete from public.table_orders; delete from public.table_calls; delete from public.table_closed;
delete from public.menu_prices where venue_id = 'circus';
insert into public.menu_prices values ('circus', 'Борщ', 2500), ('circus', 'Чай', 800);

create or replace function t.ord(p_id text, p_table text, p_item text, p_qty int, p_price text default '1 ₸') returns text
language sql as $$
  select jsonb_build_object('kind', 'order', 'venueId', 'circus', 'order', jsonb_build_object('id', p_id, 'table', p_table,
    'note', 'без лука', 'items', jsonb_build_array(jsonb_build_object('name', p_item, 'qty', p_qty, 'price', p_price))))::text
$$;

-- ---------------------------------------------------------------- ГОСТЬ: ЗАКАЗ
select t.run('гость: заказ со стола проходит', 'anon',
  format($q$ select public.table_guest_put(%L::jsonb) $q$, t.ord('ord00001', 'Д5', 'Борщ', 2)), '^ok:1$');
select t.eq('цену и сумму считает сервер, не телефон (1 ₸ → 2500)',
  (select (data->'items'->0->>'price')::int from public.table_orders where id = 'ord00001'), 2500);
select t.eq('статус новый, время ставит сервер',
  (select status = 'new' and (data->>'ts')::bigint > 1700000000000 from public.table_orders where id = 'ord00001'), true);
select t.run('гость: тот же заказ второй раз ничего не меняет', 'anon',
  format($q$ select public.table_guest_put(%L::jsonb) $q$, t.ord('ord00001', 'Д5', 'Чай', 9)), '^ok:1$');
select t.eq('…блюда прежние', (select data->'items'->0->>'name' from public.table_orders where id = 'ord00001'), 'Борщ');
select t.run('блюда нет в меню — отказ', 'anon',
  format($q$ select public.table_guest_put(%L::jsonb) $q$, t.ord('ord00002', 'Д5', 'Икра', 1)), 'oryn_unknown_item');
select t.run('нулевое количество — отказ', 'anon',
  format($q$ select public.table_guest_put(%L::jsonb) $q$, t.ord('ord00003', 'Д5', 'Борщ', 0)), 'oryn_bad_qty');
select t.run('угадываемый номер — отказ', 'anon',
  format($q$ select public.table_guest_put(%L::jsonb) $q$, t.ord('1', 'Д5', 'Борщ', 1)), 'oryn_bad_id');
select t.run('неподключённое заведение — отказ', 'anon',
  $q$ select public.table_guest_put('{"kind":"order","venueId":"nobody","order":{"id":"ord00009","table":"1","items":[{"name":"Борщ","qty":1}]}}') $q$, 'oryn_venue_closed');
select t.run('гость сам задать статус «готовится» не может', 'anon',
  $q$ select public.table_guest_put('{"kind":"order","venueId":"circus","order":{"id":"ord00004","table":"Д6","status":"served","items":[{"name":"Чай","qty":1}]}}') $q$, '^ok:1$');
select t.eq('…статус всё равно «новый»', (select status from public.table_orders where id = 'ord00004'), 'new');
select t.run('предзаказ к брони получает статус «pre»', 'anon',
  $q$ select public.table_guest_put('{"kind":"order","venueId":"circus","order":{"id":"ord00005","table":"К1","booking":{"id":"bk1","date":"2026-12-20","time":"19:30"},"items":[{"name":"Чай","qty":3}]}}') $q$, '^ok:1$');
select t.eq('…и хранит бронь', (select status || (data->'booking'->>'id') from public.table_orders where id = 'ord00005'), 'prebk1');

-- лимит: с одного стола не больше 10 заказов за 10 минут
do $$ declare i int; begin
  for i in 1..9 loop
    perform set_config('request.jwt.claims', '{"role":"anon"}', true);
    insert into public.table_orders (id, venue_id, table_id, data, status)
      values ('lim' || i || 'xxxx', 'circus', 'Ф1', '{}', 'new');
  end loop;
end $$;
select t.run('лимит: десятый заказ со стола проходит', 'anon',
  format($q$ select public.table_guest_put(%L::jsonb) $q$, t.ord('lim10xxx', 'Ф1', 'Чай', 1)), '^ok:1$');
select t.run('лимит: одиннадцатый — отказ', 'anon',
  format($q$ select public.table_guest_put(%L::jsonb) $q$, t.ord('lim11xxx', 'Ф1', 'Чай', 1)), 'oryn_limit_table');
delete from public.table_orders where table_id = 'Ф1';

-- «не робот»
insert into private.settings values ('turnstile_secret', 'x');
select t.run('токен «не робот» нужен', 'anon',
  format($q$ select public.table_guest_put(%L::jsonb) $q$, t.ord('ord00006', 'Д7', 'Чай', 1)), 'oryn_not_human');
select t.run('с настоящим токеном проходит', 'anon',
  format($q$ select public.table_guest_put(%L::jsonb) $q$, (t.ord('ord00007', 'Д7', 'Чай', 1)::jsonb || '{"humanToken":"good-token-123"}')::text), '^ok:1$');
select t.eq('токен в заказе не сохранён', (select data::text like '%good-token%' from public.table_orders where id = 'ord00007'), false);
delete from private.settings where key = 'turnstile_secret';

-- ---------------------------------------------------------------- ГОСТЬ: ВЫЗОВЫ
select t.run('гость: зовёт официанта', 'anon',
  $q$ select public.table_guest_put('{"kind":"call","venueId":"circus","call":{"id":"call0001","table":"Д5","kind":"waiter"}}') $q$, '^ok:1$');
select t.run('гость: просит счёт с чаевыми', 'anon',
  $q$ select public.table_guest_put('{"kind":"call","venueId":"circus","call":{"id":"call0002","table":"Д5","kind":"bill","pay":"kaspi","tip":500,"tipPct":10,"amount":5000,"split":"поровну"}}') $q$, '^ok:1$');
select t.run('гость: чужой вид вызова — отказ', 'anon',
  $q$ select public.table_guest_put('{"kind":"call","venueId":"circus","call":{"id":"call0003","table":"Д5","kind":"hack"}}') $q$, 'bad call');
select t.run('гость: «done» и «going» через вызов не проставить', 'anon',
  $q$ select public.table_guest_put('{"kind":"call","venueId":"circus","call":{"id":"call0004","table":"Д8","kind":"waiter","done":true,"going":true}}') $q$, '^ok:1$');
select t.eq('…вызов открыт', (select (data->>'done')::boolean or data ? 'going' from public.table_calls where id = 'call0004'), false);

-- ---------------------------------------------------------------- ГОСТЬ: ЧТЕНИЕ И ЗАКРЫТЫЕ ТАБЛИЦЫ
select t.run('гость: таблицы напрямую читать нельзя', 'anon', 'select * from public.table_orders', 'permission denied');
select t.run('гость: вызовы напрямую читать нельзя', 'anon', 'select * from public.table_calls', 'permission denied');
select t.run('гость: напрямую записать нельзя', 'anon',
  $q$ insert into public.table_orders (id, venue_id, table_id, data, status) values ('hack0001', 'circus', '1', '{}', 'cooking') $q$, 'permission denied');
select t.eq('гость видит заказы своего стола', jsonb_array_length((public.table_guest_get('circus', 'Д5')->'orders')), 1);
select t.eq('…и свои вызовы', jsonb_array_length((public.table_guest_get('circus', 'Д5')->'calls')), 2);
select t.eq('…чужой стол не показывается', jsonb_array_length((public.table_guest_get('circus', 'Д6')->'orders')), 1);
select t.eq('предзаказы по номеру брони', jsonb_array_length((public.table_guest_get('circus', null, 'bk1')->'orders')), 1);
select t.eq('без стола и брони ничего', public.table_guest_get('circus', null, null)->'orders', '[]'::jsonb);

-- ---------------------------------------------------------------- ПЕРСОНАЛ
select t.run('хостес/официант: список по своему заведению', 'hostess',
  $q$ select public.table_staff_list('circus') $q$, '^ok:1$');
select t.eq('…в базе четыре заказа', (select count(*) from public.table_orders where venue_id = 'circus'), 4::bigint);
select t.run('чужой сотрудник список не видит', 'other', $q$ select public.table_staff_list('circus') $q$, 'forbidden');
select t.run('гость список не видит', 'anon', $q$ select public.table_staff_list('circus') $q$, 'permission denied|forbidden');
select t.run('официант принимает заказ на кухню', 'hostess', $q$
  select public.table_staff_put(jsonb_build_object('kind','order','venueId','circus','order',
    (select data || '{"status":"cooking","at_cooking":1767000000000}'::jsonb from public.table_orders where id = 'ord00001'))) $q$, '^ok:1$');
select t.eq('…статус «готовится»', (select status from public.table_orders where id = 'ord00001'), 'cooking');
select t.run('кухня отмечает блюдо готовым', 'hostess', $q$
  select public.table_staff_put(jsonb_build_object('kind','order','venueId','circus','order',
    (select jsonb_set(data, '{items,0,ready}', '1767000100000') || '{"status":"ready"}'::jsonb from public.table_orders where id = 'ord00001'))) $q$, '^ok:1$');
select t.run('официант с устаревшего экрана шлёт заказ без отметки «готово»', 'hostess', $q$
  select public.table_staff_put(jsonb_build_object('kind','order','venueId','circus','order',
    jsonb_build_object('id','ord00001','table','Д5','status','cooking','items','[{"name":"Борщ","qty":2,"price":2500}]'::jsonb))) $q$, '^ok:1$');
select t.eq('…отметка «готово» не стёрлась', (select data->'items'->0->>'ready' from public.table_orders where id = 'ord00001'), '1767000100000');
select t.run('кухня: «забрали» → подано', 'hostess', $q$
  select public.table_staff_put(jsonb_build_object('kind','order','venueId','circus','order',
    (select jsonb_set(data, '{items,0,taken}', '1767000200000') || '{"status":"served"}'::jsonb from public.table_orders where id = 'ord00001'))) $q$, '^ok:1$');
select t.run('подан → обратно «готовится» не вернуть', 'hostess', $q$
  select public.table_staff_put(jsonb_build_object('kind','order','venueId','circus','order',
    (select data || '{"status":"cooking"}'::jsonb from public.table_orders where id = 'ord00001'))) $q$, '^ok:1$');
select t.eq('…остался «подан»', (select status from public.table_orders where id = 'ord00001'), 'served');
select t.run('чужой сотрудник заказ не меняет', 'other', $q$
  select public.table_staff_put('{"kind":"order","venueId":"circus","order":{"id":"ord00001","table":"Д5","status":"new","items":[]}}') $q$, 'forbidden');
select t.run('чужой сотрудник не пишет в своё заведение чужой заказ', 'other', $q$
  select public.table_staff_put('{"kind":"order","venueId":"other","order":{"id":"ord00001","table":"Д5","status":"cooking","items":[]}}') $q$, '^ok:1$');
select t.eq('…заказ circus не затронут', (select status from public.table_orders where id = 'ord00001' and venue_id = 'circus'), 'served');
select t.run('официант: «иду» по вызову', 'hostess', $q$
  select public.table_staff_put('{"kind":"call","venueId":"circus","call":{"id":"call0001","table":"Д5","kind":"waiter","going":true,"goingAt":1767000300000,"done":false}}') $q$, '^ok:1$');
select t.run('гость уже в работе: повторное нажатие вызов не сбрасывает', 'anon',
  $q$ select public.table_guest_put('{"kind":"call","venueId":"circus","call":{"id":"call0001","table":"Д5","kind":"waiter"}}') $q$, '^ok:1$');
select t.eq('…«иду» осталось', (select (data->>'going')::boolean from public.table_calls where id = 'call0001'), true);
select t.run('официант закрывает стол', 'hostess',
  $q$ select public.table_staff_put('{"kind":"close","venueId":"circus","table":"Д5","at":1767000400000}') $q$, '^ok:1$');
select t.eq('…вызовы стола закрыты', (select bool_and(done) from public.table_calls where table_id = 'Д5'), true);
select t.eq('…гость видит время закрытия', (public.table_guest_get('circus', 'Д5')->>'closed')::bigint, 1767000400000::bigint);
select t.run('чужой сотрудник стол не закрывает', 'other',
  $q$ select public.table_staff_put('{"kind":"close","venueId":"circus","table":"Д6","at":1}') $q$, 'forbidden');
select t.run('гость стол не закрывает', 'anon',
  $q$ select public.table_staff_put('{"kind":"close","venueId":"circus","table":"Д6","at":1}') $q$, 'permission denied|forbidden');

-- ---------------------------------------------------------------- СПАМ ВЫЗОВАМИ
delete from public.table_calls;
insert into public.table_calls (id, venue_id, table_id, data)
  select 'flood' || lpad(g::text, 4, '0'), 'circus', 'x' || g, '{}' from generate_series(1, 59) g;
select t.run('лимит заведения: 60-й вызов проходит', 'anon',
  $q$ select public.table_guest_put('{"kind":"call","venueId":"circus","call":{"id":"call0060","table":"Д5","kind":"waiter"}}') $q$, '^ok:1$');
select t.run('лимит заведения: 61-й с выдуманного стола — отказ', 'anon',
  $q$ select public.table_guest_put('{"kind":"call","venueId":"circus","call":{"id":"call0061","table":"zz","kind":"waiter"}}') $q$, 'oryn_limit_venue');
select t.run('…а повтор уже принятого вызова проходит', 'anon',
  $q$ select public.table_guest_put('{"kind":"call","venueId":"circus","call":{"id":"call0060","table":"Д5","kind":"waiter"}}') $q$, '^ok:1$');
delete from public.table_calls;
do $$ begin
  if to_regclass('public.venue_hall') is null then
    create table public.venue_hall (venue_id text primary key, data jsonb not null);
    create temp table _hall_stub (x int);
  end if;
end $$;
insert into public.venue_hall (venue_id, data) values ('circus', '[{"id":"Д5"}]');
select t.run('свой план зала: вызов с настоящего стола проходит', 'anon',
  $q$ select public.table_guest_put('{"kind":"call","venueId":"circus","call":{"id":"call0070","table":"Д5","kind":"waiter"}}') $q$, '^ok:1$');
select t.run('свой план зала: вызов с несуществующего стола — отказ', 'anon',
  $q$ select public.table_guest_put('{"kind":"call","venueId":"circus","call":{"id":"call0071","table":"zz","kind":"waiter"}}') $q$, 'oryn_bad_table');
delete from public.venue_hall where venue_id = 'circus';
delete from public.table_calls;
do $$ begin
  if to_regclass('pg_temp._hall_stub') is not null then drop table public.venue_hall; end if;
end $$;

-- ---------------------------------------------------------------- ИТОГ
\o
\pset format unaligned
\pset tuples_only on
select case when ok then 'PASS  ' else 'FAIL  ' end || name || case when ok then '' else '   → получили: ' || left(got, 160) end
  from t.results order by n;
select E'\nИтого (заказы со стола): ' || count(*) filter (where ok) || ' из ' || count(*) || ' проверок пройдено' from t.results;
do $$ begin
  if exists (select 1 from t.results where not ok) then raise exception 'Есть проваленные проверки'; end if;
end $$;
