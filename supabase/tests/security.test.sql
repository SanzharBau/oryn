-- ============================================================================
-- Проверка защиты базы Orын. Запуск: supabase/tests/run-local.sh
-- Каждая строка — попытка сделать что-то от имени гостя с сайта или сотрудника
-- и ожидаемый исход. В конце таблица PASS/FAIL; любой FAIL = защита сломана.
-- ============================================================================
\set ON_ERROR_STOP 1
set client_min_messages = warning;

create schema t;
create table t.results (n serial primary key, name text, ok boolean, got text);

-- t.run(название, роль, кто, запрос, ожидание-regex по строке 'ok:<строк>' или 'error:<текст>')
create function t.run(p_name text, p_who text, p_sql text, p_expect text) returns void
language plpgsql as $$
declare
  got text; cnt bigint;
  claims text := case p_who
    when 'anon'    then '{"role":"anon"}'
    when 'hostess' then '{"role":"authenticated","sub":"11111111-1111-1111-1111-111111111111","email":"hostess@circus.kz"}'
    when 'manager' then '{"role":"authenticated","sub":"33333333-3333-3333-3333-333333333333","email":"manager@circus.kz"}'
    when 'other'   then '{"role":"authenticated","sub":"22222222-2222-2222-2222-222222222222","email":"owner@other.kz"}'
    when 'stranger' then '{"role":"authenticated","sub":"99999999-9999-9999-9999-999999999999","email":"someone@mail.kz"}'
  end;
begin
  begin
    execute format('set local role %I', case when p_who = 'anon' then 'anon' else 'authenticated' end);
    perform set_config('request.jwt.claims', claims, true);
    execute p_sql;
    get diagnostics cnt = row_count;
    got := 'ok:' || cnt;
  exception when others then
    got := 'error:' || sqlerrm;
  end;
  reset role;
  perform set_config('request.jwt.claims', '', true);
  insert into t.results (name, ok, got) values (p_name, got ~ p_expect, got);
end $$;

-- t.eq(название, фактическое значение, ожидаемое) — проверка состояния базы от имени администратора
create function t.eq(p_name text, p_got anyelement, p_want anyelement) returns void
language sql as $$ insert into t.results (name, ok, got) values (p_name, p_got is not distinct from p_want, p_got::text) $$;

\o /dev/null
-- Исходные данные
insert into auth.users (id, email) values
  ('11111111-1111-1111-1111-111111111111', 'hostess@circus.kz'),
  ('33333333-3333-3333-3333-333333333333', 'manager@circus.kz'),
  ('22222222-2222-2222-2222-222222222222', 'owner@other.kz');
insert into public.staff values
  ('11111111-1111-1111-1111-111111111111', 'circus', 'hostess'),
  ('33333333-3333-3333-3333-333333333333', 'circus', 'manager'),
  ('22222222-2222-2222-2222-222222222222', 'other',  'owner');
insert into private.telegram values ('circus', 'TOKEN', 'CHAT');

-- ---------------------------------------------------------------- ГОСТЬ С САЙТА
select t.run('гость: обычная заявка проходит', 'anon', $q$
  insert into public.bookings (id, venue_id, table_id, date, time, guests, name, phone, consent_at, channel, created_at)
  values ('aaaaaaaa-0000-0000-0000-000000000001', 'circus', 'Д1', current_date, '19:00', 2, 'Айгерим', '+7 701 000 00 01', now(), 'instagram', '2020-01-01')
$q$, '^ok:1$');
select t.eq('время заявки ставит сервер, а не гость',
  (select created_at > now() - interval '1 minute' from public.bookings where id = 'aaaaaaaa-0000-0000-0000-000000000001'), true);

select t.run('гость: читать брони нельзя',            'anon', 'select * from public.bookings', 'permission denied');
select t.run('гость: читать базу гостей нельзя',      'anon', 'select * from public.guests',   'permission denied');
select t.run('гость: читать отзывы нельзя',           'anon', 'select * from public.feedback', 'permission denied');
select t.run('гость: читать сотрудников нельзя',      'anon', 'select * from public.staff',    'permission denied');
select t.run('гость: читать журнал нельзя',           'anon', 'select * from public.audit_log','permission denied');
select t.run('гость: токен Telegram недоступен',      'anon', 'select * from private.telegram','permission denied');
select t.run('гость: менять брони нельзя',            'anon', $q$update public.bookings set status = 'cancelled'$q$, 'permission denied');
select t.run('гость: удалять брони нельзя',           'anon', 'delete from public.bookings', 'permission denied');

