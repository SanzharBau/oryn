-- Проверка guest_reschedule. Запуск: supabase/tests/run-reschedule.sh
\set ON_ERROR_STOP 1
set client_min_messages = warning;
create schema t;
create table t.r (n serial, name text, ok boolean, got text);
create function t.eq(p_name text, p_got text, p_want text) returns void language sql as
  $$ insert into t.r (name, ok, got) values (p_name, p_got is not distinct from p_want, p_got) $$;

grant usage on schema t to anon;
grant all on t.r to anon;
grant usage on all sequences in schema t to anon;

insert into private.telegram values ('circus', 'TOKEN', 'CHAT');
insert into public.bookings (id, venue_id, table_id, date, time, guests, name, phone, status) values
 ('00000000-0000-0000-0000-000000000001','circus','A1', current_date + 1, '19:00', 2, 'Гость', '+7 701 111 11 11', 'confirmed'),
 ('00000000-0000-0000-0000-000000000002','circus','A1', current_date + 2, '19:00', 2, 'Другой', '+7 701 222 22 22', 'confirmed'),
 ('00000000-0000-0000-0000-000000000003','circus', null, current_date + 1, '12:00', 2, 'Отменён', '+7 701 333 33 33', 'cancelled');

-- от имени гостя с сайта
set role anon; select set_config('request.jwt.claims', '{"role":"anon"}', true);
select t.eq('перенос на свободное время', public.guest_reschedule('00000000-0000-0000-0000-000000000001', current_date + 3, '20:00', 4), 'ok');
select t.eq('стол занят другим гостем (в то же время)', public.guest_reschedule('00000000-0000-0000-0000-000000000001', current_date + 2, '19:30', 2), 'table_taken');
select t.eq('стол свободен через 2 часа', public.guest_reschedule('00000000-0000-0000-0000-000000000001', current_date + 2, '21:00', 2), 'ok');
select t.eq('прошлая дата', public.guest_reschedule('00000000-0000-0000-0000-000000000001', current_date - 1, '20:00', 2), 'bad');
select t.eq('кривое время', public.guest_reschedule('00000000-0000-0000-0000-000000000001', current_date + 3, '25:99', 2), 'bad');
select t.eq('гостей 0', public.guest_reschedule('00000000-0000-0000-0000-000000000001', current_date + 3, '20:00', 0), 'bad');
select t.eq('отменённую менять нельзя', public.guest_reschedule('00000000-0000-0000-0000-000000000003', current_date + 3, '20:00', 2), 'not_found');
select t.eq('чужой id', public.guest_reschedule('99999999-0000-0000-0000-000000000009', current_date + 3, '20:00', 2), 'not_found');
select t.eq('третий перенос', public.guest_reschedule('00000000-0000-0000-0000-000000000001', current_date + 4, '20:00', 2), 'ok');
select t.eq('четвёртый перенос запрещён', public.guest_reschedule('00000000-0000-0000-0000-000000000001', current_date + 5, '20:00', 2), 'too_many');
reset role;

select t.eq('после переноса статус снова «новая»', (select status from public.bookings where id = '00000000-0000-0000-0000-000000000001'), 'new');
select t.eq('счётчик переносов', (select reschedules::text from public.bookings where id = '00000000-0000-0000-0000-000000000001'), '3');
select t.eq('чужая бронь не тронута', (select date::text || ' ' || time from public.bookings where id = '00000000-0000-0000-0000-000000000002'), (current_date + 2)::text || ' 19:00');
select t.eq('менеджеру ушло 3 сообщения', (select count(*)::text from net.calls where body::text like '%перенёс%'), '3');
select t.eq('перенос виден в журнале', (select (count(*) > 0)::text from public.audit_log where booking_id = '00000000-0000-0000-0000-000000000001' and details ? 'when'), 'true');

select name, case when ok then 'PASS' else 'FAIL  got=' || coalesce(got, 'null') end as result from t.r order by n;
select case when bool_and(ok) then 'ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ' else 'ЕСТЬ ПРОВАЛЫ' end as итог from t.r;
