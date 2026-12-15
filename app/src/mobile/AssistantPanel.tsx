// CTP Assistant — the staff chat sheet (phase 1, 14 Dec 2026).
//
// Text and up to 3 photos per message go to the `assistant` edge function, which answers
// with Gemma 4 through Vercel AI Gateway and may look up parts, customers and orders, draft
// a quote at R0 or edit an open quote. Pricing and Send quote stay in Orders.
//
// Photos are shrunk on the phone (longest side 1280 px, JPEG) before upload, so a 12 MP
// camera shot costs ~200 KB, not 5 MB. The conversation lives on the server (assistant_*
// tables); this sheet keeps only the current thread id.
//
// 15 Dec: a parts list (photo or text) comes back as match cards — each line with its
// likely parts, best first, marked Sure / Check / Unsure / Not found. A failed turn shows
// Retry, which sends the same text and photos again.
import { useEffect, useRef, useState } from "react";
import { supabase } from "../sync/supabase";
import { useBackClose } from "./backStack";

type PartChip = { id: number; sku: string; name: string };
type Action = { tool: string; ok: boolean; summary: string; order_number?: string };
type Candidate = { part_id: number; sku: string; name: string; score: number; confidence: "high" | "medium" | "low"; why: string; in_stock?: boolean | null };
type MatchLine = { ref: string; number: string; description: string; qty: number | null; candidates: Candidate[] };
/** retry: what to send again when the turn failed before anything was done */
type Msg = { who: "me" | "ai" | "err"; text: string; photos?: string[]; parts?: PartChip[]; actions?: Action[]; matches?: MatchLine[];
  retry?: { text: string; photos: string[] } };

const MAX_SIDE = 1280;
const MAX_PHOTOS = 3;

/** A camera file → a small JPEG data URL. */
async function shrink(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => {
      const i = new Image();
      i.onload = () => res(i);
      i.onerror = () => rej(new Error("That file is not a photo."));
      i.src = url;
    });
    const k = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement("canvas");
    c.width = Math.round(img.naturalWidth * k);
    c.height = Math.round(img.naturalHeight * k);
    const g = c.getContext("2d");
    if (!g) throw new Error("This browser cannot prepare the photo.");
    g.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.8);
  } finally {
    URL.revokeObjectURL(url);
  }
}

const WRITES = new Set(["draft_quote", "add_quote_item", "change_quote_qty", "remove_quote_item"]);
const CONF_LABEL = { high: "Sure", medium: "Check", low: "Unsure" } as const;

/** Errors the phone itself causes, in words a rep can act on. */
function friendly(e: unknown): string {
  const m = String((e as Error)?.message ?? e ?? "");
  if (!navigator.onLine || /Failed to fetch|NetworkError|Load failed/i.test(m)) return "No connection. Check your signal and tap Retry.";
  if (/FunctionsFetchError|timed? ?out/i.test(m)) return "That took too long. Tap Retry.";
  return m || "The assistant did not answer. Tap Retry.";
}

