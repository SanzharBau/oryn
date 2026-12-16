-- ============================================================================
-- ПРЕДЗАКАЗЫ (навынос / фастфуд). Запускать ПОСЛЕ schema.sql, можно повторно.
-- Гость создаёт заказ и может его отменить до старта готовки.
-- Оплату и статусы кухни меняет только сотрудник заведения.
-- ============================================================================
create extension if not exists pg_net;
create schema if not exists private;

create table if not exists public.preorders (
  id          text primary key,
  venue_id    text not null,
  data        jsonb not null,                       -- весь заказ как в preorders.js
  status      text not null default 'awaiting',
  paid        boolean not null default false,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  seen_at     timestamptz,                          -- экран кафе увидел заказ (= «принято»)
  notified    int not null default 0,               -- сколько раз писали в Telegram
  notified_at timestamptz
);
create index if not exists preorders_venue_idx on public.preorders (venue_id, created_at desc);
alter table public.preorders enable row level security;

drop policy if exists "staff read preorders" on public.preorders;
create policy "staff read preorders" on public.preorders for select to authenticated
  using (exists (select 1 from public.staff s where s.user_id = auth.uid() and s.venue_id = preorders.venue_id));
-- Анонимно таблица закрыта полностью: гость работает только через функции ниже.

create or replace function private.is_staff(p_venue text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.staff s where s.user_id = auth.uid() and s.venue_id = p_venue)
$$;
grant usage on schema private to authenticated;
grant execute on function private.is_staff(text) to authenticated;

-- Куда писать, если основной чат молчит (второй менеджер, группа кухни)
alter table private.telegram add column if not exists backup_chat_id text;

