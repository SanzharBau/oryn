-- ============================================================================
-- Проверка лимита гостей на 15 минут (booking-pacing.sql).
-- Запуск: supabase/tests/run-pacing.sh. В конце таблица PASS/FAIL.
-- ============================================================================
\set ON_ERROR_STOP 1
set client_min_messages = warning;

create schema t;
create table t.results (n serial primary key, name text, ok boolean, got text);
create function t.run(p_name text, p_who text, p_sql text, p_expect text) returns void
language plpgsql as $$
declare
  got text; cnt bigint;
  claims text := case p_who
    when 'anon'    then '{"role":"anon"}'
    when 'hostess' then '{"role":"authenticated","sub":"11111111-1111-1111-1111-111111111111","email":"hostess@circus.kz"}'
    when 'other'   then '{"role":"authenticated","sub":"22222222-2222-2222-2222-222222222222","email":"owner@other.kz"}'
  end;
begin
  begin
    execute format('set local role %I', case when p_who = 'anon' then 'anon' else 'authenticated' end);
    perform set_config('request.jwt.claims', claims, true);
    execute p_sql;
    get diagnostics cnt = row_count;
    got := 'ok:' || cnt;
  exception when others then got := 'error:' || sqlerrm;
  end;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  insert into t.results (name, ok, got) values (p_name, got ~ p_expect, got);
end $$;
create function t.eq(p_name text, p_got anyelement, p_want anyelement) returns void
language sql as $$ insert into t.results (name, ok, got) values (p_name, p_got is not distinct from p_want, p_got::text) $$;
-- заявка гостя с сайта: t.guest(время, гостей, номер телефона)
create function t.guest(p_time text, p_guests int, p_n int, p_status text default 'new') returns text language sql as $$
  select format($f$insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at, status)
    values ('circus', current_date + 1, %L, %s, 'Гость', '+7 701 000 00 %s', now(), %L)$f$, p_time, p_guests, lpad(p_n::text, 2, '0'), p_status)
$$;

\o /dev/null
insert into auth.users (id, email) values
  ('11111111-1111-1111-1111-111111111111', 'hostess@circus.kz'),
  ('22222222-2222-2222-2222-222222222222', 'owner@other.kz');
insert into public.staff values
  ('11111111-1111-1111-1111-111111111111', 'circus', 'hostess'),
  ('22222222-2222-2222-2222-222222222222', 'other',  'owner');
insert into private.telegram values ('circus', 'TOKEN', 'CHAT');

select t.run('без лимита: 30 гостей в 19:00 проходят', 'anon', t.guest('19:00', 30, 1), '^ok:1$');
delete from public.bookings;

select t.run('гость не может задать лимит',               'anon',    $q$select public.booking_pace_put('circus', 10, 15)$q$, 'permission denied|forbidden');
select t.run('сотрудник другого заведения не может',      'other',   $q$select public.booking_pace_put('circus', 10, 15)$q$, 'forbidden');
select t.run('хостес: лимит 10 гостей на 15 минут',       'hostess', $q$select public.booking_pace_put('circus', 10, 15)$q$, '^ok:1$');
select t.run('кривой шаг не принимается',                 'hostess', $q$select public.booking_pace_put('circus', 10, 20)$q$, 'bad');
select t.run('гость не читает таблицу лимитов напрямую',  'anon',    'select * from public.booking_pace', 'permission denied');

select t.run('19:00, 6 гостей — проходит',                'anon', t.guest('19:00', 6, 2), '^ok:1$');
select t.run('19:10, 4 гостя — окно ровно заполнено',     'anon', t.guest('19:10', 4, 3), '^ok:1$');
select t.run('19:05, ещё 1 гость — отказ oryn_pace_full', 'anon', t.guest('19:05', 1, 4), 'oryn_pace_full');
select t.run('19:15, 6 гостей — соседнее окно свободно',  'anon', t.guest('19:15', 6, 5), '^ok:1$');
select t.run('лист ожидания на 19:00 не ограничен',       'anon', t.guest('19:00', 2, 6, 'waitlist'), '^ok:1$');
select t.run('хостес по телефону сажает сверх лимита',    'hostess', $q$insert into public.bookings (id, venue_id, date, time, guests, name, phone, source, status)
  values ('cccccccc-0000-0000-0000-000000000001', 'circus', current_date + 1, '19:00', 5, 'По телефону', '+7 701 000 00 07', 'phone', 'new')$q$, '^ok:1$');

\o
select t.eq('сайт видит загрузку окна 19:00 (без листа ожидания)', (public.booking_pace_get('circus', current_date + 1))->'used'->>'19:00', '15');
select t.eq('сайт видит лимит и шаг', (public.booking_pace_get('circus', current_date + 1)) - 'used', '{"max": 10, "step": 15}'::jsonb);
\o /dev/null

-- перенос гостем (guest_reschedule) тоже проверяет лимит
insert into public.bookings (id, venue_id, date, time, guests, name, phone, status) values
  ('bbbbbbbb-0000-0000-0000-000000000001', 'circus', current_date + 1, '20:00', 3, 'Переносит', '+7 701 000 00 08', 'confirmed');
select t.run('перенос гостем в полное окно 19:00 — отказ', 'anon',
  $q$select public.guest_reschedule('bbbbbbbb-0000-0000-0000-000000000001', current_date + 1, '19:00', 3)$q$, 'oryn_pace_full');
select t.run('перенос гостем в 19:30 — проходит', 'anon',
  $q$select public.guest_reschedule('bbbbbbbb-0000-0000-0000-000000000001', current_date + 1, '19:30', 3)$q$, '^ok:1$');
select t.run('в своём окне можно уменьшить число гостей', 'anon',
  $q$select public.guest_reschedule('bbbbbbbb-0000-0000-0000-000000000001', current_date + 1, '19:35', 2)$q$, '^ok:1$');
select t.run('гость подтверждает бронь в полном окне — можно', 'anon',
  $q$select public.guest_respond('cccccccc-0000-0000-0000-000000000001', 'confirm')$q$, '^ok:1$');

select t.run('банкет на 30 гостей в полное окно — проходит (согласует менеджер)', 'anon',
  $q$insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at, kind)
     values ('circus', current_date + 1, '19:00', 30, 'Банкет', '+7 701 000 00 11', now(), 'banquet')$q$, '^ok:1$');
select t.run('компания 12 > лимита 10 в пустое окно 21:00 — проходит', 'anon', t.guest('21:00', 12, 12), '^ok:1$');
select t.run('после неё в 21:05 ещё 1 — отказ', 'anon', t.guest('21:05', 1, 13), 'oryn_pace_full');
select t.run('шаг 30 минут: 19:00 и 19:15 теперь одно окно', 'hostess', $q$select public.booking_pace_put('circus', 20, 30)$q$, '^ok:1$');
select t.run('шаг 30: 19:20 сверх 20 гостей — отказ',        'anon', t.guest('19:20', 1, 9), 'oryn_pace_full');
select t.run('лимит снят (0) — снова проходит',              'hostess', $q$select public.booking_pace_put('circus', 0, 15)$q$, '^ok:1$');
select t.run('без лимита 19:05 проходит',                    'anon', t.guest('19:05', 1, 10), '^ok:1$');
select t.eq('смена лимита записана в журнал', (select count(*)::int from public.audit_log where action = 'pace.set'), 3);

\o
select name, case when ok then 'PASS' else 'FAIL  got=' || coalesce(got, 'null') end as result from t.results order by n;
select case when bool_and(ok) then 'ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ' else 'ЕСТЬ ПРОВАЛЫ' end as итог from t.results;
