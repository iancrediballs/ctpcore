// CTP Core — the one data API every screen talks to.
//
// Views must import from here, never from "@tauri-apps/api/core" directly.
// Each function mirrors a Rust command 1:1 (same name, same args, same shape)
// and stays generic in its return type, so a call site swaps like-for-like:
//
//   before:  await invoke<Hit[]>("search_parts", { query: term })
//   after:   await api.searchParts<Hit[]>(term)
//
// On desktop this is a passthrough to invoke() — identical behaviour.
// On the mobile PWA it routes to PowerSync/Supabase instead.
import type { Backend } from "./backend";
import { tauriBackend } from "./backend.tauri";
import { webBackend, isPortedToWeb } from "./backend.web";

/** True inside the Tauri desktop shell, false in a browser / installed PWA. */
export const isTauri =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

const backend: Backend = isTauri ? tauriBackend : webBackend;

const call = <T>(cmd: string, args?: Record<string, unknown>): Promise<T> =>
  backend.call<T>(cmd, args);

/** Is this command usable on the current surface? Use to hide desktop-only UI. */
export const supports = (cmd: string): boolean => isTauri || isPortedToWeb(cmd);

// ─── search & part identity ──────────────────────────────────────────────
export const searchParts = <T>(query: string) => call<T>("search_parts", { query });
export const partDetail = <T>(partId: number) => call<T>("part_detail", { partId });
export const listParts = <T>() => call<T>("list_parts");
export const listCategories = <T>() => call<T>("list_categories");
/** Web-only: category cards with SEC diagram + part count for the mobile home page. */
export const listSections = <T>() => call<T>("list_sections");
export const createPart = (name: string, categoryId: number) =>
  call<number>("create_part", { name, categoryId });
export const updatePart = (partId: number, patch: Record<string, unknown>) =>
  call<void>("update_part", { partId, patch });
export const listDeletedParts = <T>() => call<T>("list_deleted_parts");
export const checkDeletePart = <T>(partId: number) => call<T>("check_delete_part", { partId });
export const deletePart = <T>(partId: number) => call<T>("delete_part", { partId });
export const restorePart = (partId: number) => call<void>("restore_part", { partId });

// ─── media ───────────────────────────────────────────────────────────────
export const savePartImage = (
  partId: number, filename: string, bytes: number[], kind: string
) => call<void>("save_part_image", { partId, filename, bytes, kind });
export const removePartImage = (imageId: number) => call<void>("remove_part_image", { imageId });
export const setPrimaryImage = (imageId: number) => call<void>("set_primary_image", { imageId });

// ─── diagrams & hotspots (desktop-only for now) ──────────────────────────
export const listDiagrams = <T>() => call<T>("list_diagrams");
export const getDiagram = <T>(diagramId: number) => call<T>("get_diagram", { diagramId });
export const saveDiagram = (
  filename: string, bytes: number[], title: string, imgW: number, imgH: number
) => call<number>("save_diagram", { filename, bytes, title, imgW, imgH });
export const deleteDiagram = (diagramId: number) => call<void>("delete_diagram", { diagramId });
export const addHotspot = (
  diagramId: number, x: number, y: number, partId: number | null, itemNo: string | null
) => call<number>("add_hotspot", { diagramId, x, y, partId, itemNo });
export const updateHotspot = (
  id: number, x: number, y: number, partId: number | null, itemNo: string | null
) => call<void>("update_hotspot", { id, x, y, partId, itemNo });
export const deleteHotspot = (id: number) => call<void>("delete_hotspot", { id });

// ─── inventory ledger ────────────────────────────────────────────────────
export const listLocations = <T>() => call<T>("list_locations");
export const postMovement = <T>(
  partId: number, locationId: number, delta: number,
  reason: string, clientUuid: string, actorId: number | null
) => call<T>("post_movement", { partId, locationId, delta, reason, clientUuid, actorId });

/**
 * Move stock from one location to another.
 *
 * Both legs are posted under separate idempotency keys, so a retry on a bad
 * connection cannot move the stock twice — nor lose it.
 */
