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
