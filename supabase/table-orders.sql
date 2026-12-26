-- ============================================================================
-- ЗАКАЗЫ СО СТОЛА ПО QR: гость → официант → кухня. Запускать ПОСЛЕ schema.sql,
-- preorders.sql и hardening.sql (нужны private.is_staff, venue_live, human_ok,
-- menu_prices). Можно повторно.
--
-- Как это работает:
--   • Гость (anon) только создаёт заказ и вызов. Статусы он не меняет.
--     Цены и сумму считает сервер по меню (menu_prices), а не телефон.
--   • Официант и кухня (авторизованный персонал заведения) читают и ведут
--     заказы: официант принимает («cooking»), кухня отмечает блюда готовыми
--     и забранными, официант закрывает стол.
--   • Гость читает заказы своего стола или своей брони (без имён и телефонов:
--     их в этих заказах нет).
-- ============================================================================

create table if not exists public.table_orders (
  id         text not null,
  venue_id   text not null,
  table_id   text not null,
  data       jsonb not null,           -- весь заказ как в table-store.js
  status     text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (venue_id, id)          -- номер заказа уникален внутри заведения
);
create index if not exists table_orders_venue_idx on public.table_orders (venue_id, created_at desc);

create table if not exists public.table_calls (
  id         text not null,
  venue_id   text not null,
  table_id   text not null,
  data       jsonb not null,
  done       boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (venue_id, id)
);
create index if not exists table_calls_venue_idx on public.table_calls (venue_id, created_at desc);

-- Когда стол закрыли в последний раз (мс): всё, что раньше, в счёт не входит
create table if not exists public.table_closed (
  venue_id  text not null,
  table_id  text not null,
  closed_at bigint not null,
  primary key (venue_id, table_id)
);

alter table public.table_orders enable row level security;
alter table public.table_calls  enable row level security;
alter table public.table_closed enable row level security;
revoke all on public.table_orders, public.table_calls, public.table_closed from anon;

drop policy if exists "staff read table_orders" on public.table_orders;
create policy "staff read table_orders" on public.table_orders for select to authenticated
  using (private.is_staff(venue_id));
drop policy if exists "staff read table_calls" on public.table_calls;
create policy "staff read table_calls" on public.table_calls for select to authenticated
  using (private.is_staff(venue_id));
drop policy if exists "staff read table_closed" on public.table_closed;
create policy "staff read table_closed" on public.table_closed for select to authenticated
  using (private.is_staff(venue_id));
-- Запись только через функции ниже.
revoke insert, update, delete, truncate on public.table_orders, public.table_calls, public.table_closed from authenticated;