export const transferStock = <T>(
  partId: number, fromLocationId: number, toLocationId: number,
  qty: number, outUuid: string, inUuid: string, actorId: number | null
) => call<T>("transfer_stock", {
  partId, fromLocationId, toLocationId, qty, outUuid, inUuid, actorId,
});

/** Web-only: row counts per table in THIS device's local database. */
export const deviceAudit = <T>() => call<T>("device_audit");

// ─── staff photo admin (web-only) ────────────────────────────────────────
/** Retire a photo everywhere: soft-deletes the row, then removes the file. */
export const adminDeletePhoto = <T>(imageId: number) =>
  call<T>("admin_delete_photo", { imageId });
/** Make this photo the part's face. */
export const adminSetPrimaryPhoto = <T>(imageId: number) =>
  call<T>("admin_set_primary_photo", { imageId });
/** Upload an (already resized) image and register it against the part. */
export const adminAddPhoto = <T>(partId: number, blob: Blob, filename: string) =>
  call<T>("admin_add_photo", { partId, blob, filename });

// ─── customer requests (web-only) ────────────────────────────────────────
/** A signed-in customer asks for parts. Creates a quote-status order server-side. */
export const requestParts = <T>(items: { part_id: number; qty: number }[], note: string | null) =>
  call<T>("request_parts", { items, note });
/** The counter raises the same request FOR a customer. Staff only — the
 *  database refuses it otherwise, and the order records who keyed it. */
export const requestPartsFor = <T>(
  customerId: number,
  items: { part_id: number; qty: number }[],
  note: string | null,
) => call<T>("request_parts", { items, note, customerId });
/** Customers the counter can raise an order against. Staff only. */
export const staffCustomers = <T>() => call<T>("staff_customers");
/** A client's own requests/quotes, newest first, with their lines. */
export const myRequests = <T>() => call<T>("my_requests");
// ─── staff order desk (web-only) ─────────────────────────────────────────
/** Every order, grouped by what it is waiting on. */
export const staffOrders = <T>() => call<T>("staff_orders");
/** Set line prices on a quote. Staff only; rules enforced in the database. */
export const priceQuote = <T>(
  orderId: number,
  lines: { line_id: number; unit_price_minor: number }[],
  /** Pass true ONLY after a person has seen the floor and chosen to go under
   *  it. The database records the override on the order's notes. */
  allowBelowFloor = false,
) => call<T>("price_quote", { orderId, lines, allowBelowFloor });
/** What WOULD happen to these prices. Read-only — writes nothing. Lets the
 *  screen warn before saving rather than after, which is when it is worth
 *  something. */
export const quotePriceCheck = <T>(
  orderId: number,
  lines: { line_id: number; unit_price_minor: number }[],
) => call<T>("quote_price_check", { orderId, lines });
/** Fill every line from the current list price. */
/** 0099: staff split a short line (in stock + on order), or undo it. */
export type SplitResult = { number: string; sku: string; in_stock_qty: number; on_order_qty: number; po_number: string | null; po_eta: string | null };
export const splitQuoteLine = (lineId: number) => call<SplitResult>("split_quote_line", { lineId });
export const unsplitQuoteLine = (lineId: number) => call<{ number: string; sku: string }>("unsplit_quote_line", { lineId });
export const fillQuoteFromList = <T>(orderId: number) =>
  call<T>("fill_quote_from_list", { orderId });

/** Take the stock out for an accepted order (writes 'sale' movements to the
 *  ledger, idempotent on the line) and mark it fulfilled. Staff only; the
 *  stock check and every other rule live in the database (0042). */
export const fulfilOrder = <T>(orderId: number) => call<T>("fulfil_order", { orderId });
/** Issue the tax invoice for a fulfilled order: allocates the next invoice
 *  number at that moment and never again for this order (0042). */
export const invoiceOrder = <T>(orderId: number) => call<T>("invoice_order", { orderId });
/** Staff: cancel a quote or an accepted order; releases its stock hold (0046). */
export const cancelOrder = <T>(orderId: number, reason: string) => call<T>("cancel_order", { orderId, reason });

/** Accept or decline one of your own quotes. */
export const respondToQuote = <T>(orderId: number, accept: boolean) =>
  call<T>("respond_to_quote", { orderId, accept });
