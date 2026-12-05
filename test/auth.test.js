import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";

import { getJwtSecret, generateToken, authenticateToken } from "../utils/auth.js";
import { requireApiKey } from "../utils/security.js";
import { createRateLimiter } from "../utils/rateLimit.js";
import { runMiddleware } from "./helpers/fakeModel.js";

const SECRET = "test-secret-".padEnd(48, "x");
const bearer = token => ({ headers: { authorization: `Bearer ${token}` } });

describe("JWT secret configuration", () => {
  let saved;
  beforeEach(() => { saved = process.env.JWT_SECRET; });
  afterEach(() => { if (saved === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = saved; });

  test("throws when JWT_SECRET is missing (no hardcoded fallback)", () => {
    delete process.env.JWT_SECRET;
    assert.throws(() => getJwtSecret(), /JWT_SECRET is not set/);
    assert.throws(() => generateToken("abc"), /JWT_SECRET is not set/);
  });

  test("throws when JWT_SECRET is shorter than 32 characters", () => {
    process.env.JWT_SECRET = "short";
    assert.throws(() => getJwtSecret(), /at least 32/);
  });

  test("the old public default secret no longer verifies tokens", async () => {
    process.env.JWT_SECRET = SECRET;
    const forged = jwt.sign({ userId: "victim" }, "your-secret-key-change-in-production");
    const { nextCalled, res } = await runMiddleware(authenticateToken, bearer(forged));
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 403);
  });
});

describe("authenticateToken middleware", () => {
  beforeEach(() => { process.env.JWT_SECRET = SECRET; });

  test("accepts a valid token and sets req.userId", async () => {
    const { nextCalled, req } = await runMiddleware(authenticateToken, bearer(generateToken("user-1")));
    assert.equal(nextCalled, true);
    assert.equal(req.userId, "user-1");
  });

  test("rejects a request with no token (401)", async () => {
    const { nextCalled, res } = await runMiddleware(authenticateToken, { headers: {} });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
  });

  test("rejects a token signed with another secret (403)", async () => {
    const token = jwt.sign({ userId: "user-1" }, "another-secret-".padEnd(48, "y"));
    const { res } = await runMiddleware(authenticateToken, bearer(token));
    assert.equal(res.statusCode, 403);
  });

  test("rejects an unsigned alg=none token (403)", async () => {
    const token = jwt.sign({ userId: "user-1" }, null, { algorithm: "none" });
    const { res } = await runMiddleware(authenticateToken, bearer(token));
    assert.equal(res.statusCode, 403);
  });

  test("rejects an expired token (403)", async () => {
    const token = jwt.sign({ userId: "user-1", exp: Math.floor(Date.now() / 1000) - 60 }, SECRET);
    const { res } = await runMiddleware(authenticateToken, bearer(token));
    assert.equal(res.statusCode, 403);
  });

  test("rejects a valid signature without a userId claim (403)", async () => {
    const token = jwt.sign({ sub: "someone" }, SECRET);
    const { res } = await runMiddleware(authenticateToken, bearer(token));
    assert.equal(res.statusCode, 403);
  });
});

describe("requireApiKey middleware (admin / cron endpoints)", () => {
  afterEach(() => { delete process.env.TEST_ADMIN_KEY; });

  test("fails closed with 503 when the key is not configured", async () => {
    const { nextCalled, res } = await runMiddleware(requireApiKey("TEST_ADMIN_KEY", "x-admin-key"), { headers: { "x-admin-key": "" } });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 503);
  });

  test("rejects a missing or wrong key with 401", async () => {
    process.env.TEST_ADMIN_KEY = "correct-key";
    const mw = requireApiKey("TEST_ADMIN_KEY", "x-admin-key");
    assert.equal((await runMiddleware(mw, { headers: {} })).res.statusCode, 401);
    assert.equal((await runMiddleware(mw, { headers: { "x-admin-key": "wrong-key!!" } })).res.statusCode, 401);
  });

  test("allows the correct key", async () => {
    process.env.TEST_ADMIN_KEY = "correct-key";
    const { nextCalled } = await runMiddleware(requireApiKey("TEST_ADMIN_KEY", "x-admin-key"), { headers: { "x-admin-key": "correct-key" } });
    assert.equal(nextCalled, true);
  });
});

describe("login rate limiting", () => {
  test("allows up to the limit, then returns 429 with Retry-After", async () => {
    const limiter = createRateLimiter({ windowMs: 60_000, max: 3 });
    const req = { ip: "203.0.113.5" };
    for (let i = 0; i < 3; i++) {
      assert.equal((await runMiddleware(limiter, req)).nextCalled, true);
    }
    const { nextCalled, res } = await runMiddleware(limiter, req);
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 429);
    assert.ok(Number(res.headers["retry-after"]) > 0);
  });

  test("counts each client IP separately", async () => {
    const limiter = createRateLimiter({ windowMs: 60_000, max: 1 });
    assert.equal((await runMiddleware(limiter, { ip: "198.51.100.1" })).nextCalled, true);
    assert.equal((await runMiddleware(limiter, { ip: "198.51.100.1" })).nextCalled, false);
    assert.equal((await runMiddleware(limiter, { ip: "198.51.100.2" })).nextCalled, true);
  });

  test("resets after the window expires", async () => {
    const limiter = createRateLimiter({ windowMs: 20, max: 1 });
    const req = { ip: "192.0.2.9" };
    await runMiddleware(limiter, req);
    assert.equal((await runMiddleware(limiter, req)).nextCalled, false);
    await new Promise(r => setTimeout(r, 30));
    assert.equal((await runMiddleware(limiter, req)).nextCalled, true);
  });
});
