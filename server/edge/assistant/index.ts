// CTP Core — the CTP Assistant (phase 1: staff in CTP Core).
//
// Ian, 2026-12-14: an open model (Gemma 4 31B) through Vercel AI Gateway, with zero data
// retention on every request; the assistant drafts, a person taps to send.
//
// POST { thread_id?: uuid, text: string, photos?: string[] (data URLs) }
//   → { thread_id, reply, parts: [{id, sku, name}], actions: [{tool, ok, summary, order_number?}] }
//
// THE RULES, and where each is enforced:
//   1. Who: sales, manager or admin only for now (app_user.role). Customers, the public site
//      and WhatsApp come in later phases with their own, smaller tool lists.
//   2. What the model can see: only what the tools return. Every tool queries AS THE CALLER
//      (their JWT), so RLS decides; each select names its columns, none of them cost or PO
//      prices; stripSecrets() removes any secret-looking key on top.
//   3. What it can change: only through the existing guarded RPCs — request_parts_for (a new
//      quote at R0, "Needs pricing"), staff_quote_add_line / set_qty / remove_line. Pricing and
//      Send quote stay a person's tap in the Orders screen; nothing reaches Zoho from here.
//   4. Every tool call is written to assistant_action; every turn to assistant_message.
//   5. A daily limit per person (ASSISTANT_DAILY_LIMIT, default 200 messages).
//
// 15 Dec (Ian: "complex error handling and the ability to identify the most likely parts
// matches, be it from images or text"):
//   * Photos are read first by a separate photo reader (ASSISTANT_VISION_MODEL, default
//     Gemini 3.1 Flash Lite, strong at reading print) into lines of {number, description,
//     qty}. Those lines are matched server-side with assistant_match_parts (0103): ranked
//     candidates per line with a score and a reason. The chat model gets the transcript and
//     the matches, so it never has to re-read a dense photo or guess its own searches.
//   * match_parts is also a tool, for lists typed or pasted as text.
//   * Every AI Gateway call has a timeout and retries; if the main model still fails, the
//     fallback model (ASSISTANT_FALLBACK_MODEL) answers. Both serve with zero data retention.
//   * If the model fails after a tool already changed something (e.g. a quote was drafted),
//     the reply still says what was done, so nothing happens silently.
//
// 15 Dec, later (Ian):
//   * Sales reps see only their own customers (0104). The customer/order tools already run as
//     the caller, so RLS narrows them; the RPCs carry rep_guard.
//   * add_customer: preview (what Zoho and CTP already have), then, once the staff member says
//     yes, create the Zoho contact through zoho-company with the caller's own token. A rep who
//     adds a customer owns it.
//   * A drafted or edited quote comes back with proposed prices (the customer's Zoho price book
//     rate, else list): the app shows them with a "Send quote" button. Still a person's tap.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { stripSecrets, searchTerm, rands, intIn, quoteItems, photoOk, parseArgs, listLines, numberPattern, baseNumber, looseJson, retryable, confidence, type ListLine, partWords } from "./lib.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const GATEWAY_KEY = Deno.env.get("AI_GATEWAY_API_KEY") ?? "";
const MODEL = Deno.env.get("ASSISTANT_MODEL") ?? "google/gemma-4-31b-it";
// Both serve under zero data retention on AI Gateway (Vertex). Qwen3-VL does not (checked 15 Dec).
const VISION_MODEL = Deno.env.get("ASSISTANT_VISION_MODEL") ?? "google/gemini-3.1-flash-lite";
const FALLBACK_MODEL = Deno.env.get("ASSISTANT_FALLBACK_MODEL") ?? "google/gemini-3.1-flash-lite";
const CALL_TIMEOUT_MS = 45_000;
const RETRIES = 2;
const DAILY_LIMIT = Number(Deno.env.get("ASSISTANT_DAILY_LIMIT") ?? 200);
const GATEWAY_URL = "https://ai-gateway.vercel.sh/v1/chat/completions";
const MAX_TOOL_ROUNDS = 6;
const STAFF = ["sales", "manager", "admin"];

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const SYSTEM = `You are the CTP Assistant for China Truck Parts (CTP), a truck parts supplier in KwaZulu-Natal, South Africa.
You are talking to a CTP staff member inside CTP Core. Today's parts are FAW JH6; FAW JH7 and Sinotruk C7 come later.

How you work:
- Find parts with search_parts before naming any part number. For a described part, search with just the part words ("mudguard", "front bumper"), not the truck model: every part today is FAW JH6. If one search finds nothing, try a shorter or different word before saying you have none. Never invent a SKU, part number or stock level.
- Part numbers come written many ways (3502015-D816, 3502015 D816, FAW3502015D816). search_parts and match_parts ignore dashes and spaces; pass the number as written.
- For a LIST of parts (typed, pasted, or read from photos): call match_parts ONCE with every line. Each line comes back with ranked candidates: score 0-100, confidence high / medium / low and the reason.
  The app shows every matched line as its own card under your reply (best match, a Check flag, the other options and a Use button), so do NOT list the lines or candidates again in your text. Never pretend a match.
- When the message includes "[Read from the photos]" and "[Catalogue matches]", the photos were already read and matched for you: use those matches, do not call match_parts again for the same lines.
- A photo of one part or label (no list): describe what you see and search for any number on it. Say what you are unsure of; do not guess.
- Quoting from a list: put every HIGH confidence line on the quote with draft_quote. For the medium, low and unmatched lines just name their line numbers in one short sentence (for example "Lines 7 and 19 need a quick look below") and ask the staff member to tap Use on the right part; add them later with add_quote_item.
- Catalogue matches arrive as rows {ref, n: number read, d: description, q: qty, c: candidates [{id, sku, name, conf: high|medium|low, s: score, stock}]}. Every line read is there: put every line whose top candidate is high in the quote; the others are shown to the staff member as cards to choose from. Never say a line has no match unless its c list is empty.
- The customer is the one the staff member names. If find_customer cannot find that name, say so and ask which customer they mean (offer close names you found). Never switch to another customer, such as one printed on a photo, without asking.
- To start a quote for a customer: find_customer, then draft_quote with part ids and quantities. The quote comes back with proposed prices (the customer's price book rate, else list) and a total: tell the staff member the quote number and the proposed total, and that they check the prices and tap Send quote (below your reply, or in Orders). You never send quotes or set prices yourself.
- Sales reps only see their own customers. If find_customer finds nothing, the customer may be new or belong to another salesperson: offer to add them as a new customer.
- To add a new customer: add_customer with confirm false first (it checks Zoho and CTP Core for matches). Show what it found. If it is new, ask "Shall I add <name> to Zoho?" and only after a clear yes call add_customer again with confirm true. If Zoho already has the contact, offer to link it (confirm true with link_zoho_contact_id). Never create a customer the staff member did not ask for.
- To change an open quote: get_order, then add_quote_item, change_quote_qty or remove_quote_item. Only quotes (status "quote") can change.
- "For line 3, use 3502015-D816" means: add that part (part_id from the matches or search_parts) to the quote you drafted in this chat with that line's quantity, or include it if no quote is drafted yet.
- cancel_quote only when the staff member asks to cancel; say which quote was cancelled.
- For history use customer_orders or get_order. Money is in rand.
- Cost prices, PO prices and margins are confidential: you never have them and never estimate them.
- CTP's Ballito office is not a shop or warehouse: offer delivery or collection by arrangement, never a walk-in.
- Many staff are not technical: be short, calm and friendly. After a parts list, reply in 2-4 short sentences: how many parts you found, the quote number and proposed total, and which line numbers need a look. No tables, no scores or percentages.
- Be short and practical. Use plain sentences and short lists. Reply in the language the staff member writes in.`;

