// node --experimental-strip-types server/tests_assistant_local.mjs
// Tests the assistant's pure helpers: the price lock, search escaping and input checks.
import assert from "node:assert/strict";
import { stripSecrets, searchTerm, rands, intIn, quoteItems, photoOk, parseArgs } from "./edge/assistant/lib.ts";

let n = 0;
const t = (name, f) => { f(); n++; console.log("ok", name); };

t("cost and PO prices are stripped at any depth", () => {
  const out = stripSecrets({ sku: "A1", list_price_minor: 1000, unit_cost_minor: 500, landed_cost: 7,
    lines: [{ po_price_minor: 3, qty: 2, margin_bps: 9, floor_minor: 1, nested: { purchase_price: 4, name: "x" } }],
    rebate_rate: 2, supplier_price: 8 });
  assert.deepEqual(out, { sku: "A1", list_price_minor: 1000, lines: [{ qty: 2, nested: { name: "x" } }] });
  assert.doesNotMatch(JSON.stringify(out), /cost|po_price|margin|floor|purchase|rebate|supplier/i);
});
t("search terms cannot break the PostgREST filter", () => {
  assert.equal(searchTerm("1001-0123),sku.eq.(x"), "1001-0123 sku.eq. x");
  assert.equal(searchTerm("  door  hinge "), "door hinge");
  assert.equal(searchTerm("a%*b"), "a b");
  assert.equal(searchTerm("x".repeat(100)).length, 60);
});
t("rands formats minor units", () => {
  assert.equal(rands(123456), "R 1 234.56");
  assert.equal(rands(5), "R 0.05");
  assert.equal(rands("x"), null);
});
t("intIn bounds", () => {
  assert.equal(intIn("3", 1, 5), 3); assert.equal(intIn(0, 1, 5), null); assert.equal(intIn(2.5, 1, 5), null);
});
t("quoteItems validates", () => {
  assert.deepEqual(quoteItems([{ part_id: 4, qty: 2 }, { part_id: "5" }]), [{ part_id: 4, qty: 2 }, { part_id: 5, qty: 1 }]);
  assert.equal(quoteItems([]), null);
  assert.equal(quoteItems([{ part_id: 4, qty: 0 }]), null);
  assert.equal(quoteItems([{ part_id: -1, qty: 1 }]), null);
  assert.equal(quoteItems(Array(51).fill({ part_id: 1, qty: 1 })), null);
});
t("photos must be small image data URLs", () => {
  assert.ok(photoOk("data:image/jpeg;base64,AAAA"));
  assert.equal(photoOk("data:text/html;base64,AAAA"), null);
  assert.equal(photoOk("https://evil.example/x.jpg"), null);
  assert.equal(photoOk("data:image/png;base64," + "A".repeat(3_000_000)), null);
});
t("parseArgs survives broken JSON", () => {
  assert.deepEqual(parseArgs('{"a":1}'), { a: 1 }); assert.deepEqual(parseArgs("{bad"), {}); assert.deepEqual(parseArgs("[1]"), {});
});
console.log(`${n} passed`);