/** A customer takes one item off their own quote before accepting it (0051).
 *  Soft-deletes the line, so the quote as sent stays on record and the Zoho
 *  sales order — built from the live lines at the moment of acceptance — is
 *  what was ACCEPTED. The server refuses the last remaining line. */
export type DropLineResult = {
  order_id: number; number: string; line_id: number;
  removed_sku: string; removed_name: string;
  remaining_lines: number; total_minor: number;
};
export const quoteDropLine = (lineId: number) =>
  call<DropLineResult>("quote_drop_line", { lineId });
/** 0101: staff (sales/manager/admin) edit the items on a quote that is not accepted yet.
 *  An added item comes in unpriced, so the quote goes back to Needs pricing. */
export type StaffLineEdit = { order_id: number; number?: string; line_id: number; qty?: number; sku?: string; name?: string; remaining_lines?: number };
export const staffQuoteAddLine = (orderId: number, partId: number, qty: number) =>
  call<StaffLineEdit>("staff_quote_add_line", { orderId, partId, qty });
export const staffQuoteSetQty = (lineId: number, qty: number) =>
  call<StaffLineEdit>("staff_quote_set_qty", { lineId, qty });
export const staffQuoteRemoveLine = (lineId: number) =>
  call<StaffLineEdit>("staff_quote_remove_line", { lineId });
/** Why a quote cannot be accepted yet (0047): blockers by name, or ok. */
export type AcceptBlocker = { kind: string; message: string; staff_message?: string; sku?: string; name?: string };
/** 0063: Zoho's own figures for a quote that is a Zoho estimate (Zoho leads). */
export type EstimateInfo = { number: string | null; status: string | null; total_minor: number | null; expiry: string | null;
  lines: { part_id: number; discount_pct: number | null; net_minor: number }[] };
/** Latest list price per part (local, read-only) — keyed by part id, in cents. */
export const listPrices = (partIds: number[]) => call<Record<string, number>>("list_prices", { partIds });
export const quoteAcceptCheck = (orderId: number) =>
  call<{ ok: boolean; blockers: AcceptBlocker[]; estimate?: EstimateInfo | null }>("quote_accept_check", { orderId });
/** Accept a quote: raises the sales order in Zoho Books AND reserves the stock,
 *  both or neither (the accept-quote edge function, 0047). */
export type AcceptResult = { ok: true; already: boolean; number: string; zoho_salesorder_number: string; reserved_lines: number;
  po_number?: string; credit_warning?: string | null; attach_warning?: string | null;
  // 0099: the on-order lines, accepted as their own back order with their own Zoho sales order
  back_order?: { order_id: number; number: string; zoho_salesorder_number: string | null; ok: boolean; message?: string } | null };
/** 0070: the customer's PO goes with the acceptance (number required; file per setting). */
export type AcceptPo = { po_number: string; po_file?: string | null; po_file_name?: string | null };
export const acceptQuote = (orderId: number, po: AcceptPo) => call<AcceptResult>("accept_quote", { orderId, po });
/** 0058: an admin accepts for the customer (confirmed by phone/email). Same
 *  Zoho sales order + stock hold; the admin and the note go on the order. */
export const acceptQuoteOnBehalf = (orderId: number, note: string, po: AcceptPo) =>
  call<AcceptResult & { zoho?: string }>("accept_quote", { orderId, onBehalfNote: note, po });

// ─── sales ───────────────────────────────────────────────────────────────
export const listCustomers = <T>() => call<T>("list_customers");
export const listOrders = <T>() => call<T>("list_orders");
export const getOrder = <T>(orderId: number) => call<T>("get_order", { orderId });
export const createOrder = <T>(customerId: number, locationId: number) =>
  call<T>("create_order", { customerId, locationId });
export const addLine = <T>(orderId: number, partId: number, qty: number) =>
  call<T>("add_line", { orderId, partId, qty });
export const updateLineQty = <T>(lineId: number, qty: number) =>
  call<T>("update_line_qty", { lineId, qty });
export const removeLine = <T>(lineId: number) => call<T>("remove_line", { lineId });
export const setStatus = <T>(orderId: number, status: string) =>
  call<T>("set_status", { orderId, status });
