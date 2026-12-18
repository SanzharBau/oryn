-- ============================================================================
-- РЕДАКТОР МЕНЮ ДЛЯ КАФЕ. Запускать ПОСЛЕ schema.sql, preorders.sql и hardening.sql
-- (нужны private.is_staff и таблица menu_prices). Можно повторно.
--
--   • Меню заведения лежит в public.venue_menu (целиком, как массив разделов).
--     Если строки нет, сайт показывает меню из venues.js.
--   • Гости читают его через venue_menu_get (без входа), пишет только владелец
--     или менеджер заведения через venue_menu_put.
--   • При сохранении цены автоматически попадают в public.menu_prices: по ней
--     сервер проверяет сумму предзаказов и заказов со стола. Руками гонять
--     menu-to-sql.mjs после каждой правки цен больше не нужно.
-- ============================================================================

create table if not exists public.venue_menu (
  venue_id   text primary key,
  data       jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid
);
alter table public.venue_menu enable row level security;
revoke all on public.venue_menu from anon;
revoke insert, update, delete, truncate on public.venue_menu from authenticated;
drop policy if exists "staff read venue_menu" on public.venue_menu;
create policy "staff read venue_menu" on public.venue_menu for select to authenticated
  using (private.is_staff(venue_id));

create or replace function private.is_manager(p_venue text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.staff s
                  where s.user_id = auth.uid() and s.venue_id = p_venue and s.role in ('owner', 'manager'))
$$;
grant execute on function private.is_manager(text) to authenticated;

-- ГОСТЬ: меню заведения (null — своего меню нет, берётся из venues.js)
create or replace function public.venue_menu_get(p_venue text) returns jsonb
language sql stable security definer set search_path = public as $$
  select data from public.venue_menu where venue_id = p_venue
$$;
grant execute on function public.venue_menu_get(text) to anon, authenticated;

-- ВЛАДЕЛЕЦ / МЕНЕДЖЕР: сохранить меню и обновить цены для проверки заказов
create or replace function public.venue_menu_put(p_venue text, p jsonb) returns jsonb
language plpgsql security definer set search_path = public, private as $$
declare
  sec jsonb; it jsonb; pr int; n_items int := 0;
begin
  if not private.is_manager(p_venue) then raise exception 'forbidden'; end if;
  if jsonb_typeof(p) <> 'array' or jsonb_array_length(p) not between 1 and 40 then raise exception 'oryn_bad_menu'; end if;
  if length(p::text) > 2500000 then raise exception 'oryn_menu_too_big'; end if;
  create temp table if not exists _menu_rows (name text, price int) on commit drop;
  delete from _menu_rows;
  for sec in select * from jsonb_array_elements(p) loop
    if jsonb_typeof(sec) <> 'object' or length(coalesce(sec->>'section', '')) not between 1 and 80
       or jsonb_typeof(sec->'items') <> 'array' or jsonb_array_length(sec->'items') > 200 then
      raise exception 'oryn_bad_section';
    end if;
    for it in select * from jsonb_array_elements(sec->'items') loop
      if jsonb_typeof(it) <> 'object' or length(coalesce(it->>'name', '')) not between 1 and 80 then raise exception 'oryn_bad_dish'; end if;
      -- фото: либо файл с сайта (media/…), либо маленький JPEG прямо в меню (до ~45 КБ)
      if it ? 'photo' and not (
           jsonb_typeof(it->'photo') = 'string'
           and ((it->>'photo') ~ '^media/[A-Za-z0-9._/-]{1,120}$'
             or ((it->>'photo') ~ '^data:image/jpeg;base64,[A-Za-z0-9+/=]+$' and length(it->>'photo') <= 70000))) then
        raise exception 'oryn_bad_photo';
      end if;
      pr := nullif(regexp_replace(coalesce(it->>'price', ''), '\D', '', 'g'), '')::int;
      if pr is null or pr > 10000000 then raise exception 'oryn_bad_price'; end if;
      if exists (select 1 from _menu_rows where name = it->>'name') then raise exception 'oryn_duplicate_name'; end if;
      insert into _menu_rows values (it->>'name', pr);
      n_items := n_items + 1;
    end loop;
  end loop;
  if n_items = 0 then raise exception 'oryn_bad_menu'; end if;

  insert into public.venue_menu (venue_id, data, updated_by) values (p_venue, p, auth.uid())
  on conflict (venue_id) do update set data = excluded.data, updated_at = now(), updated_by = excluded.updated_by;
  delete from public.menu_prices where venue_id = p_venue;
  insert into public.menu_prices (venue_id, name, price) select p_venue, name, price from _menu_rows;
  return jsonb_build_object('dishes', n_items);
end $$;
grant execute on function public.venue_menu_put(text, jsonb) to authenticated;

-- ВЛАДЕЛЕЦ / МЕНЕДЖЕР: вернуть меню из venues.js (своё меню удаляется)
create or replace function public.venue_menu_reset(p_venue text) returns void
language plpgsql security definer set search_path = public, private as $$
begin
  if not private.is_manager(p_venue) then raise exception 'forbidden'; end if;
  delete from public.venue_menu where venue_id = p_venue;
end $$;
grant execute on function public.venue_menu_reset(text) to authenticated;
