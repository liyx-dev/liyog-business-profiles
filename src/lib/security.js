// =====================================================================
// BIZIPLEX — src/lib/security.js   (Round 11b)
// Checks the admin secret in a way that takes the SAME time whether the guess is
// completely wrong or nearly right, AND whatever the guess's length is.
//   - The old version always looped over min(lengths), so the time still depended on how long the guess was.
//   - This one always loops a fixed number of times (256) over padded text, so neither the characters
//     nor the length can be learned from timing.
// Still synchronous, so every place that already calls isAdminRequest(request, env) works unchanged.
// =====================================================================
const FIXED = 256;

/** Constant-time comparison of two strings (compares at most FIXED characters of each). */
export function safeEqual(a, b) {
  const x = String(a == null ? "" : a), y = String(b == null ? "" : b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < FIXED; i++) diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  return diff === 0 && x.length <= FIXED;
}

export function isAdminRequest(request, env) {
  const secret = env && env.ADMIN_SECRET ? String(env.ADMIN_SECRET) : "";
  if (!secret) return false;                       // no secret configured = nobody is admin
  const given = request.headers.get("x-admin-secret") || "";
  return safeEqual(given, secret);
}

