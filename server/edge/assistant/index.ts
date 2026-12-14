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
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient, type SupabaseClient } from "jsr:@supabase/supabase-js@2";
import { stripSecrets, searchTerm, rands, intIn, quoteItems, photoOk, parseArgs } from "./lib.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const GATEWAY_KEY = Deno.env.get("AI_GATEWAY_API_KEY") ?? "";
const MODEL = Deno.env.get("ASSISTANT_MODEL") ?? "google/gemma-4-31b-it";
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
- Find parts with search_parts before naming any part number. Never invent a SKU, part number or stock level.
- A photo may show a broken part, a box label, a handwritten list or a screenshot. Read every part number, description and quantity you can, then search for each. Say which lines you are unsure about and ask; do not guess.
- To start a quote for a customer: find_customer, then draft_quote with part ids and quantities. A drafted quote has no prices yet: tell the staff member its number and that they price it and tap Send quote in Orders. You never send quotes or set prices.
- To change an open quote: get_order, then add_quote_item, change_quote_qty or remove_quote_item. Only quotes (status "quote") can change.
- For history use customer_orders or get_order. Money is in rand.
- Cost prices, PO prices and margins are confidential: you never have them and never estimate them.
- CTP's Ballito office is not a shop or warehouse: offer delivery or collection by arrangement, never a walk-in.
- Be short and practical. Use plain sentences and short lists. Reply in the language the staff member writes in.`;

// ── tool definitions (OpenAI function format, which AI Gateway accepts for every model) ──
const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []) =>
  ({ type: "function", function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } } });
const TOOLS = [
  fn("search_parts", "Search the CTP catalogue by SKU, OEM or cross-reference number, name, or locator. Returns up to 15 parts with stock status and list price.",
    { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 15 } }, ["query"]),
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
  fn("add_quote_item", "Add a part to an open quote (or add more of one already on it).",
    { order_id: { type: "integer" }, part_id: { type: "integer" }, qty: { type: "integer", minimum: 1, maximum: 999 } }, ["order_id", "part_id", "qty"]),
  fn("change_quote_qty", "Change the quantity of a line on an open quote.",
    { line_id: { type: "integer" }, qty: { type: "integer", minimum: 1, maximum: 999 } }, ["line_id", "qty"]),
  fn("remove_quote_item", "Remove a line from an open quote (a quote keeps at least one line).",
    { line_id: { type: "integer" } }, ["line_id"]),
];

type Ctx = { as: SupabaseClient; db: SupabaseClient; uid: string; threadId: string; parts: Map<number, { id: number; sku: string; name: string }>; actions: { tool: string; ok: boolean; summary: string; order_number?: string }[] };
type ToolOut = { ok: boolean; summary: string; data: unknown; order_number?: string };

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

async function runTool(c: Ctx, name: string, a: Record<string, unknown>): Promise<ToolOut> {
  switch (name) {
    case "search_parts": {
      const q = searchTerm(a.query);
      if (q.length < 2) return { ok: false, summary: "search term too short", data: { error: "Give at least 2 characters." } };
      const limit = intIn(a.limit ?? 10, 1, 15) ?? 10;
      const pat = `*${q}*`;
      const [direct, xref] = await Promise.all([
        c.as.from("part").select(PART_COLS).is("deleted_at", null)
          .or(["sku", "name", "locator", "catalogue_pn", "inventory_pn", "mpn"].map((k) => `${k}.ilike.${pat}`).join(","))
          .order("in_stock", { ascending: false }).limit(limit),
        c.as.from("part_xref").select(`xref_number, xref_brand, part:part_id(${PART_COLS}, deleted_at)`).is("deleted_at", null).ilike("xref_number", pat).limit(limit),
      ]);
      if (direct.error) throw new Error(direct.error.message);
      const seen = new Map<number, Record<string, unknown>>();
      for (const p of direct.data ?? []) seen.set(Number(p.id), partOut(p));
      for (const x of xref.data ?? []) {
        const p = (Array.isArray(x.part) ? x.part[0] : x.part) as Record<string, unknown> | null;
        if (p && !p.deleted_at && !seen.has(Number(p.id))) seen.set(Number(p.id), { ...partOut(p), matched_xref: `${x.xref_brand ?? ""} ${x.xref_number}`.trim() });
      }
      const hits = [...seen.values()].slice(0, limit);
      for (const h of hits) notePart(c, h as { id: number; sku: string; name: string });
      return { ok: true, summary: `${hits.length} parts for "${q}"`, data: hits.length ? hits : { none: `No part matches "${q}". Try another number or a shorter name.` } };
    }
    case "get_part": {
      const id = intIn(a.part_id, 1, Number.MAX_SAFE_INTEGER);
      if (id == null) return { ok: false, summary: "bad part id", data: { error: "part_id must be a number from search_parts." } };
      const { data: p, error } = await c.as.from("part").select(PART_COLS).eq("id", id).is("deleted_at", null).maybeSingle();
      if (error) throw new Error(error.message);
      if (!p) return { ok: false, summary: "no such part", data: { error: "No such part." } };
      const { data: xr } = await c.as.from("part_xref").select("xref_number, xref_brand, xref_type").eq("part_id", id).is("deleted_at", null).limit(30);
      notePart(c, p as { id: number; sku: string; name: string });
      return { ok: true, summary: p.sku, data: { ...partOut(p), cross_references: xr ?? [] } };
    }
    case "find_customer": {
      const q = searchTerm(a.query);
      if (q.length < 2) return { ok: false, summary: "search term too short", data: { error: "Give at least 2 characters." } };
      const pat = `*${q}*`;
      const { data, error } = await c.as.from("customer").select("id, code, name, contact, phone, email")
        .is("deleted_at", null).or(["name", "code", "contact", "phone", "email"].map((k) => `${k}.ilike.${pat}`).join(",")).limit(10);
      if (error) throw new Error(error.message);
      return { ok: true, summary: `${data?.length ?? 0} customers for "${q}"`, data: data?.length ? data : { none: `No customer matches "${q}".` } };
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
      const note = a.note == null ? null : String(a.note).slice(0, 1000);
      const { data, error } = await c.as.rpc("request_parts_for", { p_customer_id: cust, items, note: note ? `${note} (drafted by CTP Assistant)` : "Drafted by CTP Assistant" });
      if (error) return { ok: false, summary: error.message, data: { error: error.message } };
      const number = String((data as Record<string, unknown>)?.number ?? "");
      return { ok: true, summary: `quote ${number} drafted (${items.length} lines, not priced)`, data: { ...(data as object), next: "Staff price it and tap Send quote in Orders." }, order_number: number };
    }
    case "add_quote_item": {
      const o = intIn(a.order_id, 1, Number.MAX_SAFE_INTEGER), p = intIn(a.part_id, 1, Number.MAX_SAFE_INTEGER), q = intIn(a.qty ?? 1, 1, 999);
      if (o == null || p == null || q == null) return { ok: false, summary: "bad arguments", data: { error: "Need order_id, part_id and qty 1-999." } };
      const { data, error } = await c.as.rpc("staff_quote_add_line", { p_order_id: o, p_part_id: p, p_qty: q });
      if (error) return { ok: false, summary: error.message, data: { error: error.message } };
      return { ok: true, summary: `added part ${p} × ${q} to order ${o}`, data };
    }
    case "change_quote_qty": {
      const l = intIn(a.line_id, 1, Number.MAX_SAFE_INTEGER), q = intIn(a.qty, 1, 999);
      if (l == null || q == null) return { ok: false, summary: "bad arguments", data: { error: "Need line_id and qty 1-999." } };
      const { data, error } = await c.as.rpc("staff_quote_set_qty", { p_line_id: l, p_qty: q });
      if (error) return { ok: false, summary: error.message, data: { error: error.message } };
      return { ok: true, summary: `line ${l} qty → ${q}`, data };
    }
    case "remove_quote_item": {
      const l = intIn(a.line_id, 1, Number.MAX_SAFE_INTEGER);
      if (l == null) return { ok: false, summary: "bad arguments", data: { error: "Need line_id from get_order." } };
      const { data, error } = await c.as.rpc("staff_quote_remove_line", { p_line_id: l });
      if (error) return { ok: false, summary: error.message, data: { error: error.message } };
      return { ok: true, summary: `line ${l} removed`, data };
    }
    default:
      return { ok: false, summary: `unknown tool ${name}`, data: { error: `No tool called ${name}.` } };
  }
}

type ChatMsg = { role: "system" | "user" | "assistant" | "tool"; content: unknown; tool_calls?: unknown[]; tool_call_id?: string };

async function callModel(messages: ChatMsg[]): Promise<{ content: string | null; tool_calls: { id: string; function: { name: string; arguments: string } }[] }> {
  const res = await fetch(GATEWAY_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${GATEWAY_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: MODEL, messages, tools: TOOLS, tool_choice: "auto", max_tokens: 1500, temperature: 0.2,
      // Zero data retention on every request: only providers that keep nothing may serve it.
      providerOptions: { gateway: { zeroDataRetention: true } },
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`AI Gateway ${res.status}: ${String(body?.error?.message ?? body?.error ?? "no detail").slice(0, 300)}`);
  const m = body?.choices?.[0]?.message ?? {};
  return { content: typeof m.content === "string" ? m.content : null, tool_calls: Array.isArray(m.tool_calls) ? m.tool_calls : [] };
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

  const { data: used } = await db.rpc("assistant_messages_today", { p_uid: uid });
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
  const c: Ctx = { as, db, uid, threadId, parts: new Map(), actions: [] };

  const userContent = photos.length
    ? [{ type: "text", text: text || "What part is this? Find it in the catalogue." }, ...photos.map((url) => ({ type: "image_url", image_url: { url } }))]
    : text;
  const messages: ChatMsg[] = [
    { role: "system", content: SYSTEM },
    ...((history ?? []).reverse().map((m) => ({ role: m.role as "user" | "assistant", content: m.content }))),
    { role: "user", content: userContent },
  ];
  await db.from("assistant_message").insert({ thread_id: threadId, role: "user", content: text || "[photo]", photos: photos.length });

  let reply = "";
  try {
    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const out = await callModel(messages);
      if (!out.tool_calls.length || round === MAX_TOOL_ROUNDS) { reply = (out.content ?? "").trim(); break; }
      messages.push({ role: "assistant", content: out.content ?? "", tool_calls: out.tool_calls });
      for (const call of out.tool_calls) {
        const name = String(call?.function?.name ?? "");
        const args = parseArgs(call?.function?.arguments);
        let res: ToolOut;
        try { res = await runTool(c, name, args); }
        catch (e) { res = { ok: false, summary: String((e as Error).message).slice(0, 200), data: { error: "That lookup failed. Try again." } }; }
        c.actions.push({ tool: name, ok: res.ok, summary: res.summary, ...(res.order_number ? { order_number: res.order_number } : {}) });
        await db.from("assistant_action").insert({ thread_id: threadId, actor: uid, tool: name, args: stripSecrets(args), ok: res.ok, summary: res.summary.slice(0, 500) });
        messages.push({ role: "tool", tool_call_id: String(call?.id ?? name), content: JSON.stringify(stripSecrets(res.data)).slice(0, 12000) });
      }
    }
  } catch (e) {
    console.error("assistant", (e as Error).message);
    return json({ thread_id: threadId, error: "The assistant could not answer just now. Try again in a minute." }, 502);
  }
  if (!reply) reply = "I could not finish that. Try asking again, or more simply.";

  await db.from("assistant_message").insert({ thread_id: threadId, role: "assistant", content: reply.slice(0, 8000) });
  await db.from("assistant_thread").update({ updated_at: new Date().toISOString() }).eq("id", threadId);
  return json({ thread_id: threadId, reply, parts: [...c.parts.values()].slice(0, 20), actions: c.actions });
});
