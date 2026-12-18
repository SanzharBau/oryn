-- ============================================================================
-- ЛИМИТ ГОСТЕЙ НА 15 МИНУТ (темп посадки)
-- ----------------------------------------------------------------------------
-- Запускать после schema.sql (и guest-reschedule.sql, если он уже применён).
-- Можно запускать повторно — ничего не сломается.
--
-- Хостес задаёт: «не больше N гостей с началом в одно окно 15 (или 30) минут».
-- 0 = без лимита (по умолчанию). Лимит действует только на заявки и переносы
-- гостей с сайта; сотрудник по телефону или «гости без брони» сажает сверх него.
-- Банкеты не считаются. Компания больше лимита проходит в пустое окно.
-- Гость видит только числа по окнам, без имён и телефонов.
-- Отказ базы: oryn_pace_full (сайт показывает «нет мест на это время»).
-- ============================================================================

create table if not exists public.booking_pace (
  venue_id   text primary key check (char_length(venue_id) <= 40),
  max_guests int  not null default 0  check (max_guests between 0 and 500),
  step_min   int  not null default 15 check (step_min in (15, 30)),
  updated_at timestamptz not null default now()
);
alter table public.booking_pace enable row level security;   -- напрямую закрыта, только через функции ниже
revoke all on public.booking_pace from anon, authenticated;

-- то же определение, что в preorders.sql (если тот файл ещё не запускали)
create or replace function private.is_staff(p_venue text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.staff s where s.user_id = auth.uid() and s.venue_id = p_venue)
$$;
grant usage on schema private to authenticated;
grant execute on function private.is_staff(text) to authenticated;

-- начало окна: '19:10' при шаге 15 → 1140 (19:00)
create or replace function private.pace_bucket(p_time text, p_step int) returns int
language sql immutable as $$
  select ((split_part(p_time, ':', 1)::int * 60 + split_part(p_time, ':', 2)::int) / p_step) * p_step
$$;

-- сколько гостей уже придёт в окно (без брони p_except — для переноса)
create or replace function private.pace_used(p_venue text, p_date date, p_time text, p_step int, p_except uuid)
returns int language sql stable security definer set search_path = public, private as $$
  select coalesce(sum(b.guests), 0)::int from public.bookings b
   where b.venue_id = p_venue and b.date = p_date
     and b.status in ('new', 'confirmed', 'seated')
     and b.time ~ '^[0-2][0-9]:[0-5][0-9]$'
     and (p_except is null or b.id <> p_except)
     and private.pace_bucket(b.time, p_step) = private.pace_bucket(p_time, p_step)
$$;

-- ГОСТЬ: загрузка по окнам на дату (для сайта)
create or replace function public.booking_pace_get(p_venue text, p_date date, p_except uuid default null)
returns jsonb language sql stable security definer set search_path = public, private as $$
  with cfg as (
    select coalesce((select max_guests from public.booking_pace where venue_id = p_venue), 0) as mx,
           coalesce((select step_min   from public.booking_pace where venue_id = p_venue), 15) as st
  ), used as (
    select private.pace_bucket(b.time, cfg.st) as m, sum(b.guests)::int as n
      from public.bookings b, cfg
     where b.venue_id = p_venue and b.date = p_date
       and b.status in ('new', 'confirmed', 'seated')
       and b.time ~ '^[0-2][0-9]:[0-5][0-9]$'
       and (p_except is null or b.id <> p_except)
     group by 1
  )
  select jsonb_build_object(
    'max', cfg.mx, 'step', cfg.st,
    'used', coalesce((select jsonb_object_agg(lpad((m / 60)::text, 2, '0') || ':' || lpad((m % 60)::text, 2, '0'), n) from used), '{}'::jsonb))
  from cfg
$$;
grant execute on function public.booking_pace_get(text, date, uuid) to anon, authenticated;

-- СОТРУДНИК: поменять лимит
create or replace function public.booking_pace_put(p_venue text, p_max int, p_step int)
returns jsonb language plpgsql security definer set search_path = public, private as $$
begin
  if not private.is_staff(p_venue) then raise exception 'forbidden'; end if;
  if p_max is null or p_max not between 0 and 500 or p_step not in (15, 30) then raise exception 'bad'; end if;
  insert into public.booking_pace (venue_id, max_guests, step_min) values (p_venue, p_max, p_step)
  on conflict (venue_id) do update set max_guests = excluded.max_guests, step_min = excluded.step_min, updated_at = now();
  insert into public.audit_log (venue_id, actor, action, details)
  values (p_venue, auth.uid(), 'pace.set', jsonb_build_object('max', p_max, 'step', p_step));
  return jsonb_build_object('max', p_max, 'step', p_step);
end $$;
grant execute on function public.booking_pace_put(text, int, int) to authenticated;

-- ЗАЩИТА: новая заявка или перенос гостем сверх лимита не проходит
create or replace function private.booking_pace_guard() returns trigger
language plpgsql security definer set search_path = public, private as $$
declare
  mx int; st int; used int;
begin
  if coalesce(auth.jwt()->>'role', '') <> 'anon' then return new; end if;   -- сотрудник и SQL Editor без лимита
  if new.status not in ('new', 'confirmed') then return new; end if;          -- лист ожидания не считается
  if new.kind = 'banquet' then return new; end if;                             -- банкет согласует менеджер
  if tg_op = 'UPDATE' and new.date = old.date and new.time = old.time and new.guests <= old.guests
     and old.status in ('new', 'confirmed', 'seated') then return new; end if;
  select max_guests, step_min into mx, st from public.booking_pace where venue_id = new.venue_id;
  if coalesce(mx, 0) = 0 then return new; end if;
  perform pg_advisory_xact_lock(hashtext('oryn:' || new.venue_id));   -- та же очередь, что у антиспама
  used := private.pace_used(new.venue_id, new.date, new.time, st, case when tg_op = 'UPDATE' then new.id end);
  -- компания больше лимита проходит в пустое окно — иначе ей не забронировать вовсе
  if used > 0 and used + new.guests > mx then
    raise exception 'oryn_pace_full' using hint = 'На это время уже много гостей';
  end if;
  return new;
end $$;

drop trigger if exists bookings_pace on public.bookings;
create trigger bookings_pace before insert or update of date, time, guests, status on public.bookings
  for each row execute function private.booking_pace_guard();