select t.run('гость: без согласия на обработку данных — отказ', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone)
  values ('circus', current_date, '12:00', 2, 'Без согласия', '+7 701 000 00 02')$q$, 'oryn_no_consent');
select t.run('гость: без телефона — отказ', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, consent_at)
  values ('circus', current_date, '12:00', 2, 'Без телефона', now())$q$, 'row-level security');
select t.run('гость: подделать «гости уже в зале» — отказ', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at, seated_at)
  values ('circus', current_date, '12:00', 2, 'Подделка', '+7 701 000 00 03', now(), now())$q$, 'row-level security');
select t.run('гость: подделать «гость подтвердил» — отказ', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at, guest_reply)
  values ('circus', current_date, '12:00', 2, 'Подделка', '+7 701 000 00 03', now(), 'confirmed')$q$, 'row-level security');
select t.run('гость: сразу статус «подтверждена» — отказ', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at, status)
  values ('circus', current_date, '12:00', 2, 'Подделка', '+7 701 000 00 03', now(), 'confirmed')$q$, 'row-level security');
select t.run('гость: сам себе «депозит оплачен» — отказ', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at, deposit, deposit_status)
  values ('circus', current_date, '12:00', 8, 'Подделка', '+7 701 000 00 03', now(), 40000, 'paid')$q$, 'row-level security');
select t.run('гость: заявка «от хостес по телефону» — отказ', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at, source)
  values ('circus', current_date, '12:00', 2, 'Подделка', '+7 701 000 00 03', now(), 'phone')$q$, 'row-level security');
select t.run('гость: дата через 3 года — отказ', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at)
  values ('circus', current_date + 1100, '12:00', 2, 'Далеко', '+7 701 000 00 03', now())$q$, 'row-level security');
select t.run('гость: огромный текст в поле события — отказ', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at, event)
  values ('circus', current_date, '12:00', 2, 'Мусор', '+7 701 000 00 03', now(), repeat('x', 100000))$q$, 'bookings_limits');
select t.run('гость: огромные «детали банкета» — отказ', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at, kind, banquet)
  values ('circus', current_date, '12:00', 20, 'Мусор', '+7 701 000 00 03', now(), 'banquet', jsonb_build_object('junk', repeat('y', 200000)))$q$, 'bookings_limits');
select t.run('гость: детали банкета в обычной брони — отказ', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at, banquet)
  values ('circus', current_date, '12:00', 2, 'Мусор', '+7 701 000 00 03', now(), '{"a":1}')$q$, 'row-level security');
select t.run('гость: источник с посторонними символами — отказ', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at, channel)
  values ('circus', current_date, '12:00', 2, 'Мусор', '+7 701 000 00 03', now(), '<script>')$q$, 'bookings_limits');

-- Занятый стол
select t.run('гость: тот же стол на то же время — отказ', 'anon', $q$
  insert into public.bookings (venue_id, table_id, date, time, guests, name, phone, consent_at)
  values ('circus', 'Д1', current_date, '19:00', 2, 'Второй', '+7 701 000 00 04', now())$q$, 'oryn_table_taken');
select t.run('гость: тот же стол через час — отказ', 'anon', $q$
  insert into public.bookings (venue_id, table_id, date, time, guests, name, phone, consent_at)
  values ('circus', 'Д1', current_date, '20:00', 2, 'Второй', '+7 701 000 00 04', now())$q$, 'oryn_table_taken');
select t.run('гость: тот же стол через 2 часа — можно', 'anon', $q$
  insert into public.bookings (venue_id, table_id, date, time, guests, name, phone, consent_at)
  values ('circus', 'Д1', current_date, '21:00', 2, 'Второй', '+7 701 000 00 04', now())$q$, '^ok:1$');
