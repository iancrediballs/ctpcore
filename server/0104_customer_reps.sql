-- CTP Core 0104 — every customer has a salesperson; a sales rep sees only their own (15 Dec 2026).
--
-- Ian, 15 Dec: "salesman only see their own customers and not other salesmans customers, this is
-- essential." Until now every staff login (sales included) could read every customer, order and line.
--
--   customer.rep_user_id   the salesperson (app_user.id). Set automatically when a sales rep adds the
--                          customer (app, Assistant, Data API); managers/admins assign the rest in
--                          Settings > Customers (set_customer_rep).
--   who sees what          sales:            only customers where rep_user_id = them, and those
--                                             customers' orders, lines, people and rebate figures.
--                          manager / admin:  everything (unchanged).
--                          warehouse:        everything it saw before (it picks every order).
--                          customer logins:  unchanged (their own company only).
--   unassigned customers   managers/admins only, until assigned.
--
-- HOW
--   1. RESTRICTIVE row policies (AND-ed with every existing policy, whatever live has) on customer,
--      sales_order, sales_line, customer_person, customer_rebate, rebate_statement, rebate_doc_seen.
--      They only ever narrow, and only for role 'sales'.
--   2. SECURITY DEFINER functions skip RLS, so each one a sales login can call with an order, line or
--      customer id gets one line added at the top: `perform public.rep_guard(...)`. The body is read
--      from live (pg_get_functiondef), so live-only changes are kept. The final SELECT lists what was
--      guarded and anything skipped.
--   3. The phone boundary is server/sync-streams.yaml (paste it into PowerSync AFTER this runs).
--
-- REVERSE: drop the rep_scope_* policies; drop function rep_guard, rep_sees_customer, set_customer_rep,
--          customer_rep_default, app_user_rep_release; alter table customer drop column rep_user_id.
--          (Guarded functions keep a harmless `perform public.rep_guard(...)` line; re-run their
--          migration to remove it.)

begin;

-- ── 1. the column ───────────────────────────────────────────────────────────
alter table public.customer add column if not exists rep_user_id uuid
  references public.app_user(id) on delete set null;
create index if not exists customer_rep_idx on public.customer (rep_user_id) where deleted_at is null;
-- 0073 grants customer columns one by one, so a new column is invisible to the app until granted.
-- Writes stay with set_customer_rep (definer) and the insert trigger below.
grant select (rep_user_id) on public.customer to authenticated;

-- ── 2. helpers ──────────────────────────────────────────────────────────────
-- true unless the caller is a sales rep who is not this customer's rep (service role: true)
create or replace function public.rep_sees_customer(p_customer_id bigint) returns boolean
language sql stable security definer set search_path = public as $$
  select case when coalesce(auth_role(), '') <> 'sales' then true
              else exists (select 1 from customer c
                            where c.id = p_customer_id and c.rep_user_id = auth.uid()) end
$$;
revoke all on function public.rep_sees_customer(bigint) from public, anon;
grant execute on function public.rep_sees_customer(bigint) to authenticated, service_role;

-- raises unless the user (default: the caller) may work on this customer / order / line
create or replace function public.rep_guard(p_kind text, p_id bigint, p_user uuid default null) returns void
language plpgsql stable security definer set search_path = public as $$
declare v_user uuid := coalesce(p_user, auth.uid()); v_role text; v_cust bigint;
begin
  if v_user is null or p_id is null then return; end if;
  select role into v_role from app_user where id = v_user;
  if coalesce(v_role, '') <> 'sales' then return; end if;
  v_cust := case p_kind
    when 'customer' then p_id
    when 'order'    then (select customer_id from sales_order where id = p_id)
    when 'line'     then (select so.customer_id from sales_line l join sales_order so on so.id = l.order_id where l.id = p_id)
  end;
  if v_cust is null then return; end if;        -- not found: the function itself says so
  if not exists (select 1 from customer where id = v_cust and rep_user_id = v_user) then
    raise exception 'That customer belongs to another salesperson. Ask a manager to move them to you.'
      using errcode = '42501';
  end if;
end $$;
revoke all on function public.rep_guard(text, bigint, uuid) from public, anon;
grant execute on function public.rep_guard(text, bigint, uuid) to authenticated, service_role;

