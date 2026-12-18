-- ============================================================================
-- СТАТИСТИКА ПОСЕЩЕНИЙ. Запускать ПОСЛЕ schema.sql и hardening.sql
-- (нужны private.venue_live и private.is_manager из menu-editor.sql). Можно повторно.
--
--   • Только счётчики «заведение + день + страница». Ни имён, ни телефонов, ни IP.
--   • Гость (без входа) добавляет +1 через track_visit; читает счётчики только
--     владелец или менеджер заведения через visit_stats.
--   • Это счётчик, а не защита от накрутки: запись не требует «я не робот»,
--     чтобы не мешать гостю. Лимит 5000 за страницу в сутки не даёт раздуть базу.
-- ============================================================================

create table if not exists public.visit_counts (
  venue_id text not null,
  day      date not null,
  page     text not null check (page in ('hall', 'menu', 'banquet', 'form')),
  n        int  not null default 0,
  primary key (venue_id, day, page)
);
alter table public.visit_counts enable row level security;
revoke all on public.visit_counts from anon, authenticated;

create or replace function public.track_visit(p_venue text, p_page text) returns void
language plpgsql security definer set search_path = public, private as $$
begin
  if p_page not in ('hall', 'menu', 'banquet', 'form') then raise exception 'oryn_bad_page'; end if;
  if not private.venue_live(p_venue) then return; end if;     -- чужие и закрытые заведения не считаем
  insert into public.visit_counts (venue_id, day, page, n)
  values (p_venue, (now() at time zone 'Asia/Almaty')::date, p_page, 1)
  on conflict (venue_id, day, page) do update set n = least(public.visit_counts.n + 1, 5000);
end $$;
grant execute on function public.track_visit(text, text) to anon, authenticated;

create or replace function public.visit_stats(p_venue text, p_from date) returns table (day date, page text, n int)
language plpgsql stable security definer set search_path = public, private as $$
begin
  if not private.is_manager(p_venue) then raise exception 'forbidden'; end if;
  return query select v.day, v.page, v.n from public.visit_counts v
    where v.venue_id = p_venue and v.day >= p_from order by v.day;
end $$;
grant execute on function public.visit_stats(text, date) to authenticated;
