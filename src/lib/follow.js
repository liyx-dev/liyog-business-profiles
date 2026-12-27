// =====================================================================
// BIZIPLEX — src/lib/follow.js   (Round 12A: People)
// The Circle (followers), "tell me when it's back", and the owner's "My Circle" numbers.
//
//  PUBLIC (a visitor, signed in with Google; no brand needed)
//   GET  /api/follow/config            wording + switches (same for everyone, cacheable)
//   POST /api/follow/states            {ids:[profile ids]}  -> counts + which ones I'm in, for every button on a page, ONE request
//   POST /api/follow                   {profile_id, surface}  join
//   POST /api/follow/leave             {profile_id}
//   POST /api/follow/prefs             {hide_public}          "keep me private on lists"
//   GET  /api/follow/mine              the brands I follow
//   POST /api/watch                    {product_id, kind}     tell me when it's back / if the price drops
//   POST /api/watch/cancel             {product_id, kind}
//   GET  /api/watch/state?product_id=  am I watching this item
//  OWNER
//   GET  /api/circle/overview?profile_id=     counts, growth, quota, people list (per the privacy mode), items people are waiting for
//   GET  /api/circle/list?profile_id=&offset= more of the list
//
// The seven laws, in this file:  count don't log (one counter row, never COUNT(*) on a public page) ·
// cache first (settings and counters are remembered a few seconds per server) · pre-compute (counters are kept as things happen) ·
// stagger (the nightly recount handles a few brands per run) · degrade, never fail (every read has a safe fallback) ·
// shard-ready (no foreign keys, its own tables) · public writes are rate-limited three ways (person, device, brand burst).
// =====================================================================
import { verifySessionToken } from "./auth.js";
import { getSettings, getCatalog, sqlTime, parseSql, DAY } from "./plan-engine.js";
import { getProfileLimits } from "./plans.js";

const J = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "private, no-store", ...extra } });
const bad = (m, s = 400, extra = {}) => J({ ok: false, error: m, ...extra }, s);
const IN = (n) => Array(n).fill("?").join(",");
const now = () => sqlTime(Date.now());

