// CTP Assistant — the staff chat sheet (phase 1, 14 Dec 2026).
//
// Text and up to 3 photos per message go to the `assistant` edge function, which answers
// with Gemma 4 through Vercel AI Gateway and may look up parts, customers and orders, draft
// a quote at R0 or edit an open quote. Pricing and Send quote stay in Orders.
//
// Photos are shrunk on the phone (longest side 1280 px, JPEG) before upload, so a 12 MP
// camera shot costs ~200 KB, not 5 MB. The conversation lives on the server (assistant_*
// tables); this sheet keeps only the current thread id.
import { useEffect, useRef, useState } from "react";
import { supabase } from "../sync/supabase";
import { useBackClose } from "./backStack";

type PartChip = { id: number; sku: string; name: string };
type Action = { tool: string; ok: boolean; summary: string; order_number?: string };
type Msg = { who: "me" | "ai" | "err"; text: string; photos?: string[]; parts?: PartChip[]; actions?: Action[] };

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

export function AssistantPanel({ open, onClose, onOpenPart }: {
  open: boolean;
  onClose: () => void;
  onOpenPart: (partId: number) => void;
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

  async function addPhotos(files: FileList | null) {
    if (!files) return;
    const room = MAX_PHOTOS - photos.length;
    const picked = Array.from(files).slice(0, Math.max(0, room));
    try {
      const shrunk = await Promise.all(picked.map(shrink));
      setPhotos((p) => [...p, ...shrunk].slice(0, MAX_PHOTOS));
    } catch (e) {
      setMsgs((m) => [...m, { who: "err", text: (e as Error).message }]);
    }
  }

  async function send() {
    const t = text.trim();
    if (busy || (!t && photos.length === 0)) return;
    const sent = photos;
    setMsgs((m) => [...m, { who: "me", text: t, photos: sent }]);
    setText(""); setPhotos([]); setBusy(true);
    try {
      const { data, error } = await supabase.functions.invoke("assistant", {
        body: { thread_id: thread.current, text: t, photos: sent },
      });
      if (error) {
        // functions-js wraps non-2xx answers; the function's own message is in the body
        let msg = error.message;
        try { const b = await (error as { context?: Response }).context?.json(); if (b?.error) msg = b.error; } catch { /* keep msg */ }
        throw new Error(msg);
      }
      if (data?.thread_id) thread.current = data.thread_id;
      if (data?.error) throw new Error(data.error);
      setMsgs((m) => [...m, { who: "ai", text: String(data?.reply ?? ""), parts: data?.parts ?? [], actions: data?.actions ?? [] }]);
    } catch (e) {
      setMsgs((m) => [...m, { who: "err", text: (e as Error).message || "The assistant did not answer. Try again." }]);
    } finally {
      setBusy(false);
    }
  }

  function newChat() { thread.current = null; setMsgs([]); setText(""); setPhotos([]); }

  return (
    <div className={"mb-sheet ai-sheet" + (open ? " open" : "")} aria-hidden={!open}>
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
              <li>“Add 4 more 1001-0123 to RQ-261211-512”</li>
            </ul>
            <p className="ai-small">It drafts quotes without prices. You price them and tap Send quote in Orders. It never sees cost or PO prices.</p>
          </div>
        )}
        {msgs.map((m, i) => (
          <div key={i} className={"ai-msg " + m.who}>
            {m.photos?.length ? <div className="ai-photos">{m.photos.map((p, j) => <img key={j} src={p} alt="" />)}</div> : null}
            {m.text && <div className="ai-text">{m.text}</div>}
            {m.actions?.filter((a) => WRITES.has(a.tool)).map((a, j) => (
              <div key={j} className={"ai-action" + (a.ok ? "" : " bad")}>{a.ok ? "✓ " : "✕ "}{a.summary}</div>
            ))}
            {m.parts?.length ? (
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
          <textarea className="ai-input" rows={1} value={text} placeholder="Ask the assistant…"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }} />
          <button className="ai-send" onClick={() => void send()} disabled={busy || (!text.trim() && photos.length === 0)}>Send</button>
        </div>
      </div>
    </div>
  );
}
