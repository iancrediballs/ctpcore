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
import { useAuth } from "../auth/AuthProvider";
import { storeKey } from "./assistantStore";

type PartChip = { id: number; sku: string; name: string };
type ProposalLine = { line_id: number; sku: string; name: string; qty: number; unit_minor: number; from: string; on_order: boolean };
type Proposal = { order_id: number; number: string; customer: string | null; lines: ProposalLine[]; total_minor: number; sendable: boolean; why_not?: string; sent?: boolean };
type Action = { tool: string; ok: boolean; summary: string; order_number?: string; proposal?: Proposal; customer?: { id: number; name: string } };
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

const WRITES = new Set(["draft_quote", "add_quote_item", "change_quote_qty", "remove_quote_item", "cancel_quote", "add_customer"]);
const fmtR = (minor: number) => "R " + (minor / 100).toLocaleString("en-ZA", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** 15 Dec (Ian): a drafted quote shows its proposed prices (price book, else list) and a
 *  Send quote button. The tap is the person's: price_quote runs as them, floor checks included. */
function ProposalCard({ p, live, busy, onSend }: { p: Proposal; live: boolean; busy: boolean; onSend: (p: Proposal) => void }) {
  return (
    <div className="ai-prop">
      <div className="ai-prop-h">{p.number}{p.customer ? ` · ${p.customer}` : ""}</div>
      {p.lines.map((l) => (
        <div key={l.line_id} className="ai-prop-l">
          <span><span className="mb-mono">{l.sku}</span> × {l.qty}</span>
          <span>{l.unit_minor > 0 ? <>{fmtR(l.unit_minor * l.qty)} <span className="ai-small">{l.from === "set" ? "" : l.from}</span></> : <span className="ai-small">price by hand</span>}</span>
        </div>
      ))}
      <div className="ai-prop-t"><span>Proposed total</span><b>{fmtR(p.total_minor)}</b></div>
      {p.sent ? <div className="ai-small">✓ Sent to the customer.</div>
        : !live ? null
        : p.sendable ? (
          <button className="mb-btn p ai-qsend" disabled={busy}
            onClick={() => { if (window.confirm(`Send quote ${p.number} to ${p.customer ?? "the customer"} at ${fmtR(p.total_minor)}?`)) onSend(p); }}>
            Send quote · {fmtR(p.total_minor)}
          </button>
        ) : <div className="ai-small">To send it: {p.why_not}.</div>}
    </div>
  );
}
/** Bold (**x**) and bullet lines, the only Markdown the models really use. Text stays text. */
function Rich({ text }: { text: string }) {
  return (
    <>
      {text.split("\n").map((line, i) => {
        const bullet = /^\s*([-*•]|\d+[.)])\s+/.exec(line);
        const body = bullet ? line.slice(bullet[0].length) : line.replace(/^#+\s+/, "");
        const parts = body.split(/(\*\*[^*]+\*\*)/g).map((p, j) =>
          /^\*\*[^*]+\*\*$/.test(p) ? <b key={j}>{p.slice(2, -2)}</b> : <span key={j}>{p}</span>);
        return <div key={i} className={bullet ? "ai-li" : undefined}>{bullet ? <span className="ai-bul">•</span> : null}{parts}{!line && "\u00a0"}</div>;
      })}
    </>
  );
}

/** Errors the phone itself causes, in words a rep can act on. */
function friendly(e: unknown): string {
  const m = String((e as Error)?.message ?? e ?? "");
  if (!navigator.onLine || /Failed to fetch|NetworkError|Load failed/i.test(m)) return "No connection. Check your signal and tap Retry.";
  if (/FunctionsFetchError|timed? ?out/i.test(m)) return "That took too long. Tap Retry.";
  return m || "The assistant did not answer. Tap Retry.";
}

/** One list line, calm by default: the best match only. Other options stay behind a tap,
 *  and only on lines the assistant is not sure about (Ian, 16 Dec: three options per line
 *  was too busy for people who are not technical). */
function MatchCard({ m, onOpenPart, onUse, busy }: { m: MatchLine; onOpenPart: (id: number) => void; onUse: (text: string) => void; busy: boolean }) {
  const [more, setMore] = useState(false);
  const best = m.candidates[0];
  const conf = best?.confidence ?? "none";
  const sure = conf === "high";
  const others = sure ? [] : m.candidates.slice(1, 3);
  const qty = m.qty ? ` × ${m.qty}` : "";
  const asked = [m.number, m.description].filter(Boolean).join(" ");
  return (
    <div className={"ai-match " + conf}>
      <div className="ai-match-row">
        <span className="ai-match-ref">{m.ref}</span>
        {best ? (
          <button className="ai-match-part" onClick={() => onOpenPart(best.part_id)} title="Open the part (Back returns here)">
            <span className="ai-match-name">{best.name}</span>
            <span className="ai-match-sub">
              <span className="mb-mono">{best.sku}</span>{qty}
              {best.in_stock === false ? <span className="ai-nostock"> · not in stock</span> : null}
            </span>
          </button>
        ) : (
          <div className="ai-match-part">
            <span className="ai-match-name">{asked || "This line"}{qty}</span>
            <span className="ai-match-sub">Not found. Tell me the part number or what it is.</span>
          </div>
        )}
        <span className={"ai-conf " + conf}>{sure ? "✓" : best ? "Check" : "?"}</span>
      </div>
      {!sure && best && (
        <div className="ai-match-check">
          {asked && <span className="ai-match-asked">Your list says: {asked}</span>}
          <span className="ai-match-btns">
            <button className="ai-use" disabled={busy} onClick={() => onUse(`For line ${m.ref}, use ${best.sku}${qty}.`)}>Use this</button>
            {others.length > 0 && (
              <button className="mb-chip" onClick={() => setMore((v) => !v)}>{more ? "Hide options" : `Other options (${others.length})`}</button>
            )}
          </span>
        </div>
      )}
      {more && others.map((cd) => (
        <div key={cd.part_id} className="ai-cand">
          <button className="ai-cand-open" onClick={() => onOpenPart(cd.part_id)} title="Open the part (Back returns here)">
            <span className="ai-match-name">{cd.name}</span>
            <span className="ai-match-sub"><span className="mb-mono">{cd.sku}</span>{cd.in_stock === false ? " · not in stock" : ""}</span>
          </button>
          <button className="ai-use" disabled={busy} onClick={() => onUse(`For line ${m.ref}, use ${cd.sku}${qty}.`)}>Use</button>
        </div>
      ))}
    </div>
  );
}

/** All lines of a parts list: the ones that need a look first, the sure ones folded away when there are many. */
function MatchList({ lines, onOpenPart, onUse, busy }: { lines: MatchLine[]; onOpenPart: (id: number) => void; onUse: (text: string) => void; busy: boolean }) {
  const sure = lines.filter((x) => x.candidates[0]?.confidence === "high");
  const check = lines.filter((x) => x.candidates[0] && x.candidates[0].confidence !== "high");
  const missing = lines.filter((x) => !x.candidates.length);
  const fold = sure.length > 5;
  const [showSure, setShowSure] = useState(!fold);
  const parts = [`Found ${sure.length} of ${lines.length} parts`];
  if (check.length) parts.push(check.length === 1 ? "1 needs a quick look" : `${check.length} need a quick look`);
  if (missing.length) parts.push(`${missing.length} not found`);
  const card = (x: MatchLine) => <MatchCard key={x.ref} m={x} onOpenPart={onOpenPart} onUse={onUse} busy={busy} />;
  return (
    <div className="ai-matches">
      <div className="ai-matches-sum">{parts.join(". ")}.</div>
      {check.map(card)}
      {missing.map(card)}
      {fold && (
        <button className="mb-chip ai-fold" onClick={() => setShowSure((v) => !v)}>
          {showSure ? "Hide matched parts" : `✓ Show the ${sure.length} matched parts`}
        </button>
      )}
      {showSure && sure.map(card)}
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

export function AssistantPanel({ open, onClose, onOpenPart, onOpenOrder, dropped, onDroppedUsed }: {
  open: boolean;
  onClose: () => void;
  /** opens the part sheet ON TOP of the chat: Back comes straight back here */
  onOpenPart: (partId: number) => void;
  /** goes to that order in Orders; Back (or "Back to Assistant") comes back here */
  onOpenOrder: (number: string) => void;
  /** photos dropped on a page or the Assistant bar, waiting to be attached */
  dropped?: File[] | null;
  onDroppedUsed?: () => void;
}) {
  useBackClose(open, onClose);
  const { session } = useAuth();
  const STORE = storeKey(session?.user?.id);
  const saved = useRef<{ thread: string | null; msgs: Msg[] } | null>(null);
  if (saved.current === null) {
    try { saved.current = JSON.parse(localStorage.getItem(STORE) ?? "null") ?? { thread: null, msgs: [] }; }
    catch { saved.current = { thread: null, msgs: [] }; }
  }
  const [msgs, setMsgs] = useState<Msg[]>(saved.current!.msgs);
  const [text, setText] = useState("");
  const [photos, setPhotos] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const thread = useRef<string | null>(saved.current!.thread);
  const [elapsed, setElapsed] = useState(0);
  const fileRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" }); }, [msgs, busy]);
  useEffect(() => {
    // keep the last 40 messages, without photos (a photo is ~200 KB) or retry payloads
    try {
      localStorage.setItem(STORE, JSON.stringify({ thread: thread.current,
        msgs: msgs.slice(-40).map((m) => ({ ...m, photos: m.photos?.length ? [] : undefined, retry: undefined })) }));
    } catch { /* storage full or blocked: the chat still works, it just won't survive a reload */ }
  }, [msgs]);
  useEffect(() => {
    if (!busy) { setElapsed(0); return; }
    const t0 = Date.now();
    const id = window.setInterval(() => setElapsed(Math.round((Date.now() - t0) / 1000)), 1000);
    return () => window.clearInterval(id);
  }, [busy]);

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

  async function send(again?: { text: string; photos: string[] }, asNew = false) {
    const t = again ? again.text : text.trim();
    const sent = again ? again.photos : photos;
    if (busy || (!t && sent.length === 0)) return;
    if (again && asNew) setMsgs((m) => [...m, { who: "me", text: t }]);
    else if (again) setMsgs((m) => m.filter((x) => x.retry !== again));
    else {
      setMsgs((m) => [...m, { who: "me", text: t, photos: sent }]);
      setText(""); setPhotos([]);
    }
    setBusy(true); sending.current = true;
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
      setBusy(false); sending.current = false;
    }
  }

  function newChat() {
    thread.current = null; setMsgs([]); setText(""); setPhotos([]);
    try { localStorage.removeItem(STORE); } catch { /* ignore */ }
  }
  const sending = useRef(false);
  /** Send quote at the proposed prices: the same price_quote the Orders screen calls. */
  async function sendQuote(p: Proposal) {
    if (busy || sending.current) return;
    setBusy(true); sending.current = true;
    try {
      const lines = p.lines.map((l) => ({ line_id: l.line_id, unit_price_minor: l.unit_minor }));
      const { error } = await supabase.rpc("price_quote", { order_id: p.order_id, lines, p_allow_below_floor: false });
      if (error) throw new Error(error.message);
      setMsgs((m) => m.map((x) => x.actions ? { ...x, actions: x.actions.map((a) => a.proposal?.order_id === p.order_id ? { ...a, proposal: { ...a.proposal, sent: true } } : a) } : x)
        .concat({ who: "ai", text: `Quote ${p.number} sent to ${p.customer ?? "the customer"} at ${fmtR(p.total_minor)}. They can accept it in the app; it is in Orders under Quote sent.` }));
    } catch (e) {
      setMsgs((m) => [...m, { who: "err", text: `${p.number} was not sent: ${(e as Error).message}. Open it in Orders to adjust the prices.` }]);
    } finally {
      setBusy(false); sending.current = false;
    }
  }

  /** a tap on Use / Cancel quote: sends a short instruction as if typed */
  function quick(t: string) { if (!busy && !sending.current) void send({ text: t, photos: [] }, true); }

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

      <div className="ai-body" aria-live="polite">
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
            <p className="ai-small">It drafts quotes at the customer's price book rate, else list price, and can add a new customer to Zoho when you say yes. Nothing goes to a customer until you tap Send quote. It never sees cost or PO prices.</p>
          </div>
        )}
        {msgs.map((m, i) => (
          <div key={i} className={"ai-msg " + m.who}>
            {m.photos?.length ? <div className="ai-photos">{m.photos.map((p, j) => <img key={j} src={p} alt="" />)}</div> : null}
            {m.text && <div className="ai-text">{m.who === "ai" ? <Rich text={m.text} /> : m.text}</div>}
            {m.retry && <button className="mb-chip ai-retry" onClick={() => void send(m.retry)} disabled={busy}>↻ Retry</button>}
            {m.matches?.length ? <MatchList lines={m.matches} onOpenPart={onOpenPart} onUse={quick} busy={busy} /> : null}
            {m.actions?.filter((a) => WRITES.has(a.tool)).map((a, j) => (
              <div key={j} className={"ai-action" + (a.ok ? "" : " bad")}>
                {a.ok ? "✓ " : "✕ "}{a.summary}
                {a.ok && a.proposal && (() => {
                  // one card per quote per message: the last proposal for that quote
                  const later = (m.actions ?? []).filter((b) => WRITES.has(b.tool)).slice(j + 1).some((b) => b.proposal?.order_id === a.proposal!.order_id);
                  return later ? null : <ProposalCard p={a.proposal} live={i === msgs.length - 1} busy={busy} onSend={(p) => { void sendQuote(p); }} />;
                })()}
                {a.ok && a.order_number && a.tool !== "cancel_quote" && (
                  <span className="ai-qacts">
                    <button className="mb-chip" onClick={() => onOpenOrder(a.order_number!)}>Open {a.order_number} in Orders</button>
                    {i === msgs.length - 1 && (
                      <button className="mb-chip ai-danger" disabled={busy}
                        onClick={() => { if (window.confirm(`Cancel quote ${a.order_number}?`)) quick(`Cancel quote ${a.order_number}. Reason: not needed.`); }}>Cancel quote</button>
                    )}
                  </span>
                )}
              </div>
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
        {busy && (
          <div className="ai-msg ai"><div className="ai-text ai-dots">
            Working… {elapsed > 2 ? `${elapsed}s` : ""}
            {elapsed > 12 && <div className="ai-small">A photographed list takes 20–60 seconds: every line is read and matched.</div>}
          </div></div>
        )}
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
