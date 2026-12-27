// =====================================================================
// BIZIPLEX — src/lib/webpush.js   (Round 12B)
// Phone alerts ("web push") with nothing but the browser's built-in Web Crypto: no library, no paid service.
//   encryptPayload   RFC 8291 message encryption (aes128gcm)
//   vapidHeader      RFC 8292 sender identity (ES256 token)
//   sendPush         encrypt + sign + deliver one alert to one phone's push address
//   generateVapidKeys   makes the key pair your server identifies itself with
// Pure functions where possible so they can be tested against the official RFC example.
// =====================================================================
const te = new TextEncoder();

export function b64uEncode(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = ""; for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function b64uDecode(str) {
  const s = String(str || "").replace(/-/g, "+").replace(/_/g, "/"), pad = s.length % 4 ? "=".repeat(4 - (s.length % 4)) : "";
  const bin = atob(s + pad), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const concat = (...parts) => { const n = parts.reduce((a, p) => a + p.length, 0), out = new Uint8Array(n); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };

async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}
async function privateKeyFromD(dB64, pubRaw) {
  return crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", d: dB64, x: b64uEncode(pubRaw.slice(1, 33)), y: b64uEncode(pubRaw.slice(33, 65)), ext: true }, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
}

/** RFC 8291. `opts` (salt, ephemeral) exist only so the official test example can be reproduced exactly. */
export async function encryptPayload({ payload, p256dh, auth }, opts = {}) {
  const data = typeof payload === "string" ? te.encode(payload) : payload;
  const uaPublic = b64uDecode(p256dh), authSecret = b64uDecode(auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("bad subscription key");
  if (authSecret.length < 8) throw new Error("bad subscription secret");
  if (data.length > 3993) throw new Error("payload too large");   // one 4096-byte record
  let asPublic, asPriv;
  if (opts.ephemeral) { asPublic = b64uDecode(opts.ephemeral.publicKey); asPriv = await privateKeyFromD(opts.ephemeral.privateKey, asPublic); }
  else {
    const kp = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey)); asPriv = kp.privateKey;
  }
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asPriv, 256));
  const keyInfo = concat(te.encode("WebPush: info\0"), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, ecdh, keyInfo, 32);
  const salt = opts.salt ? b64uDecode(opts.salt) : crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const record = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, concat(data, new Uint8Array([2]))));
  const rs = new Uint8Array([0, 0, 16, 0]);                  // record size 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, record);
}

export async function generateVapidKeys() {
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", kp.privateKey), pub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  return { publicKey: b64uEncode(pub), privateKey: jwk.d };
}

/** RFC 8292: a short-lived signed token saying who is sending. `aud` is the push service's address (scheme + host). */
export async function vapidHeader({ endpoint, publicKey, privateKey, subject, now = Date.now(), ttlSecs = 12 * 3600 }) {
  const aud = new URL(endpoint).origin, pub = b64uDecode(publicKey);
  const key = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", d: privateKey, x: b64uEncode(pub.slice(1, 33)), y: b64uEncode(pub.slice(33, 65)), ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = b64uEncode(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64uEncode(te.encode(JSON.stringify({ aud, exp: Math.floor(now / 1000) + ttlSecs, sub: subject })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, te.encode(head + "." + claims)));   // already the 64-byte r||s form a JWT needs
  return `vapid t=${head}.${claims}.${b64uEncode(sig)}, k=${publicKey}`;
}

/** Sends one alert. Returns { ok, status, gone } where gone = the phone has unsubscribed (the address should be forgotten). */
export async function sendPush(sub, message, vapid, { fetchFn = fetch, ttl = 86400, urgency = "normal", topic = null } = {}) {
  try {
    const body = await encryptPayload({ payload: JSON.stringify(message), p256dh: sub.p256dh, auth: sub.auth });
    const headers = { "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: String(ttl), Urgency: urgency, Authorization: await vapidHeader({ endpoint: sub.endpoint, ...vapid }) };
    if (topic) headers.Topic = String(topic).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
    const r = await fetchFn(sub.endpoint, { method: "POST", headers, body });
    if (r.status === 201 || r.status === 200 || r.status === 202) return { ok: true, status: r.status };
    return { ok: false, status: r.status, gone: r.status === 404 || r.status === 410 };
  } catch (e) { return { ok: false, status: 0, error: String((e && e.message) || e).slice(0, 120) }; }
}

