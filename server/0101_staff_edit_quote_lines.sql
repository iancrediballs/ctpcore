-- 0101_staff_edit_quote_lines.sql — staff add, change and remove items on a quote.
--
-- Ian, 2026-12-07: "check why Delen can't add remove items from a quote".
-- The phone/browser app never had a staff path for this: add_line /
-- update_line_qty / remove_line exist only in the old desktop app. These three
-- functions are that path. Rules live here, not in the UI:
--   * sales, manager or admin only (not warehouse, not customers);
--   * the order must still be a quote ('quote'), so nothing accepted changes;
--   * a quote keeps at least one item (Cancel quote is the verb for none);
--   * a Zoho estimate already on the quote locks its lines (the existing
--     sales_line_estimate_lock trigger refuses the write — not repeated here).
-- An added item comes in at price 0, so the quote shows under Needs pricing
-- again and the customer cannot accept it until staff tap Send quote.
-- Each change is written to the order's timeline (kind 'edited').
--
-- Also installs quote_drop_line from 0051 (the customer's ✕ on their own quote).
-- 0051 was never applied on live (checked pg_proc 2026-12-07). Only that one
-- function is taken from 0051: its quote_accept_check / accept_quote are older
-- than the live ones and must NOT be re-run.
--
-- REVERSE: drop function staff_quote_add_line(bigint,bigint,int),
--          staff_quote_set_qty(bigint,int), staff_quote_remove_line(bigint),
--          quote_drop_line(bigint).

begin;

create or replace function public.staff_quote_guard()
returns uuid language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if coalesce(auth_role(), '') not in ('sales', 'manager', 'admin') then
    raise exception 'Only sales, managers and admins can change the items on a quote.' using errcode = '42501';
  end if;
  return auth.uid();
end $$;
revoke all on function public.staff_quote_guard() from public, anon;
grant execute on function public.staff_quote_guard() to authenticated;

-- ── add a part (or more of one already there) ─────────────────────────────
create or replace function public.staff_quote_add_line(p_order_id bigint, p_part_id bigint, p_qty int default 1)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_me uuid := staff_quote_guard();
  v_o record; v_p record; v_l record; v_qty int; v_line bigint;
begin
  if p_qty is null or p_qty < 1 or p_qty > 999 then
    raise exception 'Quantity must be between 1 and 999.' using errcode = '22023';
  end if;
  select id, number, status into v_o from sales_order
   where id = p_order_id and deleted_at is null for update;
  if v_o.id is null then raise exception 'No such order.' using errcode = '42704'; end if;
  if v_o.status <> 'quote' then
    raise exception 'This order is already %, so its items can no longer be changed.', v_o.status using errcode = '22023';
  end if;
  select id, sku, name into v_p from part where id = p_part_id and deleted_at is null;
  if v_p.id is null then raise exception 'No such part.' using errcode = '42704'; end if;

  -- One in-stock line per part (UNIQUE(order_id, part_id, on_order) counts removed lines too).
  select id, qty, deleted_at into v_l from sales_line
   where order_id = v_o.id and part_id = v_p.id and on_order = false for update;
  if v_l.id is null then
    insert into sales_line (order_id, part_id, qty, unit_price_minor, tier_at_add)
    values (v_o.id, v_p.id, p_qty, 0, 'list') returning id into v_line;
    v_qty := p_qty;
  elsif v_l.deleted_at is not null then
    update sales_line set deleted_at = null, qty = p_qty, unit_price_minor = 0, updated_at = now()
     where id = v_l.id;
    v_line := v_l.id; v_qty := p_qty;
  else
    v_qty := least(999, v_l.qty + p_qty);
    update sales_line set qty = v_qty, updated_at = now() where id = v_l.id;
    v_line := v_l.id;
  end if;

  update sales_order
     set timeline = coalesce(timeline, '[]'::jsonb) || jsonb_build_array(order_event('edited',
           format('Added %s × %s (%s)', p_qty, v_p.name, v_p.sku), v_me, null,
           jsonb_build_object('sku', v_p.sku, 'qty', v_qty))),
         updated_at = now()
   where id = v_o.id;
  return jsonb_build_object('order_id', v_o.id, 'number', v_o.number, 'line_id', v_line,
                            'sku', v_p.sku, 'name', v_p.name, 'qty', v_qty);
end $$;
revoke all on function public.staff_quote_add_line(bigint, bigint, int) from public, anon;
grant execute on function public.staff_quote_add_line(bigint, bigint, int) to authenticated;

-- ── change a line's quantity ──────────────────────────────────────────────
create or replace function public.staff_quote_set_qty(p_line_id bigint, p_qty int)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_me uuid := staff_quote_guard();
  v_l record;
begin
  if p_qty is null or p_qty < 1 or p_qty > 999 then
    raise exception 'Quantity must be between 1 and 999.' using errcode = '22023';
  end if;
  select sl.id, sl.order_id, sl.qty, sl.deleted_at, so.status, so.number, p.sku, p.name
    into v_l
    from sales_line sl
    join sales_order so on so.id = sl.order_id and so.deleted_at is null
    join part p on p.id = sl.part_id
   where sl.id = p_line_id
   for update of sl, so;
  if v_l.id is null or v_l.deleted_at is not null then raise exception 'No such item on this quote.' using errcode = '42704'; end if;
  if v_l.status <> 'quote' then
    raise exception 'This order is already %, so its items can no longer be changed.', v_l.status using errcode = '22023';
  end if;
  if v_l.qty = p_qty then
    return jsonb_build_object('order_id', v_l.order_id, 'line_id', v_l.id, 'qty', p_qty);
  end if;

  update sales_line set qty = p_qty, updated_at = now() where id = v_l.id;
  update sales_order
     set timeline = coalesce(timeline, '[]'::jsonb) || jsonb_build_array(order_event('edited',
           format('%s (%s): quantity %s → %s', v_l.name, v_l.sku, v_l.qty, p_qty), v_me, null,
           jsonb_build_object('sku', v_l.sku, 'from', v_l.qty, 'to', p_qty))),
         updated_at = now()
   where id = v_l.order_id;
  return jsonb_build_object('order_id', v_l.order_id, 'number', v_l.number, 'line_id', v_l.id, 'qty', p_qty);
end $$;
revoke all on function public.staff_quote_set_qty(bigint, int) from public, anon;
grant execute on function public.staff_quote_set_qty(bigint, int) to authenticated;

-- ── remove a line ─────────────────────────────────────────────────────────
create or replace function public.staff_quote_remove_line(p_line_id bigint)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_me uuid := staff_quote_guard();
  v_l record; v_live int;
begin
  select sl.id, sl.order_id, sl.qty, sl.deleted_at, so.status, so.number, p.sku, p.name
    into v_l
    from sales_line sl
    join sales_order so on so.id = sl.order_id and so.deleted_at is null
    join part p on p.id = sl.part_id
   where sl.id = p_line_id
   for update of sl, so;
  if v_l.id is null then raise exception 'No such item on this quote.' using errcode = '42704'; end if;
  if v_l.status <> 'quote' then
    raise exception 'This order is already %, so its items can no longer be changed.', v_l.status using errcode = '22023';
  end if;
  if v_l.deleted_at is not null then
    raise exception 'That item has already been removed.' using errcode = '22023';
  end if;
  select count(*) into v_live from sales_line where order_id = v_l.order_id and deleted_at is null;
  if v_live <= 1 then
    raise exception 'A quote has to keep at least one item. To drop the whole quote, use Cancel quote.' using errcode = '22023';
  end if;

  update sales_line set deleted_at = now(), updated_at = now() where id = v_l.id;
  update sales_order
     set timeline = coalesce(timeline, '[]'::jsonb) || jsonb_build_array(order_event('edited',
           format('Removed %s × %s (%s)', v_l.qty, v_l.name, v_l.sku), v_me, null,
           jsonb_build_object('sku', v_l.sku, 'qty', v_l.qty))),
         updated_at = now()
   where id = v_l.order_id;
  return jsonb_build_object('order_id', v_l.order_id, 'number', v_l.number, 'line_id', v_l.id,
                            'remaining_lines', v_live - 1);
end $$;
revoke all on function public.staff_quote_remove_line(bigint) from public, anon;
grant execute on function public.staff_quote_remove_line(bigint) to authenticated;

-- ── the customer's ✕ (0051, function only) ────────────────────────────────
create or replace function public.quote_drop_line(line_id bigint)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_me bigint; v_l record; v_live int; v_total bigint;
begin
  v_me := my_customer_id();
  if v_me is null then
    raise exception 'This login is not linked to a customer account.' using errcode = '42501';
  end if;

  select sl.id, sl.order_id, sl.qty, sl.deleted_at,
         so.status, so.customer_id, so.number,
         p.sku, p.name
    into v_l
    from sales_line sl
    join sales_order so on so.id = sl.order_id and so.deleted_at is null
    join part p on p.id = sl.part_id
   where sl.id = quote_drop_line.line_id
   for update of sl, so;

  if v_l.id is null then raise exception 'No such line.' using errcode = '42704'; end if;
  if v_l.customer_id <> v_me then
    raise exception 'That order belongs to a different customer.' using errcode = '42501';
  end if;
  if v_l.status <> 'quote' then
    raise exception 'This order is already %, so its items can no longer be changed.', v_l.status using errcode = '22023';
  end if;
  if v_l.deleted_at is not null then
    raise exception 'That item has already been removed.' using errcode = '22023';
  end if;

  select count(*) into v_live from sales_line
   where order_id = v_l.order_id and deleted_at is null;
  if v_live <= 1 then
    raise exception 'A quote has to keep at least one item. To turn the whole quote down, use Decline.' using errcode = '22023';
  end if;

  update sales_line
     set deleted_at = now(), updated_at = now()
   where id = v_l.id;

  update sales_order
     set notes = concat_ws(E'\n', nullif(notes, ''),
           format('%s — customer removed %s × %s (%s) from this quote.',
                  to_char(now() at time zone 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC',
                  v_l.qty, v_l.name, v_l.sku)),
         updated_at = now()
   where id = v_l.order_id;

  select coalesce(sum(qty::bigint * unit_price_minor), 0) into v_total
    from sales_line where order_id = v_l.order_id and deleted_at is null;

  return jsonb_build_object(
    'order_id', v_l.order_id, 'number', v_l.number, 'line_id', v_l.id,
    'removed_sku', v_l.sku, 'removed_name', v_l.name,
    'remaining_lines', v_live - 1, 'total_minor', v_total);
end $$;
revoke all on function public.quote_drop_line(bigint) from public, anon;
grant execute on function public.quote_drop_line(bigint) to authenticated;

commit;
