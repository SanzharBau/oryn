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

-- В Telegram телефон гостя целиком не уходит (серверы Telegram за пределами РК):
-- только последние 4 цифры, чтобы отличить гостя. Полный номер — на экране хостес.
create or replace function private.phone_tail(p text) returns text
language sql immutable set search_path = public as $$
  select case when right(regexp_replace(coalesce(p, ''), '\D', '', 'g'), 4) = '' then ''
              else 'тел. …' || right(regexp_replace(p, '\D', '', 'g'), 4) end
$$;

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
         new.name || ' · ' || private.phone_tail(new.phone) ||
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
drop function if exists public.guest_booking(uuid);   -- ниже у функции меняется набор полей
create function public.guest_booking(p_id uuid)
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
      coalesce(' · стол ' || b.table_id, '') || E'\n' || b.name || ' · ' || private.phone_tail(b.phone) ||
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
      b.name || ' · ' || private.phone_tail(b.phone) || ' · были ' || to_char(b.date, 'DD.MM') || ' в ' || b.time ||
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
         new.name || ' · ' || private.phone_tail(new.phone) ||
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
        coalesce(' · стол ' || b.table_id, '') || E'\n' || b.name || ' · ' || private.phone_tail(b.phone) ||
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
         new.name || ' · ' || private.phone_tail(new.phone) ||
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


-- ============================================================================
-- 9. ЗАЩИТА: АНТИСПАМ, СОГЛАСИЕ ГОСТЯ, ЖУРНАЛ ДЕЙСТВИЙ, УДАЛЕНИЕ ДАННЫХ
-- ----------------------------------------------------------------------------
-- Что закрывает этот раздел (подробно и простыми словами — docs/security.md):
--   9.1  новые поля: откуда пришёл гость, акция, согласие на обработку данных;
--   9.2  гость с сайта не может подделать служебные поля и прислать «мусор»;
--   9.3  антиспам: лимит заявок с одного телефона и на заведение, нельзя
--        занять стол, который уже занят на это время;
--   9.4  журнал действий: кто и когда менял бронь, депозит, карточку гостя;
--   9.5  удаление данных гостя по его просьбе;
--   9.6  срок хранения: обезличивание старых броней;
--   9.7  минимальные права: гость с сайта умеет только добавить заявку.
-- ============================================================================

-- 9.1 НОВЫЕ ПОЛЯ ------------------------------------------------------------
alter table public.bookings add column if not exists channel    text;         -- instagram, 2gis, qr, google…
alter table public.bookings add column if not exists offer      text;         -- акция, по которой бронировали
alter table public.bookings add column if not exists consent_at timestamptz;  -- когда гость согласился на обработку данных

alter table public.bookings drop constraint if exists bookings_limits;
alter table public.bookings add constraint bookings_limits check (
      char_length(venue_id) <= 40
  and (table_id is null or char_length(table_id) <= 12)
  and (event    is null or char_length(event)    <= 120)
  and (offer    is null or char_length(offer)    <= 120)
  and (channel  is null or channel ~ '^[a-z0-9_-]{1,24}$')
  and (banquet  is null or (jsonb_typeof(banquet) = 'object' and octet_length(banquet::text) <= 3000))
) not valid;   -- старые строки не трогаем, новые проверяются

create index if not exists bookings_venue_created on public.bookings (venue_id, created_at);


-- 9.2 ЗАЯВКА С САЙТА: ТОЛЬКО ТО, ЧТО ГОСТЬ ВПРАВЕ ПРИСЛАТЬ -------------------
-- Служебные поля (посадили, напомнили, ответ гостя, оплата) гость выставить
-- не может. Телефон обязателен, согласие обязательно, дата — не дальше года.
drop policy if exists "guest can create booking" on public.bookings;
create policy "guest can create booking" on public.bookings
  for insert to anon
  with check (
        status in ('new', 'waitlist') and source = 'site'
    and date between current_date - 1 and current_date + 400
    and deposit_status in ('none', 'required') and deposit_paid_at is null
    and deposit <= 3000000
    and seated_at is null and reminded_at is null and review_asked_at is null
    and guest_reply is null and guest_reply_at is null
    and consent_at is not null
    and phone is not null
    and char_length(regexp_replace(phone, '\D', '', 'g')) between 10 and 15
    and (kind = 'banquet' or banquet is null)
  );


-- 9.3 АНТИСПАМ --------------------------------------------------------------
-- Срабатывает только для гостя с сайта. Сотрудник (вошёл по почте и паролю)
-- и вы сами в SQL Editor не ограничены.
create or replace function private.booking_guard() returns trigger
language plpgsql security definer set search_path = public, private as $$
declare
  k text;
  n int;
  m int;
