-- 0103_assistant_match_parts.sql — "most likely parts" for the CTP Assistant.
--
-- Ian, 2026-12-15: the assistant read a customer's printed parts list (two photos) and
-- found none of the parts. search_parts only did an exact substring (ilike) match, so a
-- number written "3502015 D816", "3502015D816" or "FAW 3502015-D816" missed the part
-- stored as 3502015-D816, and a line with only a description never matched a name.
--
-- assistant_match_parts(p_lines) takes every line of a list at once and returns, for each
-- line, up to 5 ranked candidates with a score (0-100), a confidence (high / medium / low)
-- and the reason. Matching, best first:
--   100  same number once dashes, spaces, dots and slashes are ignored
--         (SKU, catalogue/OEM number, inventory number, MPN or any cross-reference)
--    92  same number if O/0, I/L/1, S/5, B/8, Z/2 and G/6 are read alike (photo misreads)
--    85  one number contains the other (prefix or suffix written or left off)
--    70  same base number, different suffix (3502015-D816 vs 3502015-A01)
--  ≤ 80  close number (trigram similarity: one digit misread in a photo)
--  ≤ 65  description words match the part name (each word weighted by its length)
--  +≤10  number and description both point at the same part (more for a closer name)
--
-- SECURITY DEFINER, staff only (sales, manager, admin; checked first). It has to be: since
-- 0073 `authenticated` may not read part.inventory_pn / locator / list_price_minor directly
-- (first live run, 15 Dec: "permission denied for table part"). Staff see those through
-- PowerSync anyway. It returns no prices and no cost, only ids, SKUs, names and in-stock.
--
-- REVERSE: drop function public.assistant_match_parts(jsonb, int);
--          drop function public.ctp_fold_pn(text);
--          drop function public.ctp_norm_pn(text);

begin;

create or replace function public.ctp_norm_pn(t text)
returns text language sql immutable parallel safe set search_path = pg_catalog as $$
  select upper(regexp_replace(coalesce(t, ''), '[^A-Za-z0-9]', '', 'g'))
$$;
grant execute on function public.ctp_norm_pn(text) to authenticated;

-- The same number with the characters a camera or a hand most often confuses folded together.
create or replace function public.ctp_fold_pn(t text)
returns text language sql immutable parallel safe set search_path = pg_catalog, public as $$
  select translate(public.ctp_norm_pn(t), 'OQDILSBZG', '000115826')
$$;
grant execute on function public.ctp_fold_pn(text) to authenticated;

create or replace function public.assistant_match_parts(p_lines jsonb, p_per_line int default 5)
returns jsonb language plpgsql stable security definer set search_path = public, pg_temp as $$
declare
  v_out jsonb;