// ── tool definitions (OpenAI function format, which AI Gateway accepts for every model) ──
const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "function", function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } } });
const TOOLS = [
  fn("search_parts", "Search the CTP catalogue by SKU, OEM or cross-reference number, name, or locator. Returns up to 15 parts with stock status and list price.",
    { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 15 } }, ["query"]),
  fn("match_parts", "Match a whole parts list at once (up to 60 lines). For each line returns up to 5 likely parts, best first, with score, confidence (high/medium/low) and why. Use for any list of 2+ parts, or one part where search_parts found nothing.",
    { lines: { type: "array", maxItems: 60, items: { type: "object", properties: {
        ref: { type: "string", description: "line number or label as on the list" },
        number: { type: "string", description: "part number exactly as written, if any" },
        description: { type: "string", description: "what the part is, in English, e.g. 'brake drum rear'" },
        qty: { type: "integer", minimum: 1, maximum: 999 } }, additionalProperties: false } } }, ["lines"]),
  fn("get_part", "One part in full: identifiers, cross-references, stock status, list price.",
    { part_id: { type: "integer" } }, ["part_id"]),
  fn("find_customer", "Find a customer by name, code, contact person, phone or email.",
    { query: { type: "string" } }, ["query"]),
  fn("customer_orders", "A customer's recent quotes and orders with their lines, Zoho sales order and invoice numbers, invoice totals and balances.",
    { customer_id: { type: "integer" }, limit: { type: "integer", minimum: 1, maximum: 20 } }, ["customer_id"]),
  fn("get_order", "One quote or order by its number (e.g. RQ-261211-512, SO-00042) with its lines and line ids.",
    { number: { type: "string" } }, ["number"]),
  fn("draft_quote", "Create a new quote for a customer from part ids and quantities. It starts unpriced; staff price it and tap Send quote.",
    { customer_id: { type: "integer" },
      items: { type: "array", items: { type: "object", properties: { part_id: { type: "integer" }, qty: { type: "integer", minimum: 1, maximum: 999 } }, required: ["part_id", "qty"], additionalProperties: false } },
      note: { type: "string" } }, ["customer_id", "items"]),
  fn("add_customer", "Add a new customer (company) to Zoho Books and CTP Core. confirm false: only checks Zoho and CTP Core for matches, changes nothing. confirm true: creates it (or links the given Zoho contact). Ask the staff member before confirm true.",
    { name: { type: "string" }, email: { type: "string" }, phone: { type: "string" }, vat_no: { type: "string" },
      address: { type: "string" }, city: { type: "string" }, zip: { type: "string" },
      confirm: { type: "boolean" }, link_zoho_contact_id: { type: "string" } }, ["name", "confirm"]),
  fn("cancel_quote", "Cancel an open quote (status quote, nothing in Zoho yet) that the staff member asked to cancel. Only when they clearly ask.",
    { number: { type: "string" }, reason: { type: "string" } }, ["number", "reason"]),
  fn("add_quote_item", "Add a part to an open quote (or add more of one already on it).",
    { order_id: { type: "integer" }, part_id: { type: "integer" }, qty: { type: "integer", minimum: 1, maximum: 999 } }, ["order_id", "part_id", "qty"]),
  fn("change_quote_qty", "Change the quantity of a line on an open quote.",
    { line_id: { type: "integer" }, qty: { type: "integer", minimum: 1, maximum: 999 } }, ["line_id", "qty"]),
  fn("remove_quote_item", "Remove a line from an open quote (a quote keeps at least one line).",
    { line_id: { type: "integer" } }, ["line_id"]),
];

type Proposal = { order_id: number; number: string; customer: string | null; lines: { line_id: number; sku: string; name: string; qty: number; unit_minor: number; from: "price book" | "list" | "set" | "none"; on_order: boolean }[]; total_minor: number; sendable: boolean; why_not?: string };
type Action = { tool: string; ok: boolean; summary: string; order_number?: string; proposal?: Proposal; customer?: { id: number; name: string } };
type Ctx = { as: SupabaseClient; db: SupabaseClient; uid: string; token: string; threadId: string; parts: Map<number, { id: number; sku: string; name: string }>; actions: Action[]; matches: MatchLine[]; customerMisses: string[] };
type Candidate = { part_id: number; sku: string; name: string; score: number; confidence: string; why: string; in_stock?: unknown };
type MatchLine = { ref: string; number: string; description: string; qty: unknown; candidates: Candidate[] };
type ToolOut = { ok: boolean; summary: string; data: unknown; order_number?: string; proposal?: Proposal; customer?: { id: number; name: string } };

const PART_COLS = "id, sku, name, make, model, locator, side, catalogue_pn, inventory_pn, mpn, in_stock, list_price_minor, status";
const ORDER_COLS = "id, number, status, created_at, po_number, customer:customer_id(id, name, code), zoho_salesorder_number, zoho_invoice_number, zoho_invoice_total_minor, zoho_invoice_balance_minor, lines:sales_line(id, qty, unit_price_minor, on_order, deleted_at, part:part_id(id, sku, name))";

function notePart(c: Ctx, p: { id: number; sku: string; name: string }) { c.parts.set(p.id, { id: p.id, sku: p.sku, name: p.name }); }
function partOut(p: Record<string, unknown>) {
  return { id: p.id, sku: p.sku, name: p.name, make: p.make, model: p.model, side: p.side, locator: p.locator,
    oem: p.catalogue_pn ?? p.mpn ?? null, in_stock: p.in_stock, list_price: rands(p.list_price_minor), status: p.status };
}
function orderOut(o: Record<string, unknown>) {
  const lines = ((o.lines as Record<string, unknown>[] | null) ?? []).filter((l) => !l.deleted_at).map((l) => {
    const p = (Array.isArray(l.part) ? l.part[0] : l.part) as Record<string, unknown> | null;
    return { line_id: l.id, sku: p?.sku, name: p?.name, part_id: p?.id, qty: l.qty, unit_price: Number(l.unit_price_minor) > 0 ? rands(l.unit_price_minor) : "not priced", on_order: l.on_order };
  });
  return { order_id: o.id, number: o.number, status: o.status, created: String(o.created_at ?? "").slice(0, 10), customer: o.customer,
    customer_po: o.po_number, zoho_sales_order: o.zoho_salesorder_number, zoho_invoice: o.zoho_invoice_number,
    invoice_total: o.zoho_invoice_total_minor != null ? rands(o.zoho_invoice_total_minor) : null,
    invoice_balance: o.zoho_invoice_balance_minor != null ? rands(o.zoho_invoice_balance_minor) : null, lines };
}