begin
  if coalesce(auth.jwt()->>'role', '') <> 'anon' then return new; end if;

  -- без согласия на обработку данных заявку не принимаем
  if new.consent_at is null then
    raise exception 'oryn_no_consent' using hint = 'Нужно согласие на обработку персональных данных';
  end if;

  -- время ставит сервер, а не браузер гостя
  new.created_at := now();
  new.updated_at := now();
  new.consent_at := now();
  new.name       := btrim(new.name);

  k := right(regexp_replace(new.phone, '\D', '', 'g'), 10);

  -- очередь по заведению: две заявки на один стол не проскочат одновременно
  perform pg_advisory_xact_lock(hashtext('oryn:' || new.venue_id));

  -- один телефон: не больше 3 заявок в заведение за сутки
  select count(*) into n from public.bookings b
   where b.venue_id = new.venue_id and b.source = 'site'
     and b.created_at > now() - interval '24 hours'
     and right(regexp_replace(coalesce(b.phone, ''), '\D', '', 'g'), 10) = k;
  if n >= 3 then
    raise exception 'oryn_limit_phone' using hint = 'Не больше 3 заявок с одного телефона за сутки';
  end if;

  -- всплеск: не больше 30 заявок с сайта в одно заведение за 10 минут
  select count(*) into n from public.bookings b
   where b.venue_id = new.venue_id and b.source = 'site'
     and b.created_at > now() - interval '10 minutes';
  if n >= 30 then
    raise exception 'oryn_limit_venue' using hint = 'Слишком много заявок подряд, попробуйте через несколько минут';
  end if;

  -- стол уже занят на это время (визит ≈ 105 минут, как на карте зала)
  if new.table_id is not null and new.status = 'new' then
    m := split_part(new.time, ':', 1)::int * 60 + split_part(new.time, ':', 2)::int;
    if exists (
      select 1 from public.bookings b
       where b.venue_id = new.venue_id and b.date = new.date and b.table_id = new.table_id
         and b.status in ('new', 'confirmed', 'seated')
         and abs(split_part(b.time, ':', 1)::int * 60 + split_part(b.time, ':', 2)::int - m) < 105
    ) then
      raise exception 'oryn_table_taken' using hint = 'Этот стол на это время уже занят';
    end if;
  end if;

  return new;
end $$;

drop trigger if exists bookings_guard on public.bookings;
create trigger bookings_guard before insert on public.bookings
  for each row execute function private.booking_guard();

-- Оценку можно оставить только по брони, по которой гости действительно были
create or replace function public.guest_feedback(p_booking uuid, p_score int, p_text text) returns void
language plpgsql security definer set search_path = public, private as $$
declare b public.bookings%rowtype;
begin
  select * into b from public.bookings where id = p_booking and status in ('seated', 'done');
  if not found or p_score not between 1 and 5 then return; end if;
  insert into public.feedback (booking_id, venue_id, score, text)
  values (p_booking, b.venue_id, p_score, left(p_text, 1000))
  on conflict (booking_id) do update set score = excluded.score, text = excluded.text, created_at = now();
  if p_score <= 3 then
    perform private.tg_send(b.venue_id, '⚠️ Низкая оценка: ' || p_score || ' из 5' || E'\n' ||
      b.name || ' · ' || private.phone_tail(b.phone) || ' · были ' || to_char(b.date, 'DD.MM') || ' в ' || b.time ||
      coalesce(' · стол ' || b.table_id, '') ||
      coalesce(E'\n' || '«' || nullif(left(p_text, 1000), '') || '»', '') || E'\n' || 'Позвоните гостю, пока он не написал в 2ГИС.');
  end if;
end $$;


-- 9.4 ЖУРНАЛ ДЕЙСТВИЙ -------------------------------------------------------
-- Кто и когда: создал бронь, сменил статус или стол, отметил депозит,
-- поменял карточку гостя, выгрузил базу, удалил данные. Имён и телефонов
-- в журнале нет — только номер брони и что изменилось.
-- Запись делает сама база; через сайт журнал нельзя ни дописать, ни стереть.
create table if not exists public.audit_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  venue_id    text not null,
  actor       uuid,            -- сотрудник; пусто — гость с сайта или по ссылке
  actor_email text,
  action      text not null,   -- booking.create, booking.update, guest.save, guest.delete, guest.erase, guests.export…
  booking_id  uuid,
  details     jsonb
);
create index if not exists audit_venue_at on public.audit_log (venue_id, at desc);
alter table public.audit_log enable row level security;

