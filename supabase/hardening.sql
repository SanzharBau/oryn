-- ============================================================================
-- HARDENING.SQL — защита перед пилотом (запускать ПОСЛЕ schema.sql и preorders.sql)
-- Файл можно запускать повторно.
--
-- 1. Проверка «не робот» (Cloudflare Turnstile) для брони и предзаказа с сайта.
--    Включается, когда в private.settings записан секретный ключ Turnstile:
--      insert into private.settings values ('turnstile_secret', '0x4AAA…')
--        on conflict (key) do update set value = excluded.value;
--    Пока ключа нет, проверка выключена (демо и тесты работают как раньше).
-- 2. Бронь и предзаказ принимаются только для подключённых заведений
--    (у заведения есть хотя бы один сотрудник в public.staff).
-- 3. Сумму предзаказа считает сервер по таблице public.menu_prices,
--    а не телефон гостя. Меню заливается скриптом supabase/menu-to-sql.mjs.
-- 4. Номер нового предзаказа должен быть длинным случайным (o + 32 hex),
--    иначе его можно угадать и прочитать чужой заказ.
-- ============================================================================

create schema if not exists private;
revoke all on schema private from anon, authenticated;

-- Синхронные HTTP-запросы из базы (есть в Supabase и в образе supabase/postgres)
create extension if not exists http with schema extensions;

create table if not exists private.settings (
  key   text primary key,
  value text not null
);


-- 1. «НЕ РОБОТ» ------------------------------------------------------------
-- Спрашиваем Cloudflare, настоящий ли токен. Токен одноразовый: повтор Cloudflare отклонит.
create or replace function private.turnstile_verify(p_token text, p_secret text) returns boolean
language plpgsql security definer set search_path = public, private, extensions as $$
declare r record;
begin
  select status, content into r from extensions.http_post(
    'https://challenges.cloudflare.com/turnstile/v0/siteverify',
    'secret=' || extensions.urlencode(p_secret) || '&response=' || extensions.urlencode(p_token),
    'application/x-www-form-urlencoded');
  return r.status = 200 and coalesce((r.content::jsonb->>'success')::boolean, false);
exception when others then
  return false;   -- Cloudflare недоступен: лучше отказать боту, чем пропустить (гость повторит)
end $$;

create or replace function private.human_ok(p_token text) returns boolean
language plpgsql security definer set search_path = public, private as $$
declare s text;
begin
  select value into s from private.settings where key = 'turnstile_secret';
  if s is null or s = '' then return true; end if;           -- проверка выключена
  if p_token is null or length(p_token) < 10 or length(p_token) > 4096 then return false; end if;
  return private.turnstile_verify(p_token, s);
end $$;

create or replace function private.venue_live(p_venue text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.staff s where s.venue_id = p_venue)
$$;


-- 2. БРОНЬ С САЙТА ---------------------------------------------------------
-- Токен приходит в отдельной колонке и сразу стирается, в базе не хранится.
alter table public.bookings add column if not exists human_token text;

create or replace function private.booking_human() returns trigger
language plpgsql security definer set search_path = public, private as $$
begin
  if coalesce(auth.jwt()->>'role', '') <> 'anon' then
    new.human_token := null;
    return new;
  end if;
  if not private.venue_live(new.venue_id) then
    raise exception 'oryn_venue_closed' using hint = 'Заведение пока не принимает брони через сайт';
  end if;
  if not private.human_ok(new.human_token) then
    raise exception 'oryn_not_human' using hint = 'Проверка «не робот» не пройдена';
  end if;
  new.human_token := null;
  return new;
end $$;

-- имя триггера начинается с a_, чтобы он сработал раньше антиспама (bookings_guard)
drop trigger if exists bookings_a_human on public.bookings;
create trigger bookings_a_human before insert on public.bookings
  for each row execute function private.booking_human();


-- 3. МЕНЮ С ЦЕНАМИ ДЛЯ ПРОВЕРКИ СУММЫ --------------------------------------
create table if not exists public.menu_prices (
  venue_id text not null,
  name     text not null,
  price    int  not null check (price between 0 and 10000000),   -- в тенге
  primary key (venue_id, name)
);
alter table public.menu_prices enable row level security;
drop policy if exists "staff manage menu" on public.menu_prices;
create policy "staff manage menu" on public.menu_prices for all to authenticated
  using (private.is_staff(venue_id)) with check (private.is_staff(venue_id));
revoke all on public.menu_prices from anon;
grant select, insert, update, delete on public.menu_prices to authenticated;

