// =====================================================================
// BIZIPLEX — src/lib/perf.js   (Round 12C: Proof)
//   Pulse    counts what happens, one tiny row per brand per day (never one row per visit)
//   Coach    one plain piece of advice a week, from rules you can reword in Admin
//   Reports  a short weekly / monthly summary sent to the owner by the alerts engine
//   Recap    "this month BiziPlex brought you ..." (only real counted numbers; nothing invented)
// =====================================================================
import { verifySessionToken } from "./auth.js";
import { isAdminRequest } from "./security.js";
import { getSettings, sqlTime, parseSql, DAY } from "./plan-engine.js";
import { getProfileLimits } from "./plans.js";
import { notifyUser } from "./notify.js";

const json = (d, s = 200, h = {}) => new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json", "cache-control": "private, no-store", ...h } });
const fail = (m, s = 400) => json({ error: m }, s);
const cookie = (req, n) => { const m = (req.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${n}=([^;]+)`)); return m ? m[1] : null; };
const sessionUser = async (req, env) => { const t = cookie(req, "liyog_session"); return t ? await verifySessionToken(env, t) : null; };
const readJson = async (req) => { try { const t = await req.text(); return t.length > 6000 ? {} : JSON.parse(t || "{}"); } catch (e) { return {}; } };
export const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const COLS = ["views", "wa", "calls", "inquiries", "pviews", "v_google", "v_social", "v_biziplex", "v_direct", "v_other"];

/** One statement that ADDS to today's row for a brand. Put it inside a batch you already run, so counting costs no extra trip. */
export function dailyStatement(env, profileId, inc, now = Date.now()) {
  const vals = COLS.map((c) => Math.max(0, Math.floor(Number(inc[c]) || 0)));
  return env.DB.prepare(`INSERT INTO brand_daily (profile_id, day, ${COLS.join(", ")}) VALUES (?, ?, ${COLS.map(() => "?").join(", ")}) ON CONFLICT(profile_id, day) DO UPDATE SET ${COLS.map((c) => `${c} = ${c} + excluded.${c}`).join(", ")}`).bind(profileId, dayOf(now), ...vals);
}
export async function bump(env, profileId, inc) { try { await dailyStatement(env, profileId, inc).run(); } catch (e) { console.error("Counter failed (non-fatal):", e); } }
export function classifyReferrer(ref, host) {
  if (!ref) return "direct";
  let h = ""; try { h = new URL(ref).hostname.toLowerCase(); } catch (e) { return "other"; }
  if (host && (h === host || h.endsWith("." + host))) return "biziplex";
  if (/(^|\.)(google|bing|duckduckgo|yahoo|ecosia|yandex)\./.test(h)) return "google";
  if (/(facebook|instagram|twitter|^x\.com|t\.co|whatsapp|wa\.me|tiktok|youtube|linkedin|telegram|t\.me|pinterest|snapchat)/.test(h)) return "social";
  return "other";
}

// ---------------------------------------------------------------------
// The Coach: rules are DATA. Wording can be overridden in Admin > Pulse.
// ---------------------------------------------------------------------
export const COACH_RULES = [
  { key: "no_contact", prio: 100, test: (m) => !m.hasWa && !m.hasPhone, msg: "Add your WhatsApp number so customers can reach you. This is the most important step.", go: "profile", cta: "Add my number" },
  { key: "no_items", prio: 95, test: (m) => m.items === 0, msg: "Add your first product or service. Pages with items get far more taps.", go: "items", cta: "Add an item" },
  { key: "waiting_people", prio: 90, test: (m) => m.waiting > 0, msg: "{waiting} people are waiting to hear from you. Upgrade your plan to reach them.", go: "plan", cta: "See plans" },
  { key: "views_no_taps", prio: 80, test: (m) => m.views >= 20 && m.taps === 0, msg: "Your page was seen {views} times but nobody tapped WhatsApp or Call. Add a clear first photo and one line about what you sell.", go: "profile", cta: "Improve my page" },
  { key: "no_logo", prio: 70, test: (m) => !m.hasLogo || !m.hasCover, msg: "Add your logo and cover photo. A page that looks complete earns trust at first sight.", go: "profile", cta: "Add photos" },
  { key: "no_followers", prio: 65, test: (m) => m.views >= 30 && m.followers === 0, msg: "People visit but nobody joined your Circle yet. Share your link and ask happy customers to join.", go: "circle", cta: "See my Circle" },
  { key: "stale_items", prio: 60, test: (m) => m.items > 0 && m.daysSinceItem != null && m.daysSinceItem >= 14, msg: "You haven't added anything for {days} days. A new item tells your Circle you are active.", go: "items", cta: "Add an item" },
  { key: "no_message", prio: 55, test: (m) => m.followers >= 5 && m.daysSinceMessage == null, msg: "You have {followers} people in your Circle. Send them a short message about something new.", go: "circle", cta: "Message my Circle" },
  { key: "no_reviews", prio: 50, test: (m) => m.views >= 30 && m.reviews === 0, msg: "Ask one happy customer to leave a review. Reviews build trust fast.", go: "profile", cta: "Share my page" },
  { key: "good_week", prio: 20, test: (m) => m.prevViews >= 10 && m.views > m.prevViews * 1.2, msg: "Nice! Visits are up {pct}% on the period before. Keep adding items to keep this going.", go: "items", cta: "Add an item" }
];
let ovCache = { at: 0, map: null };
async function overrides(env) {
  if (ovCache.map && Date.now() - ovCache.at < 60000) return ovCache.map;
  const map = {}; try { const { results } = await env.DB.prepare("SELECT key, message, enabled FROM coach_rules LIMIT 100").all(); for (const r of results) map[r.key] = r; } catch (e) { /* table not created yet */ }
  ovCache = { at: Date.now(), map }; return map;
}
const fill = (t, m) => String(t || "").replace(/\{(\w+)\}/g, (x, k) => (m[k] == null ? "" : String(m[k])));
export async function pickAdvice(env, S, pid, m, now = Date.now()) {
  const ov = await overrides(env), on = COACH_RULES.filter((r) => !(ov[r.key] && Number(ov[r.key].enabled) === 0) && r.test(m)).sort((a, b) => b.prio - a.prio);
  if (!on.length) return null;
  let chosen = on[0], st = null;
  try { st = (await env.DB.prepare("SELECT rule_key, shown_at FROM coach_state WHERE profile_id = ?").bind(pid).all()).results[0]; } catch (e) { /* no table */ }
  if (st && now - parseSql(st.shown_at) < S.coach_week_days * DAY) { const keep = on.find((r) => r.key === st.rule_key); if (keep) chosen = keep; }
  if (!st || st.rule_key !== chosen.key) { try { await env.DB.prepare("INSERT INTO coach_state (profile_id, rule_key, shown_at) VALUES (?, ?, ?) ON CONFLICT(profile_id) DO UPDATE SET rule_key = excluded.rule_key, shown_at = excluded.shown_at").bind(pid, chosen.key, sqlTime(now)).run(); } catch (e) { /* advice still shows */ } }
  const text = (ov[chosen.key] && ov[chosen.key].message) || chosen.msg;
  return { key: chosen.key, text: fill(text, m), go: chosen.go, cta: chosen.cta };
}

// ---------------------------------------------------------------------
// Gathering one brand's numbers (a handful of small, indexed reads)
// ---------------------------------------------------------------------
const sum = (rows, k) => rows.reduce((a, r) => a + (Number(r[k]) || 0), 0);
export async function gather(env, br, days, now = Date.now()) {
  const q = async (sql, ...b) => { try { return (await env.DB.prepare(sql).bind(...b).all()).results; } catch (e) { return []; } };
  const start = dayOf(now - (days - 1) * DAY), prevStart = dayOf(now - (2 * days - 1) * DAY);
  const rows = await q("SELECT day, views, wa, calls, inquiries, pviews, v_google, v_social, v_biziplex, v_direct, v_other FROM brand_daily WHERE profile_id = ? AND day >= ? ORDER BY day", br.id, prevStart);
  const cur = rows.filter((r) => r.day >= start), prev = rows.filter((r) => r.day < start);
  const fs = await q("SELECT status, COUNT(*) AS n FROM follows WHERE profile_id = ? GROUP BY status", br.id), by = {}; for (const r of fs) by[r.status] = r.n;
  const newPeople = await q("SELECT date(created_at) AS d, COUNT(*) AS n FROM follows WHERE profile_id = ? AND status != 'left' AND created_at >= ? GROUP BY d", br.id, start + " 00:00:00");
  const rv = await q("SELECT COUNT(*) AS n FROM brand_reviews WHERE profile_id = ? AND moderation_status = 'approved'", br.id);
  const it = await q("SELECT COUNT(*) AS n, MAX(created_at) AS last FROM products WHERE profile_id = ? AND is_active = 1 AND is_draft = 0", br.id);
  const pr = await q("SELECT logo_url, cover_url, whatsapp_number, phone_number FROM profiles WHERE id = ?", br.id);
  const lastMsg = await q("SELECT created_at FROM notify_jobs WHERE profile_id = ? AND kind = 'brand_message' ORDER BY id DESC LIMIT 1", br.id);
  const p = pr[0] || {}, last = it[0] && it[0].last ? parseSql(it[0].last) : null;
  const m = { views: sum(cur, "views"), wa: sum(cur, "wa"), calls: sum(cur, "calls"), inquiries: sum(cur, "inquiries"), pviews: sum(cur, "pviews"), prevViews: sum(prev, "views"),
    followers: (by.active || 0), waiting: (by.waiting || 0), newPeople: newPeople.reduce((a, r) => a + r.n, 0), reviews: Number((rv[0] || {}).n) || 0, items: Number((it[0] || {}).n) || 0,
    daysSinceItem: last ? Math.floor((now - last) / DAY) : null, daysSinceMessage: lastMsg[0] ? Math.floor((now - parseSql(lastMsg[0].created_at)) / DAY) : null,
    hasWa: !!p.whatsapp_number, hasPhone: !!p.phone_number, hasLogo: !!p.logo_url, hasCover: !!p.cover_url };
  m.taps = m.wa + m.calls; m.days = m.daysSinceItem; m.pct = m.prevViews ? Math.round((m.views / m.prevViews - 1) * 100) : 0;
  const byDay = new Map(cur.map((r) => [r.day, r])), npDay = new Map(newPeople.map((r) => [r.d, r.n])), series = [];
  for (let i = days - 1; i >= 0; i--) { const d = dayOf(now - i * DAY), r = byDay.get(d) || {}; series.push({ day: d, views: r.views || 0, wa: r.wa || 0, calls: r.calls || 0, inquiries: r.inquiries || 0, people: npDay.get(d) || 0 }); }
  const sources = { google: sum(cur, "v_google"), social: sum(cur, "v_social"), biziplex: sum(cur, "v_biziplex"), direct: sum(cur, "v_direct"), other: sum(cur, "v_other") };
  return { m, series, sources };
}
const recap = (m, label) => (m.views || m.taps || m.newPeople) ? `${label} BiziPlex brought you ${m.views} visit${m.views === 1 ? "" : "s"}, ${m.taps} tap${m.taps === 1 ? "" : "s"} on WhatsApp or Call and ${m.newPeople} new ${m.newPeople === 1 ? "person" : "people"} in your Circle.` : "";
const PERIODS = [[7, "7 days"], [28, "28 days"], [90, "3 months"], [180, "6 months"], [365, "1 year"]];

// ---------------------------------------------------------------------
// Reports: staggered by brand so no night has one giant spike
// ---------------------------------------------------------------------
async function reportBatch(env, S, kind, mod, bucket, now, room) {
  const name = "rep_" + kind, today = dayOf(now), out = { sent: 0, looked: 0 };
  const cur = (await env.DB.prepare("SELECT value, day FROM job_cursor WHERE name = ?").bind(name).all()).results[0];
  let cursor = cur && cur.day === today ? Number(cur.value) : 0;
  const { results } = await env.DB.prepare("SELECT p.rowid AS rid, p.id, p.owner_id, p.business_name, p.slug, p.tier_id, p.max_products FROM profiles p WHERE p.is_active = 1 AND p.moderation_status = 'approved' AND p.rowid > ? AND (p.rowid % ?) = ? ORDER BY p.rowid LIMIT ?").bind(cursor, mod, bucket, room).all();
  const days = kind === "weekly" ? 7 : 30;
  for (const br of results) {
    cursor = br.rid; out.looked++;
    try {
      const { limits } = await getProfileLimits(env, br); if (!Number(limits["report_" + kind])) continue;
      const g = await gather(env, br, days, now); if (!g.m.views && !g.m.newPeople) continue;
      const adv = await pickAdvice(env, S, br.id, g.m, now);
      await notifyUser(env, br.owner_id, "report_" + kind, { brand: br.business_name, views: g.m.views, taps: g.m.taps, people: g.m.newPeople, tip: adv ? "Tip: " + adv.text : "" }, { url: `/studio/${encodeURIComponent(br.slug)}/perf` });
      out.sent++;
      await env.DB.prepare("DELETE FROM brand_daily WHERE profile_id = ? AND day < ?").bind(br.id, dayOf(now - 400 * DAY)).run();
    } catch (e) { console.error("Report failed for one brand (others continue):", e); }
  }
  await env.DB.prepare("INSERT INTO job_cursor (name, value, day) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value, day = excluded.day").bind(name, cursor, today).run();
  return out;
}
export async function runReportsNightly(env, opts = {}) {
  const S = await getSettings(env); if (!S.perf_reports_enabled) return { processed: 0, skipped: "reports are switched off" };
  const now = opts.now || Date.now(), d = new Date(now), out = { processed: 0, sent: 0, errors: 0 };
  try { const w = await reportBatch(env, S, "weekly", 7, d.getUTCDay(), now, S.perf_reports_per_run); out.processed += w.looked; out.sent += w.sent; } catch (e) { out.errors++; console.error("Weekly reports failed:", e); }
  if (d.getUTCDate() === 1) { try { const m = await reportBatch(env, S, "monthly", 1, 0, now, S.perf_reports_per_run); out.processed += m.looked; out.sent += m.sent; } catch (e) { out.errors++; console.error("Monthly reports failed:", e); } }
  return out;
}

// ---------------------------------------------------------------------
// APIs
// ---------------------------------------------------------------------
const hits = new Map();
export async function routePerfApi(request, env, ctx, url) {
  const path = url.pathname, method = request.method;
  if (!path.startsWith("/api/perf/") && !path.startsWith("/api/admin/pulse") && !path.startsWith("/api/admin/coach")) return null;
  try {
    if (path.startsWith("/api/admin/")) {
      if (!isAdminRequest(request, env)) return fail("Not authorized.", 401);
      const q = async (sql, ...b) => { try { return (await env.DB.prepare(sql).bind(...b).all()).results; } catch (e) { return []; } }, c = async (sql, ...b) => Number(((await q(sql, ...b))[0] || {}).n) || 0;
      if (method === "GET" && path === "/api/admin/pulse") {
        const now = Date.now(), today = dayOf(now), ym = new Date(now).toISOString().slice(0, 7);
        const usage = await q("SELECT channel, SUM(n) AS n FROM notify_usage WHERE ym = ? GROUP BY channel", ym), jobs = await q("SELECT status, COUNT(*) AS n FROM notify_jobs GROUP BY status");
        return json({ ok: true, brands: await c("SELECT COUNT(*) AS n FROM profiles WHERE is_active = 1 AND moderation_status = 'approved'"), activeToday: await c("SELECT COUNT(*) AS n FROM brand_daily WHERE day = ?", today), viewsToday: await c("SELECT COALESCE(SUM(views), 0) AS n FROM brand_daily WHERE day = ?", today), tapsToday: await c("SELECT COALESCE(SUM(wa + calls), 0) AS n FROM brand_daily WHERE day = ?", today),
          circles: await c("SELECT COUNT(*) AS n FROM follows WHERE status = 'active'"), waiting: await c("SELECT COUNT(*) AS n FROM follows WHERE status = 'waiting'"), people: { phones: await c("SELECT COUNT(*) AS n FROM push_subs"), telegram: await c("SELECT COUNT(*) AS n FROM telegram_links"), withAlerts: await c("SELECT COUNT(*) AS n FROM notify_prefs WHERE push_on = 1 OR telegram_on = 1 OR email_on = 1") },
          alertsThisMonth: usage, failedAlerts: await c("SELECT COUNT(*) AS n FROM notify_outbox WHERE status = 'dead'"), waitingAlerts: await c("SELECT COUNT(*) AS n FROM notify_outbox WHERE status = 'pending'"), jobs, topAdvice: await q("SELECT rule_key AS k, COUNT(*) AS n FROM coach_state GROUP BY rule_key ORDER BY n DESC LIMIT 8") });
      }
      if (method === "GET" && path === "/api/admin/coach") { const ov = await overrides(env); return json({ ok: true, rules: COACH_RULES.map((r) => ({ key: r.key, prio: r.prio, builtin: r.msg, message: (ov[r.key] && ov[r.key].message) || "", enabled: !(ov[r.key] && Number(ov[r.key].enabled) === 0) })) }); }
      if (method === "PUT" && path === "/api/admin/coach") {
        const b = await readJson(request), key = String(b.key || ""); if (!COACH_RULES.some((r) => r.key === key)) return fail("Unknown advice.");
        const msg = String(b.message || "").replace(/[\u0000-\u001F<>]/g, " ").trim().slice(0, 240);
        await env.DB.prepare("INSERT INTO coach_rules (key, message, enabled) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET message = excluded.message, enabled = excluded.enabled").bind(key, msg || null, b.enabled === 0 || b.enabled === false || b.enabled === "0" ? 0 : 1).run();
        ovCache = { at: 0, map: null }; return json({ success: true });
      }
      return fail("Unknown request.", 404);
    }
    if (method === "POST" && path === "/api/perf/track") {               // a tap on WhatsApp or Call (sent by the page itself)
      const o = request.headers.get("Origin"); if (o) { try { if (new URL(o).hostname !== url.hostname) return new Response(null, { status: 204 }); } catch (e) { return new Response(null, { status: 204 }); } }
      const b = await readJson(request), kind = b.kind === "call" ? "calls" : b.kind === "wa" ? "wa" : null; if (!kind) return new Response(null, { status: 204 });
      let pid = /^[A-Za-z0-9-]{8,64}$/.test(String(b.pid || "")) ? String(b.pid) : null;
      if (!pid && /^[A-Za-z0-9-]{8,64}$/.test(String(b.product || ""))) { const { results } = await env.DB.prepare("SELECT profile_id FROM products WHERE id = ?").bind(String(b.product)).all(); pid = results[0] && results[0].profile_id; }
      if (!pid) return new Response(null, { status: 204 });
      const ip = request.headers.get("CF-Connecting-IP") || "x", k = ip + "|" + pid, t = Date.now(), h = (hits.get(k) || []).filter((x) => t - x < 60000);
      if (h.length >= 12) return new Response(null, { status: 204 }); h.push(t); hits.set(k, h); if (hits.size > 5000) hits.clear();
      const { results: ok } = await env.DB.prepare("SELECT 1 FROM profiles WHERE id = ? AND is_active = 1").bind(pid).all();
      if (ok.length) ctx.waitUntil(bump(env, pid, { [kind]: 1 }));
      return new Response(null, { status: 204 });
    }
    if (method === "GET" && path === "/api/perf/overview") {
      const uid = await sessionUser(request, env); if (!uid) return fail("Please sign in.", 401);
      const pid = String(url.searchParams.get("profile_id") || ""), { results } = await env.DB.prepare("SELECT id, slug, business_name, tier_id, max_products FROM profiles WHERE id = ? AND owner_id = ?").bind(pid, uid).all();
      const br = results[0]; if (!br) return fail("Not your profile.", 403);
      const S = await getSettings(env), { limits } = await getProfileLimits(env, br), hv = Number(limits.analytics_history_days), maxDays = hv < 0 ? 365 : Number.isFinite(hv) ? Math.max(7, hv) : 7;
      let days = Number(url.searchParams.get("days")) || 28; if (!PERIODS.some((p) => p[0] === days)) days = 28; if (days > maxDays) days = PERIODS.filter((p) => p[0] <= maxDays).pop()[0];
      const g = await gather(env, br, days, Date.now()), advice = await pickAdvice(env, S, br.id, g.m);
      const label = days === 7 ? "This week" : days === 28 ? "In the last 28 days" : "In this period";
      return json({ ok: true, days, periods: PERIODS.map((p) => ({ days: p[0], label: p[1], locked: p[0] > maxDays })), totals: g.m, series: g.series, sources: g.sources, advice, recap: recap(g.m, label) });
    }
  } catch (err) { console.error("Perf API failed:", err); return fail("Something went wrong on our side. Please try again.", 500); }
  return null;
}

