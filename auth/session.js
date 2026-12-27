import { createHmac, timingSafeEqual } from "node:crypto";

export function safeEqual(leftValue, rightValue) {
  const left = Buffer.from(String(leftValue ?? ""));
  const right = Buffer.from(String(rightValue ?? ""));
  return left.length === right.length && timingSafeEqual(left, right);
}

function signSession(expiry, accessToken) {
  return createHmac("sha256", accessToken).update(String(expiry)).digest("hex");
}

export function createSessionCookie(accessToken, nowSeconds = Math.floor(Date.now() / 1000)) {
  const expiry = nowSeconds + 900;
  const signature = signSession(expiry, accessToken);
  return `jarvis_session=${expiry}.${signature}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=900`;
}

export function validSession(cookieHeader, accessToken, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!accessToken) return false;
  try {
    const cookies = Object.fromEntries(String(cookieHeader || "").split(";").map(value => value.trim()).filter(Boolean).map(value => {
      const index = value.indexOf("=");
      return index < 0 ? [value, ""] : [value.slice(0, index), decodeURIComponent(value.slice(index + 1))];
    }));
    const [expiryText, signature] = String(cookies.jarvis_session || "").split(".");
    const expiry = Number(expiryText);
    if (!Number.isSafeInteger(expiry) || expiry <= nowSeconds || !signature) return false;
    return safeEqual(signature, signSession(expiry, accessToken));
  } catch {
    return false;
  }
}

export function isAuthorizedRequest(req, accessToken) {
  if (!accessToken) return false;
  const authorization = req?.headers?.authorization || "";
  return safeEqual(authorization, `Bearer ${accessToken}`)
    || validSession(req?.headers?.cookie, accessToken);
}
