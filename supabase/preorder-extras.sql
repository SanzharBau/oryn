-- ============================================================================
-- ПРЕДЗАКАЗЫ: правила кафе, которые сервер проверяет сам (а не только экран гостя).
-- Запускать ПОСЛЕ preorders.sql и hardening.sql, можно повторно.
--   • пауза приёма (settings.paused) — нельзя оформить, даже если страница старая;
--   • стоп-лист (settings.stop = ["Донер XL", …]) — блюда, которых нет;
--   • лимит заказов на слот (settings.slotCap) — сколько заказов на каждые
--     10 минут времени прихода, чтобы кухня не утонула в час пик;
--   • время прихода не дальше суток вперёд;
--   • preorder_slots(venue) — какие слоты заняты: только числа, без имён и телефонов.
-- ============================================================================

-- ПРЕДЗАКАЗ ГОСТЯ: функция из hardening.sql + правила кафе. Заменяет её.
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
  st jsonb;
  slot_cap int;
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
    -- правила кафе из preorder_settings: пауза, стоп-лист, лимит заказов на слот
    perform pg_advisory_xact_lock(hashtext('preorder:' || v_venue));
    select coalesce(data, '{}'::jsonb) into st from public.preorder_settings where venue_id = v_venue;
    st := coalesce(st, '{}'::jsonb);
    if coalesce((st->>'paused')::boolean, false) then raise exception 'oryn_paused'; end if;
    if exists (select 1 from jsonb_array_elements(d->'items') it
                where (st->'stop') ? (it->>'name')) then
      raise exception 'oryn_item_stopped';
    end if;
    slot_cap := case when (st->>'slotCap') ~ '^\d{1,3}$' then (st->>'slotCap')::int else 0 end;
    new_ready := nullif(d->>'readyAt', '')::bigint;
    if new_ready is not null and new_ready > (extract(epoch from now()) * 1000)::bigint + 24 * 3600000 then
      raise exception 'oryn_bad_time';
    end if;
    if slot_cap > 0 and new_ready is not null and (select count(*) from public.preorders
         where venue_id = v_venue and status in ('awaiting', 'scheduled', 'cooking')
           and (data->>'readyAt')::bigint / 600000 = new_ready / 600000) >= slot_cap then
      raise exception 'oryn_slot_full';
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

-- Занятые слоты для экрана гостя: только время прихода активных заказов
create or replace function public.preorder_slots(p_venue text) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg((data->>'readyAt')::bigint), '[]'::jsonb)
    from public.preorders
   where venue_id = p_venue and status in ('awaiting', 'scheduled', 'cooking')
     and (data->>'readyAt')::bigint > (extract(epoch from now()) * 1000)::bigint - 30 * 60000
$$;
grant execute on function public.preorder_slots(text) to anon, authenticated;
