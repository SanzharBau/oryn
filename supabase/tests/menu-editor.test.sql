-- ============================================================================
-- Проверки menu-editor.sql: кто может менять меню, что видят гости, как цены
-- попадают в проверку заказов. Запуск: supabase/tests/run-local.sh
-- ============================================================================
\set ON_ERROR_STOP 1
set client_min_messages = warning;
truncate t.results restart identity;
\o /dev/null
delete from public.venue_menu; delete from public.menu_prices;
delete from public.table_orders; delete from private.settings where key = 'turnstile_secret';

create or replace function t.menu(p_dishes text) returns text language sql as $$
  select '[{"section":"Супы","items":' || p_dishes || '}]'
$$;

-- ---------------------------------------------------------------- ДО СОХРАНЕНИЯ
select t.eq('своего меню нет — гость получает пусто', public.venue_menu_get('circus'), null::jsonb);

-- ---------------------------------------------------------------- КТО МОЖЕТ ПИСАТЬ
select t.run('гость меню не меняет', 'anon',
  format($q$ select public.venue_menu_put('circus', %L::jsonb) $q$, t.menu('[{"name":"Борщ","price":"2500 ₸"}]')), 'forbidden|permission denied');
select t.run('хостес меню не меняет', 'hostess',
  format($q$ select public.venue_menu_put('circus', %L::jsonb) $q$, t.menu('[{"name":"Борщ","price":"2500 ₸"}]')), 'forbidden');
select t.run('чужой владелец меню circus не меняет', 'other',
  format($q$ select public.venue_menu_put('circus', %L::jsonb) $q$, t.menu('[{"name":"Борщ","price":"2500 ₸"}]')), 'forbidden');
select t.run('менеджер меняет меню', 'manager',
  format($q$ select public.venue_menu_put('circus', %L::jsonb) $q$, t.menu('[{"name":"Борщ","price":"2 500 ₸","stop":false},{"name":"Чай","price":800}]')), '^ok:1$');

-- ---------------------------------------------------------------- ПОСЛЕ СОХРАНЕНИЯ
select t.eq('гость видит новое меню', jsonb_array_length(public.venue_menu_get('circus')->0->'items'), 2);
select t.eq('цена борща попала в menu_prices', (select price from public.menu_prices where venue_id = 'circus' and name = 'Борщ'), 2500);
select t.eq('цена, заданная числом, тоже', (select price from public.menu_prices where venue_id = 'circus' and name = 'Чай'), 800);
select t.run('гость: таблицу меню напрямую читать нельзя', 'anon', 'select * from public.venue_menu', 'permission denied');
select t.run('хостес: меню читает (свой заведение)', 'hostess', 'select * from public.venue_menu', '^ok:1$');
select t.run('чужой сотрудник: меню circus не видит', 'other', 'select * from public.venue_menu', '^ok:0$');
select t.run('напрямую записать нельзя', 'manager',
  $q$ insert into public.venue_menu (venue_id, data) values ('circus', '[]') on conflict (venue_id) do update set data = '[]' $q$, 'permission denied');

-- заказ со стола считается по новым ценам
insert into private.settings values ('turnstile_secret', 'x');
delete from private.settings where key = 'turnstile_secret';
select t.run('заказ со стола: блюдо из нового меню принимается', 'anon',
  $q$ select public.table_guest_put('{"kind":"order","venueId":"circus","order":{"id":"menu0001","table":"Д1","items":[{"name":"Борщ","qty":2}]}}') $q$, '^ok:1$');
select t.eq('…сумма по цене из редактора', (select (data->'items'->0->>'price')::int from public.table_orders where id = 'menu0001'), 2500);

-- меняем цену и убираем блюдо
select t.run('менеджер поднимает цену борща и убирает чай', 'manager',
  format($q$ select public.venue_menu_put('circus', %L::jsonb) $q$, t.menu('[{"name":"Борщ","price":"3000 ₸"}]')), '^ok:1$');
