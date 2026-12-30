/*
 * Unit tests for the phone API's service-entry shape
 * (src/lib/service-entry-json.ts), shared by GET .../service/:entryId and
 * GET .../service/last.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { ENTRY_PHOTOS, serviceEntryJson } from "../../src/lib/service-entry-json.ts";

/** A database row the way Prisma returns it, with extra columns the API must not leak. */
const row = (over = {}) => ({
  id: "entry1",
  vehicleId: "veh1",
  serviceType: "oil_change",
  category: "routine",
  customLabel: null,
  performedAt: new Date("2026-12-01T15:00:00Z"),
  odometer: 85_540,
  totalCost: 64.5,
  partsCost: 40,
  laborCost: 24.5,
  diy: true,
  shopName: null,
  notes: null,
  partBrand: "Mobil 1",
  partNumber: "M1-110A",
  oilViscosity: "0W-20",
  oilType: "synthetic",
  oilFilterPart: "PH7317",
  oilQuarts: 4.5,
  clientId: "phone-queue-id",
  receiptPath: "secret-file-name.pdf",
  photos: [
    { id: "p1", kind: "receipt" },
    { id: "p2", kind: "before" },
  ],
  ...over,
});

test("entry shape: exactly the documented keys, in a stable order", () => {
  assert.deepEqual(Object.keys(serviceEntryJson(row())), [
    "id",
    "serviceType",
    "label",
    "category",
    "customLabel",
    "performedAt",
    "odometer",
    "totalCost",
    "partsCost",
    "laborCost",
    "diy",
    "shopName",
    "notes",
    "partBrand",
    "partNumber",
    "oilViscosity",
    "oilType",
    "oilFilterPart",
    "oilQuarts",
    "engineHours",
    "photos",
  ]);
});

test("entry shape: detail values pass through, the date is an ISO string, the label comes from the catalog", () => {
  const entry = serviceEntryJson(row());
  assert.equal(entry.performedAt, "2026-12-01T15:00:00.000Z");
  assert.equal(entry.label, "Oil change");
  assert.equal(entry.oilQuarts, 4.5);
  assert.equal(entry.oilType, "synthetic");
  assert.deepEqual(entry.photos, [
    { id: "p1", kind: "receipt" },
    { id: "p2", kind: "before" },
  ]);
});

test("entry shape: unset details are null (never missing) and no photos is an empty list", () => {
  const entry = serviceEntryJson(
    row({ partBrand: null, partNumber: null, oilViscosity: null, oilType: null, oilFilterPart: null, oilQuarts: null, photos: [] }),
  );
  for (const field of ["partBrand", "partNumber", "oilViscosity", "oilType", "oilFilterPart", "oilQuarts"]) {
    assert.equal(entry[field], null, field);
  }
  assert.deepEqual(entry.photos, []);
});

test("entry shape: a custom entry is labeled with what the person typed", () => {
  assert.equal(serviceEntryJson(row({ serviceType: "custom", customLabel: "Ceramic coat" })).label, "Ceramic coat");
});

test("entry shape: the retry token, the receipt file name and extra photo columns are not leaked", () => {
  const entry = serviceEntryJson(row({ photos: [{ id: "p1", kind: "receipt", storageKey: "file.jpg", sha256: "abc" }] }));
  assert.equal("clientId" in entry, false);
  assert.equal("receiptPath" in entry, false);
  assert.deepEqual(entry.photos, [{ id: "p1", kind: "receipt" }]);
});

test("photos are loaded oldest first", () => {
  assert.deepEqual(ENTRY_PHOTOS.orderBy, [{ createdAt: "asc" }, { id: "asc" }]);
});