-- Пересчитать позиции и сумму по меню заведения. Неизвестное блюдо = отказ.
create or replace function private.preorder_reprice(p_venue text, p_items jsonb) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  it jsonb; q int; pr int; out_items jsonb := '[]'::jsonb; v_sum int := 0;
begin
  if not exists (select 1 from public.menu_prices where venue_id = p_venue) then
    raise exception 'oryn_menu_missing';
  end if;
  for it in select * from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) loop
    q := case when (it->>'qty') ~ '^\d{1,3}$' then (it->>'qty')::int else 0 end;
    if q not between 1 and 50 then raise exception 'oryn_bad_qty'; end if;
    select price into pr from public.menu_prices where venue_id = p_venue and name = it->>'name';
    if not found then raise exception 'oryn_unknown_item'; end if;
    out_items := out_items || jsonb_build_object('name', it->>'name', 'qty', q, 'price', pr || ' ₸');
    v_sum := v_sum + q * pr;
  end loop;
  return jsonb_build_object('items', out_items, 'total', v_sum);
end $$;


-- 4. ПРЕДЗАКАЗ ГОСТЯ: всё вместе -------------------------------------------
-- Та же функция, что в preorders.sql, плюс проверки 1–4. Заменяет её.
create or replace function public.preorder_guest_put(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, private as $$
declare
  v_id text := p->>'id';
  v_venue text := p->>'venueId';
  cur public.preorders%rowtype;
  d jsonb := p - 'venueId' - 'humanToken';
  priced jsonb;
  new_ready bigint;
  new_status text;
begin
  if v_id is null or v_venue is null or length(v_id) > 40 or length(v_venue) > 40 then
    raise exception 'bad order';
  end if;
  select * into cur from public.preorders where id = v_id and venue_id = v_venue;
  if not found then
    if v_id !~ '^o[0-9a-f]{32}$' then raise exception 'oryn_bad_id'; end if;
    if not private.venue_live(v_venue) then raise exception 'oryn_venue_closed'; end if;
    if jsonb_array_length(coalesce(d->'items', '[]'::jsonb)) not between 1 and 60 then
      raise exception 'bad items';
    end if;
    if not private.human_ok(p->>'humanToken') then raise exception 'oryn_not_human'; end if;
    -- не больше 5 неоплаченных заказов с одного телефона за 10 минут
    if (select count(*) from public.preorders
         where venue_id = v_venue and status = 'awaiting'
           and data->>'phone' = d->>'phone' and created_at > now() - interval '10 minutes') >= 5 then
      raise exception 'too many';
    end if;
    -- не больше 40 новых заказов в заведение за 10 минут (всплеск от бота)
    if (select count(*) from public.preorders
         where venue_id = v_venue and created_at > now() - interval '10 minutes') >= 40 then
      raise exception 'oryn_limit_venue';
    end if;
    -- сумму и цены считает сервер по меню, а не телефон гостя
    priced := private.preorder_reprice(v_venue, d->'items');
    d := d || jsonb_build_object('items', priced->'items', 'total', priced->'total');
    new_status := case when d->>'payment' = 'pickup' then 'scheduled' else 'awaiting' end;
    d := jsonb_set(jsonb_set(d, '{status}', to_jsonb(new_status)), '{paid}', 'false');
    d := d - 'refund' - 'paidAt' - 'invoiced' - 'kitchenLive';
    insert into public.preorders (id, venue_id, data, status, paid) values (v_id, v_venue, d, new_status, false);
    return d;
  end if;
  -- существующий заказ: гость может только опоздать, отметить «на месте»,
  -- забрать готовый заказ и отменить до старта готовки
  d := cur.data;
  if p ? 'arrived' and (p->>'arrived')::boolean then
    d := d || jsonb_build_object('arrived', true, 'arrivedAt', p->'arrivedAt');
  end if;
  new_ready := nullif(p->>'readyAt', '')::bigint;
  if new_ready is not null and new_ready > (d->>'readyAt')::bigint
     and new_ready <= (d->>'readyAt')::bigint + 60 * 60000 then
    d := d || jsonb_build_object('readyAt', new_ready, 'lateBy', p->'lateBy');
  end if;
  if p->>'status' = 'picked' and cur.status = 'ready' then
    d := jsonb_set(d, '{status}', '"picked"');
  elsif p->>'status' = 'cancelled' and cur.status in ('awaiting', 'scheduled') then
    d := d || jsonb_build_object('status', 'cancelled', 'cancelledBy', 'guest',
             'cancelledAt', p->'cancelledAt',
             'refund', case when cur.paid then 'due' else 'none' end);
  end if;
  update public.preorders set data = d, status = d->>'status', updated_at = now() where id = v_id;
  return d;
end $$;
grant execute on function public.preorder_guest_put(jsonb) to anon, authenticated;
