-- ============================================================================
-- Orын — база броней (Supabase)
-- ----------------------------------------------------------------------------
-- Как применить: Supabase → SQL Editor → New query → вставить весь файл → Run.
-- Файл можно запускать повторно: всё создаётся «если ещё нет».
--
-- Что внутри:
--   1. Таблица bookings — все брони.
--   2. Таблица staff — кто из сотрудников к какому заведению имеет доступ.
--   3. Правила доступа (RLS):
--        • гость с сайта может ТОЛЬКО добавить заявку (не читать чужие);
--        • сотрудник видит и меняет брони своего заведения.
--   4. Функция busy_slots — карта гостя узнаёт занятые столы без имён и телефонов.
--   5. Уведомление менеджеру в Telegram о каждой новой заявке с сайта.
-- ============================================================================


-- 1. БРОНИ ------------------------------------------------------------------
create table if not exists public.bookings (
  id          uuid primary key default gen_random_uuid(),
  venue_id    text not null,                       -- id из venues.js, например 'circus'
  table_id    text,                                -- номер стола или null
  date        date not null,
  time        text not null check (time ~ '^[0-2][0-9]:[0-5][0-9]$'),
  guests      int  not null check (guests between 1 and 50),
  name        text not null check (char_length(name) between 1 and 80),
  phone       text check (phone is null or char_length(phone) <= 30),
  note        text check (note is null or char_length(note) <= 300),
  event       text,
  source      text not null default 'site'
              check (source in ('site', 'phone', 'whatsapp', 'instagram', 'walkin')),
  status      text not null default 'new'
              check (status in ('new', 'confirmed', 'seated', 'done', 'no_show', 'cancelled')),
  seated_at   timestamptz,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create index if not exists bookings_venue_date on public.bookings (venue_id, date);

create or replace function public.touch_updated_at() returns trigger
language plpgsql as $$
begin new.updated_at := now(); return new; end $$;

drop trigger if exists bookings_touch on public.bookings;
create trigger bookings_touch before update on public.bookings
  for each row execute function public.touch_updated_at();


-- 2. СОТРУДНИКИ -------------------------------------------------------------
-- Пользователя создаёте в Authentication → Users → Add user (почта + пароль),
-- потом одной строкой даёте ему доступ к заведению (см. docs/backend-setup.md).
create table if not exists public.staff (
  user_id   uuid not null references auth.users (id) on delete cascade,
  venue_id  text not null,
  role      text not null default 'hostess' check (role in ('owner', 'manager', 'hostess')),
  primary key (user_id, venue_id)
);


-- 3. ПРАВИЛА ДОСТУПА --------------------------------------------------------
alter table public.bookings enable row level security;
alter table public.staff    enable row level security;

-- Гость с сайта: только новая заявка с сайта, на сегодня или позже.
drop policy if exists "guest can create booking" on public.bookings;
create policy "guest can create booking" on public.bookings
  for insert to anon
  with check (status = 'new' and source = 'site' and date >= current_date - 1);

-- Сотрудник: всё по своему заведению.
drop policy if exists "staff read" on public.bookings;
create policy "staff read" on public.bookings
  for select to authenticated
  using (exists (select 1 from public.staff s where s.user_id = auth.uid() and s.venue_id = bookings.venue_id));

drop policy if exists "staff insert" on public.bookings;
create policy "staff insert" on public.bookings
  for insert to authenticated
  with check (exists (select 1 from public.staff s where s.user_id = auth.uid() and s.venue_id = bookings.venue_id));

drop policy if exists "staff update" on public.bookings;
create policy "staff update" on public.bookings
  for update to authenticated
  using (exists (select 1 from public.staff s where s.user_id = auth.uid() and s.venue_id = bookings.venue_id));

drop policy if exists "staff sees own rows" on public.staff;
create policy "staff sees own rows" on public.staff
  for select to authenticated using (user_id = auth.uid());


-- 4. ЗАНЯТЫЕ СТОЛЫ ДЛЯ КАРТЫ ГОСТЯ ------------------------------------------
-- Только стол, время и статус. Имена и телефоны наружу не уходят.
create or replace function public.busy_slots(p_venue text, p_date date)
returns table (table_id text, "time" text, status text, seated_at timestamptz)
language sql stable security definer set search_path = public as $$
  select b.table_id, b.time, b.status, b.seated_at
  from public.bookings b
  where b.venue_id = p_venue and b.date = p_date
    and b.status in ('new', 'confirmed', 'seated')
    and b.table_id is not null
$$;
grant execute on function public.busy_slots(text, date) to anon, authenticated;


-- 5. УВЕДОМЛЕНИЕ В TELEGRAM -------------------------------------------------
-- Токен бота и чат хранятся в отдельной схеме private — через API сайта
-- её не видно. Заполняются одной командой (см. docs/backend-setup.md).
create extension if not exists pg_net;
create schema if not exists private;

create table if not exists private.telegram (
  venue_id   text primary key,      -- для какого заведения
  bot_token  text not null,         -- от @BotFather
  chat_id    text not null          -- куда слать: личный чат менеджера или группа
);
revoke all on schema private from anon, authenticated;

create or replace function private.notify_telegram() returns trigger
language plpgsql security definer set search_path = public, private as $$
declare
  tg   private.telegram%rowtype;
  msg  text;
begin
  select * into tg from private.telegram where venue_id = new.venue_id;
  if not found then return new; end if;

  msg := '🔔 Новая бронь' || E'\n' ||
         to_char(new.date, 'DD.MM') || ' в ' || new.time || ' · ' || new.guests || ' гост.' ||
         coalesce(' · стол ' || new.table_id, '') || E'\n' ||
         new.name || ' · ' || coalesce(new.phone, '') ||
         coalesce(E'\n' || '📝 ' || nullif(new.note, ''), '') ||
         coalesce(E'\n' || '🎫 ' || new.event, '');

  perform net.http_post(
    url     := 'https://api.telegram.org/bot' || tg.bot_token || '/sendMessage',
    body    := jsonb_build_object('chat_id', tg.chat_id, 'text', msg),
    headers := '{"Content-Type": "application/json"}'::jsonb
  );
  return new;
end $$;

drop trigger if exists bookings_notify on public.bookings;
create trigger bookings_notify after insert on public.bookings
  for each row when (new.source = 'site')
  execute function private.notify_telegram();


-- ============================================================================
-- 6. НАПОМИНАНИЯ И ОТЗЫВЫ
-- ----------------------------------------------------------------------------
-- Хостес отправляет гостю напоминание в WhatsApp со ссылкой booking.html?b=<id>.
-- По ссылке гость отвечает «Приду» или «Отменить». После визита — ссылка
-- review.html?b=<id>: оценка 4–5 ведёт в 2ГИС, 1–3 уходит менеджеру.
-- ============================================================================

alter table public.bookings add column if not exists reminded_at     timestamptz;
alter table public.bookings add column if not exists review_asked_at timestamptz;
alter table public.bookings add column if not exists guest_reply     text
  check (guest_reply is null or guest_reply in ('confirmed', 'cancelled'));
alter table public.bookings add column if not exists guest_reply_at  timestamptz;

create table if not exists public.feedback (
  id          uuid primary key default gen_random_uuid(),
  booking_id  uuid not null unique references public.bookings (id) on delete cascade,
  venue_id    text not null,
  score       int  not null check (score between 1 and 5),
  text        text check (text is null or char_length(text) <= 1000),
  created_at  timestamptz not null default now()
);
alter table public.feedback enable row level security;

drop policy if exists "staff read feedback" on public.feedback;
create policy "staff read feedback" on public.feedback
  for select to authenticated
  using (exists (select 1 from public.staff s where s.user_id = auth.uid() and s.venue_id = feedback.venue_id));

-- Общая отправка в Telegram менеджеру заведения
create or replace function private.tg_send(p_venue text, p_text text) returns void
language plpgsql security definer set search_path = public, private as $$
declare tg private.telegram%rowtype;
begin
  select * into tg from private.telegram where venue_id = p_venue;
  if not found then return; end if;
  perform net.http_post(
    url     := 'https://api.telegram.org/bot' || tg.bot_token || '/sendMessage',
    body    := jsonb_build_object('chat_id', tg.chat_id, 'text', p_text),
    headers := '{"Content-Type": "application/json"}'::jsonb
  );
end $$;

-- Бронь для гостя по ссылке: без телефона и пожеланий
create or replace function public.guest_booking(p_id uuid)
returns table (id uuid, venue_id text, table_id text, date date, "time" text,
               guests int, name text, status text, guest_reply text)
language sql stable security definer set search_path = public as $$
  select b.id, b.venue_id, b.table_id, b.date, b.time, b.guests, b.name, b.status, b.guest_reply
  from public.bookings b where b.id = p_id
$$;

-- Гость ответил на напоминание
create or replace function public.guest_respond(p_id uuid, p_answer text) returns void
language plpgsql security definer set search_path = public, private as $$
declare b public.bookings%rowtype;
begin
  select * into b from public.bookings where id = p_id and status in ('new', 'confirmed');
  if not found then return; end if;
  if p_answer = 'cancel' then
    update public.bookings set status = 'cancelled', guest_reply = 'cancelled', guest_reply_at = now() where id = p_id;
    perform private.tg_send(b.venue_id, '❌ Гость отменил бронь' || E'\n' ||
      to_char(b.date, 'DD.MM') || ' в ' || b.time || ' · ' || b.guests || ' гост.' ||
      coalesce(' · стол ' || b.table_id, '') || E'\n' || b.name || ' · ' || coalesce(b.phone, '') ||
      E'\n' || 'Стол снова свободен.');
  else
    update public.bookings set status = 'confirmed', guest_reply = 'confirmed', guest_reply_at = now() where id = p_id;
  end if;
end $$;

-- Оценка после визита (одна на бронь, повторная заменяет прежнюю)
create or replace function public.guest_feedback(p_booking uuid, p_score int, p_text text) returns void
language plpgsql security definer set search_path = public, private as $$
declare b public.bookings%rowtype;
begin
  select * into b from public.bookings where id = p_booking;
  if not found or p_score not between 1 and 5 then return; end if;
  insert into public.feedback (booking_id, venue_id, score, text)
  values (p_booking, b.venue_id, p_score, left(p_text, 1000))
  on conflict (booking_id) do update set score = excluded.score, text = excluded.text, created_at = now();
  if p_score <= 3 then
    perform private.tg_send(b.venue_id, '⚠️ Низкая оценка: ' || p_score || ' из 5' || E'\n' ||
      b.name || ' · ' || coalesce(b.phone, '') || ' · были ' || to_char(b.date, 'DD.MM') || ' в ' || b.time ||
      coalesce(' · стол ' || b.table_id, '') ||
      coalesce(E'\n' || '«' || nullif(p_text, '') || '»', '') || E'\n' || 'Позвоните гостю, пока он не написал в 2ГИС.');
  end if;
end $$;

grant execute on function public.guest_booking(uuid) to anon, authenticated;
grant execute on function public.guest_respond(uuid, text) to anon, authenticated;
grant execute on function public.guest_feedback(uuid, int, text) to anon, authenticated;


-- ============================================================================
-- 7. ДЕПОЗИТ И БАНКЕТЫ
-- ----------------------------------------------------------------------------
-- Деньги идут прямо на Kaspi заведения (счёт на номер гостя или ссылка
-- Kaspi Pay). Orын хранит только статус: ждём / счёт выставлен / оплачен.
-- Отметку «оплачен» ставит сотрудник — гость её поставить не может.
-- ============================================================================

alter table public.bookings add column if not exists kind            text not null default 'table'
  check (kind in ('table', 'banquet'));
alter table public.bookings add column if not exists deposit         int  not null default 0 check (deposit >= 0);
alter table public.bookings add column if not exists deposit_status  text not null default 'none'
  check (deposit_status in ('none', 'required', 'invoiced', 'paid', 'refunded'));
alter table public.bookings add column if not exists deposit_due     timestamptz;
alter table public.bookings add column if not exists deposit_paid_at timestamptz;
alter table public.bookings add column if not exists banquet         jsonb;

-- Гость: заявка с сайта, депозит максимум «ждём оплату»
drop policy if exists "guest can create booking" on public.bookings;
create policy "guest can create booking" on public.bookings
  for insert to anon
  with check (status = 'new' and source = 'site' and date >= current_date - 1
              and deposit_status in ('none', 'required') and deposit_paid_at is null);

-- Бронь для гостя по ссылке: теперь и с депозитом и деталями банкета
drop function if exists public.guest_booking(uuid);
create function public.guest_booking(p_id uuid)
returns table (id uuid, venue_id text, table_id text, date date, "time" text,
               guests int, name text, status text, guest_reply text,
               kind text, deposit int, deposit_status text, deposit_due timestamptz, banquet jsonb)
language sql stable security definer set search_path = public as $$
  select b.id, b.venue_id, b.table_id, b.date, b.time, b.guests, b.name, b.status, b.guest_reply,
         b.kind, b.deposit, b.deposit_status, b.deposit_due, b.banquet
  from public.bookings b where b.id = p_id
$$;
grant execute on function public.guest_booking(uuid) to anon, authenticated;

-- Сообщение в Telegram о новой заявке: с депозитом и банкетом
create or replace function private.notify_telegram() returns trigger
language plpgsql security definer set search_path = public, private as $$
declare msg text;
begin
  msg := case when new.kind = 'banquet' then '🎉 Заявка на банкет' else '🔔 Новая бронь' end || E'\n' ||
         to_char(new.date, 'DD.MM') || ' в ' || new.time || ' · ' || new.guests || ' гост.' ||
         coalesce(' · стол ' || new.table_id, '') || E'\n' ||
         new.name || ' · ' || coalesce(new.phone, '') ||
         coalesce(E'\n' || '📝 ' || nullif(new.note, ''), '') ||
         case when new.kind = 'banquet' and new.banquet is not null then
           E'\n' || coalesce(new.banquet->>'format', '') || coalesce(' · ' || (new.banquet->>'company'), '') ||
           ' · ' || coalesce(new.banquet->>'hall', '') || ' · ' || coalesce(new.banquet->>'packageName', '') ||
           E'\n' || 'Итого ≈ ' || coalesce(new.banquet->>'total', '?') || ' ₸'
         else coalesce(E'\n' || '🎫 ' || new.event, '') end ||
         case when new.deposit > 0 then
           E'\n' || '💳 ' || case when new.kind = 'banquet' then 'Предоплата ' else 'Депозит ' end ||
           new.deposit || ' ₸ — выставьте счёт в Kaspi на номер гостя'
         else '' end;
  perform private.tg_send(new.venue_id, msg);
  return new;
end $$;


-- ============================================================================
-- 8. БАЗА ГОСТЕЙ И ЛИСТ ОЖИДАНИЯ
-- ----------------------------------------------------------------------------
-- Гость = последние 10 цифр телефона. Визиты считаются из броней,
-- в таблице guests — только то, что вписал персонал: теги, ДР, заметки.
-- Лист ожидания — бронь со статусом waitlist (без стола и депозита).
-- ============================================================================

alter table public.bookings drop constraint if exists bookings_status_check;
alter table public.bookings add constraint bookings_status_check
  check (status in ('waitlist', 'new', 'confirmed', 'seated', 'done', 'no_show', 'cancelled'));
alter table public.bookings add column if not exists birthday date;

drop policy if exists "guest can create booking" on public.bookings;
create policy "guest can create booking" on public.bookings
  for insert to anon
  with check (status in ('new', 'waitlist') and source = 'site' and date >= current_date - 1
              and deposit_status in ('none', 'required') and deposit_paid_at is null);

create table if not exists public.guests (
  venue_id   text not null,
  phone_key  text not null,                 -- последние 10 цифр
  name       text,
  phone      text,
  birthday   date,
  tags       text[] not null default '{}',
  notes      text check (notes is null or char_length(notes) <= 500),
  updated_at timestamptz not null default now(),
  primary key (venue_id, phone_key)
);
alter table public.guests enable row level security;

drop policy if exists "staff all guests" on public.guests;
create policy "staff all guests" on public.guests
  for all to authenticated
  using (exists (select 1 from public.staff s where s.user_id = auth.uid() and s.venue_id = guests.venue_id))
  with check (exists (select 1 from public.staff s where s.user_id = auth.uid() and s.venue_id = guests.venue_id));

-- День рождения из формы брони — в карточку гостя (если там ещё пусто)
create or replace function public.booking_to_guest() returns trigger
language plpgsql security definer set search_path = public as $$
declare k text := right(regexp_replace(coalesce(new.phone, ''), '\D', '', 'g'), 10);
begin
  if new.birthday is null or length(k) < 10 then return new; end if;
  insert into public.guests (venue_id, phone_key, name, phone, birthday)
  values (new.venue_id, k, new.name, new.phone, new.birthday)
  on conflict (venue_id, phone_key) do update
    set birthday = coalesce(public.guests.birthday, excluded.birthday), updated_at = now();
  return new;
end $$;

drop trigger if exists bookings_to_guest on public.bookings;
create trigger bookings_to_guest after insert on public.bookings
  for each row execute function public.booking_to_guest();

-- Гость может убрать себя из листа ожидания по ссылке
create or replace function public.guest_respond(p_id uuid, p_answer text) returns void
language plpgsql security definer set search_path = public, private as $$
declare b public.bookings%rowtype;
begin
  select * into b from public.bookings where id = p_id and status in ('new', 'confirmed', 'waitlist');
  if not found then return; end if;
  if p_answer = 'cancel' then
    update public.bookings set status = 'cancelled', guest_reply = 'cancelled', guest_reply_at = now() where id = p_id;
    if b.status <> 'waitlist' then
      perform private.tg_send(b.venue_id, '❌ Гость отменил бронь' || E'\n' ||
        to_char(b.date, 'DD.MM') || ' в ' || b.time || ' · ' || b.guests || ' гост.' ||
        coalesce(' · стол ' || b.table_id, '') || E'\n' || b.name || ' · ' || coalesce(b.phone, '') ||
        E'\n' || 'Стол снова свободен — проверьте лист ожидания.');
    end if;
  elsif b.status <> 'waitlist' then
    update public.bookings set status = 'confirmed', guest_reply = 'confirmed', guest_reply_at = now() where id = p_id;
  end if;
end $$;

-- Telegram: заявки в лист ожидания тоже приходят менеджеру
create or replace function private.notify_telegram() returns trigger
language plpgsql security definer set search_path = public, private as $$
declare msg text;
begin
  msg := case when new.kind = 'banquet' then '🎉 Заявка на банкет'
              when new.status = 'waitlist' then '⏳ Лист ожидания'
              else '🔔 Новая бронь' end || E'\n' ||
         to_char(new.date, 'DD.MM') || ' в ' || new.time || ' · ' || new.guests || ' гост.' ||
         coalesce(' · стол ' || new.table_id, '') || E'\n' ||
         new.name || ' · ' || coalesce(new.phone, '') ||
         coalesce(E'\n' || '📝 ' || nullif(new.note, ''), '') ||
         case when new.kind = 'banquet' and new.banquet is not null then
           E'\n' || coalesce(new.banquet->>'format', '') || coalesce(' · ' || (new.banquet->>'company'), '') ||
           ' · ' || coalesce(new.banquet->>'hall', '') || ' · ' || coalesce(new.banquet->>'packageName', '') ||
           E'\n' || 'Итого ≈ ' || coalesce(new.banquet->>'total', '?') || ' ₸'
         else coalesce(E'\n' || '🎫 ' || new.event, '') end ||
         case when new.deposit > 0 then
           E'\n' || '💳 ' || case when new.kind = 'banquet' then 'Предоплата ' else 'Депозит ' end ||
           new.deposit || ' ₸ — выставьте счёт в Kaspi на номер гостя'
         else '' end ||
         case when new.birthday is not null then E'\n' || '🎂 ДР ' || to_char(new.birthday, 'DD.MM') else '' end;
  perform private.tg_send(new.venue_id, msg);
  return new;
end $$;