select t.eq('цена обновилась', (select price from public.menu_prices where venue_id = 'circus' and name = 'Борщ'), 3000);
select t.eq('убранного блюда в ценах нет', (select count(*) from public.menu_prices where venue_id = 'circus' and name = 'Чай'), 0::bigint);
select t.run('убранное блюдо заказать нельзя', 'anon',
  $q$ select public.table_guest_put('{"kind":"order","venueId":"circus","order":{"id":"menu0002","table":"Д1","items":[{"name":"Чай","qty":1}]}}') $q$, 'oryn_unknown_item');

-- ---------------------------------------------------------------- ПРОВЕРКА ДАННЫХ
select t.run('одинаковые названия — отказ', 'manager',
  format($q$ select public.venue_menu_put('circus', %L::jsonb) $q$, t.menu('[{"name":"Борщ","price":"1 ₸"},{"name":"Борщ","price":"2 ₸"}]')), 'oryn_duplicate_name');
select t.run('нет цены — отказ', 'manager',
  format($q$ select public.venue_menu_put('circus', %L::jsonb) $q$, t.menu('[{"name":"Борщ","price":""}]')), 'oryn_bad_price');
select t.run('пустое название — отказ', 'manager',
  format($q$ select public.venue_menu_put('circus', %L::jsonb) $q$, t.menu('[{"name":"","price":"5 ₸"}]')), 'oryn_bad_dish');
select t.run('пустое меню — отказ', 'manager',
  format($q$ select public.venue_menu_put('circus', %L::jsonb) $q$, t.menu('[]')), 'oryn_bad_menu');
select t.run('не массив — отказ', 'manager', $q$ select public.venue_menu_put('circus', '{"a":1}') $q$, 'oryn_bad_menu');
select t.eq('после отказов меню прежнее', (select price from public.menu_prices where venue_id = 'circus' and name = 'Борщ'), 3000);

-- ---------------------------------------------------------------- ФОТО БЛЮД
select t.run('маленькое фото-JPEG принимается', 'manager',
  format($q$ select public.venue_menu_put('circus', %L::jsonb) $q$, t.menu('[{"name":"Борщ","price":"3000 ₸","photo":"data:image/jpeg;base64,/9j/4AAQSkZJRg=="}]')), '^ok:1$');
select t.run('путь media/… принимается', 'manager',
  format($q$ select public.venue_menu_put('circus', %L::jsonb) $q$, t.menu('[{"name":"Борщ","price":"3000 ₸","photo":"media/dish-burger.jpg"}]')), '^ok:1$');
select t.run('javascript: в фото — отказ', 'manager',
  format($q$ select public.venue_menu_put('circus', %L::jsonb) $q$, t.menu('[{"name":"Борщ","price":"3000 ₸","photo":"javascript:alert(1)"}]')), 'oryn_bad_photo');
select t.run('внешний адрес в фото — отказ', 'manager',
  format($q$ select public.venue_menu_put('circus', %L::jsonb) $q$, t.menu('[{"name":"Борщ","price":"3000 ₸","photo":"https://evil.example/x.jpg"}]')), 'oryn_bad_photo');
select t.run('слишком большое фото — отказ', 'manager',
  format($q$ select public.venue_menu_put('circus', %L::jsonb) $q$, t.menu('[{"name":"Борщ","price":"3000 ₸","photo":"data:image/jpeg;base64,' || repeat('A', 71000) || '"}]')), 'oryn_bad_photo');

-- ---------------------------------------------------------------- ВЕРНУТЬ КАК БЫЛО
select t.run('хостес меню не сбрасывает', 'hostess', $q$ select public.venue_menu_reset('circus') $q$, 'forbidden');
select t.run('менеджер возвращает меню из venues.js', 'manager', $q$ select public.venue_menu_reset('circus') $q$, '^ok:1$');
select t.eq('своего меню снова нет', public.venue_menu_get('circus'), null::jsonb);

\o
\pset format unaligned
\pset tuples_only on
select case when ok then 'PASS  ' else 'FAIL  ' end || name || case when ok then '' else '   → получили: ' || left(got, 160) end
  from t.results order by n;
select E'\nИтого (редактор меню): ' || count(*) filter (where ok) || ' из ' || count(*) || ' проверок пройдено' from t.results;
do $$ begin
  if exists (select 1 from t.results where not ok) then raise exception 'Есть проваленные проверки'; end if;
end $$;