begin
  if coalesce(auth_role(), '') not in ('sales', 'manager', 'admin') then
    raise exception 'Only CTP staff can match parts.' using errcode = '42501';
  end if;
  if jsonb_typeof(p_lines) is distinct from 'array' or jsonb_array_length(p_lines) = 0 then
    raise exception 'Give the lines as a list.' using errcode = '22023';
  end if;
  if jsonb_array_length(p_lines) > 60 then
    raise exception 'At most 60 lines at a time.' using errcode = '22023';
  end if;

  -- Set-based on purpose: each part number is normalised once, then every line is joined
  -- against the whole list (about 1 s for 40 lines against 4 000 parts in a local test).
  with lines as (
    select ord::int as ord,
           coalesce(nullif(trim(l->>'ref'), ''), ord::text) as ref,
           left(trim(coalesce(l->>'number', '')), 60) as number,
           left(trim(coalesce(l->>'description', '')), 120) as description,
           l->'qty' as qty,
           ctp_norm_pn(l->>'number') as num,
           ctp_fold_pn(l->>'number') as fold,
           substring(ctp_norm_pn(l->>'number') from '[0-9]{6,}') as base,
           lower(trim(coalesce(l->>'description', ''))) as descr
    from jsonb_array_elements(p_lines) with ordinality as e(l, ord)
  ),
  live as (
    select p.id, p.sku, p.name, p.make, p.model, p.side, p.in_stock, p.catalogue_pn, p.inventory_pn, p.mpn,
           lower(coalesce(p.name, '')) as lname
    from part p where p.deleted_at is null
  ),
  pn as (
    select v.id as part_id, x.pn, translate(x.pn, 'OQDILSBZG', '000115826') as fold, substring(x.pn from '[0-9]{6,}') as base
    from live v
    cross join lateral (values (ctp_norm_pn(v.sku)), (ctp_norm_pn(v.catalogue_pn)), (ctp_norm_pn(v.inventory_pn)), (ctp_norm_pn(v.mpn))) as x(pn)
    where x.pn <> ''
    union all
    select x.part_id, ctp_norm_pn(x.xref_number), ctp_fold_pn(x.xref_number), substring(ctp_norm_pn(x.xref_number) from '[0-9]{6,}')
    from part_xref x join live v on v.id = x.part_id
    where x.deleted_at is null
  ),
  num_pairs as (
    select l.ord, pn.part_id,
           case
             when pn.pn = l.num then 100
             when length(l.num) >= 5 and pn.fold = l.fold then 92
             when length(l.num) >= 6 and length(pn.pn) >= 6 and (pn.pn like '%' || l.num || '%' or l.num like '%' || pn.pn || '%') then 85
             when l.base is not null and pn.base = l.base then 70
             else round(similarity(pn.pn, l.num) * 80)::int
           end as score,
           case
             when pn.pn = l.num then 'same number'
             when length(l.num) >= 5 and pn.fold = l.fold then 'same number if similar-looking characters were misread'
             when length(l.num) >= 6 and length(pn.pn) >= 6 and (pn.pn like '%' || l.num || '%' or l.num like '%' || pn.pn || '%') then 'number with a prefix or suffix'
             when l.base is not null and pn.base = l.base then 'same base number, different suffix'
             else 'close number (check each character)'
           end as why
    from lines l
    join pn on length(l.num) >= 3 and (
         pn.pn = l.num
      or (length(l.num) >= 5 and pn.fold = l.fold)
      or (length(l.num) >= 6 and length(pn.pn) >= 6 and (pn.pn like '%' || l.num || '%' or l.num like '%' || pn.pn || '%'))
      or (l.base is not null and pn.base = l.base)
      or similarity(pn.pn, l.num) >= 0.45)
  ),
  num_best as materialized (
    select distinct on (ord, part_id) ord, part_id, score as num_score, why as num_why
    from num_pairs order by ord, part_id, score desc
  ),
  words as (
    select l.ord, w from lines l, regexp_split_to_table(l.descr, '[^a-z0-9]+') as w where length(w) >= 3
  ),
  word_total as (
    select ord, sum(length(w)) as total from words group by ord
  ),
  desc_all as (
    -- every description word of 3+ letters, weighted by its length, against the part name
    select w.ord, v.id as part_id,
           round(65 * sum(length(w.w) * word_similarity(w.w, v.lname)) / max(t.total))::int as desc_score
    from words w
    join word_total t on t.ord = w.ord
    join live v on w.w <% v.lname
    group by w.ord, v.id
  ),
  desc_best as materialized (
    -- a vague description ("bracket") can match hundreds of parts: keep the 20 closest per line
    select ord, part_id, desc_score from (
      select d.*, row_number() over (partition by d.ord order by d.desc_score desc, d.part_id) as k from desc_all d
    ) z where k <= 20
  ),
  scored as (
    select coalesce(n.ord, d.ord) as ord, coalesce(n.part_id, d.part_id) as part_id,
           coalesce(n.num_score, 0) as num_score, n.num_why, coalesce(d.desc_score, 0) as desc_score
    from num_best n full join desc_best d on d.ord = n.ord and d.part_id = n.part_id
  ),
  ranked as (
    select s.*, v.sku, v.name, v.make, v.model, v.side, v.in_stock,
           least(100, greatest(s.num_score, s.desc_score)
                      + case when s.num_score >= 40 then round(s.desc_score * 10 / 65.0)::int else 0 end) as score
    from scored s join live v on v.id = s.part_id
    where s.num_score >= 30 or s.desc_score >= 30
  ),
  ranked_n as materialized (  -- computed once, not once per line in the final select
    select r.*, row_number() over (partition by r.ord order by r.score desc, r.in_stock desc nulls last, r.part_id) as rn
    from ranked r
  )
  select jsonb_agg(jsonb_build_object(
           'ref', l.ref, 'number', l.number, 'description', l.description, 'qty', l.qty,
           'candidates', coalesce((
             select jsonb_agg(jsonb_build_object(
                      'part_id', r.part_id, 'sku', r.sku, 'name', r.name, 'make', r.make, 'model', r.model, 'side', r.side,
                      'in_stock', r.in_stock, 'score', r.score,
                      'confidence', case when r.score >= 85 then 'high' when r.score >= 60 then 'medium' else 'low' end,
                      'why', case when r.num_score >= r.desc_score then r.num_why else 'description matches the name' end
                        || case when r.num_score >= 40 and r.desc_score >= 30 then ' + description agrees' else '' end)
                    order by r.rn)
             from ranked_n r where r.ord = l.ord and r.rn <= greatest(1, least(coalesce(p_per_line, 5), 8))
           ), '[]'::jsonb))
         order by l.ord)
  into v_out
  from lines l;

  return coalesce(v_out, '[]'::jsonb);
end $$;
revoke all on function public.assistant_match_parts(jsonb, int) from public, anon;
grant execute on function public.assistant_match_parts(jsonb, int) to authenticated;

commit;