/** One list line and its likely parts: the best one first, tap any to open it. */
function MatchCard({ m, onOpenPart }: { m: MatchLine; onOpenPart: (id: number) => void }) {
  const best = m.candidates[0];
  const conf = best?.confidence ?? "none";
  return (
    <div className={"ai-match " + conf}>
      <div className="ai-match-head">
        <span className="ai-match-ref">{m.ref}</span>
        <span className="ai-match-asked">
          {m.number && <span className="mb-mono">{m.number}</span>} {m.description}
          {m.qty ? <b> × {m.qty}</b> : null}
        </span>
        <span className={"ai-conf " + conf}>{best ? CONF_LABEL[best.confidence] : "Not found"}</span>
      </div>
      {m.candidates.length > 0 && (
        <div className="ai-cands">
          {m.candidates.slice(0, 3).map((cd, i) => (
            <button key={cd.part_id} className={"ai-cand" + (i === 0 ? " best" : "")} onClick={() => onOpenPart(cd.part_id)} title={cd.why}>
              <span className="mb-mono">{cd.sku}</span>
              <span className="ai-cand-name">{cd.name}</span>
              <span className="ai-cand-why">{cd.score}% · {cd.why}{cd.in_stock === false ? " · not in stock" : ""}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Image files out of a drop or a paste (anything else is ignored). */
export function imageFiles(list: FileList | DataTransferItemList | null | undefined): File[] {
  if (!list) return [];
  const out: File[] = [];
  for (const it of Array.from(list as ArrayLike<File | DataTransferItem>)) {
    const f = it instanceof File ? it : it.kind === "file" ? it.getAsFile() : null;
    if (f && f.type.startsWith("image/")) out.push(f);
  }
  return out;
}

export function AssistantPanel({ open, onClose, onOpenPart, dropped, onDroppedUsed }: {
  open: boolean;
  onClose: () => void;
  onOpenPart: (partId: number) => void;
  /** photos dropped on a page or the Assistant bar, waiting to be attached */
  dropped?: File[] | null;
  onDroppedUsed?: () => void;
}) {
  useBackClose(open, onClose);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState("");
  const [photos, setPhotos] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const thread = useRef<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [msgs, busy]);

  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (dropped?.length) { void addPhotos(dropped); onDroppedUsed?.(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dropped]);

  async function addPhotos(files: FileList | File[] | null) {
    if (!files) return;
    const all = Array.from(files).filter((f) => f.type.startsWith("image/"));
    if (!all.length) { setMsgs((m) => [...m, { who: "err", text: "Only photos can be added (JPEG, PNG or WebP)." }]); return; }
    const room = MAX_PHOTOS - photos.length;
    if (all.length > room) setMsgs((m) => [...m, { who: "err", text: `Up to ${MAX_PHOTOS} photos per message: the first ${Math.max(0, room)} were added.` }]);
    const picked = all.slice(0, Math.max(0, room));
    try {
      const shrunk = await Promise.all(picked.map(shrink));
      setPhotos((p) => [...p, ...shrunk].slice(0, MAX_PHOTOS));
    } catch (e) {
      setMsgs((m) => [...m, { who: "err", text: (e as Error).message }]);
    }
  }

  async function send(again?: { text: string; photos: string[] }) {
    const t = again ? again.text : text.trim();
    const sent = again ? again.photos : photos;
    if (busy || (!t && sent.length === 0)) return;
    if (again) setMsgs((m) => m.filter((x) => x.retry !== again));
    else {
      setMsgs((m) => [...m, { who: "me", text: t, photos: sent }]);
      setText(""); setPhotos([]);
    }
    setBusy(true);
    try {
      const { data, error } = await supabase.functions.invoke("assistant", {
        body: { thread_id: thread.current, text: t, photos: sent },
      });
      if (error) {
        // functions-js wraps non-2xx answers; the function's own message is in the body
        let msg = error.message;
        try {
          const b = await (error as { context?: Response }).context?.json();
          if (b?.thread_id) thread.current = b.thread_id;
          if (b?.error) msg = b.error;
        } catch { /* keep msg */ }
        throw new Error(msg);
      }
      if (data?.thread_id) thread.current = data.thread_id;
      if (data?.error) throw new Error(data.error);
      setMsgs((m) => [...m, { who: "ai", text: String(data?.reply ?? ""), parts: data?.parts ?? [], actions: data?.actions ?? [], matches: data?.matches ?? [] }]);
    } catch (e) {
      setMsgs((m) => [...m, { who: "err", text: friendly(e), retry: { text: t, photos: sent } }]);
    } finally {
      setBusy(false);
    }
  }

  function newChat() { thread.current = null; setMsgs([]); setText(""); setPhotos([]); }

  return (
    <div className={"mb-sheet ai-sheet" + (open ? " open" : "") + (dragging ? " ai-dragging" : "")} aria-hidden={!open}
      onDragOver={(e) => { if (Array.from(e.dataTransfer.types).includes("Files")) { e.preventDefault(); e.stopPropagation(); setDragging(true); } }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }}
      onDrop={(e) => { e.preventDefault(); e.stopPropagation(); setDragging(false); void addPhotos(imageFiles(e.dataTransfer.files)); }}>
      {dragging && <div className="ai-dropzone">Drop photos to add them</div>}
      <div className="ai-head">
        <button className="mb-back" onClick={onClose} aria-label="Close"><span className="mb-back-i">‹</span>Back</button>
        <div className="ai-title">CTP Assistant</div>
        <button className="mb-chip" onClick={newChat} disabled={busy}>New chat</button>
      </div>

      <div className="ai-body">
        {msgs.length === 0 && (
          <div className="ai-empty">
            <p>Ask about parts, stock, customers and orders, or send a photo of a part, label or handwritten list.</p>
            <ul>
              <li>“Find the left door hinge for a JH6”</li>
              <li>“What did Hermans order last month?”</li>
              <li>“Quote Hermans 2 of the parts in this photo”</li>
              <li>Photos of a printed parts list: every line is matched, with how sure it is</li>
              <li>“Add 4 more 1001-0123 to RQ-261211-512”</li>
            </ul>
            <p className="ai-small">It drafts quotes without prices. You price them and tap Send quote in Orders. It never sees cost or PO prices.</p>
          </div>
        )}
        {msgs.map((m, i) => (
          <div key={i} className={"ai-msg " + m.who}>
            {m.photos?.length ? <div className="ai-photos">{m.photos.map((p, j) => <img key={j} src={p} alt="" />)}</div> : null}
            {m.text && <div className="ai-text">{m.text}</div>}
            {m.retry && <button className="mb-chip ai-retry" onClick={() => void send(m.retry)} disabled={busy}>↻ Retry</button>}
            {m.matches?.length ? (
              <div className="ai-matches">
                <div className="ai-matches-sum">
                  {m.matches.length} lines · {m.matches.filter((x) => x.candidates[0]?.confidence === "high").length} sure ·{" "}
                  {m.matches.filter((x) => x.candidates[0] && x.candidates[0].confidence !== "high").length} to check ·{" "}
                  {m.matches.filter((x) => !x.candidates.length).length} not found
                </div>
                {m.matches.map((x, j) => <MatchCard key={j} m={x} onOpenPart={onOpenPart} />)}
              </div>
            ) : null}
            {m.actions?.filter((a) => WRITES.has(a.tool)).map((a, j) => (
              <div key={j} className={"ai-action" + (a.ok ? "" : " bad")}>{a.ok ? "✓ " : "✕ "}{a.summary}</div>
            ))}
            {m.parts?.length && !m.matches?.length ? (
              <div className="ai-parts">
                {m.parts.map((p) => (
                  <button key={p.id} className="mb-chip" onClick={() => onOpenPart(p.id)} title={p.name}>
                    <span className="mb-mono">{p.sku}</span> {p.name.length > 28 ? p.name.slice(0, 27) + "…" : p.name}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        ))}
        {busy && <div className="ai-msg ai"><div className="ai-text ai-dots">Thinking…</div></div>}
        <div ref={endRef} />
      </div>

      <div className="ai-foot">
        {photos.length > 0 && (
          <div className="ai-photos pending">
            {photos.map((p, j) => (
              <button key={j} className="ai-thumb" onClick={() => setPhotos((ps) => ps.filter((_, k) => k !== j))} aria-label="Remove photo">
                <img src={p} alt="" /><span>✕</span>
              </button>
            ))}
          </div>
        )}
        <div className="ai-inputrow">
          <button className="ai-cam" onClick={() => fileRef.current?.click()} disabled={busy || photos.length >= MAX_PHOTOS} aria-label="Add photo">📷</button>
          <input ref={fileRef} type="file" accept="image/*" multiple hidden
            onChange={(e) => { void addPhotos(e.target.files); e.target.value = ""; }} />
          <textarea className="ai-input" rows={1} value={text} placeholder="Ask, or drop / paste photos…"
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => { const f = imageFiles(e.clipboardData?.items); if (f.length) { e.preventDefault(); void addPhotos(f); } }}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }} />
          <button className="ai-send" onClick={() => void send()} disabled={busy || (!text.trim() && photos.length === 0)}>Send</button>
        </div>
      </div>
    </div>
  );
}
