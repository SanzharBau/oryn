-- ============================================================================
-- ПЕРЕНОС БРОНИ ГОСТЕМ (страница booking.html → «Изменить время»)
-- ----------------------------------------------------------------------------
-- Запускать после schema.sql. Можно запускать повторно.
-- Гость по ссылке со своим id брони меняет дату, время и число гостей.
-- Правила (всё проверяет база, браузеру гостя верить нельзя):
--   • менять можно только живую бронь: «новая» или «подтверждена»;
--   • новая дата не раньше сегодняшней, время в формате ЧЧ:ММ;
--   • гостей от 1 до 50 (вместимость стола проверяет сайт по плану зала);
--   • не больше 3 переносов на бронь;
--   • если у брони есть стол и он занят на новое время (визит ≈ 105 минут),
--     перенос не проходит: вернётся 'table_taken';
--   • после переноса бронь снова «новая»: хостес подтверждает заново;
--   • менеджеру уходит сообщение в Telegram, перенос виден в журнале.
-- Возвращает: ok | not_found | bad | too_many | table_taken
-- ============================================================================

alter table public.bookings add column if not exists reschedules int not null default 0;

create or replace function public.guest_reschedule(p_id uuid, p_date date, p_time text, p_guests int)
returns text
language plpgsql security definer set search_path = public, private as $$
declare
  b public.bookings%rowtype;
  m int;
begin
  select * into b from public.bookings where id = p_id and status in ('new', 'confirmed') for update;
  if not found then return 'not_found'; end if;

  if p_date is null or p_date < current_date
     or p_time is null or p_time !~ '^[0-2][0-9]:[0-5][0-9]$' or split_part(p_time, ':', 1)::int > 23
     or p_guests is null or p_guests not between 1 and 50 then
    return 'bad';
  end if;
  if b.reschedules >= 3 then return 'too_many'; end if;

  -- та же очередь, что и у новых заявок: два переноса на один стол не проскочат вместе
  perform pg_advisory_xact_lock(hashtext('oryn:' || b.venue_id));

  if b.table_id is not null then
    m := split_part(p_time, ':', 1)::int * 60 + split_part(p_time, ':', 2)::int;
    if exists (
      select 1 from public.bookings o
       where o.venue_id = b.venue_id and o.date = p_date and o.table_id = b.table_id and o.id <> b.id
         and o.status in ('new', 'confirmed', 'seated')
         and abs(split_part(o.time, ':', 1)::int * 60 + split_part(o.time, ':', 2)::int - m) < 105
    ) then
      return 'table_taken';
    end if;
  end if;

  update public.bookings
     set date = p_date, time = p_time, guests = p_guests, status = 'new',
         guest_reply = null, guest_reply_at = null, reminded_at = null,
         reschedules = b.reschedules + 1
   where id = p_id;

  perform private.tg_send(b.venue_id, '🔁 Гость перенёс бронь' || E'\n' ||
    'Было: ' || to_char(b.date, 'DD.MM') || ' в ' || b.time || ' · ' || b.guests || ' гост.' || E'\n' ||
    'Стало: ' || to_char(p_date, 'DD.MM') || ' в ' || p_time || ' · ' || p_guests || ' гост.' ||
    coalesce(' · стол ' || b.table_id, '') || E'\n' ||
    b.name || E'\n' || 'Подтвердите бронь заново.');
  return 'ok';
end $$;

grant execute on function public.guest_reschedule(uuid, date, text, int) to anon, authenticated;
