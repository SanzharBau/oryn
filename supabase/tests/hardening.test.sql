-- ============================================================================
-- Проверки hardening.sql: «не робот», только подключённые заведения,
-- сумму предзаказа считает сервер, номер заказа нельзя угадать,
-- в Telegram не уходит телефон целиком. Запуск: supabase/tests/run-local.sh
-- (идёт после security.test.sql и пользуется его функциями t.run / t.eq)
-- ============================================================================
\set ON_ERROR_STOP 1
set client_min_messages = warning;
truncate t.results restart identity;
\o /dev/null

-- лимит «30 заявок за 10 минут» уже выбран тестами security.test.sql — сдвигаем их в прошлое
update public.bookings set created_at = now() - interval '2 days';

-- Cloudflare в тесте не спрашиваем: настоящим считается только токен good-token-123
create or replace function private.turnstile_verify(p_token text, p_secret text) returns boolean
language sql as $$ select p_token = 'good-token-123' $$;

-- ---------------------------------------------------------------- ТЕЛЕГРАМ
select t.eq('Telegram: в сообщении только хвост телефона',
  (select body->>'text' like '%тел. …0001%' and body->>'text' not like '%701 000 00 01%'
     from net.calls where body->>'text' like '%Айгерим%' order by id limit 1), true);
select t.eq('хвост телефона: пустой номер не ломает сообщение', private.phone_tail(null), '');

-- ---------------------------------------------------------------- ТОЛЬКО ПОДКЛЮЧЁННЫЕ ЗАВЕДЕНИЯ
select t.run('бронь в неподключённое заведение отклонена', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at)
  values ('nobody', current_date, '20:00', 2, 'Бот', '+7 701 555 00 01', now())
$q$, 'oryn_venue_closed');

-- ---------------------------------------------------------------- «НЕ РОБОТ» ВЫКЛЮЧЕН (нет ключа)
select t.run('без ключа Turnstile бронь проходит как раньше', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at)
  values ('circus', current_date + 3, '13:00', 2, 'Гость', '+7 701 555 00 02', now())
$q$, '^ok:1$');

-- ---------------------------------------------------------------- «НЕ РОБОТ» ВКЛЮЧЁН
insert into private.settings values ('turnstile_secret', 'test-secret')
  on conflict (key) do update set value = excluded.value;

select t.run('бронь без токена «не робот» отклонена', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at)
  values ('circus', current_date + 3, '14:00', 2, 'Бот', '+7 701 555 00 03', now())
$q$, 'oryn_not_human');
select t.run('бронь с поддельным токеном отклонена', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at, human_token)
  values ('circus', current_date + 3, '14:00', 2, 'Бот', '+7 701 555 00 03', now(), 'fake-token-000')
$q$, 'oryn_not_human');
select t.run('бронь с настоящим токеном проходит', 'anon', $q$
  insert into public.bookings (id, venue_id, date, time, guests, name, phone, consent_at, human_token)
  values ('cccccccc-0000-0000-0000-0000000000c1', 'circus', current_date + 3, '15:00', 2, 'Человек', '+7 701 555 00 04', now(), 'good-token-123')
$q$, '^ok:1$');
select t.eq('токен в базе не хранится',
  (select human_token from public.bookings where id = 'cccccccc-0000-0000-0000-0000000000c1'), null::text);
select t.run('хостес добавляет бронь по телефону без токена', 'hostess', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, source)
  values ('circus', current_date + 3, '16:00', 2, 'По звонку', '+7 701 555 00 05', 'phone')
$q$, '^ok:1$');

-- ---------------------------------------------------------------- ПРЕДЗАКАЗ
select t.run('заказ с угадываемым номером отклонён', 'anon', $q$
  select public.preorder_guest_put('{"id":"omj5k2x1a","venueId":"circus","phone":"+77015550006","payment":"pickup","items":[{"name":"Борщ","qty":1,"price":"100 ₸"}],"total":100,"humanToken":"good-token-123"}')
$q$, 'oryn_bad_id');
select t.run('заказ в неподключённое заведение отклонён', 'anon', $q$
  select public.preorder_guest_put('{"id":"o0123456789abcdef0123456789abcdef","venueId":"nobody","phone":"+77015550006","payment":"pickup","items":[{"name":"Борщ","qty":1}],"humanToken":"good-token-123"}')
$q$, 'oryn_venue_closed');
select t.run('заказ без токена «не робот» отклонён', 'anon', $q$
  select public.preorder_guest_put('{"id":"o0123456789abcdef0123456789abcdef","venueId":"circus","phone":"+77015550006","payment":"pickup","items":[{"name":"Борщ","qty":1}]}')
$q$, 'oryn_not_human');
select t.run('заказ, пока меню не загружено, отклонён', 'anon', $q$
  select public.preorder_guest_put('{"id":"o0123456789abcdef0123456789abcdef","venueId":"circus","phone":"+77015550006","payment":"pickup","items":[{"name":"Борщ","qty":1}],"humanToken":"good-token-123"}')
$q$, 'oryn_menu_missing');