-- ГОСТЬ: новый заказ или вызов официанта.
--   p = { kind: 'order', venueId, humanToken?, order: { id, table, items:[{name,qty}], note, booking:{id,date,time} } }
--   p = { kind: 'call',  venueId, call: { id, table, kind: waiter|bill, pay, tip, tipPct, amount, split, multi } }
create or replace function public.table_guest_put(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, private as $$
declare
  v_venue text := p->>'venueId';
  o jsonb := p->'order';
  c jsonb := p->'call';
  v_id text;
  v_table text;
  cur_o public.table_orders%rowtype;
  cur_c public.table_calls%rowtype;
  priced jsonb;
  d jsonb;
  bk jsonb;
  v_pre boolean;
begin
  if v_venue is null or length(v_venue) > 40 then raise exception 'bad venue'; end if;

  -- ---------------------------------------------------------------- ЗАКАЗ
  if p->>'kind' = 'order' then
    v_id := o->>'id';
    v_table := o->>'table';
    if v_id is null or v_id !~ '^[a-z0-9]{6,24}$' then raise exception 'oryn_bad_id'; end if;
    if v_table is null or length(v_table) not between 1 and 12 then raise exception 'oryn_bad_table'; end if;
    -- повторная отправка того же заказа: ничего не меняем, отдаём как есть
    select * into cur_o from public.table_orders where id = v_id and venue_id = v_venue;
    if found then return cur_o.data; end if;

    if not private.venue_live(v_venue) then raise exception 'oryn_venue_closed'; end if;
    if jsonb_array_length(coalesce(o->'items', '[]'::jsonb)) not between 1 and 40 then raise exception 'bad items'; end if;
    if not private.human_ok(p->>'humanToken') then raise exception 'oryn_not_human'; end if;
    -- не больше 10 заказов с одного стола и 60 на заведение за 10 минут (всплеск от бота)
    if (select count(*) from public.table_orders
         where venue_id = v_venue and table_id = v_table and created_at > now() - interval '10 minutes') >= 10 then
      raise exception 'oryn_limit_table';
    end if;
    if (select count(*) from public.table_orders
         where venue_id = v_venue and created_at > now() - interval '10 minutes') >= 60 then
      raise exception 'oryn_limit_venue';
    end if;

    priced := private.preorder_reprice(v_venue, o->'items');   -- цены и сумма — по меню
    bk := o->'booking';
    v_pre := bk is not null and jsonb_typeof(bk) = 'object' and coalesce(bk->>'id', '') <> '';
    d := jsonb_build_object(
      'id', v_id, 'table', v_table,
      'items', (select jsonb_agg(jsonb_build_object('name', i->>'name', 'qty', (i->>'qty')::int,
                                  'price', private.price_num(i->>'price')))
                  from jsonb_array_elements(priced->'items') i),
      'note', left(coalesce(o->>'note', ''), 300),
      'status', case when v_pre then 'pre' else 'new' end,
      'ts', (extract(epoch from now()) * 1000)::bigint);
    if v_pre then
      if length(bk->>'id') > 40 then raise exception 'bad booking'; end if;
      d := d || jsonb_build_object('booking', jsonb_build_object(
             'id', bk->>'id', 'date', left(coalesce(bk->>'date', ''), 10), 'time', left(coalesce(bk->>'time', ''), 5)));
    end if;
    insert into public.table_orders (id, venue_id, table_id, data, status) values (v_id, v_venue, v_table, d, d->>'status');
    return d;
  end if;

  -- ---------------------------------------------------------------- ВЫЗОВ
  if p->>'kind' = 'call' then
    v_id := c->>'id';
    v_table := c->>'table';
    if v_id is null or v_id !~ '^[a-z0-9]{6,24}$' then raise exception 'oryn_bad_id'; end if;
    if v_table is null or length(v_table) not between 1 and 12 then raise exception 'oryn_bad_table'; end if;
    if c->>'kind' not in ('waiter', 'bill') then raise exception 'bad call'; end if;
    if not private.venue_live(v_venue) then raise exception 'oryn_venue_closed'; end if;

    select * into cur_c from public.table_calls where id = v_id and venue_id = v_venue;
    if not found then
      if (select count(*) from public.table_calls
           where venue_id = v_venue and table_id = v_table and created_at > now() - interval '10 minutes') >= 20 then
        raise exception 'oryn_limit_table';
      end if;
      -- номер стола гость присылает сам, поэтому нужен и общий лимит на заведение
      if (select count(*) from public.table_calls
           where venue_id = v_venue and created_at > now() - interval '10 minutes') >= 60 then
        raise exception 'oryn_limit_venue';
      end if;
      -- если кафе сохранило свой план зала (hall-editor.sql), вызов только с настоящего стола
      if to_regclass('public.venue_hall') is not null then
        if exists (select 1 from public.venue_hall h where h.venue_id = v_venue
                    and not exists (select 1 from jsonb_array_elements(h.data) x where x->>'id' = v_table)) then
          raise exception 'oryn_bad_table';
        end if;
      end if;
      d := jsonb_build_object('id', v_id, 'table', v_table, 'kind', c->>'kind', 'done', false,
                              'ts', (extract(epoch from now()) * 1000)::bigint);
    else
      if cur_c.done or coalesce((cur_c.data->>'going')::boolean, false) then return cur_c.data; end if;  -- уже в работе
      d := cur_c.data;
    end if;
    -- гость может задать только способ оплаты, чаевые, сумму и текст про деление счёта
    if c->>'pay' in ('kaspi', 'card', 'cash') then d := d || jsonb_build_object('pay', c->>'pay'); end if;
    if (c->>'tip') ~ '^\d{1,7}$'    then d := d || jsonb_build_object('tip', (c->>'tip')::int); end if;
    if (c->>'tipPct') ~ '^\d{1,2}$' then d := d || jsonb_build_object('tipPct', (c->>'tipPct')::int); end if;
    if (c->>'amount') ~ '^\d{1,8}$' then d := d || jsonb_build_object('amount', (c->>'amount')::int); end if;
    if c ? 'split' then d := d || jsonb_build_object('split', left(coalesce(c->>'split', ''), 200)); end if;
    if (c->>'multi') = 'true' then d := d || jsonb_build_object('multi', true); end if;
    insert into public.table_calls (id, venue_id, table_id, data) values (v_id, v_venue, v_table, d)
    on conflict (venue_id, id) do update set data = excluded.data, updated_at = now();
    return d;
  end if;

  raise exception 'bad kind';
end $$;
grant execute on function public.table_guest_put(jsonb) to anon, authenticated;

-- Число из строки цены «2500 ₸» (preorder_reprice отдаёт цену строкой)
create or replace function private.price_num(p text) returns int
language sql immutable as $$ select coalesce(nullif(regexp_replace(coalesce(p, ''), '\D', '', 'g'), '')::int, 0) $$;


-- ГОСТЬ: что у моего стола (или у моей брони): заказы и вызовы, без личных данных.
create or replace function public.table_guest_get(p_venue text, p_table text, p_booking text default null) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_closed bigint;
begin
  if p_venue is null or length(p_venue) > 40 or (p_table is null and p_booking is null) then
    return jsonb_build_object('orders', '[]'::jsonb, 'calls', '[]'::jsonb, 'closed', 0);
  end if;
  select coalesce(max(closed_at), 0) into v_closed from public.table_closed
   where venue_id = p_venue and table_id = coalesce(p_table, '');
  return jsonb_build_object(
    'closed', v_closed,
    'orders', coalesce((select jsonb_agg(data order by created_at) from public.table_orders
                         where venue_id = p_venue and created_at > now() - interval '24 hours'
                           and ((p_booking is not null and data->'booking'->>'id' = p_booking)
                             or (p_booking is null and table_id = p_table))), '[]'::jsonb),
    'calls',  coalesce((select jsonb_agg(data order by created_at) from public.table_calls
                         where venue_id = p_venue and created_at > now() - interval '24 hours'
                           and p_booking is null and table_id = p_table), '[]'::jsonb));
end $$;
grant execute on function public.table_guest_get(text, text, text) to anon, authenticated;


-- ПЕРСОНАЛ: всё по заведению (официант и кухня). Предзаказы к броням держим 14 дней.
create or replace function public.table_staff_list(p_venue text) returns jsonb
language plpgsql stable security definer set search_path = public, private as $$
begin
  if not private.is_staff(p_venue) then raise exception 'forbidden'; end if;
  return jsonb_build_object(
    'orders', coalesce((select jsonb_agg(data order by created_at) from public.table_orders
                         where venue_id = p_venue
                           and (created_at > now() - interval '24 hours'
                                or (status = 'pre' and created_at > now() - interval '14 days'))), '[]'::jsonb),
    'calls',  coalesce((select jsonb_agg(data order by created_at) from public.table_calls
                         where venue_id = p_venue and created_at > now() - interval '24 hours'), '[]'::jsonb),
    'closed', coalesce((select jsonb_object_agg(table_id, closed_at) from public.table_closed
                         where venue_id = p_venue), '{}'::jsonb));
end $$;
grant execute on function public.table_staff_list(text) to authenticated;


-- ПЕРСОНАЛ: сохранить заказ / вызов / закрытие стола.
--   p = { kind: 'order', venueId, order: {...} }   — статус, отметки блюд (ready, taken)
--   p = { kind: 'call',  venueId, call: {...} }    — «иду», «готово»
--   p = { kind: 'close', venueId, table, at }
-- Если заказ уже есть, отметки блюд «готово» и «забрали» не стираются: кухня и
-- официант могут нажимать одновременно с разных экранов.
create or replace function public.table_staff_put(p jsonb) returns jsonb
language plpgsql security definer set search_path = public, private as $$
declare
  v_venue text := p->>'venueId';
  o jsonb := p->'order';
  c jsonb := p->'call';
  cur public.table_orders%rowtype;
  merged jsonb;
  v_at bigint;
begin
  if not private.is_staff(v_venue) then raise exception 'forbidden'; end if;

  if p->>'kind' = 'order' then
    if (o->>'id') is null or (o->>'id') !~ '^[a-z0-9]{6,24}$' or length(coalesce(o->>'table', '')) not between 1 and 12 then
      raise exception 'bad order';
    end if;
    select * into cur from public.table_orders where id = o->>'id' and venue_id = v_venue;
    if found then
      merged := o;
      if jsonb_typeof(cur.data->'items') = 'array' and jsonb_typeof(o->'items') = 'array'
         and jsonb_array_length(cur.data->'items') = jsonb_array_length(o->'items') then
        merged := jsonb_set(o, '{items}', (
          select jsonb_agg(ni.value || jsonb_strip_nulls(jsonb_build_object('ready', oi.value->'ready', 'taken', oi.value->'taken'))
                           order by ni.ord)
            from jsonb_array_elements(o->'items') with ordinality ni(value, ord)
            join jsonb_array_elements(cur.data->'items') with ordinality oi(value, ord) using (ord)));
      end if;
      -- заказ, который уже подан, обратно не оживает
      if cur.status = 'served' and merged->>'status' in ('new', 'cooking', 'ready') then
        merged := jsonb_set(merged, '{status}', '"served"');
      end if;
      update public.table_orders set data = merged, status = merged->>'status', updated_at = now() where id = cur.id and venue_id = v_venue;
      return merged;
    end if;
    insert into public.table_orders (id, venue_id, table_id, data, status)
      values (o->>'id', v_venue, o->>'table', o, coalesce(o->>'status', 'new'));
    return o;
  end if;

  if p->>'kind' = 'call' then
    if (c->>'id') is null or (c->>'id') !~ '^[a-z0-9]{6,24}$' or length(coalesce(c->>'table', '')) not between 1 and 12 then
      raise exception 'bad call';
    end if;
    insert into public.table_calls (id, venue_id, table_id, data, done)
      values (c->>'id', v_venue, c->>'table', c, coalesce((c->>'done')::boolean, false))
    on conflict (venue_id, id) do update set data = excluded.data, done = excluded.done, updated_at = now();
    return c;
  end if;

  if p->>'kind' = 'close' then
    if length(coalesce(p->>'table', '')) not between 1 and 12 then raise exception 'bad table'; end if;
    v_at := coalesce(nullif(p->>'at', '')::bigint, (extract(epoch from now()) * 1000)::bigint);
    insert into public.table_closed (venue_id, table_id, closed_at) values (v_venue, p->>'table', v_at)
    on conflict (venue_id, table_id) do update set closed_at = greatest(public.table_closed.closed_at, excluded.closed_at);
    update public.table_calls set done = true, data = jsonb_set(data, '{done}', 'true'), updated_at = now()
     where venue_id = v_venue and table_id = p->>'table' and not done;
    return jsonb_build_object('closed', v_at);
  end if;

  raise exception 'bad kind';
end $$;
grant execute on function public.table_staff_put(jsonb) to authenticated;


-- Раз в сутки чистить заказы старше 30 дней (вызывать из pg_cron или вручную)
create or replace function private.table_purge() returns void
language sql security definer set search_path = public as $$
  delete from public.table_orders where created_at < now() - interval '30 days';
  delete from public.table_calls  where created_at < now() - interval '30 days';
$$;
