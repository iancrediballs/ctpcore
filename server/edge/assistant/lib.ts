// Pure helpers for the `assistant` edge function: no Deno or network imports, so
// server/tests_assistant_local.mjs can test them with plain Node.

/** Keys that must never reach the model or a chat reply (Michelle, 26 Nov: cost and PO
 *  prices are confidential). Tools never select these; this is the second lock. */
const SECRET_KEY = /(cost|landed|margin|floor|rebate|supplier_?price|purchase_?price|po_?price|po_rate|buy_?price)/i;

/** Deep copy of `v` with every secret-looking key removed. */
export function stripSecrets<T>(v: T): T {
  if (Array.isArray(v)) return v.map((x) => stripSecrets(x)) as unknown as T;
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (SECRET_KEY.test(k)) continue;
      out[k] = stripSecrets(x);
    }
    return out as T;
  }
  return v;
}

/** A search term safe inside a PostgREST `or=(…ilike.*term*…)` filter: drops the
 *  characters that would end or split the filter, trims, caps the length. */
export function searchTerm(raw: unknown): string {
  return String(raw ?? "")
    .replace(/[,()*%\\:"']/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

/** Integer cents → "R 1 234.50" (prices are stored in minor units). */
export function rands(minor: unknown): string | null {
  const n = Number(minor);
  if (!Number.isFinite(n)) return null;
  const s = (Math.round(n) / 100).toFixed(2);
  const [whole, cents] = s.split(".");
  return "R " + whole.replace(/\B(?=(\d{3})+(?!\d))/g, " ") + "." + cents;
}

/** Whole number in [lo, hi], or null. */
export function intIn(v: unknown, lo: number, hi: number): number | null {
  const n = Number(v);
  return Number.isInteger(n) && n >= lo && n <= hi ? n : null;
}

/** The quote items a model asked for, cleaned: [{part_id, qty}], max 50, qty 1..999. */
export function quoteItems(raw: unknown): { part_id: number; qty: number }[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 50) return null;
  const out: { part_id: number; qty: number }[] = [];
  for (const it of raw) {
    const id = intIn((it as Record<string, unknown>)?.part_id, 1, Number.MAX_SAFE_INTEGER);
    const qty = intIn((it as Record<string, unknown>)?.qty ?? 1, 1, 999);
    if (id == null || qty == null) return null;
    out.push({ part_id: id, qty });
  }
  return out;
}

/** A photo the app sent: a JPEG/PNG/WebP data URL under ~2 MB, or null. */
export function photoOk(v: unknown): string | null {
  const s = String(v ?? "");
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s)) return null;
  return s.length <= 2_800_000 ? s : null;
}

/** Reads tool arguments the model sent as a JSON string; {} on anything broken. */
export function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  try {
    const v = JSON.parse(String(raw ?? "{}"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** One line of a parts list, as the model or the photo reader wrote it. */
export type ListLine = { ref: string; number: string; description: string; qty: number | null };

/** The lines a model passed to match_parts, cleaned: 1..60 lines, each with a number or a
 *  description. Returns null when nothing usable is left. */
export function listLines(raw: unknown): ListLine[] | null {
  if (!Array.isArray(raw)) return null;
  const out: ListLine[] = [];
  for (const [i, it] of raw.slice(0, 60).entries()) {
    const o = (it && typeof it === "object" ? it : { number: it }) as Record<string, unknown>;
    const number = String(o.number ?? o.part_number ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    const description = String(o.description ?? o.name ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
    if (!number && !description) continue;
    const ref = String(o.ref ?? o.line ?? i + 1).trim().slice(0, 12) || String(i + 1);
    out.push({ ref, number, description, qty: intIn(o.qty ?? o.quantity, 1, 999) });
  }
  return out.length ? out : null;
}

/** A part number as a PostgREST ilike pattern that ignores how it was punctuated:
 *  "3502015 D816" → "*3502015*D816*", which also finds 3502015-D816 and 3502015D816. */
export function numberPattern(raw: unknown): string {
  const groups = String(raw ?? "").toUpperCase().match(/[A-Z0-9]+/g) ?? [];
  return groups.length ? `*${groups.join("*")}*`.slice(0, 80) : "";
}

/** The base of a FAW-style number (its first run of 6+ digits), e.g. 3502015 from 3502015-D816. */
export function baseNumber(raw: unknown): string | null {
  const m = String(raw ?? "").replace(/[^A-Za-z0-9]/g, "").match(/[0-9]{6,}/);
  return m ? m[0] : null;
}

/** The first JSON object in a model's text (it may wrap it in ```json fences or prose). */
export function looseJson(text: unknown): Record<string, unknown> | null {
  const s = String(text ?? "");
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(s.slice(start, end + 1));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** HTTP statuses worth one more try: timeouts, rate limits and provider errors. */
export function retryable(status: number): boolean {
  return status === 0 || status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

/** high / medium / low, from a 0-100 match score (same cut-offs as the SQL). */
export function confidence(score: number): "high" | "medium" | "low" {
  return score >= 85 ? "high" : score >= 60 ? "medium" : "low";
}