insert into public.menu_prices values ('circus', 'Борщ', 2500), ('circus', 'Чай', 800);

select t.run('гость: читать меню с ценами напрямую нельзя', 'anon', 'select * from public.menu_prices', 'permission denied');
select t.run('чужой сотрудник не меняет меню', 'other', $q$update public.menu_prices set price = 1 where venue_id = 'circus'$q$, '^ok:0$');
select t.run('свой менеджер меняет меню', 'manager', $q$update public.menu_prices set price = 800 where venue_id = 'circus' and name = 'Чай'$q$, '^ok:1$');

select t.run('блюдо не из меню — отказ', 'anon', $q$
  select public.preorder_guest_put('{"id":"o0123456789abcdef0123456789abcdef","venueId":"circus","phone":"+77015550006","payment":"pickup","items":[{"name":"Икра","qty":1,"price":"1 ₸"}],"humanToken":"good-token-123"}')
$q$, 'oryn_unknown_item');
select t.run('нулевое количество — отказ', 'anon', $q$
  select public.preorder_guest_put('{"id":"o0123456789abcdef0123456789abcdef","venueId":"circus","phone":"+77015550006","payment":"pickup","items":[{"name":"Борщ","qty":0}],"humanToken":"good-token-123"}')
$q$, 'oryn_bad_qty');
select t.run('заказ с подделанной суммой принимается…', 'anon', $q$
  select public.preorder_guest_put('{"id":"o0123456789abcdef0123456789abcdef","venueId":"circus","phone":"+77015550006","payment":"pickup","items":[{"name":"Борщ","qty":2,"price":"1 ₸"},{"name":"Чай","qty":1,"price":"1 ₸"}],"total":3,"readyAt":1797000000000,"humanToken":"good-token-123"}')
$q$, '^ok:1$');
select t.eq('…но сумму пересчитал сервер: 2×2500 + 800',
  (select (data->>'total')::int from public.preorders where id = 'o0123456789abcdef0123456789abcdef'), 5800);
select t.eq('…и цену блюда тоже',
  (select data->'items'->0->>'price' from public.preorders where id = 'o0123456789abcdef0123456789abcdef'), '2500 ₸');
select t.eq('…токен в заказе не сохранён',
  (select data ? 'humanToken' from public.preorders where id = 'o0123456789abcdef0123456789abcdef'), false);
select t.eq('Telegram о заказе: только хвост телефона',
  (select private.preorder_message(p, 'new') like '%тел. …0006%' and private.preorder_message(p, 'new') not like '%77015550006%'
     from public.preorders p where id = 'o0123456789abcdef0123456789abcdef'), true);
select t.run('гость отменяет свой заказ без нового токена', 'anon', $q$
  select public.preorder_guest_put('{"id":"o0123456789abcdef0123456789abcdef","venueId":"circus","status":"cancelled"}')
$q$, '^ok:1$');
select t.eq('…заказ отменён',
  (select status from public.preorders where id = 'o0123456789abcdef0123456789abcdef'), 'cancelled');

delete from private.settings where key = 'turnstile_secret';

-- ---------------------------------------------------------------- ИТОГ
\o
\pset format unaligned
\pset tuples_only on
select case when ok then 'PASS  ' else 'FAIL  ' end || name || case when ok then '' else '   → получили: ' || left(got, 160) end
  from t.results order by n;
select E'\nИтого (защита перед пилотом): ' || count(*) filter (where ok) || ' из ' || count(*) || ' проверок пройдено' from t.results;
do $$ begin
  if exists (select 1 from t.results where not ok) then raise exception 'Есть проваленные проверки защиты'; end if;
end $$;