-- Журнал читают только владелец и управляющий
drop policy if exists "managers read audit" on public.audit_log;
create policy "managers read audit" on public.audit_log
  for select to authenticated
  using (exists (select 1 from public.staff s
                  where s.user_id = auth.uid() and s.venue_id = audit_log.venue_id
                    and s.role in ('owner', 'manager')));

create or replace function private.audit_booking() returns trigger
language plpgsql security definer set search_path = public, private as $$
declare
  d   jsonb := '{}'::jsonb;
  act text  := 'booking.update';
begin
  if current_setting('oryn.skip_audit', true) = '1' then return new; end if;
  if tg_op = 'INSERT' then
    act := 'booking.create';
    d := jsonb_build_object('status', new.status, 'source', new.source, 'date', new.date,
                            'time', new.time, 'table', new.table_id, 'guests', new.guests);
  else
    if new.status         is distinct from old.status         then d := d || jsonb_build_object('status',  jsonb_build_array(old.status, new.status)); end if;
    if new.table_id       is distinct from old.table_id       then d := d || jsonb_build_object('table',   jsonb_build_array(old.table_id, new.table_id)); end if;
    if new.deposit_status is distinct from old.deposit_status then d := d || jsonb_build_object('deposit', jsonb_build_array(old.deposit_status, new.deposit_status)); end if;
    if new.deposit        is distinct from old.deposit        then d := d || jsonb_build_object('deposit_sum', jsonb_build_array(old.deposit, new.deposit)); end if;
    if new.guests         is distinct from old.guests         then d := d || jsonb_build_object('guests',  jsonb_build_array(old.guests, new.guests)); end if;
    if new.date is distinct from old.date or new.time is distinct from old.time
                                                              then d := d || jsonb_build_object('when', jsonb_build_array(old.date || ' ' || old.time, new.date || ' ' || new.time)); end if;
    if new.name is distinct from old.name or new.phone is distinct from old.phone
                                                              then d := d || jsonb_build_object('contact_changed', true); end if;
    if d = '{}'::jsonb then return new; end if;
  end if;
  insert into public.audit_log (venue_id, actor, actor_email, action, booking_id, details)
  values (new.venue_id, auth.uid(), auth.jwt()->>'email', act, new.id, d);
  return new;
end $$;

drop trigger if exists bookings_audit on public.bookings;
create trigger bookings_audit after insert or update on public.bookings
  for each row execute function private.audit_booking();

create or replace function private.audit_guest() returns trigger
language plpgsql security definer set search_path = public, private as $$
declare g public.guests%rowtype;
begin
  if current_setting('oryn.skip_audit', true) = '1' then return coalesce(new, old); end if;
  if tg_op = 'DELETE' then g := old; else g := new; end if;
  insert into public.audit_log (venue_id, actor, actor_email, action, details)
  values (g.venue_id, auth.uid(), auth.jwt()->>'email',
          case when tg_op = 'DELETE' then 'guest.delete' else 'guest.save' end,
          jsonb_build_object('phone_tail', right(g.phone_key, 4)));
  return coalesce(new, old);
end $$;

drop trigger if exists guests_audit on public.guests;
create trigger guests_audit after insert or update or delete on public.guests
  for each row execute function private.audit_guest();

-- Сотрудник отмечает в журнале действия, которые база сама не видит
-- (например, выгрузку базы гостей в файл).
create or replace function public.log_action(p_venue text, p_action text, p_details jsonb default null) returns void
language plpgsql security definer set search_path = public, private as $$
begin
  if not exists (select 1 from public.staff s where s.user_id = auth.uid() and s.venue_id = p_venue) then
    raise exception 'oryn_forbidden';
  end if;
  if p_action not in ('guests.export', 'report.export', 'staff.login', 'staff.logout') then
    raise exception 'oryn_bad_action';
  end if;
  insert into public.audit_log (venue_id, actor, actor_email, action, details)
  values (p_venue, auth.uid(), auth.jwt()->>'email', p_action,
          case when p_details is not null and octet_length(p_details::text) <= 500 then p_details end);
end $$;
revoke execute on function public.log_action(text, text, jsonb) from public, anon;
grant  execute on function public.log_action(text, text, jsonb) to authenticated;