export const fulfillOrder = <T>(orderId: number) => call<T>("fulfill_order", { orderId });
export const setTaxRate = <T>(orderId: number, bps: number) =>
  call<T>("set_tax_rate", { orderId, bps });

// ─── company & accounting ────────────────────────────────────────────────
export const getCompany = <T>() => call<T>("get_company");
/** Web-only: each part's primary photo path, for the printed quote. */
export const partPrimaryImages = <T>(partIds: number[]) => call<T>("part_primary_images", { partIds });
export const setCompany = (company: unknown) => call<void>("set_company", { company });

/** This install's order-numbering namespace. Desktop-only and deliberately NOT
 *  part of the company row: company syncs, and a device code that synced would
 *  put every machine back in the same namespace — which is the collision it
 *  exists to prevent. See migration 0020. */
export const getDeviceCode = () => call<string>("get_device_code");
export const setDeviceCode = (code: string) => call<string>("set_device_code", { code });
export const listExportQueue = <T>(target: string) => call<T>("list_export_queue", { target });
export const exportAccounting = <T>(target: string, orderIds: number[]) =>
  call<T>("export_accounting", { target, orderIds });

// ─── Jefrey ──────────────────────────────────────────────────────────────
export const jefreyCatalogue = <T>() => call<T>("jefrey_catalogue");
export const jefreyAliases = <T>() => call<T>("jefrey_aliases");
export const jefreyLearn = (phrase: string, partId: number, polarity: number) =>
  call<void>("jefrey_learn", { phrase, partId, polarity });
export const jefreyForget = (phrase: string, partId: number) =>
  call<void>("jefrey_forget", { phrase, partId });

// ─── shell ───────────────────────────────────────────────────────────────
/** Opens an external URL in the OS browser. Desktop-only; on web use a plain <a>. */
export const openUrl = (url: string) => call<void>("open_url", { url });

// ─── purchasing, goods receipt, landed cost, rebates ─────────────────────
// Desktop-only for now: the calculations live in Rust (purchasing.rs) where
// they are tested against worked examples. Guard any UI with
// supports("post_goods_receipt") rather than checking isTauri directly.
export const listSuppliers = <T>() => call<T>("list_suppliers");
export const upsertSupplier = (s: {
  code: string; name: string; currency?: string; incoterm?: string | null;
  contact?: string | null; phone?: string | null; email?: string | null;
  leadTimeDays?: number | null;
}) => call<number>("upsert_supplier", s as unknown as Record<string, unknown>);

export const createPurchaseOrder = <T>(supplierId: number, currency?: string, expectedAt?: string) =>
  call<T>("create_purchase_order", { supplierId, currency, expectedAt });
export const addPoLine = (orderId: number, partId: number, qty: number, unitCostMinor: number) =>
  call<number>("add_po_line", { orderId, partId, qty, unitCostMinor });
export const purchaseOrderDetail = <T>(orderId: number) =>
  call<T>("purchase_order_detail", { orderId });

export const createGoodsReceipt = <T>(a: {
  supplierId?: number | null; orderId?: number | null; kind?: string;
  locationId?: number | null; invoiceCurrency?: string; fxRatePpm?: number;
}) => call<T>("create_goods_receipt", a as unknown as Record<string, unknown>);
export const addReceiptLine = (
  receiptId: number, partId: number, qty: number,
  unitCostMinor?: number | null, orderLineId?: number | null,
) => call<number>("add_receipt_line", { receiptId, partId, qty, unitCostMinor, orderLineId });
export const addReceiptCost = (a: {
  receiptId: number; component: string; amountMinor: number;
  allocation?: string; directPartId?: number | null; isLanded?: boolean;
  currency?: string; fxRatePpm?: number; supplierRef?: string | null;
}) => call<number>("add_receipt_cost", a as unknown as Record<string, unknown>);

/** What the receipt WOULD cost. Read-only — nothing is committed. */
export const previewLandedCost = <T>(receiptId: number) =>
  call<T>("preview_landed_cost", { receiptId });
/** The single moment stock moves. Irreversible except by a reversing receipt. */
export const postGoodsReceipt = <T>(receiptId: number) =>
  call<T>("post_goods_receipt", { receiptId });