-- ГОСТЬ: создать заказ. Статус и оплата выставляются сервером, не клиентом.
create or replace function public.preorder_guest_put(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_id text := p->>'id';
  v_venue text := p->>'venueId';
  cur public.preorders%rowtype;
  d jsonb := p - 'venueId';
  new_ready bigint;
  new_status text;
begin
  if v_id is null or v_venue is null or length(v_id) > 40 or length(v_venue) > 40 then
    raise exception 'bad order';
  end if;
  select * into cur from public.preorders where id = v_id and venue_id = v_venue;
  if not found then
    if jsonb_array_length(coalesce(d->'items', '[]'::jsonb)) not between 1 and 60 then
      raise exception 'bad items';
    end if;
    -- не больше 5 неоплаченных заказов с одного телефона за 10 минут
    if (select count(*) from public.preorders
         where venue_id = v_venue and status = 'awaiting'
           and data->>'phone' = d->>'phone' and created_at > now() - interval '10 minutes') >= 5 then
      raise exception 'too many';
    end if;
    -- оплата на кассе при выдаче: сразу в очередь; Kaspi: ждёт счёта и подтверждения кассира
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

-- ГОСТЬ: прочитать свой заказ (id случайный, знает только владелец)
create or replace function public.preorder_guest_get(p_venue text, p_id text) returns jsonb
language sql stable security definer set search_path = public as $$
  select data from public.preorders where id = p_id and venue_id = p_venue
$$;
grant execute on function public.preorder_guest_get(text, text) to anon, authenticated;

-- КАФЕ: сохранить заказ (оплата, статусы, возвраты). Только свой персонал.
create or replace function public.preorder_staff_put(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, private as $$
declare
  v_id text := p->>'id';
  v_venue text := p->>'venueId';
  d jsonb := p - 'venueId';
begin
  if not private.is_staff(v_venue) then raise exception 'forbidden'; end if;
  insert into public.preorders (id, venue_id, data, status, paid)
    values (v_id, v_venue, d, coalesce(d->>'status', 'awaiting'), coalesce((d->>'paid')::boolean, false))
  on conflict (id) do update
    set data = excluded.data, status = excluded.status, paid = excluded.paid, updated_at = now()
    where public.preorders.venue_id = v_venue;
  return d;
end $$;
grant execute on function public.preorder_staff_put(jsonb) to authenticated;

-- КАФЕ: список заказов за сутки. Вызов = «экран кафе видит заказ» (принято).
create or replace function public.preorder_staff_list(p_venue text) returns setof jsonb
language plpgsql security definer set search_path = public, private as $$
begin
  if not private.is_staff(p_venue) then raise exception 'forbidden'; end if;
  update public.preorders set seen_at = now()
   where venue_id = p_venue and seen_at is null;
  return query select data from public.preorders
   where venue_id = p_venue and created_at > now() - interval '24 hours' order by created_at;
end $$;
grant execute on function public.preorder_staff_list(text) to authenticated;

-- ТЕЛЕГРАМ: новый заказ и оплата. Не принято экраном — повторяем и эскалируем.
create or replace function private.preorder_message(o public.preorders, kind text) returns text
language plpgsql as $$
declare items text;
begin
  select string_agg(coalesce(i->>'qty','1') || '× ' || coalesce(i->>'name','?'), ', ')
    into items from jsonb_array_elements(o.data->'items') i;
  return case kind when 'paid' then '✅ ОПЛАЧЕНО, готовить' else '🧾 Новый предзаказ №' || coalesce(o.data->>'number','') end
    || E'\n' || coalesce(items, '')
    || E'\n' || 'Сумма: ' || coalesce(o.data->>'total', '?') || ' ₸'
    || E'\n' || coalesce(o.data->>'name', '') || ' · ' || private.phone_tail(o.data->>'phone')
    || E'\n' || 'Гость будет к ' || to_char(to_timestamp(((o.data->>'readyAt')::bigint) / 1000) at time zone 'Asia/Almaty', 'HH24:MI')
    || case when o.status = 'awaiting' then E'\n' || '⏳ Выставьте счёт в Kaspi и нажмите «Оплачено» на экране заказов' else '' end
    || E'\n' || 'Пока экран заказов не откроют, сообщение будет повторяться.';
end $$;

create or replace function private.preorder_send(o public.preorders, kind text, to_backup boolean default false) returns void
language plpgsql security definer set search_path = public, private as $$
declare tg private.telegram%rowtype; chat text;
begin
  select * into tg from private.telegram where venue_id = o.venue_id;
  if not found then return; end if;
  chat := case when to_backup and tg.backup_chat_id is not null then tg.backup_chat_id else tg.chat_id end;
  perform net.http_post(
    url := 'https://api.telegram.org/bot' || tg.bot_token || '/sendMessage',
    body := jsonb_build_object('chat_id', chat, 'text', private.preorder_message(o, kind)),
    headers := '{"Content-Type": "application/json"}'::jsonb);
end $$;

create or replace function private.preorder_trigger() returns trigger
language plpgsql security definer set search_path = public, private as $$
begin
  if tg_op = 'INSERT' then
    perform private.preorder_send(new, 'new');
    update public.preorders set notified = 1, notified_at = now() where id = new.id;
  elsif new.paid and not old.paid then
    perform private.preorder_send(new, 'paid');
    -- после оплаты кухне нужно заново подтвердить, что увидели
    update public.preorders set seen_at = null, notified = 1, notified_at = now() where id = new.id;
  end if;
  return new;
end $$;
drop trigger if exists preorders_notify on public.preorders;
create trigger preorders_notify after insert or update of paid on public.preorders
  for each row execute function private.preorder_trigger();

-- Раз в минуту: заказ без «принято» дольше 2 минут → повтор; 3-й раз и дальше — запасной чат
create or replace function private.preorder_nag() returns void
language plpgsql security definer set search_path = public, private as $$
declare o public.preorders%rowtype;
begin
  for o in select * from public.preorders
            where seen_at is null and status in ('awaiting', 'scheduled', 'cooking')
              and notified between 1 and 8 and notified_at < now() - interval '2 minutes'
              and created_at > now() - interval '12 hours'
  loop
    perform private.preorder_send(o, case when o.paid then 'paid' else 'new' end, o.notified >= 3);
    update public.preorders set notified = notified + 1, notified_at = now() where id = o.id;
  end loop;
end $$;

-- Расписание (нужен pg_cron: Database → Extensions → pg_cron). Без него повторов нет.
do $$ begin
  create extension if not exists pg_cron;
  perform cron.unschedule(jobid) from cron.job where jobname = 'oryn-preorder-nag';
  perform cron.schedule('oryn-preorder-nag', '* * * * *', 'select private.preorder_nag()');
exception when others then
  raise notice 'pg_cron не включён: повторы Telegram не будут работать (%)', sqlerrm;
end $$;


-- НАСТРОЙКИ КАФЕ (пауза приёма, «завал на кухне»): гость должен их видеть
create table if not exists public.preorder_settings (
  venue_id text primary key,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table public.preorder_settings enable row level security;

create or replace function public.preorder_settings_get(p_venue text) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce((select data from public.preorder_settings where venue_id = p_venue), '{}'::jsonb)
$$;
grant execute on function public.preorder_settings_get(text) to anon, authenticated;

create or replace function public.preorder_settings_put(p_venue text, p jsonb) returns jsonb
language plpgsql security definer set search_path = public, private as $$
begin
  if not private.is_staff(p_venue) then raise exception 'forbidden'; end if;
  insert into public.preorder_settings (venue_id, data) values (p_venue, p)
  on conflict (venue_id) do update set data = excluded.data, updated_at = now();
  return p;
end $$;
grant execute on function public.preorder_settings_put(text, jsonb) to authenticated;

-- ОТЧЁТ ВЛАДЕЛЬЦУ за 30 дней: зачем платить подписку (заказы, выручка, неявки гостей)
create or replace function public.preorder_staff_month(p_venue text) returns jsonb
language plpgsql security definer set search_path = public, private as $$
declare r jsonb;
begin
  if not private.is_staff(p_venue) then raise exception 'forbidden'; end if;
  select jsonb_build_object(
    'orders',   count(*) filter (where status <> 'cancelled' and status <> 'awaiting'),
    'paid_sum', coalesce(sum((data->>'total')::numeric) filter (where paid and status <> 'cancelled'), 0),
    'avg',      coalesce(round(avg((data->>'total')::numeric) filter (where status <> 'cancelled' and status <> 'awaiting')), 0),
    'cancelled_by_guest', count(*) filter (where status = 'cancelled' and data->>'cancelledBy' = 'guest'),
    'unpaid_timeout',     count(*) filter (where status = 'cancelled' and data->>'cancelledBy' = 'timeout'),
    'repeat_phones', (select count(*) from (select data->>'phone' p from public.preorders
         where venue_id = p_venue and created_at > now() - interval '30 days' and status <> 'cancelled'
         group by 1 having count(*) > 1) t)
  ) into r
  from public.preorders where venue_id = p_venue and created_at > now() - interval '30 days';
  return r;
end $$;
grant execute on function public.preorder_staff_month(text) to authenticated;