-- a customer added by a sales rep is theirs
create or replace function public.customer_rep_default() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.rep_user_id is null and coalesce(auth_role(), '') = 'sales' then
    new.rep_user_id := auth.uid();
  end if;
  return new;
end $$;
drop trigger if exists customer_rep_default on public.customer;
create trigger customer_rep_default before insert on public.customer
  for each row execute function public.customer_rep_default();

-- a rep who stops being a rep hands their customers back (managers reassign them)
create or replace function public.app_user_rep_release() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if old.role = 'sales' and new.role is distinct from 'sales' then
    update customer set rep_user_id = null, updated_at = now() where rep_user_id = new.id;
  end if;
  return new;
end $$;
drop trigger if exists app_user_rep_release on public.app_user;
create trigger app_user_rep_release after update of role on public.app_user
  for each row execute function public.app_user_rep_release();

-- managers / admins assign (null = unassigned)
create or replace function public.set_customer_rep(p_customer_id bigint, p_rep uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_c record; v_name text;
begin
  if coalesce(auth_role(), '') not in ('manager', 'admin') then
    raise exception 'Only a manager or admin can assign customers.' using errcode = '42501';
  end if;
  select id, name into v_c from customer where id = p_customer_id and deleted_at is null;
  if v_c.id is null then raise exception 'No such customer.' using errcode = '42704'; end if;
  if p_rep is not null then
    select coalesce(display_name, 'salesperson') into v_name from app_user where id = p_rep and role = 'sales';
    if not found then raise exception 'That login is not a salesperson.' using errcode = '22023'; end if;
  end if;
  update customer set rep_user_id = p_rep, updated_at = now() where id = v_c.id;
  return jsonb_build_object('customer_id', v_c.id, 'customer', v_c.name, 'rep_user_id', p_rep, 'rep', v_name);
end $$;
revoke all on function public.set_customer_rep(bigint, uuid) from public, anon;
grant execute on function public.set_customer_rep(bigint, uuid) to authenticated;

-- ── 3. restrictive row policies (narrow sales only; every other role unchanged) ──
drop policy if exists rep_scope_customer on public.customer;
create policy rep_scope_customer on public.customer as restrictive for all to authenticated
  using (coalesce(auth_role(), '') <> 'sales' or rep_user_id = auth.uid())
  with check (coalesce(auth_role(), '') <> 'sales' or rep_user_id = auth.uid());

drop policy if exists rep_scope_sales_order on public.sales_order;
create policy rep_scope_sales_order on public.sales_order as restrictive for all to authenticated
  using (public.rep_sees_customer(customer_id)) with check (public.rep_sees_customer(customer_id));

drop policy if exists rep_scope_sales_line on public.sales_line;
create policy rep_scope_sales_line on public.sales_line as restrictive for all to authenticated
  using (public.rep_sees_customer(coalesce(customer_id, (select so.customer_id from public.sales_order so where so.id = order_id))))
  with check (public.rep_sees_customer(coalesce(customer_id, (select so.customer_id from public.sales_order so where so.id = order_id))));

do $pol$
declare t text;
begin
  foreach t in array array['customer_person', 'customer_rebate', 'rebate_statement', 'rebate_doc_seen'] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop policy if exists %I on public.%I', 'rep_scope_' || t, t);
      execute format('create policy %I on public.%I as restrictive for all to authenticated
                        using (public.rep_sees_customer(customer_id)) with check (public.rep_sees_customer(customer_id))',
                     'rep_scope_' || t, t);
    end if;
  end loop;
end $pol$;

-- ── 3b. first assignment from history ─────────────────────────────────────────
-- An unassigned customer goes to the sales rep who raised, priced or sent most of its orders
-- (sales_order.raised_by + timeline by_id). Test/QA logins never get customers. Customers with no
-- sales-rep history stay unassigned: assign them in Settings → Customers & reps.
with acts as (
  select so.customer_id, x.uid
    from public.sales_order so
    cross join lateral (
      select so.raised_by as uid
      union all
      select (e->>'by_id')::uuid from jsonb_array_elements(coalesce(so.timeline, '[]'::jsonb)) e
       where e->>'kind' in ('created', 'priced', 'quoted', 'edited')
         and e->>'by_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ) x
   where so.deleted_at is null and x.uid is not null
), who as (
  select a.customer_id, a.uid, count(*) n
    from acts a join public.app_user u on u.id = a.uid
   where u.role = 'sales' and coalesce(u.display_name, '') !~* '(test|\mqa\M)'
   group by 1, 2
), best as (
  select distinct on (customer_id) customer_id, uid from who order by customer_id, n desc, uid
)
update public.customer c set rep_user_id = b.uid, updated_at = now()
  from best b where c.id = b.customer_id and c.rep_user_id is null and c.deleted_at is null;

-- ── 4. guard the SECURITY DEFINER functions a sales login can call ──────────
drop table if exists pg_temp._rep_guard_report;
create temporary table _rep_guard_report (fn text, result text);

do $g$
declare
  r record; d text; arg text; kind text; guard text; i int; pos int; rest text; m text;
  names text[] := array['price_quote', 'quote_price_check', 'fill_quote_from_list', 'order_prices',
    'cancel_order', 'staff_quote_add_line', 'staff_quote_set_qty', 'staff_quote_remove_line',
    'split_quote_line', 'unsplit_quote_line', 'quote_drop_line', 'invoice_order', 'fulfil_order',
    'override_fulfil_gate', 'quote_accept_check', 'rebate_customer', 'rebate_set_customer',
    'set_customer_on_account', 'request_parts_for', 'accept_quote_on_behalf'];
begin
  for r in
    select p.oid, p.proname, p.proargnames, p.pronargs, l.lanname, p.prosecdef
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace join pg_language l on l.oid = p.prolang
     where n.nspname = 'public' and p.proname = any (names)
  loop
    d := pg_get_functiondef(r.oid);
    if position('public.rep_guard(' in d) > 0 then
      insert into _rep_guard_report values (r.oid::regprocedure::text, 'already guarded'); continue;
    end if;
    if r.lanname <> 'plpgsql' then
      insert into _rep_guard_report values (r.oid::regprocedure::text, 'SKIPPED: language ' || r.lanname); continue;
    end if;
    arg := null; kind := null;
    for i in 1 .. coalesce(r.pronargs, 0) loop
      if r.proargnames[i] in ('order_id', 'p_order_id') then arg := r.proargnames[i]; kind := 'order'; exit; end if;
      if r.proargnames[i] in ('line_id', 'p_line_id') then arg := r.proargnames[i]; kind := 'line'; exit; end if;
      if r.proargnames[i] in ('customer_id', 'p_customer_id') then arg := r.proargnames[i]; kind := 'customer'; exit; end if;
    end loop;
    if arg is null then
      insert into _rep_guard_report values (r.oid::regprocedure::text, 'SKIPPED: no order/line/customer argument'); continue;
    end if;
    guard := format('perform public.rep_guard(%L, %s.%I%s);', kind, r.proname, arg,
                    case when r.proname = 'accept_quote_on_behalf' then ', p_staff' else '' end);
    -- the body's BEGIN: right after AS $function$, or the first line that starts with it
    -- (so a "begin" inside a DECLARE comment or default is never matched)
    pos := position('$function$' in d) + length('$function$');
    rest := substr(d, pos);
    m := coalesce((regexp_match(rest, '^(\s*begin)\M', 'i'))[1], (regexp_match(rest, '^(.*?\n[ \t]*begin)\M', 'i'))[1]);
    if pos = length('$function$') or m is null then
      insert into _rep_guard_report values (r.oid::regprocedure::text, 'SKIPPED: no BEGIN found'); continue;
    end if;
    d := left(d, pos - 1 + length(m)) || E'\n  ' || guard || substr(d, pos + length(m));
    execute d;
    insert into _rep_guard_report values (r.oid::regprocedure::text, 'guarded (' || kind || ' ' || arg || ')');
  end loop;
end $g$;

commit;

-- What was done (read this): functions guarded, then who owns which customer now.
select fn as function, result from _rep_guard_report
union all
select 'customers: ' || coalesce(u.display_name, 'UNASSIGNED (managers/admins only)'), count(*)::text || ' customer(s)'
  from public.customer c left join public.app_user u on u.id = c.rep_user_id
 where c.deleted_at is null group by u.display_name
order by 1;
