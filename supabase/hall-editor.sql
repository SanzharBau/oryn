-- ============================================================================
-- РЕДАКТОР ПЛАНА ЗАЛА ДЛЯ КАФЕ. Запускать ПОСЛЕ schema.sql, hardening.sql и menu-editor.sql
-- (нужны private.is_staff и private.is_manager). Можно повторно.
--
--   • Столы заведения лежат в public.venue_hall (массив столов). Стены, окна, бар
--     и кухня остаются из venues.js: правятся только столы (место, число мест, форма).
--     Если строки нет, сайт показывает столы из venues.js.
--   • Гости читают их через venue_hall_get (без входа), пишет только владелец
--     или менеджер через venue_hall_put.
--   • Номера броней хранят номер стола. Если стол убрали, а на него есть
--     будущие брони, ответ venue_hall_put скажет, сколько их (orphaned): хостес
--     пересадит гостей вручную.
-- ============================================================================

create table if not exists public.venue_hall (
  venue_id   text primary key,
  data       jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid
);
alter table public.venue_hall enable row level security;
revoke all on public.venue_hall from anon;
revoke insert, update, delete, truncate on public.venue_hall from authenticated;
drop policy if exists "staff read venue_hall" on public.venue_hall;
create policy "staff read venue_hall" on public.venue_hall for select to authenticated
  using (private.is_staff(venue_id));

create or replace function public.venue_hall_get(p_venue text) returns jsonb
language sql stable security definer set search_path = public as $$
  select data from public.venue_hall where venue_id = p_venue
$$;
grant execute on function public.venue_hall_get(text) to anon, authenticated;

create or replace function public.venue_hall_put(p_venue text, p jsonb) returns jsonb
language plpgsql security definer set search_path = public, private as $$
declare
  t jsonb; ids text[] := '{}'; tg jsonb; orphans int;
begin
  if not private.is_manager(p_venue) then raise exception 'forbidden'; end if;
  if jsonb_typeof(p) <> 'array' or jsonb_array_length(p) not between 1 and 80 then raise exception 'oryn_bad_hall'; end if;
  for t in select * from jsonb_array_elements(p) loop
    if jsonb_typeof(t) <> 'object' then raise exception 'oryn_bad_table'; end if;
    if length(coalesce(t->>'id', '')) not between 1 and 12 then raise exception 'oryn_bad_table_id'; end if;
    if (t->>'id') = any(ids) then raise exception 'oryn_duplicate_table'; end if;
    ids := ids || (t->>'id');
    if coalesce(t->>'shape', '') not in ('round', 'square', 'rect', 'booth', 'stool') then raise exception 'oryn_bad_shape'; end if;
    if jsonb_typeof(t->'seats') <> 'number' or (t->>'seats')::numeric not between 1 and 30 then raise exception 'oryn_bad_seats'; end if;
    if jsonb_typeof(t->'x') <> 'number' or jsonb_typeof(t->'y') <> 'number'
       or (t->>'x')::numeric not between 0 and 2000 or (t->>'y')::numeric not between 0 and 2000 then
      raise exception 'oryn_bad_position';
    end if;
    if length(coalesce(t->>'zone', '')) > 20 or length(coalesce(t->>'view', '')) > 60 then raise exception 'oryn_bad_table'; end if;
    if t ? 'tags' then
      if jsonb_typeof(t->'tags') <> 'array' or jsonb_array_length(t->'tags') > 8 then raise exception 'oryn_bad_table'; end if;
      for tg in select * from jsonb_array_elements(t->'tags') loop
        if jsonb_typeof(tg) <> 'string' or length(tg #>> '{}') > 30 then raise exception 'oryn_bad_table'; end if;
      end loop;
    end if;
  end loop;
  if length(p::text) > 60000 then raise exception 'oryn_hall_too_big'; end if;

  select count(*) into orphans from public.bookings b
   where b.venue_id = p_venue and b.table_id is not null and b.date >= (now() at time zone 'Asia/Almaty')::date
     and b.status in ('new', 'confirmed') and b.table_id <> all(ids);

  insert into public.venue_hall (venue_id, data, updated_by) values (p_venue, p, auth.uid())
  on conflict (venue_id) do update set data = excluded.data, updated_at = now(), updated_by = excluded.updated_by;
  return jsonb_build_object('tables', jsonb_array_length(p), 'orphaned', orphans);
end $$;
grant execute on function public.venue_hall_put(text, jsonb) to authenticated;

create or replace function public.venue_hall_reset(p_venue text) returns void
language plpgsql security definer set search_path = public, private as $$
begin
  if not private.is_manager(p_venue) then raise exception 'forbidden'; end if;
  delete from public.venue_hall where venue_id = p_venue;
end $$;
grant execute on function public.venue_hall_reset(text) to authenticated;