select t.run('гость: занятый стол, но в лист ожидания — можно', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at, status)
  values ('circus', current_date, '19:00', 2, 'Ждёт', '+7 701 000 00 05', now(), 'waitlist')$q$, '^ok:1$');

-- Лимит на телефон: 3 заявки за сутки
select t.run('гость: 2-я заявка с того же телефона', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at)
  values ('circus', current_date + 1, '13:00', 2, 'Айгерим', '8 (701) 000-00-01', now())$q$, '^ok:1$');
select t.run('гость: 3-я заявка с того же телефона', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at)
  values ('circus', current_date + 2, '13:00', 2, 'Айгерим', '87010000001', now())$q$, '^ok:1$');
select t.run('гость: 4-я заявка с того же телефона — отказ', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at)
  values ('circus', current_date + 3, '13:00', 2, 'Айгерим', '+77010000001', now())$q$, 'oryn_limit_phone');

select t.eq('в Telegram ушли только принятые заявки', (select count(*) from net.calls), 5::bigint);

-- Всплеск: не больше 30 заявок за 10 минут на заведение (5 уже есть)
select t.run('гость: ещё 25 заявок с разных телефонов подряд', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at)
  select 'circus', current_date + 5, '15:00', 2, 'Гость ' || g, '+7 705 111 ' || lpad(g::text, 4, '0'), now()
    from generate_series(1, 25) g$q$, '^ok:25$');
select t.run('гость: 31-я заявка за 10 минут — отказ', 'anon', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, consent_at)
  values ('circus', current_date + 5, '15:00', 2, 'Спам', '+7 705 222 00 00', now())$q$, 'oryn_limit_venue');
select t.run('гость: другое заведение лимит не задел', 'anon', $q$
  insert into public.bookings (id, venue_id, date, time, guests, name, phone, consent_at)
  values ('bbbbbbbb-0000-0000-0000-000000000001', 'other', current_date, '15:00', 2, 'Чужой гость', '+7 705 333 00 00', now())$q$, '^ok:1$');

-- Гость по ссылке
select t.run('гость по ссылке: видит свою бронь', 'anon',
  $q$select * from public.guest_booking('aaaaaaaa-0000-0000-0000-000000000001')$q$, '^ok:1$');
select t.eq('в ответе гостю по ссылке нет телефона',
  (select count(*) from information_schema.parameters p join information_schema.routines r using (specific_name)
    where r.routine_name = 'guest_booking' and p.parameter_name in ('phone', 'note', 'birthday')), 0::bigint);
select t.run('гость по ссылке: чужой номер брони ничего не даёт', 'anon',
  $q$select * from public.guest_booking(gen_random_uuid())$q$, '^ok:0$');
select t.run('гость: оценка по брони, по которой ещё не были', 'anon',
  $q$select public.guest_feedback('aaaaaaaa-0000-0000-0000-000000000001', 1, 'накрутка')$q$, '^ok:1$');
select t.eq('…такая оценка не сохранилась', (select count(*) from public.feedback), 0::bigint);
select t.run('гость: удалить данные гостя — отказ', 'anon',
  $q$select public.erase_guest('circus', '7010000001')$q$, 'permission denied');
select t.run('гость: писать в журнал — отказ', 'anon',
  $q$select public.log_action('circus', 'guests.export')$q$, 'permission denied');
select t.run('гость: служебная очистка — отказ', 'anon',
  $q$select private.purge_old(24)$q$, 'permission denied');

-- ---------------------------------------------------------------- СОТРУДНИКИ
select t.run('хостес: видит брони своего заведения', 'hostess',
  $q$select * from public.bookings where venue_id = 'circus'$q$, '^ok:30$');
select t.run('хостес: чужое заведение не видит', 'hostess',
  $q$select * from public.bookings where venue_id = 'other'$q$, '^ok:0$');
select t.run('чужой владелец: брони Circus не видит', 'other',
  $q$select * from public.bookings where venue_id = 'circus'$q$, '^ok:0$');
select t.run('чужой владелец: поменять бронь Circus не может', 'other',
  $q$update public.bookings set status = 'cancelled' where venue_id = 'circus'$q$, '^ok:0$');
