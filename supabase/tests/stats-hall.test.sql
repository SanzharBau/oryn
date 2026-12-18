-- ============================================================================
-- Проверки site-stats.sql (счётчики посещений) и hall-editor.sql (столы зала).
-- Запуск: supabase/tests/run-local.sh
-- ============================================================================
\set ON_ERROR_STOP 1
set client_min_messages = warning;
truncate t.results restart identity;
\o /dev/null
delete from public.visit_counts; delete from public.venue_hall; delete from public.bookings;

-- ---------------------------------------------------------------- ПОСЕЩЕНИЯ
select t.run('гость: посещение записывается', 'anon', $q$ select public.track_visit('circus', 'hall') $q$, '^ok:1$');
select t.run('…ещё раз', 'anon', $q$ select public.track_visit('circus', 'hall') $q$, '^ok:1$');
select t.run('…форма брони', 'anon', $q$ select public.track_visit('circus', 'form') $q$, '^ok:1$');
select t.eq('счётчик страницы = 2', (select n from public.visit_counts where venue_id = 'circus' and page = 'hall'), 2);
select t.run('чужая страница — отказ', 'anon', $q$ select public.track_visit('circus', 'admin') $q$, 'oryn_bad_page');
select t.run('неизвестное заведение не считается', 'anon', $q$ select public.track_visit('nosuch', 'hall') $q$, '^ok:1$');
select t.eq('…и строки для него нет', (select count(*) from public.visit_counts where venue_id = 'nosuch'), 0::bigint);
select t.run('гость: таблицу счётчиков читать нельзя', 'anon', 'select * from public.visit_counts', 'permission denied');
select t.run('гость: отчёт не читает', 'anon', $q$ select * from public.visit_stats('circus', '2000-01-01') $q$, 'forbidden|permission denied');
select t.run('хостес: отчёт не читает', 'hostess', $q$ select * from public.visit_stats('circus', '2000-01-01') $q$, 'forbidden');
select t.run('менеджер: отчёт читает', 'manager', $q$ select * from public.visit_stats('circus', '2000-01-01') $q$, '^ok:2$');
select t.run('чужой менеджер: отчёт circus не видит', 'other', $q$ select * from public.visit_stats('circus', '2000-01-01') $q$, 'forbidden');

-- ---------------------------------------------------------------- СТОЛЫ
create or replace function t.hall(p_tables text) returns text language sql as $$ select '[' || p_tables || ']' $$;
select t.eq('своего плана нет — гость получает пусто', public.venue_hall_get('circus'), null::jsonb);
select t.run('гость план не меняет', 'anon',
  format($q$ select public.venue_hall_put('circus', %L::jsonb) $q$, t.hall('{"id":"A1","seats":4,"shape":"round","x":100,"y":100}')), 'forbidden|permission denied');
select t.run('хостес план не меняет', 'hostess',
  format($q$ select public.venue_hall_put('circus', %L::jsonb) $q$, t.hall('{"id":"A1","seats":4,"shape":"round","x":100,"y":100}')), 'forbidden');
select t.run('чужой менеджер план circus не меняет', 'other',
  format($q$ select public.venue_hall_put('circus', %L::jsonb) $q$, t.hall('{"id":"A1","seats":4,"shape":"round","x":100,"y":100}')), 'forbidden');
select t.run('менеджер сохраняет план', 'manager',
  format($q$ select public.venue_hall_put('circus', %L::jsonb) $q$, t.hall('{"id":"A1","seats":4,"shape":"round","x":100,"y":100,"zone":"center","tags":["тихо"]},{"id":"A2","seats":2,"shape":"rect","x":300,"y":200}')), '^ok:1$');
select t.eq('гость видит два стола', jsonb_array_length(public.venue_hall_get('circus')), 2);
select t.run('гость: таблицу плана читать нельзя', 'anon', 'select * from public.venue_hall', 'permission denied');
select t.run('напрямую записать нельзя', 'manager',
  $q$ insert into public.venue_hall (venue_id, data) values ('circus', '[]') on conflict (venue_id) do update set data = '[]' $q$, 'permission denied');

