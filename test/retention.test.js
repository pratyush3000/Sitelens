import { test, describe } from "node:test";
import assert from "node:assert/strict";

import Log, { computeLogExpiry } from "../models/Log.js";
import DailyReport from "../models/DailyReport.js";

const DAY = 24 * 60 * 60 * 1000;
const base = { website: "https://x.test/", userId: "aaaaaaaaaaaaaaaaaaaaaaaa", messagetype: "up", success: true };

describe("raw log retention (TTL)", () => {
  test("new logs expire 30 days after they are written by default", () => {
    const before = Date.now();
    const doc = new Log(base);
    const ms = doc.expiresAt.getTime() - before;
    assert.ok(ms >= 30 * DAY - 1000 && ms <= 30 * DAY + 1000, `expires in ${ms / DAY} days`);
  });

  test("retention days can be changed", () => {
    const from = new Date(Date.UTC(2026, 0, 1));
    assert.equal(computeLogExpiry(from, 7).toISOString(), "2026-01-08T00:00:00.000Z");
  });

  test("TTL index on expiresAt with expireAfterSeconds 0", () => {
    const ttl = Log.schema.indexes().find(([keys]) => keys.expiresAt === 1);
    assert.ok(ttl, "TTL index declared");
    assert.equal(ttl[1].expireAfterSeconds, 0);
  });

  test("existing logs without expiresAt remain valid documents (MongoDB TTL never deletes documents missing the field)", () => {
    const legacy = Log.hydrate({ _id: "bbbbbbbbbbbbbbbbbbbbbbbb", ...base, timestamp: new Date("2026-01-01") });
    assert.equal(legacy.validateSync(), undefined);
    assert.equal(legacy.isModified("expiresAt"), false, "loading an old log does not schedule it for deletion");
  });

  test("the existing query index is unchanged", () => {
    assert.ok(Log.schema.indexes().some(([keys]) => keys.userId === 1 && keys.website === 1 && keys.timestamp === -1));
  });
});

describe("daily report records", () => {
  test("unique per user and UTC day", () => {
    const idx = DailyReport.schema.indexes().find(([keys]) => keys.userId === 1 && keys.date === 1);
    assert.equal(idx[1].unique, true);
  });
});