select t.run('хостес: подтверждает бронь', 'hostess',
  $q$update public.bookings set status = 'confirmed' where id = 'aaaaaaaa-0000-0000-0000-000000000001'$q$, '^ok:1$');
select t.run('хостес: сажает гостей', 'hostess',
  $q$update public.bookings set status = 'seated', seated_at = now() where id = 'aaaaaaaa-0000-0000-0000-000000000001'$q$, '^ok:1$');
select t.run('хостес: перенести бронь в чужое заведение — отказ', 'hostess',
  $q$update public.bookings set venue_id = 'other' where id = 'aaaaaaaa-0000-0000-0000-000000000001'$q$, 'row-level security');
select t.run('хостес: выдать себе доступ к чужому заведению — отказ', 'hostess',
  $q$insert into public.staff values ('11111111-1111-1111-1111-111111111111', 'other', 'owner')$q$, 'permission denied');
select t.run('хостес: повысить себя до владельца — отказ', 'hostess',
  $q$update public.staff set role = 'owner'$q$, 'permission denied');
select t.run('хостес: бронь по телефону без лимитов сайта', 'hostess', $q$
  insert into public.bookings (venue_id, table_id, date, time, guests, name, phone, source, status)
  values ('circus', 'Д1', current_date, '19:30', 2, 'Айгерим', '+7 701 000 00 01', 'phone', 'confirmed')$q$, '^ok:1$');
select t.run('хостес: стереть все брони разом (truncate) — отказ', 'hostess',
  'truncate public.bookings', 'permission denied');
select t.run('хостес: удалить бронь из базы — отказ', 'hostess',
  $q$delete from public.bookings where venue_id = 'circus'$q$, 'permission denied');
select t.run('гость после визита: оценка 2 сохраняется', 'anon',
  $q$select public.guest_feedback('aaaaaaaa-0000-0000-0000-000000000001', 2, 'долго ждали')$q$, '^ok:1$');
select t.eq('…оценка в базе', (select score from public.feedback), 2);

-- Посторонний, который сам зарегистрировался в системе (если регистрацию забыли закрыть)
select t.run('посторонний с аккаунтом: броней не видит', 'stranger', 'select * from public.bookings', '^ok:0$');
select t.run('посторонний с аккаунтом: гостей не видит', 'stranger', 'select * from public.guests', '^ok:0$');
select t.run('посторонний с аккаунтом: отзывов не видит', 'stranger', 'select * from public.feedback', '^ok:0$');
select t.run('посторонний с аккаунтом: журнала не видит', 'stranger', 'select * from public.audit_log', '^ok:0$');
select t.run('посторонний с аккаунтом: поменять брони не может', 'stranger',
  $q$update public.bookings set status = 'cancelled'$q$, '^ok:0$');
select t.run('посторонний с аккаунтом: добавить бронь не может', 'stranger', $q$
  insert into public.bookings (venue_id, date, time, guests, name, phone, source, status)
  values ('circus', current_date, '12:00', 2, 'Чужой', '+7 700 123 45 67', 'phone', 'confirmed')$q$, 'row-level security');
select t.run('посторонний с аккаунтом: карточку гостя создать не может', 'stranger', $q$
  insert into public.guests (venue_id, phone_key, name) values ('circus', '7001234567', 'Чужой')$q$, 'row-level security');
select t.run('посторонний с аккаунтом: удалить данные гостя не может', 'stranger',
  $q$select public.erase_guest('circus', '7010000001')$q$, 'oryn_forbidden');

-- Журнал действий
select t.eq('журнал: записано, кто подтвердил бронь',
  (select actor_email from public.audit_log
    where booking_id = 'aaaaaaaa-0000-0000-0000-000000000001' and details->'status' = '["new", "confirmed"]'), 'hostess@circus.kz');
select t.eq('журнал: в записях нет имён и телефонов',
  (select count(*) from public.audit_log where details::text ~ 'Айгерим|701 000|7010000001'), 0::bigint);
select t.run('хостес: журнал не видит', 'hostess', 'select * from public.audit_log', '^ok:0$');
select t.run('управляющий: журнал своего заведения видит', 'manager',
  $q$select * from public.audit_log where venue_id = 'circus'$q$, '^ok:[1-9]');