-- 9.5 УДАЛЕНИЕ ДАННЫХ ГОСТЯ -------------------------------------------------
-- Гость попросил удалить его данные: имя, телефон, пожелания, день рождения
-- и карточка стираются, будущие брони отменяются. Сами визиты остаются
-- обезличенными, чтобы не ломать статистику. Только владелец и управляющий.
create or replace function public.erase_guest(p_venue text, p_phone_key text) returns int
language plpgsql security definer set search_path = public, private as $$
declare n int;
begin
  if not exists (select 1 from public.staff s
                  where s.user_id = auth.uid() and s.venue_id = p_venue and s.role in ('owner', 'manager')) then
    raise exception 'oryn_forbidden' using hint = 'Удалять данные гостя может владелец или управляющий';
  end if;
  if p_phone_key !~ '^\d{10}$' then raise exception 'oryn_bad_phone'; end if;

  perform set_config('oryn.skip_audit', '1', true);

  update public.feedback f set text = null
    from public.bookings b
   where f.booking_id = b.id and b.venue_id = p_venue
     and right(regexp_replace(coalesce(b.phone, ''), '\D', '', 'g'), 10) = p_phone_key;

  update public.bookings b
     set name = 'Данные удалены', phone = null, note = null, birthday = null, banquet = null,
         status = case when b.status in ('new', 'confirmed', 'waitlist') then 'cancelled' else b.status end
   where b.venue_id = p_venue
     and right(regexp_replace(coalesce(b.phone, ''), '\D', '', 'g'), 10) = p_phone_key;
  get diagnostics n = row_count;

  delete from public.guests g where g.venue_id = p_venue and g.phone_key = p_phone_key;

  perform set_config('oryn.skip_audit', '', true);
  insert into public.audit_log (venue_id, actor, actor_email, action, details)
  values (p_venue, auth.uid(), auth.jwt()->>'email', 'guest.erase',
          jsonb_build_object('bookings', n, 'phone_tail', right(p_phone_key, 4)));
  return n;
end $$;
revoke execute on function public.erase_guest(text, text) from public, anon;
grant  execute on function public.erase_guest(text, text) to authenticated;


-- 9.6 СРОК ХРАНЕНИЯ ---------------------------------------------------------
-- Обезличивает брони старше p_months месяцев и убирает карточки гостей,
-- у которых не осталось ни одной брони с телефоном. Сама не запускается.
-- Включить раз в неделю (нужно расширение pg_cron: Database → Extensions):
--   select cron.schedule('oryn-purge', '0 3 * * 0', $$select private.purge_old(24)$$);
create or replace function private.purge_old(p_months int default 24) returns int
language plpgsql security definer set search_path = public, private as $$
declare n int;
begin
  if p_months < 6 then raise exception 'Срок хранения меньше 6 месяцев: проверьте число'; end if;
  perform set_config('oryn.skip_audit', '1', true);

  update public.bookings
     set name = 'Данные удалены', phone = null, note = null, birthday = null, banquet = null
   where date < current_date - make_interval(months => p_months) and phone is not null;
  get diagnostics n = row_count;

  delete from public.guests g
   where g.updated_at < now() - make_interval(months => p_months)
     and not exists (select 1 from public.bookings b
                      where b.venue_id = g.venue_id
                        and right(regexp_replace(coalesce(b.phone, ''), '\D', '', 'g'), 10) = g.phone_key);

  perform set_config('oryn.skip_audit', '', true);
  insert into public.audit_log (venue_id, action, details)
  values ('*', 'retention.purge', jsonb_build_object('bookings', n, 'months', p_months));
  return n;
end $$;


-- 9.7 МИНИМАЛЬНЫЕ ПРАВА -----------------------------------------------------
-- Supabase по умолчанию выдаёт ролям сайта все права на таблицы, а доступ
-- режут правила RLS выше. Здесь второй замок: лишние права убраны совсем.
--   anon (гость с сайта)        — только добавить заявку;
--   authenticated (сотрудник)   — читать и менять своё заведение (по RLS).
revoke all on public.bookings, public.staff, public.feedback, public.guests, public.audit_log
  from anon, authenticated;

grant insert                 on public.bookings  to anon;
grant select, insert, update on public.bookings  to authenticated;
grant select                 on public.staff     to authenticated;
grant select                 on public.feedback  to authenticated;
grant select, insert, update, delete on public.guests to authenticated;
grant select                 on public.audit_log to authenticated;

-- Функции для гостя по ссылке остаются открытыми (они отдают только одну
-- бронь по её длинному случайному номеру), служебные — закрыты.
revoke execute on function public.touch_updated_at() from public, anon, authenticated;
revoke execute on function public.booking_to_guest() from public, anon, authenticated;