/** One catalogue query over the part's own numbers and name plus cross-references. */
// Part reads use the service-role client: since 0073 `authenticated` may not select
// part.locator / inventory_pn / list_price_minor directly (every search failed with "permission
// denied for table part" on 15 Dec). The caller is already checked to be staff, staff see these
// columns in the app, and PART_COLS still holds no cost. Writes stay on the caller's client.
async function searchOnce(c: Ctx, pat: string, limit: number): Promise<Record<string, unknown>[]> {
  const [direct, xref] = await Promise.all([
    c.db.from("part").select(PART_COLS).is("deleted_at", null)
      .or(["sku", "name", "locator", "catalogue_pn", "inventory_pn", "mpn"].map((k) => `${k}.ilike.${pat}`).join(","))
      .order("in_stock", { ascending: false }).limit(limit),
    c.db.from("part_xref").select(`xref_number, xref_brand, part:part_id(${PART_COLS}, deleted_at)`).is("deleted_at", null).ilike("xref_number", pat).limit(limit),
  ]);
  if (direct.error) throw new Error(direct.error.message);
  if (xref.error) throw new Error(xref.error.message);
  const seen = new Map<number, Record<string, unknown>>();
  for (const p of direct.data ?? []) seen.set(Number(p.id), partOut(p));
  for (const x of xref.data ?? []) {
    const p = (Array.isArray(x.part) ? x.part[0] : x.part) as Record<string, unknown> | null;
    if (p && !p.deleted_at && !seen.has(Number(p.id))) seen.set(Number(p.id), { ...partOut(p), matched_xref: `${x.xref_brand ?? ""} ${x.xref_number}`.trim() });
  }
  return [...seen.values()].slice(0, limit);
}

/** Parts whose name (or a learned alias) has every word; else the parts with the most of the words. */
async function wordSearch(c: Ctx, words: string[], limit: number): Promise<Record<string, unknown>[]> {
  let all = c.db.from("part").select(PART_COLS).is("deleted_at", null);
  for (const w of words) all = all.ilike("name", `*${w}*`);
  const r = await all.order("in_stock", { ascending: false }).order("name").limit(limit);
  if (r.error) throw new Error(r.error.message);
  if (r.data?.length) return r.data.map(partOut);
  // learned aliases (what staff called a part before)
  let al = c.db.from("part_alias").select(`part:part_id(${PART_COLS}, deleted_at)`).is("deleted_at", null).gt("polarity", 0);
  for (const w of words) al = al.ilike("phrase_norm", `*${w}*`);
  const ra = await al.limit(limit);
  const fromAlias = (ra.data ?? []).map((x) => (Array.isArray(x.part) ? x.part[0] : x.part) as Record<string, unknown> | null)
    .filter((p): p is Record<string, unknown> => !!p && !p.deleted_at);
  if (fromAlias.length) return fromAlias.map(partOut);
  if (words.length < 2) return [];
  const any = await c.db.from("part").select(PART_COLS).is("deleted_at", null)
    .or(words.map((w) => `name.ilike.*${w}*`).join(",")).limit(200);
  if (any.error) throw new Error(any.error.message);
  const n = (p: Record<string, unknown>) => words.filter((w) => String(p.name ?? "").toLowerCase().includes(w)).length;
  return (any.data ?? []).sort((a, b) => n(b) - n(a) || Number(!!b.in_stock) - Number(!!a.in_stock))
    .slice(0, limit).map(partOut);
}

/** Ranked candidates for each line: the 0103 SQL matcher, or — if that is not installed yet —
 *  a simpler search per line, so the assistant still works before the SQL is run. */
/** Every line, its best 3 candidates, short keys: fits 60+ lines in what the model reads. */
function compactMatches(m: MatchLine[]): string {
  const rows = m.map((l) => ({
    ref: l.ref, n: l.number, d: l.description, q: l.qty,
    c: l.candidates.slice(0, 3).map((x) => ({ id: x.part_id, sku: x.sku, name: x.name, conf: x.confidence, s: x.score, stock: x.in_stock ? 1 : 0 })),
  }));
  const out = JSON.stringify(rows);
  return out.length <= 60000 ? out
    : JSON.stringify(rows.map((r) => ({ ...r, c: r.c.slice(0, 1) }))).slice(0, 60000);
}

async function matchLines(c: Ctx, lines: ListLine[]): Promise<MatchLine[]> {
  let out: MatchLine[];
  const { data, error } = await c.as.rpc("assistant_match_parts", { p_lines: lines, p_per_line: 5 });
  if (!error && Array.isArray(data)) {
    out = data as MatchLine[];
  } else {
    if (error) console.warn("assistant_match_parts unavailable, using simple search:", error.message);
    out = [];
    for (const l of lines) {
      const cands: Candidate[] = [];
      const add = (rows: Record<string, unknown>[], score: number, why: string) => {
        for (const r of rows) if (!cands.some((x) => x.part_id === r.id)) cands.push({ part_id: Number(r.id), sku: String(r.sku), name: String(r.name), score, confidence: confidence(score), why, in_stock: r.in_stock });
      };
      if (l.number) {
        const pat = numberPattern(l.number);
        if (pat) add(await searchOnce(c, pat, 3), 90, "number matches");
        const base = baseNumber(l.number);
        if (cands.length === 0 && base) add(await searchOnce(c, `*${base}*`, 3), 65, "same base number, different suffix");
      }
      if (cands.length < 3 && l.description) {
        const word = l.description.split(/\s+/).filter((w) => w.length >= 4).sort((x, y) => y.length - x.length)[0];
        if (word) add(await searchOnce(c, `*${searchTerm(word)}*`, 3), 45, "description word matches the name");
      }
      out.push({ ref: l.ref, number: l.number, description: l.description, qty: l.qty, candidates: cands.slice(0, 5) });
    }
  }
  for (const m of out) for (const cd of m.candidates.slice(0, 1)) notePart(c, { id: cd.part_id, sku: cd.sku, name: cd.name });
  c.matches.push(...out);
  return out;
}

