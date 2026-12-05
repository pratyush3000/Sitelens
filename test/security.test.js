import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { escapeHtml, escapeRegex, safeEqual, parseAllowedOrigins } from "../utils/security.js";

describe("HTML escaping (alert emails)", () => {
  test("neutralizes markup and attribute breakouts", () => {
    assert.equal(
      escapeHtml(`<img src=x onerror="alert('x')">&`),
      "&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt;&amp;"
    );
  });

  test("handles null, undefined and numbers", () => {
    assert.equal(escapeHtml(null), "");
    assert.equal(escapeHtml(undefined), "");
    assert.equal(escapeHtml(3), "3");
  });
});

describe("regex escaping (ReDoS protection)", () => {
  test("user input is matched literally", () => {
    const re = new RegExp(`^${escapeRegex("a.b*(c)")}$`, "i");
    assert.ok(re.test("A.B*(C)"));
    assert.equal(re.test("axbbbc"), false);
  });

  test("a catastrophic-backtracking pattern becomes a fast literal match", () => {
    const evil = "(a+)+$";
    const re = new RegExp(escapeRegex(evil), "i");
    const started = Date.now();
    assert.equal(re.test("a".repeat(50000) + "!"), false);
    assert.ok(Date.now() - started < 200);
    assert.ok(re.test("brand (a+)+$ name"));
  });
});

describe("constant-time key comparison", () => {
  test("compares values and lengths", () => {
    assert.equal(safeEqual("abc", "abc"), true);
    assert.equal(safeEqual("abc", "abd"), false);
    assert.equal(safeEqual("abc", "abcd"), false);
    assert.equal(safeEqual(undefined, "abc"), false);
  });
});

describe("CORS allowlist parsing", () => {
  test("splits, trims and drops trailing slashes", () => {
    assert.deepEqual(parseAllowedOrigins(" https://a.com/ ,https://b.com,, "), ["https://a.com", "https://b.com"]);
    assert.deepEqual(parseAllowedOrigins(undefined), []);
  });
});
