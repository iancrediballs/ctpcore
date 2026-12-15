// node --experimental-strip-types server/tests_assistant_local.mjs
// Tests the assistant's pure helpers: the price lock, search escaping and input checks.
import assert from "node:assert/strict";
import { stripSecrets, searchTerm, rands, intIn, quoteItems, photoOk, parseArgs, listLines, numberPattern, baseNumber, looseJson, retryable, confidence } from "./edge/assistant/lib.ts";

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
t("list lines are cleaned and need a number or a description", () => {
  assert.deepEqual(listLines([{ number: " 3502015  D816 ", qty: "2" }, { description: "brake drum" }, { qty: 3 }, "5401010-A01"]), [
    { ref: "1", number: "3502015 D816", description: "", qty: 2 },
    { ref: "2", number: "", description: "brake drum", qty: null },
    { ref: "4", number: "5401010-A01", description: "", qty: null },
  ]);
  assert.equal(listLines([]), null);
  assert.equal(listLines("x"), null);
  assert.equal(listLines(Array(80).fill({ number: "1" })).length, 60);
});
t("number patterns ignore punctuation and cannot break the filter", () => {
  assert.equal(numberPattern("3502015 D816"), "*3502015*D816*");
  assert.equal(numberPattern("3502015-d816"), "*3502015*D816*");
  assert.equal(numberPattern("a),sku.eq.(b"), "*A*SKU*EQ*B*");
  assert.equal(numberPattern("--"), "");
});
t("base numbers", () => {
  assert.equal(baseNumber("3502015-D816"), "3502015");
  assert.equal(baseNumber("FAW 3502015D816"), "3502015");
  assert.equal(baseNumber("A01"), null);
});
t("looseJson reads fenced or wrapped JSON", () => {
  assert.deepEqual(looseJson('Here:\n```json\n{"kind":"list","lines":[]}\n```'), { kind: "list", lines: [] });
  assert.equal(looseJson("no json"), null);
  assert.equal(looseJson("{broken"), null);
});
t("retryable statuses and confidence bands", () => {
  assert.ok(retryable(429) && retryable(503) && retryable(0));
  assert.ok(!retryable(400) && !retryable(401));
  assert.equal(confidence(100), "high"); assert.equal(confidence(70), "medium"); assert.equal(confidence(40), "low");
});
console.log(`${n} passed`);