/** Proposed prices for an open quote, the way the Orders screen pre-fills them: a line already
 *  priced keeps its price; else the customer's Zoho price book rate (not for accrual-rebate
 *  customers); else the list price. On-order lines are priced by hand. Read only. */
async function proposeFor(c: Ctx, orderId: number): Promise<Proposal | null> {
  // as the caller: their RLS decides whether they may see this order at all
  const { data: o } = await c.as.from("sales_order").select("id, number, status, customer_id, zoho_estimate_id, customer:customer_id(name, zoho_pricebook_id), lines:sales_line(id, qty, unit_price_minor, on_order, deleted_at, part_id)")
    .eq("id", orderId).is("deleted_at", null).maybeSingle();
  if (!o || o.status !== "quote") return null;
  // deno-lint-ignore no-explicit-any
  const cust = (Array.isArray(o.customer) ? o.customer[0] : o.customer) as any;
  // deno-lint-ignore no-explicit-any
  const lines = ((o.lines ?? []) as any[]).filter((l) => !l.deleted_at);
  const ids = [...new Set(lines.map((l) => Number(l.part_id)))];
  const { data: parts } = ids.length ? await c.db.from("part").select("id, sku, name, list_price_minor").in("id", ids) : { data: [] };
  const byId = new Map((parts ?? []).map((p) => [Number(p.id), p]));
  let book = new Map<number, number>();
  const { data: mode } = await c.db.from("customer_rebate").select("mode").eq("customer_id", o.customer_id).maybeSingle();
  if (cust?.zoho_pricebook_id && mode?.mode !== "accrual" && ids.length) {
    const { data: rows } = await c.db.from("price_book_item").select("part_id, rate_minor").eq("pricebook_id", cust.zoho_pricebook_id).in("part_id", ids);
    book = new Map((rows ?? []).map((r) => [Number(r.part_id), Number(r.rate_minor)]));
  }
  const out = lines.map((l) => {
    const p = byId.get(Number(l.part_id));
    const set = Number(l.unit_price_minor) > 0 ? Number(l.unit_price_minor) : 0;
    const bk = book.get(Number(l.part_id)) ?? 0, list = Number(p?.list_price_minor ?? 0);
    const [unit, from] = set ? [set, "set"] : l.on_order ? [0, "none"] : bk > 0 ? [bk, "price book"] : list > 0 ? [list, "list"] : [0, "none"];
    return { line_id: Number(l.id), sku: String(p?.sku ?? ""), name: String(p?.name ?? ""), qty: Number(l.qty), unit_minor: unit as number,
             from: from as Proposal["lines"][number]["from"], on_order: !!l.on_order };
  });
  const missing = out.filter((l) => l.unit_minor <= 0);
  const { data: cfg } = await c.db.from("zoho_config").select("estimates_enabled").eq("id", 1).maybeSingle();
  const why_not = !out.length ? "no lines" : missing.length ? `price ${missing.map((m) => m.sku).slice(0, 3).join(", ")} by hand in Orders`
    : o.zoho_estimate_id || cfg?.estimates_enabled ? "send it from Orders (it becomes a Zoho estimate)" : undefined;
  return { order_id: Number(o.id), number: String(o.number), customer: cust?.name ?? null, lines: out,
           total_minor: out.reduce((t, l) => t + l.unit_minor * l.qty, 0), sendable: !why_not, ...(why_not ? { why_not } : {}) };
}

/** The proposal, shaped for the model (rand, not cents). */
function proposalOut(p: Proposal | null) {
  if (!p) return null;
  return { quote: p.number, proposed_total: rands(p.total_minor), lines: p.lines.map((l) => ({ sku: l.sku, qty: l.qty, proposed_unit: l.unit_minor ? rands(l.unit_minor) : "price by hand", from: l.from })),
           ...(p.why_not ? { note: p.why_not } : { next: "The staff member checks the prices and taps Send quote." }) };
}