/** A posted receipt as the cloud expects it (desktop only, read-only). */
export const receiptExport = (receiptId: number) =>
  call<Record<string, unknown>>("receipt_export", { receiptId });
/** Recompute after a late clearing invoice. The normal path, not an exception. */
export const recostReceipt = (receiptId: number) =>
  call<number>("recost_receipt", { receiptId });

/** Both cost figures for a part, with the margin each implies. */
export const partCostNow = <T>(partId: number) => call<T>("part_cost_now", { partId });
export const listRebateAgreements = <T>() => call<T>("list_rebate_agreements");
export const rebateStanding = <T>(agreementId: number) =>
  call<T>("rebate_standing", { agreementId });
export const listSupplierClaims = <T>(openOnly?: boolean) =>
  call<T>("list_supplier_claims", { openOnly });
export const recordDiscrepancy = (a: {
  receiptId: number; partId: number; kind: string; qty: number;
  disposition?: string; claimValueMinor?: number | null; notes?: string | null;
}) => call<number>("record_discrepancy", a as unknown as Record<string, unknown>);

/** Purchase orders that still owe something. */
export const listOpenPurchaseOrders = <T>() => call<T>("list_open_purchase_orders");
/** Copy everything still owed on an order onto a draft receipt. Lines already
 *  counted by hand are left alone — a count is a fact, an order is a claim. */
export const pullPoLines = (receiptId: number, orderId: number) =>
  call<number>("pull_po_lines", { receiptId, orderId });
/** Give the stock that was already here a costed origin. ADOPTS the existing
 *  ledger rows; it does not post new ones, because posting would add the same
 *  stock a second time. */
export const createOpeningReceipt = <T>() => call<T>("create_opening_receipt");
export const listDiscrepancies = <T>(receiptId: number) =>
  call<T>("list_discrepancies", { receiptId });

// ─── hotspots (web) ──────────────────────────────────────────────────────
// The editor lives on the WEB because that is where the data lives. Coordinates
// are image-pixel in the diagram's own frame, identical to the desktop's
// DiagramsView — see backend.web.ts for the convention spelled out.
export type WebHotspot = {
  id: number; part_id: number | null; item_no: string | null;
  x: number; y: number; radius: number; client_uuid: string | null;
  /** Decided by the backend, never by a reader: ok = live part, none =
   *  unlinked, retired = the part is soft-deleted, missing = no such part.
   *  sku/name are set only for ok; was_sku names a retired part. */
  link: "ok" | "none" | "retired" | "missing";
  sku: string | null; name: string | null; was_sku: string | null;
  /** The live part's primary photo path, for the editor's identity card. */
  image?: string | null;
};
export type DiagramHotspots = {
  diagram_id: number | null; drawing_key?: string;
  img_w: number | null; img_h: number | null; hotspots: WebHotspot[];
};
export const listHotspots = (path: string) => call<DiagramHotspots>("list_hotspots", { path });
/** Per-part commerce data for the drawing's parts list. on_hand / list_minor
 *  are NULL on a device that does not sync stock or prices (customers). */
export type DiagramPart = {
  id: number; sku: string; name: string; catalogue_pn: string | null; image: string | null;
  on_hand: number | null; list_minor: number | null;
  // 0050: in stock yes/no for a customer device (its on_hand is null). null = not synced yet.
  in_stock?: boolean | null;
};
export const diagramParts = (partIds: number[]) => call<DiagramPart[]>("diagram_parts", { partIds });
/** Keyed on clientUuid when the marker has one; a marker that predates the
 *  key (every one placed before 0036) is addressed by its id instead. */
export const saveHotspot = (a: {
  clientUuid: string | null; id?: number; diagramId: number; x: number; y: number;
  partId: number | null; itemNo?: string | null;
}) => call<number>("save_hotspot", a as unknown as Record<string, unknown>);
// deleteHotspot: the existing binding above serves both surfaces - the web
// handler soft-deletes, the desktop command is unchanged.
/** Records img_w/img_h on the diagram row, only where they are NULL. */
export const setDiagramDims = (diagramId: number, w: number, h: number) =>
  call<unknown>("set_diagram_dims", { diagramId, w, h });
