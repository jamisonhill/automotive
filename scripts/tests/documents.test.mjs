/* Unit tests for vehicle documents (src/lib/documents.ts) and timeline queries. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { cleanDocumentTitle, documentUpdateSchema, downloadName, sniffDocumentType } from "../../src/lib/document-rules.ts";
import { timelineQuery } from "../../src/lib/timeline-query.ts";

const bytes = (...parts) => Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part, "latin1") : Buffer.from(part))));

test("a file's type comes from its first bytes", () => {
  assert.equal(sniffDocumentType(bytes("%PDF-1.7\n..."))?.mimeType, "application/pdf");
  assert.equal(sniffDocumentType(bytes([0xff, 0xd8, 0xff, 0xe0], "JFIF"))?.extension, "jpg");
  assert.equal(sniffDocumentType(bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))?.extension, "png");
  assert.equal(sniffDocumentType(bytes([0, 0, 0, 0x18], "ftypheic", [0, 0, 0, 0]))?.mimeType, "image/heic");
});

test("anything else is refused, whatever it calls itself", () => {
  for (const data of ["<html><script>alert(1)</script>", "<svg xmlns='http://www.w3.org/2000/svg'>", "MZ\u0090\u0000", "PK\u0003\u0004", "", " %PDF-"]) {
    assert.equal(sniffDocumentType(bytes(data)), null, JSON.stringify(data));
  }
  // An MP4 is an ISO media file too, but not one of the image brands.
  assert.equal(sniffDocumentType(bytes([0, 0, 0, 0x18], "ftypisom")), null);
});

test("titles are one tidy line", () => {
  assert.equal(cleanDocumentTitle("  Warranty\n\tcard \u0000 "), "Warranty card");
  assert.equal(cleanDocumentTitle("x".repeat(200)).length, 80);
  assert.equal(documentUpdateSchema.safeParse({ title: "   " }).success, false);
  assert.equal(documentUpdateSchema.safeParse({ kind: "secret" }).success, false);
  assert.equal(documentUpdateSchema.safeParse({ title: "Manual", extra: 1 }).success, false, "unknown fields are refused");
  assert.deepEqual(documentUpdateSchema.parse({ title: " Manual ", kind: "manual" }), { title: "Manual", kind: "manual" });
});

test("download names can't carry quotes, paths or header tricks", () => {
  assert.equal(downloadName('My "car"/../..\r\nX: y', "abc.pdf"), "My car....X y.pdf");
  assert.equal(downloadName("💥", "abc.jpg"), "document.jpg");
});

test("timeline queries fall back to defaults on junk", () => {
  const query = (text) => timelineQuery(new URL(`http://x/t?${text}`), 60);
  assert.deepEqual(query(""), { limit: 60, options: { before: undefined, kinds: undefined, serviceType: undefined } });
  assert.equal(query("limit=5000").limit, 200);
  assert.equal(query("limit=-3").limit, 60);
  assert.equal(query("before=nonsense").options.before, undefined);
  assert.equal(query("before=2026-01-02T00:00:00.000Z").options.before?.toISOString(), "2026-01-02T00:00:00.000Z");
  assert.deepEqual(query("kinds=fuel,bogus,issue").options.kinds, ["fuel", "issue"]);
  assert.equal(query("serviceType=oil_change").options.serviceType, "oil_change");
});