/** zoho-company, called with the caller's own token so its staff check and rep rules apply. */
async function zohoCompany(c: Ctx, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 30_000);
  try {
    const r = await fetch(`${SUPABASE_URL}/functions/v1/zoho-company`, {
      method: "POST", signal: ctl.signal,
      headers: { Authorization: `Bearer ${c.token}`, apikey: ANON_KEY, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, ...(j as Record<string, unknown>) };
  } finally { clearTimeout(timer); }
}

async function runTool(c: Ctx, name: string, a: Record<string, unknown>): Promise<ToolOut> {
  switch (name) {
    case "search_parts": {
      const q = searchTerm(a.query);
      if (q.length < 2) return { ok: false, summary: "search term too short", data: { error: "Give at least 2 characters." } };
      const limit = intIn(a.limit ?? 10, 1, 15) ?? 10;
      let hits = await searchOnce(c, numberPattern(q) || `*${q}*`, limit);
      let note: string | undefined;
      const base = baseNumber(q);
      if (!hits.length && base && base !== q.replace(/[^0-9A-Za-z]/g, "")) {
        hits = await searchOnce(c, `*${base}*`, limit);
        if (hits.length) note = `No exact match for "${q}". These share its base number ${base}: check the suffix before using one.`;
      }
      if (!hits.length) {
        // Free text ("FAW JH6 mudguards", "front bumper parts"): every part word in the name, singular,
        // ignoring truck and question words; else the parts that have the most of those words.
        const words = partWords(q);
        if (words.length) {
          hits = await wordSearch(c, words, limit);
          if (hits.length) note = `Matched on the words: ${words.join(", ")}. All parts are FAW JH6 today.`;
        }
      }
      for (const h of hits) notePart(c, h as { id: number; sku: string; name: string });
      return { ok: true, summary: `${hits.length} parts for "${q}"`,
        data: hits.length ? (note ? { note, parts: hits } : hits) : { none: `No part matches "${q}". Try match_parts with a description, or ask for the truck model.` } };
    }
    case "match_parts": {
      const lines = listLines(a.lines);
      if (!lines) return { ok: false, summary: "no usable lines", data: { error: "Give lines with a number or a description." } };
      const matched = await matchLines(c, lines);
      const high = matched.filter((m) => m.candidates[0]?.confidence === "high").length;
      const none = matched.filter((m) => !m.candidates.length).length;
      return { ok: true, summary: `${matched.length} lines: ${high} sure, ${matched.length - high - none} to check, ${none} not found`, data: matched };
    }
    case "get_part": {
      const id = intIn(a.part_id, 1, Number.MAX_SAFE_INTEGER);
      if (id == null) return { ok: false, summary: "bad part id", data: { error: "part_id must be a number from search_parts." } };
      const { data: p, error } = await c.db.from("part").select(PART_COLS).eq("id", id).is("deleted_at", null).maybeSingle();
      if (error) throw new Error(error.message);
      if (!p) return { ok: false, summary: "no such part", data: { error: "No such part." } };
      const { data: xr } = await c.db.from("part_xref").select("xref_number, xref_brand, xref_type").eq("part_id", id).is("deleted_at", null).limit(30);
      notePart(c, p as { id: number; sku: string; name: string });
      return { ok: true, summary: p.sku, data: { ...partOut(p), cross_references: xr ?? [] } };
    }
    case "find_customer": {
      const q = searchTerm(a.query);
      if (q.length < 2) return { ok: false, summary: "search term too short", data: { error: "Give at least 2 characters." } };
      const pat = `*${q}*`;
      let { data, error } = await c.as.from("customer").select("id, code, name, contact, phone, email")
        .is("deleted_at", null).or(["name", "code", "contact", "phone", "email"].map((k) => `${k}.ilike.${pat}`).join(",")).limit(10);
      if (error) throw new Error(error.message);
      if (!data?.length) {
        // Looser: "Wes Africa Carriers (Pty) Ltd" or "TESTACC Test Account (Ian)" -> every real word in the name,
        // in any order, ignoring company suffixes; or any single word that is the customer's code.
        const stop = new Set(["pty", "ltd", "cc", "inc", "the", "and", "co", "limited", "company", "trading", "t/a", "customer", "client", "account", "for", "to"]);
        const words = q.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !stop.has(w));
        if (words.length) {
          let loose = c.as.from("customer").select("id, code, name, contact, phone, email").is("deleted_at", null);
          const byCode = await c.as.from("customer").select("id, code, name, contact, phone, email").is("deleted_at", null)
            .in("code", words.map((w) => w.toUpperCase())).limit(5);
          for (const w of words.filter((w) => w.length >= 3).slice(0, 4)) loose = loose.ilike("name", `*${w}*`);
          const r = words.some((w) => w.length >= 3) ? await loose.limit(10) : { data: [], error: null };
          if (r.error) throw new Error(r.error.message);
          const seen = new Set<number>();
          data = [...(byCode.data ?? []), ...(r.data ?? [])].filter((x) => !seen.has(x.id) && seen.add(x.id));
          // still nothing with every word: the longest word alone
          if (!data.length) {
            const longest = [...words].sort((a, b) => b.length - a.length)[0];
            if (longest.length >= 4) {
              const r2 = await c.as.from("customer").select("id, code, name, contact, phone, email").is("deleted_at", null)
                .ilike("name", `*${longest}*`).limit(10);
              data = r2.data ?? [];
            }
          }
        }
      }
      if (!data?.length) c.customerMisses.push(q);
      return { ok: true, summary: `${data?.length ?? 0} customers for "${q}"`, data: data?.length ? data : { none: `No customer matches "${q}". Ask the staff member which customer they mean; do not use another customer.` } };
    }
    case "customer_orders": {
      const id = intIn(a.customer_id, 1, Number.MAX_SAFE_INTEGER);
      if (id == null) return { ok: false, summary: "bad customer id", data: { error: "customer_id must come from find_customer." } };
      const limit = intIn(a.limit ?? 10, 1, 20) ?? 10;
      const { data, error } = await c.as.from("sales_order").select(ORDER_COLS).eq("customer_id", id).is("deleted_at", null)
        .order("created_at", { ascending: false }).limit(limit);
      if (error) throw new Error(error.message);
      return { ok: true, summary: `${data?.length ?? 0} orders for customer ${id}`, data: (data ?? []).map(orderOut) };
    }
    case "get_order": {
      const num = String(a.number ?? "").trim().toUpperCase().slice(0, 40);
      if (!/^[A-Z0-9-]{3,40}$/.test(num)) return { ok: false, summary: "bad order number", data: { error: "Give the order number, e.g. RQ-261211-512." } };
      const { data, error } = await c.as.from("sales_order").select(ORDER_COLS).eq("number", num).is("deleted_at", null).maybeSingle();
      if (error) throw new Error(error.message);
      if (!data) return { ok: false, summary: `no order ${num}`, data: { error: `No order ${num}.` } };
      return { ok: true, summary: num, data: orderOut(data), order_number: num };
    }
    case "draft_quote": {
      const cust = intIn(a.customer_id, 1, Number.MAX_SAFE_INTEGER);
      const items = quoteItems(a.items);
      if (cust == null || !items) return { ok: false, summary: "bad quote request", data: { error: "Need customer_id and 1 to 50 items of {part_id, qty}." } };
      // The staff member named a customer that was not found: never quietly quote someone else
      // (16 Dec: "test customer" not found, the model used the customer printed on the photo).
      if (c.customerMisses.length) {
        const { data: cu } = await c.as.from("customer").select("name, code").eq("id", cust).maybeSingle();
        const have = `${cu?.name ?? ""} ${cu?.code ?? ""}`.toLowerCase();
        const shares = c.customerMisses.some((m) => m.toLowerCase().split(/[^a-z0-9]+/).some((w) => w.length >= 3 && !["customer", "client", "account", "pty", "ltd"].includes(w) && have.includes(w)));
        if (!shares) return { ok: false, summary: "customer not confirmed",
          data: { error: `The staff member asked for "${c.customerMisses.join('", "')}", which was not found. Do not quote ${cu?.name ?? "another customer"}. Ask which customer they mean (offer close names), or offer to add a new customer.` } };
      }
      const note = a.note == null ? null : String(a.note).slice(0, 1000);
      const { data, error } = await c.as.rpc("request_parts_for", { p_customer_id: cust, items, note: note ? `${note} (drafted by CTP Assistant)` : "Drafted by CTP Assistant" });
      if (error) return { ok: false, summary: error.message, data: { error: error.message } };
      const number = String((data as Record<string, unknown>)?.number ?? "");
      const oid = Number((data as Record<string, unknown>)?.order_id ?? (data as Record<string, unknown>)?.id ?? 0);
      let proposal: Proposal | null = null;
      try {
        const id = oid || Number((await c.as.from("sales_order").select("id").eq("number", number).maybeSingle()).data?.id ?? 0);
        if (id) proposal = await proposeFor(c, id);
      } catch (e) { console.error("assistant proposal", (e as Error).message); }
      return { ok: true, summary: `quote ${number} drafted (${items.length} lines${proposal ? `, proposed ${rands(proposal.total_minor)}` : ""})`,
               data: { ...(data as object), prices: proposalOut(proposal) }, order_number: number, ...(proposal ? { proposal } : {}) };
    }
    case "add_customer": {
      const nm = String(a.name ?? "").trim().slice(0, 120);
      if (nm.length < 2) return { ok: false, summary: "no name", data: { error: "Give the company name." } };
      const s = (k: string) => (a[k] == null ? undefined : String(a[k]).trim().slice(0, 200) || undefined);
      const company = { name: nm, email: s("email"), phone: s("phone"), vat_no: s("vat_no"),
                        billing: (s("address") || s("city") || s("zip")) ? { address: s("address"), city: s("city"), zip: s("zip"), country: "South Africa" } : undefined };
      if (a.confirm !== true) {
        const r = await zohoCompany(c, { action: "company_preview", company });
        if (!r.ok) return { ok: false, summary: String(r.error ?? "preview failed"), data: { error: r.error ?? "Could not check Zoho." } };
        return { ok: true, summary: `checked "${nm}": ${String(r.suggestion ?? "")}`,
                 data: { suggestion: r.suggestion, zoho_matches: r.zoho_matches, ctp_matches: r.ctp_matches,
                         next: "Tell the staff member what was found and ask before adding." } };
      }
      // create needs a fresh preview in the same call (zoho-company re-checks everything)
      const link = s("link_zoho_contact_id");
      const r = await zohoCompany(c, { action: "company_create", company, confirm: true, ...(link ? { link_zoho_contact_id: link } : {}) });
      if (!r.ok) return { ok: false, summary: String(r.error ?? "create failed"), data: { error: r.error, zoho_matches: r.zoho_matches, ctp_matches: r.ctp_matches } };
      const row = r.customer as { id: number; code: string; name: string } | null;
      return { ok: true, summary: `customer ${row?.name ?? nm} ${String(r.how ?? "added")} in Zoho${row ? ` (CTP ${row.code})` : ""}`,
               data: { customer: row, how: r.how, next: "They are now this staff member's customer. Offer to draft a quote." },
               ...(row ? { customer: { id: row.id, name: row.name } } : {}) };
    }
    case "cancel_quote": {
      const num = String(a.number ?? "").trim().toUpperCase().slice(0, 40);
      const reason = String(a.reason ?? "").trim().slice(0, 300) || "Cancelled from the CTP Assistant";
      if (!/^[A-Z0-9-]{3,40}$/.test(num)) return { ok: false, summary: "bad order number", data: { error: "Give the quote number, e.g. RQ-261211-512." } };
      const { data: o, error } = await c.as.from("sales_order").select("id, number, status, zoho_estimate_id, zoho_salesorder_id").eq("number", num).is("deleted_at", null).maybeSingle();
      if (error) throw new Error(error.message);
      if (!o) return { ok: false, summary: `no order ${num}`, data: { error: `No order ${num}.` } };
      if (o.status !== "quote") return { ok: false, summary: `${num} is ${o.status}`, data: { error: `${num} is no longer a quote (${o.status}). Cancel it from Orders.` } };
      if (o.zoho_estimate_id || o.zoho_salesorder_id) return { ok: false, summary: `${num} is in Zoho`, data: { error: `${num} is already in Zoho. Cancel it from Orders so Zoho is updated too.` } };
      const { error: cErr } = await c.as.rpc("cancel_order", { order_id: o.id, p_reason: `${reason} (via CTP Assistant)` });
      if (cErr) return { ok: false, summary: cErr.message, data: { error: cErr.message } };
      return { ok: true, summary: `quote ${num} cancelled`, data: { cancelled: num }, order_number: num };
    }
    case "add_quote_item": {
      const o = intIn(a.order_id, 1, Number.MAX_SAFE_INTEGER), p = intIn(a.part_id, 1, Number.MAX_SAFE_INTEGER), q = intIn(a.qty ?? 1, 1, 999);
      if (o == null || p == null || q == null) return { ok: false, summary: "bad arguments", data: { error: "Need order_id, part_id and qty 1-999." } };
      const { data, error } = await c.as.rpc("staff_quote_add_line", { p_order_id: o, p_part_id: p, p_qty: q });
      if (error) return { ok: false, summary: error.message, data: { error: error.message } };
      const proposal = await proposeFor(c, o).catch(() => null);
      return { ok: true, summary: `added part ${p} × ${q} to order ${o}`, data: { ...(data as object), prices: proposalOut(proposal) },
               ...(proposal ? { proposal, order_number: proposal.number } : {}) };
    }
    case "change_quote_qty": {
      const l = intIn(a.line_id, 1, Number.MAX_SAFE_INTEGER), q = intIn(a.qty, 1, 999);
      if (l == null || q == null) return { ok: false, summary: "bad arguments", data: { error: "Need line_id and qty 1-999." } };
      const { data, error } = await c.as.rpc("staff_quote_set_qty", { p_line_id: l, p_qty: q });
      if (error) return { ok: false, summary: error.message, data: { error: error.message } };
      const oid = Number((data as Record<string, unknown>)?.order_id ?? 0);
      const proposal = oid ? await proposeFor(c, oid).catch(() => null) : null;
      return { ok: true, summary: `line ${l} qty → ${q}`, data: { ...(data as object), prices: proposalOut(proposal) },
               ...(proposal ? { proposal, order_number: proposal.number } : {}) };
    }
    case "remove_quote_item": {
      const l = intIn(a.line_id, 1, Number.MAX_SAFE_INTEGER);
      if (l == null) return { ok: false, summary: "bad arguments", data: { error: "Need line_id from get_order." } };
      const { data, error } = await c.as.rpc("staff_quote_remove_line", { p_line_id: l });
      if (error) return { ok: false, summary: error.message, data: { error: error.message } };
      const oid = Number((data as Record<string, unknown>)?.order_id ?? 0);
      const proposal = oid ? await proposeFor(c, oid).catch(() => null) : null;
      return { ok: true, summary: `line ${l} removed`, data: { ...(data as object), prices: proposalOut(proposal) },
               ...(proposal ? { proposal, order_number: proposal.number } : {}) };
    }
    default:
      return { ok: false, summary: `unknown tool ${name}`, data: { error: `No tool called ${name}.` } };
  }
}

