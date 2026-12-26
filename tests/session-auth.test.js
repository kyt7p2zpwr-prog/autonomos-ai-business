import test from "node:test";
import assert from "node:assert/strict";
import { createSessionCookie, validSession, safeEqual } from "../auth/session.js";

const secret = "test-admin-secret";

test("session cookie is signed, HttpOnly, Secure and short-lived", () => {
  const cookie = createSessionCookie(secret, 1_800_000_000);
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.match(cookie, /SameSite=Strict/);
  assert.equal(validSession(cookie.split(";")[0], secret, 1_800_000_001), true);
});

test("session validation rejects wrong secret, expiry and malformed cookies", () => {
  const cookie = createSessionCookie(secret, 1_800_000_000).split(";")[0];
  assert.equal(validSession(cookie, "wrong-secret", 1_800_000_001), false);
  assert.equal(validSession(cookie, secret, 1_800_000_901), false);
  assert.equal(validSession("jarvis_session=broken.%", secret, 1_800_000_001), false);
});

test("safe comparison accepts only exact values", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
});
