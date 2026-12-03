// =====================================================================
// BIZIPLEX — src/lib/crypto-box.js
// Small helper that locks a secret value (the saved-card token) before it goes into the database and
// unlocks it only at the moment a renewal is charged. AES-256-GCM; the key is made from your own secret
// (CARD_KEY if you set one, otherwise SESSION_SECRET), so nothing new is required to start.
// Values written before this existed (no "enc1:" start) are still readable, so nothing breaks.
// =====================================================================
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function boxKey(env) {
  const secret = env.CARD_KEY || env.SESSION_SECRET;
  if (!secret) throw new Error("No secret available to protect the saved card");
  const raw = await crypto.subtle.digest("SHA-256", enc.encode("biziplex-card-v1|" + secret));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function sealToken(env, token) {
  if (!token) return null;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await boxKey(env), enc.encode(String(token))));
  return `enc1:${b64(iv)}.${b64(ct)}`;
}

export async function openToken(env, stored) {
  if (!stored) return null;
  const s = String(stored);
  if (!s.startsWith("enc1:")) return s;                       // older, not yet locked value
  const [iv, ct] = s.slice(5).split(".");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv) }, await boxKey(env), unb64(ct));
  return dec.decode(pt);
}