type ChatMsg = { role: "system" | "user" | "assistant" | "tool"; content: unknown; tool_calls?: unknown[]; tool_call_id?: string };
type ModelOut = { content: string | null; tool_calls: { id: string; function: { name: string; arguments: string } }[]; model: string };

/** An AI Gateway failure, with the HTTP status (0 = timeout or network). */
class GatewayError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One model, with a timeout and up to RETRIES more tries on timeouts, rate limits and 5xx. */
async function callOnce(model: string, payload: Record<string, unknown>): Promise<ModelOut> {
  let last: GatewayError | null = null;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt) await sleep(800 * 2 ** (attempt - 1) + Math.random() * 300);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), CALL_TIMEOUT_MS);
    try {
      const res = await fetch(GATEWAY_URL, {
        method: "POST", signal: ctl.signal,
        headers: { Authorization: `Bearer ${GATEWAY_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model, ...payload,
          // Zero data retention on every request: only providers that keep nothing may serve it.
          providerOptions: { gateway: { zeroDataRetention: true } },
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        last = new GatewayError(`${model} ${res.status}: ${String(body?.error?.message ?? body?.error ?? "no detail").slice(0, 300)}`, res.status);
        if (!retryable(res.status)) throw last;
        continue;
      }
      const m = body?.choices?.[0]?.message;
      if (!m) { last = new GatewayError(`${model}: empty answer`, 502); continue; }
      const calls = (Array.isArray(m.tool_calls) ? m.tool_calls : [])
        .filter((t: { function?: { name?: unknown } }) => typeof t?.function?.name === "string")
        .map((t: { id?: unknown; function: { name: string; arguments?: unknown } }, i: number) => ({
          id: String(t.id ?? `call_${i}`), function: { name: t.function.name, arguments: typeof t.function.arguments === "string" ? t.function.arguments : JSON.stringify(t.function.arguments ?? {}) },
        }));
      return { content: typeof m.content === "string" ? m.content : null, tool_calls: calls, model };
    } catch (e) {
      if (e instanceof GatewayError && !retryable(e.status)) throw e;
      last = e instanceof GatewayError ? e : new GatewayError(`${model}: ${(e as Error).name === "AbortError" ? "timed out" : (e as Error).message}`, 0);
    } finally {
      clearTimeout(timer);
    }
  }
  throw last ?? new GatewayError(`${model}: failed`, 0);
}

/** The first model; if it still fails after its retries, the fallback model. */
async function callWithFallback(models: string[], payload: Record<string, unknown>): Promise<ModelOut> {
  const tried = [...new Set(models.filter(Boolean))];
  let last: unknown;
  for (const m of tried) {
    try { return await callOnce(m, payload); }
    catch (e) { last = e; console.error("assistant model failed", (e as Error).message); }
  }
  throw last;
}

const callModel = (messages: ChatMsg[], withTools = true) =>
  callWithFallback([MODEL, FALLBACK_MODEL], {
    messages, max_tokens: 1800, temperature: 0.2,
    ...(withTools ? { tools: TOOLS, tool_choice: "auto" } : {}),
  });

const READER_PROMPT = `You read photos sent to a truck parts supplier. Transcribe, do not interpret.
Return ONLY a JSON object:
{"kind": "list" | "part" | "label" | "other",
 "lines": [{"ref": "line number or row as printed", "number": "part number exactly as printed", "description": "item description as printed, in English", "qty": integer or null, "unsure": true if any character was hard to read}],
 "notes": "anything else useful: customer, vehicle, VIN, model, truck make; empty if none"}
Rules: one entry per row of a list, across all photos, in order. Copy part numbers character by character, keeping dashes. Never invent a row or a number. For a photo of one part or label, "lines" may hold the number on it, or be empty.`;

type Reading = { kind: string; lines: ListLine[]; unsure: string[]; notes: string; model: string };

/** Photos → transcribed lines, by the photo reader (then the main model if it fails). */
async function readPhotos(photos: string[], text: string): Promise<Reading | null> {
  const out = await callWithFallback([VISION_MODEL, MODEL], {
    messages: [
      { role: "system", content: READER_PROMPT },
      { role: "user", content: [{ type: "text", text: `Staff message: ${text || "(none)"}` }, ...photos.map((url) => ({ type: "image_url", image_url: { url } }))] },
    ],
    max_tokens: 4000, temperature: 0,
  });
  const j = looseJson(out.content);
  if (!j) return null;
  const raw = Array.isArray(j.lines) ? j.lines : [];
  const lines = listLines(raw) ?? [];
  const unsure = raw.filter((r: Record<string, unknown>) => r?.unsure === true).map((r: Record<string, unknown>, i: number) => String(r.ref ?? i + 1));
  return { kind: String(j.kind ?? "other"), lines, unsure, notes: String(j.notes ?? "").slice(0, 600), model: out.model };
}

/** What a turn did, in words, for when the model cannot write the reply itself. */
function actionsSummary(c: Ctx): string {
  const done = c.actions.filter((a) => a.ok && ["draft_quote", "add_quote_item", "change_quote_qty", "remove_quote_item", "cancel_quote", "add_customer"].includes(a.tool) && !a.summary.startsWith("checked "));
  const lines = c.matches.length ? [`I matched ${c.matches.length} lines: ${c.matches.filter((m) => m.candidates[0]?.confidence === "high").length} sure, the rest need checking (see the matches below).`] : [];
  for (const a of done) lines.push(`Done: ${a.summary}.`);
  return lines.join("\n");
}

/** Failures go to assistant_action too, so they show up next to the turn they broke. */
async function logError(db: SupabaseClient, threadId: string, uid: string, where: string, e: unknown) {
  try {
    await db.from("assistant_action").insert({ thread_id: threadId, actor: uid, tool: `error:${where}`.slice(0, 60), args: {}, ok: false, summary: String((e as Error)?.message ?? e).slice(0, 500) });
  } catch { /* logging must never break the reply */ }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  if (!GATEWAY_KEY) return json({ error: "The assistant is not switched on yet (AI_GATEWAY_API_KEY missing)." }, 503);

  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return json({ error: "Not signed in" }, 401);
  const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } });
  const { data: caller, error: callerErr } = await db.auth.getUser(token);
  if (callerErr || !caller?.user) return json({ error: "Not signed in" }, 401);
  const uid = caller.user.id;
  const { data: me } = await db.from("app_user").select("role").eq("id", uid).maybeSingle();
  if (!STAFF.includes(String(me?.role ?? ""))) return json({ error: "The assistant is open to CTP sales staff for now." }, 403);

  let body: { thread_id?: unknown; text?: unknown; photos?: unknown };
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }
  const text = String(body.text ?? "").trim().slice(0, 4000);
  const rawPhotos = Array.isArray(body.photos) ? body.photos.slice(0, 3) : [];
  const photos = rawPhotos.map(photoOk).filter((p): p is string => !!p);
  if (photos.length !== rawPhotos.length) return json({ error: "A photo was too large or not an image. Try again with a smaller photo." }, 400);
  if (!text && photos.length === 0) return json({ error: "Type a message or add a photo." }, 400);

  // Counted here with the service role (0102 revoked the helper function from every role, service_role included,
  // so the rpc always failed and the limit never applied).
  const { data: mine } = await db.from("assistant_thread").select("id").eq("owner", uid)
    .gt("updated_at", new Date(Date.now() - 86_400_000).toISOString());
  const { count: used } = (mine ?? []).length
    ? await db.from("assistant_message").select("id", { count: "exact", head: true }).eq("role", "user")
        .in("thread_id", (mine ?? []).map((t) => t.id)).gt("created_at", new Date(Date.now() - 86_400_000).toISOString())
    : { count: 0 };
  if (Number(used ?? 0) >= DAILY_LIMIT) return json({ error: `Daily limit of ${DAILY_LIMIT} messages reached. It resets over the next 24 hours.` }, 429);

  // ── the thread: theirs, or a new one ──
  let threadId = typeof body.thread_id === "string" && /^[0-9a-f-]{36}$/i.test(body.thread_id) ? body.thread_id : null;
  if (threadId) {
    const { data: t } = await db.from("assistant_thread").select("id, owner").eq("id", threadId).maybeSingle();
    if (!t || t.owner !== uid) threadId = null;
  }
  if (!threadId) {
    const { data: t, error } = await db.from("assistant_thread").insert({ owner: uid, channel: "app", title: (text || "Photo").slice(0, 80) }).select("id").single();
    if (error) return json({ error: error.message }, 500);
    threadId = t.id as string;
  }
  const { data: history } = await db.from("assistant_message").select("role, content").eq("thread_id", threadId).order("id", { ascending: false }).limit(20);

  // The caller's own client: every tool read and write runs under their RLS and RPC guards.
  const as = createClient(SUPABASE_URL, ANON_KEY, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { autoRefreshToken: false, persistSession: false } });
  const c: Ctx = { as, db, uid, token, threadId, parts: new Map(), actions: [], matches: [], customerMisses: [] };

  // ── photos: read them first, match the lines server-side, hand the model text ──
  const notes: string[] = [];
  let userContent: unknown = text;
  if (photos.length) {
    let reading: Reading | null = null;
    try { reading = await readPhotos(photos, text); }
    catch (e) { console.error("assistant photo reader", (e as Error).message); await logError(db, threadId, uid, "photo_reader", e); }
    if (reading && reading.lines.length) {
      let matched: MatchLine[] = [];
      try { matched = await matchLines(c, reading.lines); }
      catch (e) { await logError(db, threadId, uid, "match_parts", e); }
      c.actions.push({ tool: "read_photos", ok: true, summary: `read ${reading.lines.length} lines from ${photos.length} photo${photos.length > 1 ? "s" : ""}` });
      await db.from("assistant_action").insert({ thread_id: threadId, actor: uid, tool: "read_photos", args: { photos: photos.length, model: reading.model }, ok: true, summary: `${reading.lines.length} lines` });
      userContent = [
        text || "Here is a photo of a parts list.",
        `[Read from the photos] (${reading.kind}${reading.unsure.length ? `; hard to read: lines ${reading.unsure.join(", ")}` : ""}${reading.notes ? `; notes: ${reading.notes}` : ""})`,
        JSON.stringify(reading.lines),
        "[Catalogue matches]",
        // One compact row per line: the old full JSON passed 14 000 characters at about 17 lines and was cut,
        // so the model reported "no match" for the rest of a long list (Ian's 25-line list, 16 Dec).
        compactMatches(matched),
      ].join("\n");
    } else {
      // A single part, a label, or the reader failed: let the chat model look at the photos.
      if (!reading) notes.push("photo reader unavailable");
      const hint = reading?.notes ? `\n[Photo reader notes] ${reading.notes}` : "";
      userContent = [{ type: "text", text: (text || "What part is this? Find it in the catalogue.") + hint }, ...photos.map((url) => ({ type: "image_url", image_url: { url } }))];
    }
  }
  const messages: ChatMsg[] = [
    { role: "system", content: SYSTEM },
    ...((history ?? []).reverse().map((m) => ({ role: m.role as "user" | "assistant", content: m.content }))),
    { role: "user", content: userContent },
  ];

  let reply = "";
  let degraded = false;
  try {
    for (let round = 0; ; round++) {
      // Out of tool rounds: ask for the answer with what it has, tools off.
      const out = await callModel(messages, round < MAX_TOOL_ROUNDS);
      if (out.model !== MODEL) notes.push(`answered by ${out.model}`);
      if (!out.tool_calls.length || round >= MAX_TOOL_ROUNDS) { reply = (out.content ?? "").trim(); break; }
      messages.push({ role: "assistant", content: out.content ?? "", tool_calls: out.tool_calls.map((t) => ({ type: "function", ...t })) });
      for (const call of out.tool_calls) {
        const name = call.function.name;
        const args = parseArgs(call.function.arguments);
        let res: ToolOut;
        if (call.function.arguments && Object.keys(args).length === 0 && call.function.arguments.trim() !== "{}") {
          res = { ok: false, summary: "unreadable arguments", data: { error: "Your tool arguments were not valid JSON. Send them again as a JSON object." } };
        } else {
          try { res = await runTool(c, name, args); }
          catch (e) {
            await logError(db, threadId, uid, name, e);
            res = { ok: false, summary: String((e as Error).message).slice(0, 200), data: { error: "That lookup failed on the server. Try once more, or tell the staff member it failed." } };
          }
        }
        c.actions.push({ tool: name, ok: res.ok, summary: res.summary, ...(res.order_number ? { order_number: res.order_number } : {}),
                         ...(res.proposal ? { proposal: res.proposal } : {}), ...(res.customer ? { customer: res.customer } : {}) });
        await db.from("assistant_action").insert({ thread_id: threadId, actor: uid, tool: name, args: stripSecrets(args), ok: res.ok, summary: res.summary.slice(0, 500) });
        messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(stripSecrets(res.data)).slice(0, 14000) });
      }
    }
  } catch (e) {
    console.error("assistant", (e as Error).message);
    await logError(db, threadId, uid, "model", e);
    const done = actionsSummary(c);
    if (!done) {
      const status = e instanceof GatewayError ? e.status : 0;
      return json({ thread_id: threadId, code: status === 429 ? "busy" : "model_unavailable", retryable: true,
        error: status === 429 ? "The AI service is busy right now. Wait a few seconds and tap Retry." : "The assistant could not answer just now. Tap Retry, or try again in a minute." }, 502);
    }
    // Something already happened this turn: never hide it behind an error.
    degraded = true;
    reply = `The AI service stopped part-way, but this was done:\n${done}\nAsk again to carry on.`;
  }
  if (!reply) reply = actionsSummary(c) || "I could not finish that. Try asking again, or more simply.";
  // Saved only now: a turn that failed outright leaves no half message, so Retry is clean.
  await db.from("assistant_message").insert([
    { thread_id: threadId, role: "user", photos: photos.length,
      // keep what was read from the photos, so "add line 7 too" works in the next message
      content: (typeof userContent === "string" ? userContent : text || "[photo]").slice(0, 16000) },
    // every row names every column: PostgREST sends a missing key in a bulk insert as NULL, and
    // photos is NOT NULL, so leaving it off here made every save fail and the Assistant forgot each turn
    { thread_id: threadId, role: "assistant", photos: 0, content: reply.slice(0, 8000) },
  ]).then(({ error }) => { if (error) return logError(db, threadId!, uid, "save_turn", error); });
  await db.from("assistant_thread").update({ updated_at: new Date().toISOString() }).eq("id", threadId);
  return json({ thread_id: threadId, reply, parts: [...c.parts.values()].slice(0, 20), actions: c.actions,
    matches: c.matches.slice(0, 60), degraded, notes });
});
