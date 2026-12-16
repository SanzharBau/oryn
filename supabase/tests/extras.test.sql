-- ============================================================================
-- Проверки preorder-extras.sql: пауза, стоп-лист, лимит заказов на слот,
-- занятые слоты без личных данных. Запуск: supabase/tests/run-local.sh
-- (идёт после hardening.test.sql и пользуется его функциями t.run / t.eq)
-- ============================================================================
\set ON_ERROR_STOP 1
set client_min_messages = warning;
truncate t.results restart identity;
\o /dev/null

create or replace function private.turnstile_verify(p_token text, p_secret text) returns boolean
language sql as $$ select p_token = 'good-token-123' $$;
delete from private.settings where key = 'turnstile_secret';
delete from public.preorders;
delete from public.preorder_settings;

create or replace function t.po(p_id text, p_item text, p_ready bigint) returns text
language sql as $$
  select jsonb_build_object('id', p_id, 'venueId', 'circus', 'phone', '+77015550077', 'payment', 'pickup',
    'readyAt', p_ready, 'items', jsonb_build_array(jsonb_build_object('name', p_item, 'qty', 1)))::text
$$;
-- время прихода: через 40 минут, в начале 10-минутного слота
create or replace function t.slot0() returns bigint language sql as $$
  select (((extract(epoch from now()) * 1000)::bigint + 40 * 60000) / 600000) * 600000 + 60000
$$;

-- ---------------------------------------------------------------- БЕЗ ПРАВИЛ
select t.run('без правил кафе заказ проходит', 'anon',
  format($q$ select public.preorder_guest_put(%L::jsonb) $q$, t.po('o0000000000000000000000000000000a', 'Борщ', t.slot0())), '^ok');

-- ---------------------------------------------------------------- ПАУЗА
insert into public.preorder_settings values ('circus', '{"paused": true}');
select t.run('пауза: заказ отклонён сервером', 'anon',
  format($q$ select public.preorder_guest_put(%L::jsonb) $q$, t.po('o0000000000000000000000000000000b', 'Борщ', t.slot0())), 'oryn_paused');
update public.preorder_settings set data = '{"paused": false, "stop": ["Борщ"]}' where venue_id = 'circus';

-- ---------------------------------------------------------------- СТОП-ЛИСТ
select t.run('стоп-лист: блюда нет — заказ отклонён', 'anon',
  format($q$ select public.preorder_guest_put(%L::jsonb) $q$, t.po('o0000000000000000000000000000000c', 'Борщ', t.slot0())), 'oryn_item_stopped');
select t.run('стоп-лист: другое блюдо заказать можно', 'anon',
  format($q$ select public.preorder_guest_put(%L::jsonb) $q$, t.po('o0000000000000000000000000000000d', 'Чай', t.slot0())), '^ok');

-- ---------------------------------------------------------------- ЛИМИТ НА СЛОТ
delete from public.preorders;
update public.preorder_settings set data = '{"slotCap": 2}' where venue_id = 'circus';
select t.run('слот: первый заказ', 'anon',
  format($q$ select public.preorder_guest_put(%L::jsonb) $q$, t.po('o00000000000000000000000000000001', 'Чай', t.slot0())), '^ok');
select t.run('слот: второй заказ', 'anon',
  format($q$ select public.preorder_guest_put(%L::jsonb) $q$, t.po('o00000000000000000000000000000002', 'Чай', t.slot0() + 120000)), '^ok');
select t.run('слот: третий в тот же слот отклонён', 'anon',
  format($q$ select public.preorder_guest_put(%L::jsonb) $q$, t.po('o00000000000000000000000000000003', 'Чай', t.slot0() + 240000)), 'oryn_slot_full');
select t.run('слот: соседний слот свободен', 'anon',
  format($q$ select public.preorder_guest_put(%L::jsonb) $q$, t.po('o00000000000000000000000000000004', 'Чай', t.slot0() + 600000)), '^ok');
update public.preorders set status = 'cancelled', data = jsonb_set(data, '{status}', '"cancelled"') where id = 'o00000000000000000000000000000001';
select t.run('слот: отменённый заказ место освободил', 'anon',
  format($q$ select public.preorder_guest_put(%L::jsonb) $q$, t.po('o00000000000000000000000000000005', 'Чай', t.slot0() + 300000)), '^ok');

-- ---------------------------------------------------------------- ВРЕМЯ
select t.run('время прихода через трое суток отклонено', 'anon',
  format($q$ select public.preorder_guest_put(%L::jsonb) $q$, t.po('o00000000000000000000000000000006', 'Чай', (extract(epoch from now()) * 1000)::bigint + 72 * 3600000)), 'oryn_bad_time');

-- ---------------------------------------------------------------- ЗАНЯТЫЕ СЛОТЫ
select t.eq('слоты: гость видит только времена (числа)',
  (select bool_and(jsonb_typeof(x) = 'number') from jsonb_array_elements(public.preorder_slots('circus')) x), true);
select t.eq('слоты: считаются активные заказы',
  jsonb_array_length(public.preorder_slots('circus')), 3);
select t.eq('слоты: чужое заведение пусто', public.preorder_slots('nobody'), '[]'::jsonb);

\o
\pset format unaligned
\pset tuples_only on
select case when ok then 'PASS  ' else 'FAIL  ' end || name || case when ok then '' else '   → получили: ' || left(got, 160) end
  from t.results order by n;
select E'\nИтого (правила кафе): ' || count(*) filter (where ok) || ' из ' || count(*) || ' проверок пройдено' from t.results;
do $$ begin
  if exists (select 1 from t.results where not ok) then raise exception 'Есть проваленные проверки'; end if;
end $$;