function cookie(request, name) {
  const m = (request.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? m[1] : null;
}
async function sessionUser(request, env) {
  const t = cookie(request, "liyog_session");
  return t ? await verifySessionToken(env, t) : null;
}
function sameOrigin(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  try { return new URL(origin).hostname === new URL(request.url).hostname; } catch (e) { return false; }
}
async function readBody(request) { try { const t = await request.text(); return t.length > 8000 ? {} : JSON.parse(t || "{}"); } catch (e) { return {}; } }
async function deviceHash(request) {
  const raw = `${request.headers.get("CF-Connecting-IP") || "x"}|${(request.headers.get("User-Agent") || "").slice(0, 120)}`;
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return Array.from(new Uint8Array(buf)).slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}
const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;

// ---------------------------------------------------------------------
// Small per-server memory (law 2). Wrong for at most a few seconds, never wrong for long.
// ---------------------------------------------------------------------
const mem = { stats: new Map(), burst: new Map() };
function memGet(m, k, ttl) { const h = m.get(k); return h && Date.now() - h.at < ttl ? h.v : undefined; }
function memSet(m, k, v, max = 3000) { if (m.size >= max) m.delete(m.keys().next().value); m.set(k, { at: Date.now(), v }); return v; }
export function clearFollowCaches() { mem.stats.clear(); mem.burst.clear(); }

// ---------------------------------------------------------------------
// Names and words
// ---------------------------------------------------------------------
export function maskName(full) {
  const parts = String(full || "").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "A member";
  const a = Array.from(parts[0]);
  if (parts.length === 1) return a[0].toUpperCase() + "***";
  return a[0].toUpperCase() + "*** " + Array.from(parts[parts.length - 1])[0].toUpperCase() + ".";
}
export function fillBrand(text, brand) { return String(text || "").replace(/\{brand\}/g, brand || "this brand"); }

/** Everything the browser needs to word the buttons. All of it is a setting. */
export async function followConfig(env) {
  const S = await getSettings(env);
  return {
    enabled: !!S.follow_enabled, watch: !!S.watch_enabled,
    join: S.follow_text_join, joined: S.follow_text_joined, countLabel: S.follow_text_count, member: S.follow_text_member,
    nudgeText: S.follow_text_nudge, backText: S.watch_text_back, backDone: S.watch_text_back_done, dropText: S.watch_text_drop,
    nudgeOn: !!S.follow_nudge_enabled, nudgeDays: S.follow_nudge_days, nudgePerSession: S.follow_nudge_per_session
  };
}

// ---------------------------------------------------------------------
// Which brands can be followed
// ---------------------------------------------------------------------
async function liveBrand(env, id) {
  if (!ID_RE.test(String(id || ""))) return null;
  const { results } = await env.DB.prepare("SELECT id, owner_id, slug, business_name, tier_id, max_products, is_active, moderation_status, suspended_at FROM profiles WHERE id = ?").bind(id).all();
  const p = results[0];
  return p && p.is_active && p.moderation_status === "approved" && !p.suspended_at ? p : null;
}

// ---------------------------------------------------------------------
// Counters
// ---------------------------------------------------------------------
async function readStats(env, ids, { fresh = false } = {}) {
  const out = {}, need = [];
  for (const id of ids) { const h = fresh ? undefined : memGet(mem.stats, id, 15000); if (h) out[id] = h; else need.push(id); }
  if (need.length) {
    for (let i = 0; i < need.length; i += 40) {
      const chunk = need.slice(i, i + 40);
      try {
        const { results } = await env.DB.prepare(`SELECT profile_id, active_count, waiting_count FROM profile_follow_stats WHERE profile_id IN (${IN(chunk.length)})`).bind(...chunk).all();
        const byId = {}; for (const r of results) byId[r.profile_id] = { active: Number(r.active_count) || 0, waiting: Number(r.waiting_count) || 0 };
        for (const id of chunk) out[id] = memSet(mem.stats, id, byId[id] || { active: 0, waiting: 0 });
      } catch (e) { for (const id of chunk) out[id] = { active: 0, waiting: 0 }; }   // table not created yet: show zero, never break the page
    }
  }
  return out;
}
const publicCount = (st, S) => (S.follow_public_count === "active" ? st.active : st.active + st.waiting);

async function bumpStats(env, profileId, dActive, dWaiting) {
  await env.DB.prepare(
    `INSERT INTO profile_follow_stats (profile_id, active_count, waiting_count, last_follow_at, updated_at) VALUES (?, MAX(0, ?), MAX(0, ?), ?, ?)
     ON CONFLICT(profile_id) DO UPDATE SET active_count = MAX(0, active_count + ?), waiting_count = MAX(0, waiting_count + ?),
       last_follow_at = CASE WHEN ? > 0 THEN ? ELSE last_follow_at END, updated_at = ?`
  ).bind(profileId, dActive, dWaiting, now(), now(), dActive, dWaiting, dActive + dWaiting, now(), now()).run();
  mem.stats.delete(profileId);
}

// ---------------------------------------------------------------------
// Public endpoints
// ---------------------------------------------------------------------
async function states(request, env) {
  const body = await readBody(request), S = await getSettings(env);
  const ids = Array.from(new Set((Array.isArray(body.ids) ? body.ids : []).filter((x) => ID_RE.test(String(x))))).slice(0, 40);
  const uid = await sessionUser(request, env);
  const out = { ok: true, signedIn: !!uid, following: [], counts: {}, hidePublic: false };
  if (!ids.length) return J(out);
  const st = await readStats(env, ids);
  for (const id of ids) out.counts[id] = publicCount(st[id], S);
  if (uid) {
    try {
      const { results } = await env.DB.prepare(`SELECT profile_id FROM follows WHERE user_id = ? AND status != 'left' AND profile_id IN (${IN(ids.length)})`).bind(uid, ...ids).all();
      out.following = results.map((r) => r.profile_id);
      const { results: pr } = await env.DB.prepare("SELECT hide_public FROM follower_prefs WHERE user_id = ?").bind(uid).all();
      out.hidePublic = !!(pr[0] && pr[0].hide_public);
    } catch (e) { /* not ready: treated as not following */ }
  }
  return J(out);
}

async function join(request, env) {
  if (!sameOrigin(request)) return bad("Not allowed", 403);
  const uid = await sessionUser(request, env);
  if (!uid) return bad("Please sign in to join.", 401, { signedOut: true });
  const body = await readBody(request), S = await getSettings(env);
  if (!S.follow_enabled) return bad("Joining is paused right now. Please try again later.", 403);
  const brand = await liveBrand(env, body.profile_id);
  if (!brand) return bad("This brand isn't available.", 404);
  if (brand.owner_id === uid) return bad("This is your own brand.", 400);

  const dev = await deviceHash(request), since = sqlTime(Date.now() - 3600e3);
  const one = async (sql, ...b) => { const { results } = await env.DB.prepare(sql).bind(...b).all(); return Number(results[0] && results[0].n) || 0; };
  if (await one("SELECT COUNT(*) AS n FROM follows WHERE user_id = ? AND updated_at > ?", uid, since) >= S.follow_rate_user_hour) return bad("You're going a little fast. Please try again in a few minutes.", 429);
  if (await one("SELECT COUNT(*) AS n FROM follows WHERE dev = ? AND updated_at > ?", dev, since) >= S.follow_rate_device_hour) return bad("Too many from this device just now. Please try again in a few minutes.", 429);

  const { results: ex } = await env.DB.prepare("SELECT id, status FROM follows WHERE profile_id = ? AND user_id = ?").bind(brand.id, uid).all();
  if (ex[0] && ex[0].status !== "left") return J({ ok: true, following: true, already: true, count: publicCount((await readStats(env, [brand.id]))[brand.id], S) });

  if (S.follow_max_per_user > 0 && await one("SELECT COUNT(*) AS n FROM follows WHERE user_id = ? AND status != 'left'", uid) >= S.follow_max_per_user) return bad("You've joined the most Circles allowed. Leave one to join another.", 400);

  // sudden flood of new people for one brand on one server: slow it down (the nightly Steward also looks at the data)
  const minute = Math.floor(Date.now() / 60000), bk = brand.id + ":" + minute, seen = (memGet(mem.burst, bk, 70000) || 0) + 1;
  memSet(mem.burst, bk, seen, 2000);
  if (seen > S.follow_burst_per_min) return bad("Lots of people are joining this brand right now. Please try again in a minute.", 429);

  const st = (await readStats(env, [brand.id], { fresh: true }))[brand.id];
  const { limits } = await getProfileLimits(env, brand);
  const cap = Number(limits.followers_cap);
  const status = !(cap >= 0) || st.active < cap ? "active" : "waiting";
  const surface = String(body.surface || "").replace(/[^a-z_]/g, "").slice(0, 20) || null;

  let changed;
  if (ex[0]) {
    const r = await env.DB.prepare("UPDATE follows SET status = ?, updated_at = ?, left_at = NULL, source = ?, dev = ? WHERE id = ? AND status = 'left'").bind(status, now(), surface, dev, ex[0].id).run();
    changed = Number(r.meta && r.meta.changes) === 1;
  } else {
    const r = await env.DB.prepare("INSERT OR IGNORE INTO follows (profile_id, user_id, status, source, dev) VALUES (?, ?, ?, ?, ?)").bind(brand.id, uid, status, surface, dev).run();
    changed = Number(r.meta && r.meta.changes) === 1;
  }
  if (changed) await bumpStats(env, brand.id, status === "active" ? 1 : 0, status === "waiting" ? 1 : 0);
  const after = (await readStats(env, [brand.id], { fresh: true }))[brand.id];
  return J({ ok: true, following: true, count: publicCount(after, S) });
}

async function leave(request, env) {
  if (!sameOrigin(request)) return bad("Not allowed", 403);
  const uid = await sessionUser(request, env);
  if (!uid) return bad("Please sign in.", 401, { signedOut: true });
  const body = await readBody(request), S = await getSettings(env);
  if (!ID_RE.test(String(body.profile_id || ""))) return bad("Not found.", 404);
  const { results } = await env.DB.prepare("SELECT id, status FROM follows WHERE profile_id = ? AND user_id = ?").bind(body.profile_id, uid).all();
  const row = results[0];
  if (row && row.status !== "left") {
    const r = await env.DB.prepare("UPDATE follows SET status = 'left', left_at = ?, updated_at = ? WHERE id = ? AND status != 'left'").bind(now(), now(), row.id).run();
    if (Number(r.meta && r.meta.changes) === 1) await bumpStats(env, body.profile_id, row.status === "active" ? -1 : 0, row.status === "waiting" ? -1 : 0);
  }
  const after = (await readStats(env, [body.profile_id], { fresh: true }))[body.profile_id];
  return J({ ok: true, following: false, count: publicCount(after, S) });
}

async function prefs(request, env) {
  if (!sameOrigin(request)) return bad("Not allowed", 403);
  const uid = await sessionUser(request, env);
  if (!uid) return bad("Please sign in.", 401, { signedOut: true });
  const b = await readBody(request), v = b.hide_public ? 1 : 0;
  await env.DB.prepare("INSERT INTO follower_prefs (user_id, hide_public, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET hide_public = excluded.hide_public, updated_at = excluded.updated_at").bind(uid, v, now()).run();
  return J({ ok: true, hidePublic: !!v });
}

async function mine(request, env) {
  const uid = await sessionUser(request, env);
  if (!uid) return bad("Please sign in.", 401, { signedOut: true });
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.slug, p.business_name, p.logo_url FROM follows f JOIN profiles p ON p.id = f.profile_id
     WHERE f.user_id = ? AND f.status != 'left' AND p.is_active = 1 AND p.moderation_status = 'approved' AND p.suspended_at IS NULL ORDER BY f.created_at DESC LIMIT 60`).bind(uid).all();
  return J({ ok: true, brands: results });
}

// ---------------------------------------------------------------------
// "Tell me when it's back" / "if the price drops"
// ---------------------------------------------------------------------
async function watchItem(env, productId) {
  if (!ID_RE.test(String(productId || ""))) return null;
  const { results } = await env.DB.prepare("SELECT id, profile_id, price_minor FROM products WHERE id = ?").bind(productId).all();
  if (!results[0]) return null;
  const brand = await liveBrand(env, results[0].profile_id);
  return brand ? { ...results[0], brand } : null;
}
async function watchAdd(request, env) {
  if (!sameOrigin(request)) return bad("Not allowed", 403);
  const uid = await sessionUser(request, env);
  if (!uid) return bad("Please sign in.", 401, { signedOut: true });
  const b = await readBody(request), S = await getSettings(env);
  if (!S.watch_enabled) return bad("This isn't available right now.", 403);
  const kind = b.kind === "drop" ? "drop" : "back";
  const it = await watchItem(env, b.product_id);
  if (!it) return bad("This item isn't available.", 404);
  if (it.brand.owner_id === uid) return bad("This is your own item.", 400);
  const one = async (sql, ...x) => { const { results } = await env.DB.prepare(sql).bind(...x).all(); return Number(results[0] && results[0].n) || 0; };
  if (await one("SELECT COUNT(*) AS n FROM item_watch WHERE user_id = ? AND created_at > ?", uid, sqlTime(Date.now() - 3600e3)) >= 30) return bad("You're going a little fast. Please try again in a few minutes.", 429);
  if (S.watch_max_per_user > 0 && await one("SELECT COUNT(*) AS n FROM item_watch WHERE user_id = ? AND notified_at IS NULL", uid) >= S.watch_max_per_user) return bad("You're already watching the most items allowed.", 400);
  await env.DB.prepare("INSERT OR IGNORE INTO item_watch (product_id, profile_id, user_id, kind, price_minor) VALUES (?, ?, ?, ?, ?)").bind(it.id, it.profile_id, uid, kind, it.price_minor == null ? null : it.price_minor).run();
  return J({ ok: true, watching: true, kind });
}
async function watchCancel(request, env) {
  if (!sameOrigin(request)) return bad("Not allowed", 403);
  const uid = await sessionUser(request, env);
  if (!uid) return bad("Please sign in.", 401, { signedOut: true });
  const b = await readBody(request);
  if (!ID_RE.test(String(b.product_id || ""))) return bad("Not found.", 404);
  await env.DB.prepare("DELETE FROM item_watch WHERE product_id = ? AND user_id = ? AND kind = ?").bind(b.product_id, uid, b.kind === "drop" ? "drop" : "back").run();
  return J({ ok: true, watching: false });
}
async function watchState(request, env, url) {
  const uid = await sessionUser(request, env), pid = url.searchParams.get("product_id");
  if (!uid || !ID_RE.test(String(pid || ""))) return J({ ok: true, signedIn: !!uid, back: false, drop: false });
  const { results } = await env.DB.prepare("SELECT kind FROM item_watch WHERE product_id = ? AND user_id = ?").bind(pid, uid).all();
  return J({ ok: true, signedIn: true, back: results.some((r) => r.kind === "back"), drop: results.some((r) => r.kind === "drop") });
}

// ---------------------------------------------------------------------
// Owner: My Circle
// ---------------------------------------------------------------------
async function ownedBrand(request, env, profileId) {
  const uid = await sessionUser(request, env);
  if (!uid || !ID_RE.test(String(profileId || ""))) return null;
  const { results } = await env.DB.prepare("SELECT id, owner_id, slug, business_name, tier_id, max_products FROM profiles WHERE id = ? AND owner_id = ?").bind(profileId, uid).all();
  return results[0] || null;
}

/** What the owner may see of the list, from the platform setting and the plan. */
export function listRules(S, limits) {
  const lm = Number(limits.follower_list_mode) || 0;
  const mode = lm === 1 ? "off" : lm === 2 ? "masked" : lm === 3 ? "full" : S.follow_list_mode;
  const ln = Number(limits.follower_list_n);
  const n = ln < 0 ? -1 : ln > 0 ? ln : S.follow_list_n;
  return { mode, n };
}
async function listPeople(env, profileId, mode, offset, take) {
  if (mode === "off" || take <= 0) return [];
  const { results } = await env.DB.prepare(
    `SELECT f.created_at, u.display_name, u.avatar_url, COALESCE(fp.hide_public, 0) AS hide
     FROM follows f JOIN users u ON u.id = f.user_id LEFT JOIN follower_prefs fp ON fp.user_id = f.user_id
     WHERE f.profile_id = ? AND f.status = 'active' ORDER BY f.created_at DESC, f.id DESC LIMIT ? OFFSET ?`).bind(profileId, take, offset).all();
  return results.map((r) => r.hide
    ? { name: "Private member", avatar: null, since: r.created_at, private: true }
    : { name: mode === "full" ? (String(r.display_name || "").trim() || "A member") : maskName(r.display_name), avatar: r.avatar_url || null, since: r.created_at, private: false });
}

async function circleOverview(request, env, url) {
  const brand = await ownedBrand(request, env, url.searchParams.get("profile_id"));
  if (!brand) return bad("Not your brand.", 403);
  const S = await getSettings(env), { planId, limits } = await getProfileLimits(env, brand);
  const cat = await getCatalog(env), planLabel = (cat.byId[planId] && cat.byId[planId].label) || planId;
  const st = (await readStats(env, [brand.id], { fresh: true }))[brand.id];
  const rules = listRules(S, limits), cap = Number(limits.followers_cap);
  const shown = rules.n < 0 ? 50 : Math.min(50, rules.n);

  let growth = [], watchTop = [], watchTotal = 0;
  try {
    const { results } = await env.DB.prepare("SELECT date(created_at) AS d, COUNT(*) AS n FROM follows WHERE profile_id = ? AND created_at >= ? GROUP BY d ORDER BY d ASC").bind(brand.id, sqlTime(Date.now() - 30 * DAY)).all();
    growth = results.map((r) => ({ d: r.d, n: Number(r.n) }));
  } catch (e) { /* not ready */ }
  try {
    const { results } = await env.DB.prepare("SELECT w.product_id AS id, p.name, p.is_active, COUNT(*) AS n FROM item_watch w JOIN products p ON p.id = w.product_id WHERE w.profile_id = ? AND w.notified_at IS NULL GROUP BY w.product_id ORDER BY n DESC LIMIT 5").bind(brand.id).all();
    watchTop = results.map((r) => ({ id: r.id, name: r.name, n: Number(r.n), available: !!r.is_active }));
    const { results: t } = await env.DB.prepare("SELECT COUNT(*) AS n FROM item_watch WHERE profile_id = ? AND notified_at IS NULL").bind(brand.id).all();
    watchTotal = Number(t[0] && t[0].n) || 0;
  } catch (e) { /* not ready */ }
  const last7 = growth.filter((g) => g.d >= sqlTime(Date.now() - 7 * DAY).slice(0, 10)).reduce((a, g) => a + g.n, 0);
  const people = await listPeople(env, brand.id, rules.mode, 0, shown).catch(() => []);

  return J({
    ok: true, brand: { id: brand.id, name: brand.business_name },
    counts: { active: st.active, waiting: st.waiting, total: st.active + st.waiting },
    quota: { cap, notifiable: Number(limits.followers_notifiable) === 1, planId, planLabel, full: cap >= 0 && st.active >= cap },
    growth: { days: growth, last7, last30: growth.reduce((a, g) => a + g.n, 0) },
    list: { mode: rules.mode, n: rules.n, people, hasMore: rules.mode !== "off" && (rules.n < 0 || rules.n > shown) && st.active > shown },
    watch: { total: watchTotal, top: watchTop },
    texts: { member: S.follow_text_member, countLabel: S.follow_text_count }
  });
}

async function circleList(request, env, url) {
  const brand = await ownedBrand(request, env, url.searchParams.get("profile_id"));
  if (!brand) return bad("Not your brand.", 403);
  const S = await getSettings(env), { limits } = await getProfileLimits(env, brand), rules = listRules(S, limits);
  const off = Math.max(0, Math.floor(Number(url.searchParams.get("offset")) || 0));
  const cap = rules.n < 0 ? 5000 : rules.n, left = Math.max(0, cap - off), take = Math.min(50, left);
  const people = await listPeople(env, brand.id, rules.mode, off, take);
  return J({ ok: true, people, next: people.length === take && take > 0 && off + take < cap ? off + take : null });
}

// ---------------------------------------------------------------------
// Keeping the numbers true
// ---------------------------------------------------------------------
/** Makes who is "active" match the plan's cap (promotes waiting people after an upgrade, waits the newest after a downgrade), then fixes the counters. */
export async function rebalanceFollowers(env, profileId) {
  const { results: pr } = await env.DB.prepare("SELECT id, tier_id, max_products FROM profiles WHERE id = ?").bind(profileId).all();
  if (!pr[0]) return { promoted: 0, demoted: 0, scanned: 0 };
  const { limits } = await getProfileLimits(env, pr[0]), cap = Number(limits.followers_cap);
  const { results } = await env.DB.prepare("SELECT status, COUNT(*) AS n FROM follows WHERE profile_id = ? GROUP BY status").bind(profileId).all();
  let active = 0, waiting = 0, scanned = 0;
  for (const r of results) { const n = Number(r.n); scanned += n; if (r.status === "active") active = n; else if (r.status === "waiting") waiting = n; }
  let promoted = 0, demoted = 0;
  if (waiting > 0 && (cap < 0 || active < cap)) {
    promoted = cap < 0 ? waiting : Math.min(waiting, cap - active);
    await env.DB.prepare("UPDATE follows SET status = 'active' WHERE id IN (SELECT id FROM follows WHERE profile_id = ? AND status = 'waiting' ORDER BY created_at ASC, id ASC LIMIT ?)").bind(profileId, promoted).run();
  } else if (cap >= 0 && active > cap) {
    demoted = active - cap;
    await env.DB.prepare("UPDATE follows SET status = 'waiting' WHERE id IN (SELECT id FROM follows WHERE profile_id = ? AND status = 'active' ORDER BY created_at DESC, id DESC LIMIT ?)").bind(profileId, demoted).run();
  }
  active += promoted - demoted; waiting += demoted - promoted;
  await env.DB.prepare(
    `INSERT INTO profile_follow_stats (profile_id, active_count, waiting_count, updated_at, recounted_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(profile_id) DO UPDATE SET active_count = excluded.active_count, waiting_count = excluded.waiting_count, updated_at = excluded.updated_at, recounted_at = excluded.recounted_at`
  ).bind(profileId, active, waiting, now(), now()).run();
  mem.stats.delete(profileId);
  return { promoted, demoted, scanned };
}

/** Nightly: a few brands per run, oldest check first, within a row budget (so no night is ever a big spike). Also looks for sudden floods. */
export async function runFollowNightly(env) {
  const S = await getSettings(env), out = { processed: 0, errors: 0, scanned: 0, bursts: 0, note: "" };
  try {
    const ids = new Set();
    const { results: a } = await env.DB.prepare("SELECT profile_id FROM profile_follow_stats ORDER BY recounted_at ASC LIMIT ?").bind(S.steward_recount_per_run).all();
    a.forEach((r) => ids.add(r.profile_id));
    const { results: b } = await env.DB.prepare("SELECT profile_id FROM profile_follow_stats WHERE waiting_count > 0 ORDER BY recounted_at ASC LIMIT 20").all();
    b.forEach((r) => ids.add(r.profile_id));
    for (const id of ids) {
      if (out.scanned >= S.steward_recount_row_budget) { out.note = "stopped early: row budget reached (the rest continues tomorrow)"; break; }
      try { const r = await rebalanceFollowers(env, id); out.scanned += r.scanned; out.processed++; } catch (e) { out.errors++; console.error("Follower recount failed for one brand:", e); }
    }
  } catch (e) { out.errors++; console.error("Follower nightly failed:", e); }
  try {
    const { results } = await env.DB.prepare("SELECT profile_id, strftime('%Y-%m-%d %H', created_at) AS h, COUNT(*) AS n FROM follows WHERE created_at > ? GROUP BY profile_id, h HAVING n >= ? ORDER BY n DESC LIMIT 10").bind(sqlTime(Date.now() - DAY), S.steward_burst_hourly).all();
    for (const r of results) {
      out.bursts++;
      await env.DB.prepare("INSERT INTO steward_ledger (kind, job, started_at, finished_at, status, processed, note) VALUES ('event', 'follow_burst', ?, ?, 'warn', ?, ?)").bind(now(), now(), Number(r.n), `brand ${r.profile_id}: ${r.n} new people in the hour of ${r.h} UTC`).run();
    }
  } catch (e) { out.errors++; }
  return out;
}

// ---------------------------------------------------------------------
export async function routeFollowApi(request, env, ctx, url) {
  const p = url.pathname;
  if (!p.startsWith("/api/follow") && !p.startsWith("/api/watch") && !p.startsWith("/api/circle/")) return null;
  const m = request.method;
  try {
    if (m === "GET" && p === "/api/follow/config") return J(await followConfig(env), 200, { "cache-control": "public, max-age=120" });
    if (m === "POST" && p === "/api/follow/states") return await states(request, env);
    if (m === "POST" && p === "/api/follow") return await join(request, env);
    if (m === "POST" && p === "/api/follow/leave") return await leave(request, env);
    if (m === "POST" && p === "/api/follow/prefs") return await prefs(request, env);
    if (m === "GET" && p === "/api/follow/mine") return await mine(request, env);
    if (m === "POST" && p === "/api/watch") return await watchAdd(request, env);
    if (m === "POST" && p === "/api/watch/cancel") return await watchCancel(request, env);
    if (m === "GET" && p === "/api/watch/state") return await watchState(request, env, url);
    if (m === "GET" && p === "/api/circle/overview") return await circleOverview(request, env, url);
    if (m === "GET" && p === "/api/circle/list") return await circleList(request, env, url);
  } catch (e) {
    console.error("Follow API failed:", e);
    return J({ ok: false, error: "Something went wrong on our side. Please try again." }, 500);
  }
  return null;
}