-- ---------------------------------------------------------------- ПРОВЕРКА ДАННЫХ
select t.run('одинаковые номера — отказ', 'manager',
  format($q$ select public.venue_hall_put('circus', %L::jsonb) $q$, t.hall('{"id":"A1","seats":4,"shape":"round","x":1,"y":1},{"id":"A1","seats":2,"shape":"round","x":9,"y":9}')), 'oryn_duplicate_table');
select t.run('пустой номер — отказ', 'manager',
  format($q$ select public.venue_hall_put('circus', %L::jsonb) $q$, t.hall('{"id":"","seats":4,"shape":"round","x":1,"y":1}')), 'oryn_bad_table_id');
select t.run('номер длиннее 12 знаков — отказ', 'manager',
  format($q$ select public.venue_hall_put('circus', %L::jsonb) $q$, t.hall('{"id":"1234567890123","seats":4,"shape":"round","x":1,"y":1}')), 'oryn_bad_table_id');
select t.run('неизвестная форма — отказ', 'manager',
  format($q$ select public.venue_hall_put('circus', %L::jsonb) $q$, t.hall('{"id":"A1","seats":4,"shape":"hex","x":1,"y":1}')), 'oryn_bad_shape');
select t.run('0 мест — отказ', 'manager',
  format($q$ select public.venue_hall_put('circus', %L::jsonb) $q$, t.hall('{"id":"A1","seats":0,"shape":"round","x":1,"y":1}')), 'oryn_bad_seats');
select t.run('стол за краем зала — отказ', 'manager',
  format($q$ select public.venue_hall_put('circus', %L::jsonb) $q$, t.hall('{"id":"A1","seats":4,"shape":"round","x":5000,"y":1}')), 'oryn_bad_position');
select t.run('пустой план — отказ', 'manager', $q$ select public.venue_hall_put('circus', '[]') $q$, 'oryn_bad_hall');
select t.run('не массив — отказ', 'manager', $q$ select public.venue_hall_put('circus', '{"a":1}') $q$, 'oryn_bad_hall');
select t.eq('после отказов план прежний', jsonb_array_length(public.venue_hall_get('circus')), 2);

-- ---------------------------------------------------------------- БРОНИ НА УБРАННЫЙ СТОЛ
insert into public.bookings (venue_id, table_id, date, time, guests, name, phone, consent_at)
  values ('circus', 'A2', current_date + 3, '19:00', 2, 'Тест', '+77010000000', now());
select t.run('убираем A2: сервер говорит, что на него есть бронь', 'manager',
  format($q$ select 1 where (public.venue_hall_put('circus', %L::jsonb) ->> 'orphaned')::int = 1 $q$, t.hall('{"id":"A1","seats":4,"shape":"round","x":100,"y":100}')), '^ok:1$');
select t.run('оставляем A2: брошенных броней нет', 'manager',
  format($q$ select 1 where (public.venue_hall_put('circus', %L::jsonb) ->> 'orphaned')::int = 0 $q$, t.hall('{"id":"A1","seats":4,"shape":"round","x":100,"y":100},{"id":"A2","seats":2,"shape":"rect","x":300,"y":200}')), '^ok:1$');

-- ---------------------------------------------------------------- ВЕРНУТЬ КАК БЫЛО
select t.run('хостес план не сбрасывает', 'hostess', $q$ select public.venue_hall_reset('circus') $q$, 'forbidden');
select t.run('менеджер возвращает план из venues.js', 'manager', $q$ select public.venue_hall_reset('circus') $q$, '^ok:1$');
select t.eq('своего плана снова нет', public.venue_hall_get('circus'), null::jsonb);
delete from public.bookings where name = 'Тест';

\o
\pset format unaligned
\pset tuples_only on
select case when ok then 'PASS  ' else 'FAIL  ' end || name || case when ok then '' else '   → получили: ' || left(got, 160) end
  from t.results order by n;
select E'\nИтого (статистика и план зала): ' || count(*) filter (where ok) || ' из ' || count(*) || ' проверок пройдено' from t.results;
do $$ begin
  if exists (select 1 from t.results where not ok) then raise exception 'Есть проваленные проверки'; end if;
end $$;
