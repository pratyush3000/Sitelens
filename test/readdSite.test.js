// Adding a website again after its deletion failed half-way: the website was removed, its checks were not.
// The service part runs in memory and, when TEST_MONGO_URI is set and its database name contains "test", also on a real
// MongoDB (own database next to that one, dropped at the end).
import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";

import RealLog from "../models/Log.js";
import RealSite from "../models/Site.js";
import { createMonitoringService } from "../services/monitoringService.js";
import { registerMonitoringRoutes } from "../routes/monitoringRoutes.js";
import { createFakeModel, mockResponse } from "./helpers/fakeModel.js";

const uri = process.env.TEST_MONGO_URI;
const target = (() => {
  try {
    const url = new URL(uri);
    const name = url.pathname.replace(/^\//, "");
    if (!/test/i.test(name)) return null;
    url.pathname = `/${name}_readd_test`;
    return url.toString();
  } catch {
    return null;
  }
})();

const HOUR = 3600_000;
const X = "https://x.test/";
const id = () => new mongoose.Types.ObjectId();
const connectionLost = async () => { throw new Error("connection lost"); };
// The same model, but with one operation that fails
const broken = (Model, op) => new Proxy(Model, { get: (t, k) => (k === op ? connectionLost : Reflect.get(t, k)) });
// 60 failed checks, one a minute, the newest `age` ms old
const checks = (userId, website, { source = "monitor", age = HOUR, count = 60 } = {}) =>
  Array.from({ length: count }, (_, k) => ({
    userId, website, timestamp: new Date(Date.now() - age - k * 60_000), messagetype: "down", success: false, statusCode: 503,
    errorType: "server_error", responseTime: 50, ...(source && { source })
  }));

function serviceTests({ models, insert, count }) {
  let Log, Site, service, u1, u2;
  beforeEach(async () => {
    ({ Log, Site } = await models());
    service = createMonitoringService({ Log, Site });
    [u1, u2] = [id(), id()];
  });
  const add = (url, user = u1) => service.addSite(url, String(user)); // the login token holds the id as text

  test("failed deletion, then the same URL again: no old checks, clean statistics and reports", async () => {
    await add(X);
    await insert(Log, checks(u1, X));
    await assert.rejects(createMonitoringService({ Log: broken(Log, "deleteMany"), Site }).removeSite(X, String(u1)), /connection lost/);
    assert.deepEqual([await count(Site, { userId: u1 }), await count(Log, { userId: u1 })], [0, 60]);

    assert.equal((await add("X.test")).success, true); // typed differently, the same normalized URL
    assert.deepEqual([await count(Site, { userId: u1 }), await count(Log, { userId: u1 })], [1, 0]);
    await insert(Log, [{ ...checks(u1, X, { count: 1 })[0], timestamp: new Date(), messagetype: "up", success: true, statusCode: 200, errorType: undefined }]);
    const now = new Date(Date.now() + 1000);
    assert.equal((await service.getStats(String(u1), null, now))[X].uptime, 100);
    for (const range of ["24h", "7d", "30d"]) {
      const report = await service.getReport(String(u1), X, range, now);
      assert.deepEqual([report.uptime, report.totalIncidents], [100, 0], range);
      assert.deepEqual((await service.getIncidents(String(u1), X, range, now)).incidents, []);
    }
  });

  test("another customer's checks of the same URL stay", async () => {
    await add(X, u2);
    await insert(Log, [...checks(u1, X), ...checks(u2, X)]);
    await add(X);
    assert.deepEqual([await count(Log, { userId: u1 }), await count(Log, { userId: u2 })], [0, 60]);
  });

  test("records sent through /collect and old records without a source stay", async () => {
    await insert(Log, [...checks(u1, X), ...checks(u1, X, { source: "collect", count: 7 }), ...checks(u1, X, { source: null, count: 5 })]);
    await add(X);
    assert.deepEqual([await count(Log, { source: "monitor" }), await count(Log, { source: "collect" }), await count(Log)], [0, 7, 12]);
  });

  test("similar URLs stay, also when they are active websites", async () => {
    const similar = ["https://x.test", "http://x.test/", "https://x.test:8443/", "https://x.test/shop", "https://x.test/?a=1", "https://www.x.test/", "https://xx.test/", "https://x-test/"];
    await insert(Site, similar.map(website => ({ website, userId: u1 })));
    await insert(Log, [X, ...similar].flatMap(w => checks(u1, w, { count: 3 })));
    await add(X);
    assert.equal(await count(Log, { website: X }), 0);
    for (const website of similar) assert.equal(await count(Log, { website }), 3, website);
  });

  test("when the cleanup fails, the website is not created; trying again works", async () => {
    await insert(Log, checks(u1, X));
    const failing = createMonitoringService({ Log: broken(Log, "deleteMany"), Site });
    await assert.rejects(failing.addSite(X, String(u1)), /connection lost/);
    assert.deepEqual([await count(Site), await count(Log)], [0, 60]);

    // The browser gets an error without internal details
    let handler;
    const app = { get() {}, post: (path, ...h) => { if (path === "/api/add-site") handler = h.at(-1); } };
    registerMonitoringRoutes(app, { service: failing, authenticateToken() {}, addSite: failing.addSite, removeSite() {} });
    const res = mockResponse();
    await handler({ userId: String(u1), body: { url: X } }, res);
    assert.deepEqual([res.statusCode, res.body], [500, { success: false, message: "Failed to add site" }]);

    assert.equal((await add(X)).success, true);
    assert.deepEqual([await count(Site), await count(Log)], [1, 0]);
  });

  test("a new website without old records is simply created", async () => {
    const result = await add(X);
    assert.deepEqual(result, { success: true, message: "Monitoring started", url: X });
    assert.deepEqual([await count(Site), await count(Log)], [1, 0]);
  });

  test("adding a website that is already active never touches its history", async () => {
    await add(X);
    await insert(Log, checks(u1, X));
    assert.equal((await add(X)).success, true);
    assert.deepEqual([await count(Site), await count(Log)], [1, 60]);
  });

  test("two requests at once: the slower one does not delete the first checks of the new website", async () => {
    await insert(Log, checks(u1, X));
    // The second request has already seen "no such website" when the first one creates it and its first check is stored
    const slow = new Proxy(Site, { get: (t, k) => (k !== "findOne" ? Reflect.get(t, k) : () => ({ lean: async () => {
      await new Promise(r => setTimeout(r, 5));
      await add(X);
      await insert(Log, checks(u1, X, { age: 0, count: 1 }));
      return null;
    } })) });
    await createMonitoringService({ Log, Site: slow }).addSite(X, String(u1)).catch(err => assert.fail(err));
    assert.equal(await count(Log), 1);
  });
}

describe("adding a website again (in memory)", () => {
  serviceTests({
    models: () => ({ Log: createFakeModel(), Site: createFakeModel() }),
    insert: async (Model, docs) => { Model.store.push(...docs.map(d => ({ ...d }))); },
    // The fake model compares plain values only, so ids are given as text
    count: async (Model, { userId, ...filter } = {}) => (await Model.find({ ...filter, ...(userId && { userId: String(userId) }) }).lean()).length
  });
});

describe("adding a website again (MongoDB)", { skip: target ? false : "set TEST_MONGO_URI to a database whose name contains 'test'" }, () => {
  before(async () => {
    await mongoose.connect(target, { serverSelectionTimeoutMS: 5000 });
    await mongoose.connection.dropDatabase();
    await Promise.all([RealLog.createIndexes(), RealSite.createIndexes()]);
  });
  after(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  serviceTests({
    models: async () => {
      await Promise.all([RealLog.deleteMany({}), RealSite.deleteMany({})]);
      return { Log: RealLog, Site: RealSite };
    },
    insert: (Model, docs) => Model.collection.insertMany(docs),
    count: (Model, filter = {}) => Model.countDocuments(filter)
  });
});