select t.run('чужой владелец: журнал Circus не видит', 'other',
  $q$select * from public.audit_log where venue_id = 'circus'$q$, '^ok:0$');
select t.run('управляющий: дописать журнал руками — отказ', 'manager',
  $q$insert into public.audit_log (venue_id, action) values ('circus', 'fake')$q$, 'permission denied');
select t.run('управляющий: подчистить журнал — отказ', 'manager',
  'delete from public.audit_log', 'permission denied');
select t.run('управляющий: переписать журнал — отказ', 'manager',
  $q$update public.audit_log set actor_email = 'x'$q$, 'permission denied');
select t.run('хостес: отметка «выгрузили базу гостей»', 'hostess',
  $q$select public.log_action('circus', 'guests.export', '{"rows": 12}')$q$, '^ok:1$');
select t.run('хостес: отметка в журнале чужого заведения — отказ', 'hostess',
  $q$select public.log_action('other', 'guests.export')$q$, 'oryn_forbidden');
select t.run('хостес: произвольное действие в журнал — отказ', 'hostess',
  $q$select public.log_action('circus', 'booking.update')$q$, 'oryn_bad_action');

-- База гостей и удаление данных
select t.run('хостес: сохраняет карточку гостя', 'hostess', $q$
  insert into public.guests (venue_id, phone_key, name, phone, tags, notes)
  values ('circus', '7010000001', 'Айгерим', '+7 701 000 00 01', '{VIP}', 'Любит стол у окна')$q$, '^ok:1$');
select t.run('чужой владелец: карточки Circus не видит', 'other', 'select * from public.guests', '^ok:0$');
select t.run('чужой владелец: удалить данные гостя Circus — отказ', 'other',
  $q$select public.erase_guest('circus', '7010000001')$q$, 'oryn_forbidden');
select t.run('хостес: удалить данные гостя — отказ (только владелец/управляющий)', 'hostess',
  $q$select public.erase_guest('circus', '7010000001')$q$, 'oryn_forbidden');
select t.run('управляющий: удаляет данные гостя по его просьбе', 'manager',
  $q$select public.erase_guest('circus', '7010000001')$q$, '^ok:1$');
select t.eq('…телефона гостя в бронях больше нет',
  (select count(*) from public.bookings where regexp_replace(coalesce(phone, ''), '\D', '', 'g') like '%7010000001'), 0::bigint);
select t.eq('…имя стёрто, визиты остались обезличенными',
  (select count(*) from public.bookings where venue_id = 'circus' and name = 'Данные удалены'), 4::bigint);
select t.eq('…будущие брони гостя отменены',
  (select count(*) from public.bookings where name = 'Данные удалены' and status in ('new', 'confirmed', 'waitlist')), 0::bigint);
select t.eq('…карточка гостя удалена', (select count(*) from public.guests where phone_key = '7010000001'), 0::bigint);
select t.eq('…текст отзыва стёрт', (select text from public.feedback), null::text);
select t.eq('…удаление записано в журнал',
  (select actor_email from public.audit_log where action = 'guest.erase'), 'manager@circus.kz');

-- Срок хранения
insert into public.bookings (venue_id, date, time, guests, name, phone, source, status)
values ('circus', current_date - 900, '19:00', 2, 'Старый гость', '+7 702 999 00 00', 'phone', 'done');
select t.eq('очистка: старая бронь обезличена', (select private.purge_old(24)), 1);
select t.eq('…свежие брони не тронуты',
  (select count(*) from public.bookings where phone is not null and date >= current_date), 28::bigint);

-- ---------------------------------------------------------------- ИТОГ
\o
\pset format unaligned
\pset tuples_only on
select case when ok then 'PASS  ' else 'FAIL  ' end || name || case when ok then '' else '   → получили: ' || left(got, 160) end
  from t.results order by n;
select E'\nИтого: ' || count(*) filter (where ok) || ' из ' || count(*) || ' проверок пройдено' from t.results;
do $$ begin
  if exists (select 1 from t.results where not ok) then raise exception 'Есть проваленные проверки защиты'; end if;
end $$;
