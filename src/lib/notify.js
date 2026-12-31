// =====================================================================
// BIZIPLEX — src/lib/notify.js   (Round 12B: the Voice)
// One engine that decides WHO hears WHAT, on WHICH channel, at WHICH hour, and never spams.
//   event -> rules (consent, quiet hours, daily cap, plan allowance) -> planner (best channel, fallbacks)
//         -> adapter (phone alert, Telegram, email) -> ledger (sent / skipped / failed / retried)
// Laws it follows (from the Round 12 blueprint):
//   * the in-app feed is built WHEN a person opens it (one write per announcement, not per follower)
//   * alerts that need a delivery per person are sent in small batches, with a hard limit on database and network calls per run,
//     so it works on Workers Free today and simply goes faster on Workers Paid (raise two settings)
//   * every limit, hour, wording and switch is a setting or a table row you edit in Admin
//   * a failing channel is paused for a while and the next one is used; a failed alert is tried again, then recorded
// =====================================================================
import { verifySessionToken } from "./auth.js";
import { isAdminRequest } from "./security.js";
import { getSettings, getCatalog, tierOfPlan, sqlTime, parseSql, DAY } from "./plan-engine.js";
import { getProfileLimits } from "./plans.js";
import { sendPush, generateVapidKeys, b64uEncode, b64uDecode } from "./webpush.js";
import { sealToken, openToken } from "./crypto-box.js";
import { checkText } from "./moderation.js";

const te = new TextEncoder();
const json = (d, s = 200, h = {}) => new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json", "cache-control": "private, no-store", ...h } });
const fail = (m, s = 400) => json({ error: m }, s);
const cookie = (req, n) => { const m = (req.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${n}=([^;]+)`)); return m ? m[1] : null; };
const sessionUser = async (req, env) => { const t = cookie(req, "liyog_session"); return t ? await verifySessionToken(env, t) : null; };
const sameOrigin = (req) => { const o = req.headers.get("Origin"); if (!o) return true; try { return new URL(o).hostname === new URL(req.url).hostname; } catch (e) { return false; } };
const readJson = async (req) => { try { const t = await req.text(); return t.length > 20000 ? {} : JSON.parse(t || "{}"); } catch (e) { return {}; } };
const clean = (x, n) => String(x == null ? "" : x).replace(/[\u0000-\u0008\u000B-\u001F<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
const CHANNELS = ["push", "telegram", "email"];
const parseChannels = (csv) => String(csv || "").split(",").map((c) => c.trim()).filter((c) => CHANNELS.includes(c));
const chunk = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
const ymOf = (ms) => new Date(ms).toISOString().slice(0, 7);

// ---------------------------------------------------------------------
// The wording of automatic messages. Rows in notify_templates (edited on Admin > Messages) win over these.
// ---------------------------------------------------------------------
export const DEFAULT_TEMPLATES = {
  item_new:      { label: "A brand adds a new item (sent to its Circle)", title_tpl: "{brand}", body_tpl: "New: {item}{price}", channels: "push,telegram,email", important: 0 },
  first_item:    { label: "A brand's first item goes live", title_tpl: "Your first item is live 🎉", body_tpl: "{item} is now on your page. Share your link so people can see it.", channels: "push,telegram,email", important: 1 },
  first_review:  { label: "A brand gets its first review", title_tpl: "You got your first review ⭐", body_tpl: "Someone reviewed {brand}. Reply to say thank you.", channels: "push,telegram,email", important: 1 },
  trial_ending:  { label: "A free trial is about to end", title_tpl: "Your free trial ends in {days} day(s)", body_tpl: "Keep {plan} so all your items stay visible to customers.", channels: "email,push,telegram", important: 1 },
  plan_ending:   { label: "A plan that does not renew by itself is about to end", title_tpl: "Your {plan} plan ends in {days} day(s)", body_tpl: "Renew now so nothing is hidden from your customers.", channels: "email,push,telegram", important: 1 },
  payment_ok:    { label: "A payment is received", title_tpl: "Payment received", body_tpl: "Thank you. Your {plan} plan is active until {until}.", channels: "email,push,telegram", important: 1 },
  earnings:      { label: "A BiziPartner earns", title_tpl: "You earned {amount}", body_tpl: "{brand} chose a paid plan. It becomes ready to cash out after the safety wait.", channels: "email,push,telegram", important: 1 },
  brand_message: { label: "A brand sends a message to its Circle", title_tpl: "{brand}", body_tpl: "{text}", channels: "push,telegram,email", important: 0 },
  report_weekly: { label: "Weekly report for a brand owner", title_tpl: "Your week on BiziPlex", body_tpl: "{views} visits, {taps} taps on WhatsApp or Call and {people} new people in your Circle. {tip}", channels: "email,push,telegram", important: 0 },
  report_monthly:{ label: "Monthly report for a brand owner", title_tpl: "Your month on BiziPlex", body_tpl: "This month BiziPlex brought {brand} {views} visits, {taps} taps and {people} new people. {tip}", channels: "email,push,telegram", important: 0 },
  digest:        { label: "\"What you missed\" for people who have been away", title_tpl: "What you missed", body_tpl: "{count} new update(s) from brands in your Circle, including {brand}.", channels: "email,telegram,push", important: 0 }
};
let tplCache = { at: 0, rows: null };
export async function loadTemplates(env, fresh = false) {
  if (!fresh && tplCache.rows && Date.now() - tplCache.at < 60000) return tplCache.rows;
  const out = {}; for (const [k, v] of Object.entries(DEFAULT_TEMPLATES)) out[k] = { kind: k, enabled: 1, ...v };
  try { const { results } = await env.DB.prepare("SELECT kind, label, title_tpl, body_tpl, channels, enabled, important FROM notify_templates LIMIT 100").all(); for (const r of results) out[r.kind] = { ...(out[r.kind] || {}), ...r }; } catch (e) { /* table not created yet: built-in wording */ }
  tplCache = { at: Date.now(), rows: out };
  return out;
}
export const clearTemplateCache = () => { tplCache = { at: 0, rows: null }; };
export const renderTpl = (t, vars) => String(t || "").replace(/\{(\w+)\}/g, (m, k) => (vars[k] == null ? "" : String(vars[k]))).replace(/\s+/g, " ").replace(/\(s\)/g, (m) => m).trim();

// ---------------------------------------------------------------------
// Keeping count of database and network calls (Workers Free allows 50 per run, Paid 1000)
// ---------------------------------------------------------------------
export function meter(env, max, fetchFn) {
  const b = { used: 0, max };
  const wrap = (st) => ({ __raw: st, bind: (...a) => wrap(st.bind(...a)), all() { b.used++; return st.all(); }, run() { b.used++; return st.run(); }, first() { b.used++; return st.first(); } });
  const DB = { prepare: (sql) => wrap(env.DB.prepare(sql)), batch(stmts) { b.used++; return env.DB.batch(stmts.map((s) => s.__raw || s)); } };
  const f = fetchFn || ((...a) => fetch(...a));
  return { env: { ...env, DB }, b, left: () => b.max - b.used, fetch: (...a) => { b.used++; return f(...a); } };
}

// ---------------------------------------------------------------------
// Small helpers: time zones, quiet hours, safe links
// ---------------------------------------------------------------------
export function localParts(ms, tzMin) { const d = new Date(ms + tzMin * 60000); return { h: d.getUTCHours(), day: d.toISOString().slice(0, 10) }; }
export function inQuiet(h, from, to) { if (from == null || to == null || from === to) return false; return from < to ? (h >= from && h < to) : (h >= from || h < to); }
export function quietEnds(ms, tzMin, to) { const loc = ms + tzMin * 60000, d = new Date(loc); let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), to, 0, 0); if (t <= loc) t += DAY; return t - tzMin * 60000; }
const absUrl = (origin, u) => { const x = String(u || "/updates"); return /^https?:\/\//i.test(x) ? x : origin + (x.startsWith("/") ? x : "/" + x); };
const maskEmail = (e) => { const [a, d] = String(e || "").split("@"); return d ? a.slice(0, 1) + "***@" + d : ""; };

// ---------------------------------------------------------------------
// Unsubscribe links (signed, so nobody can switch off someone else's emails)
// ---------------------------------------------------------------------
async function mac(env, msg) {
  const key = await crypto.subtle.importKey("raw", te.encode(String(env.ADMIN_SECRET || "") + "|unsub"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64uEncode(new Uint8Array(await crypto.subtle.sign("HMAC", key, te.encode(msg))).slice(0, 16));
}
export async function unsubToken(env, uid, type = "email") { return `${b64uEncode(te.encode(uid))}.${type}.${await mac(env, uid + "|" + type)}`; }
export async function readUnsubToken(env, token) {
  const p = String(token || "").split("."); if (p.length !== 3 || !["email", "all"].includes(p[1]) || !env.ADMIN_SECRET) return null;
  let uid; try { uid = new TextDecoder().decode(b64uDecode(p[0])); } catch (e) { return null; }
  const want = await mac(env, uid + "|" + p[1]); let d = want.length ^ p[2].length; for (let i = 0; i < Math.min(want.length, p[2].length); i++) d |= want.charCodeAt(i) ^ p[2].charCodeAt(i);
  return d === 0 ? { uid, type: p[1] } : null;
}

// ---------------------------------------------------------------------
// Adapters: phone alert, Telegram, email. Each returns { ok, gone?, error? } and never throws.
// ---------------------------------------------------------------------
let vapidCache = { at: 0, v: null };
export async function getVapid(env, { fresh = false } = {}) {
  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) return { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY };
  if (!fresh && vapidCache.v && Date.now() - vapidCache.at < 300000) return vapidCache.v;
  try {
    const { results } = await env.DB.prepare("SELECT value FROM app_settings WHERE key = 'vapid_keys'").all();
    if (results[0] && results[0].value) { const o = JSON.parse(results[0].value); const v = { publicKey: o.pub, privateKey: await openToken(env, o.priv) }; if (v.publicKey && v.privateKey) { vapidCache = { at: Date.now(), v }; return v; } }
  } catch (e) { /* none yet */ }
  return null;
}
async function createVapid(env) {
  const k = await generateVapidKeys(), priv = await sealToken(env, k.privateKey), value = JSON.stringify({ pub: k.publicKey, priv });
  await env.DB.batch([env.DB.prepare("UPDATE app_settings SET value = ? WHERE key = 'vapid_keys'").bind(value), env.DB.prepare("INSERT INTO app_settings (key, value) SELECT 'vapid_keys', ? WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'vapid_keys')").bind(value)]);
  vapidCache = { at: 0, v: null };
  return k.publicKey;
}
const emailReady = (env, S) => !!env.ADMIN_SECRET && ((S.notify_email_provider === "resend" && !!env.RESEND_API_KEY) || (S.notify_email_provider === "cloudflare" && !!env[S.notify_email_binding] && typeof env[S.notify_email_binding].send === "function"));

export function emailHtml({ title, body, url, button, unsubUrl, logo }) {
  const e = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return `<!doctype html><html><body style="margin:0;background:#F2F5F3;font-family:Arial,Helvetica,sans-serif;color:#0F1419"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px"><table role="presentation" width="100%" style="max-width:520px;background:#fff;border-radius:16px;overflow:hidden"><tr><td style="padding:22px 24px 6px"><img src="${e(logo)}" width="36" height="36" alt="BiziPlex" style="vertical-align:middle;border-radius:8px"> <strong style="font-size:17px;vertical-align:middle;margin-left:6px">BiziPlex</strong></td></tr><tr><td style="padding:10px 24px 4px"><h1 style="margin:0;font-size:21px;line-height:1.3">${e(title)}</h1></td></tr><tr><td style="padding:6px 24px 18px;font-size:15.5px;line-height:1.6;color:#33403a">${e(body)}</td></tr>${url ? `<tr><td style="padding:0 24px 26px"><a href="${e(url)}" style="display:inline-block;background:#00A94F;color:#fff;text-decoration:none;font-weight:bold;padding:13px 26px;border-radius:999px">${e(button || "Open")}</a></td></tr>` : ""}<tr><td style="padding:14px 24px;background:#F7F9F8;font-size:12px;color:#6b776f">You are getting this because you use BiziPlex.${unsubUrl ? ` <a href="${e(unsubUrl)}" style="color:#6b776f">Stop these emails</a>` : ""}</td></tr></table></td></tr></table></body></html>`;
}
async function sendEmail(ctx, to, msg, uid) {
  const { env, S, m } = ctx, origin = ctx.origin;
  const unsub = msg.important ? "" : `${origin}/unsubscribe?t=${encodeURIComponent(await unsubToken(env, uid, "email"))}`;
  const link = absUrl(origin, msg.url), html = emailHtml({ title: msg.title, body: msg.body, url: link, button: msg.button, unsubUrl: unsub, logo: origin + "/brand/logo-mark.png" });
  const text = `${msg.title}\n\n${msg.body || ""}\n\n${link}${unsub ? `\n\nStop these emails: ${unsub}` : ""}`;
  try {
    if (S.notify_email_provider === "resend") {
      const headers = unsub ? { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } : {};
      const r = await m.fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" }, body: JSON.stringify({ from: S.notify_email_from, to: [to], subject: msg.title, html, text, headers }) });
      if (r.ok) return { ok: true };
      let d = {}; try { d = await r.json(); } catch (e) { /* */ }
      return { ok: false, error: `email ${r.status}: ${String(d.message || "").slice(0, 80)}`, hard: r.status === 400 || r.status === 422 };
    }
    ctx.m.b.used++;   // the binding call is a service call too
    await env[S.notify_email_binding].send({ to, from: S.notify_email_from, subject: msg.title, html, text });
    return { ok: true };
  } catch (e) { return { ok: false, error: "email: " + String((e && (e.code || e.message)) || e).slice(0, 90) }; }
}
async function sendTelegram(ctx, chatId, msg) {
  try {
    const text = `${msg.title}\n${msg.body || ""}\n${absUrl(ctx.origin, msg.url)}`.slice(0, 3800);
    const r = await ctx.m.fetch(`https://api.telegram.org/bot${ctx.env.TELEGRAM_BOT_TOKEN}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: chatId, text }) });
    if (r.ok) return { ok: true };
    return { ok: false, gone: r.status === 403 || r.status === 400, error: "telegram " + r.status };
  } catch (e) { return { ok: false, error: "telegram: " + String((e && e.message) || e).slice(0, 80) }; }
}
async function sendPhone(ctx, subs, msg) {
  let last = { ok: false, error: "no phone" };
  for (const sub of subs.slice(0, 3)) {
    const r = await sendPush(sub, { title: msg.title, body: msg.body || "", url: absUrl(ctx.origin, msg.url), image: msg.image || undefined, tag: msg.brandId ? "bz-" + msg.brandId : "bz-" + (msg.kind || "n"), icon: ctx.origin + "/brand/icon-512.png" },
      { ...ctx.vapid, subject: ctx.S.notify_vapid_subject }, { fetchFn: (...a) => ctx.m.fetch(...a), urgency: msg.important ? "high" : "normal", topic: msg.brandId });
    if (r.gone) ctx.writes.push(ctx.env.DB.prepare("DELETE FROM push_subs WHERE id = ?").bind(sub.id));
    if (r.ok) return { ok: true };
    last = { ok: false, error: "phone " + (r.status || r.error || "failed"), gone: r.gone };
  }
  return last;
}

// ---------------------------------------------------------------------
// The planner: one person, one message
// ---------------------------------------------------------------------
function channelStatus(ctx, ch, r, msg) {
  const { S } = ctx, p = r.prefs || {};
  if (!S.notify_enabled || !S["notify_" + ch + "_enabled"]) return "off";
  const br = ctx.breaker[ch]; if (br && br.paused_until && br.paused_until > sqlTime(ctx.now)) return "paused";
  if (ch === "push") { if (!ctx.vapid || !r.subs.length) return "none"; }
  if (ch === "telegram") { if (!ctx.env.TELEGRAM_BOT_TOKEN || !r.tg) return "none"; }
  if (ch === "email") { if (!emailReady(ctx.env, S) || !r.email) return "none"; }
  if (!msg.important && !p[ch + "_on"]) return "noconsent";
  if (msg.quota) { const q = msg.quota[ch]; if (q && q.limit >= 0 && q.used >= q.limit) return "quota"; }
  return null;
}
function recordBreaker(ctx, ch, ok, error) {
  const cur = ctx.breaker[ch] || { channel: ch, fails: 0, paused_until: null, last_error: null };
  if (ok) { if (cur.fails) { cur.fails = 0; cur.paused_until = null; ctx.breaker[ch] = cur; ctx.breakerDirty.add(ch); } return; }
  cur.fails++; cur.last_error = String(error || "").slice(0, 100);
  if (cur.fails >= ctx.S.notify_breaker_fails) { cur.paused_until = sqlTime(ctx.now + ctx.S.notify_breaker_minutes * 60000); cur.fails = 0; }
  ctx.breaker[ch] = cur; ctx.breakerDirty.add(ch);
}
function queueLater(ctx, r, msg, whenMs, status, error, tries) {
  const db = ctx.env.DB;
  if (msg.outboxId) ctx.writes.push(db.prepare("UPDATE notify_outbox SET status = ?, not_before = ?, tries = ?, last_error = ? WHERE id = ?").bind(status, sqlTime(whenMs), tries, error ? String(error).slice(0, 160) : null, msg.outboxId));
  else ctx.writes.push(db.prepare("INSERT INTO notify_outbox (user_id, job_id, kind, title, body, url, image_url, brand_id, channels, important, not_before, tries, status, last_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .bind(r.user_id, msg.jobId || null, msg.kind || "message", msg.title, msg.body || null, msg.url || null, msg.image || null, msg.brandId || null, msg.channels.join(","), msg.important ? 1 : 0, sqlTime(whenMs), tries, status, error ? String(error).slice(0, 160) : null));
}
/** Returns { status: sent | skipped | deferred | failed | retry, channel?, reason? } */
export async function deliver(ctx, r, msg) {
  const { S, now } = ctx, p = r.prefs || {}, tz = Number.isFinite(p.tz_min) ? p.tz_min : 60, lp = localParts(now, tz);
  if (!msg.important) {
    if (p.paused || p.unsub_all) return { status: "skipped", reason: "optout" };
    const from = p.quiet_from == null ? S.notify_quiet_from : p.quiet_from, to = p.quiet_to == null ? S.notify_quiet_to : p.quiet_to;
    if (inQuiet(lp.h, from, to)) { queueLater(ctx, r, msg, quietEnds(now, tz, to), "pending", null, msg.tries || 0); return { status: "deferred" }; }
    const st = r.state, used = st && st.day === lp.day ? st.sent : 0, plat = S.notify_daily_cap_user;
    const cap = p.daily_max > 0 ? (plat > 0 ? Math.min(p.daily_max, plat) : p.daily_max) : plat;
    if (cap > 0 && used >= cap) return { status: "skipped", reason: "cap" };
    if (msg.brandId && st && st.day === lp.day && String(st.brands || "").split(",").includes(msg.brandId)) return { status: "skipped", reason: "dup" };
  }
  let attempted = false, lastErr = "", reason = "nochannel";
  for (const ch of msg.channels) {
    const why = channelStatus(ctx, ch, r, msg);
    if (why) { if (why === "quota") reason = "quota"; else if (reason !== "quota" && why === "noconsent") reason = "optout"; continue; }
    attempted = true;
    const res = ch === "push" ? await sendPhone(ctx, r.subs, msg) : ch === "telegram" ? await sendTelegram(ctx, r.tg, msg) : await sendEmail(ctx, r.email, msg, r.user_id);
    if (res.ok) {
      recordBreaker(ctx, ch, true);
      if (msg.quota && msg.quota[ch]) { msg.quota[ch].used++; ctx.usage[ch] = (ctx.usage[ch] || 0) + 1; }
      const st = r.state && r.state.day === lp.day ? r.state : { day: lp.day, sent: 0, brands: "" };
      const brands = String(st.brands || "").split(",").filter(Boolean); if (msg.brandId && !brands.includes(msg.brandId)) brands.push(msg.brandId);
      r.state = { day: lp.day, sent: st.sent + (msg.important ? 0 : 1), brands: brands.slice(-20).join(",") };
      ctx.stateDirty.add(r.user_id);
      if (msg.outboxId) ctx.writes.push(ctx.env.DB.prepare("UPDATE notify_outbox SET status = 'done', last_error = NULL WHERE id = ?").bind(msg.outboxId));
      return { status: "sent", channel: ch };
    }
    lastErr = res.error || "failed";
    if (res.gone && ch === "telegram") { ctx.writes.push(ctx.env.DB.prepare("DELETE FROM telegram_links WHERE user_id = ?").bind(r.user_id), ctx.env.DB.prepare("UPDATE notify_prefs SET telegram_on = 0 WHERE user_id = ?").bind(r.user_id)); r.tg = null; }
    else recordBreaker(ctx, ch, false, lastErr);
  }
  if (!attempted) { if (msg.outboxId) ctx.writes.push(ctx.env.DB.prepare("UPDATE notify_outbox SET status = 'done', last_error = ? WHERE id = ?").bind("skipped: " + reason, msg.outboxId)); return { status: "skipped", reason }; }
  const tries = (msg.tries || 0) + 1;
  if (tries <= S.notify_retry_max) { queueLater(ctx, r, msg, now + S.notify_retry_minutes * 60000, "pending", lastErr, tries); return { status: "retry", error: lastErr }; }
  queueLater(ctx, r, msg, now, "dead", lastErr, tries);
  return { status: "failed", error: lastErr };
}

// ---------------------------------------------------------------------
// Loading the people for one batch (4 reads, however many people)
// ---------------------------------------------------------------------
async function loadRecipients(ctx, ids) {
  const out = new Map(); if (!ids.length) return out;
  const db = ctx.env.DB, ph = ids.map(() => "?").join(",");
  const { results: us } = await db.prepare(`SELECT u.id AS user_id, u.email, np.push_on, np.telegram_on, np.email_on, np.quiet_from, np.quiet_to, np.tz_min, np.daily_max, np.paused, np.unsub_all, np.user_id AS has_prefs FROM users u LEFT JOIN notify_prefs np ON np.user_id = u.id WHERE u.id IN (${ph})`).bind(...ids).all();
  for (const u of us) out.set(u.user_id, { user_id: u.user_id, email: u.email, prefs: u.has_prefs ? u : null, subs: [], tg: null, state: null });
  const { results: ps } = await db.prepare(`SELECT id, user_id, endpoint, p256dh, auth FROM push_subs WHERE user_id IN (${ph})`).bind(...ids).all();
  for (const s of ps) { const r = out.get(s.user_id); if (r) r.subs.push(s); }
  const { results: tg } = await db.prepare(`SELECT user_id, chat_id FROM telegram_links WHERE user_id IN (${ph})`).bind(...ids).all();
  for (const t of tg) { const r = out.get(t.user_id); if (r) r.tg = t.chat_id; }
  const { results: st } = await db.prepare(`SELECT user_id, day, sent, brands FROM notify_user_state WHERE user_id IN (${ph})`).bind(...ids).all();
  for (const s of st) { const r = out.get(s.user_id); if (r) r.state = s; }
  return out;
}

async function flush(ctx) {
  const db = ctx.env.DB, list = [...ctx.writes];
  for (const uid of ctx.stateDirty) { const s = ctx.rc.get(uid) && ctx.rc.get(uid).state; if (s) list.push(db.prepare("INSERT INTO notify_user_state (user_id, day, sent, brands, last_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET day = excluded.day, sent = excluded.sent, brands = excluded.brands, last_at = excluded.last_at").bind(uid, s.day, s.sent, s.brands, sqlTime(ctx.now))); }
  for (const [ch, n] of Object.entries(ctx.usage)) if (n > 0 && ctx.usageProfile) list.push(db.prepare("INSERT INTO notify_usage (profile_id, ym, channel, n) VALUES (?, ?, ?, ?) ON CONFLICT(profile_id, ym, channel) DO UPDATE SET n = n + excluded.n").bind(ctx.usageProfile, ymOf(ctx.now), ch, n));
  for (const ch of ctx.breakerDirty) { const b = ctx.breaker[ch]; list.push(db.prepare("INSERT INTO notify_channel_state (channel, fails, paused_until, last_error, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(channel) DO UPDATE SET fails = excluded.fails, paused_until = excluded.paused_until, last_error = excluded.last_error, updated_at = excluded.updated_at").bind(ch, b.fails, b.paused_until, b.last_error, sqlTime(ctx.now))); }
  ctx.writes = []; ctx.stateDirty.clear(); ctx.usage = {}; ctx.breakerDirty.clear();
  for (const part of chunk(list, 40)) await db.batch(part);
}

async function makeCtx(env, S, { maxBudget, fetchFn, origin, now = Date.now() }) {
  const m = meter(env, maxBudget || S.notify_budget_per_run, fetchFn);
  const ctx = { env: m.env, rawEnv: env, m, S, now, origin: origin || "https://biziplex.com", writes: [], rc: new Map(), stateDirty: new Set(), usage: {}, usageProfile: null, breaker: {}, breakerDirty: new Set(), vapid: null, sends: 0, maxSends: S.notify_sends_per_run };
  try { const { results } = await ctx.env.DB.prepare("SELECT channel, fails, paused_until, last_error FROM notify_channel_state LIMIT 10").all(); for (const r of results) ctx.breaker[r.channel] = r; } catch (e) { /* none yet */ }
  if (S.notify_push_enabled) ctx.vapid = await getVapid(ctx.rawEnv);
  return ctx;
}
const stopNow = (ctx) => ctx.sends >= ctx.maxSends || ctx.m.left() < 8;

// ---------------------------------------------------------------------
// Working through the waiting alerts (quiet-hour delays, retries, personal messages)
// ---------------------------------------------------------------------
async function processOutbox(ctx) {
  const { results: rows } = await ctx.env.DB.prepare("SELECT * FROM notify_outbox WHERE status = 'pending' AND not_before <= ? ORDER BY id LIMIT ?").bind(sqlTime(ctx.now), Math.max(1, Math.min(ctx.maxSends, 40))).all();
  if (!rows.length) return { sent: 0, rows: 0 };
  const rc = await loadRecipients(ctx, [...new Set(rows.map((r) => r.user_id))]); for (const [k, v] of rc) ctx.rc.set(k, v);
  let sent = 0, n = 0;
  for (const row of rows) {
    if (stopNow(ctx)) break; n++;
    const r = ctx.rc.get(row.user_id); if (!r) { ctx.writes.push(ctx.env.DB.prepare("UPDATE notify_outbox SET status = 'dead', last_error = 'person not found' WHERE id = ?").bind(row.id)); continue; }
    const msg = { outboxId: row.id, jobId: row.job_id, kind: row.kind, title: row.title, body: row.body, url: row.url, image: row.image_url, brandId: row.brand_id, channels: parseChannels(row.channels), important: !!row.important, tries: row.tries };
    const res = await deliver(ctx, r, msg);
    if (res.status === "sent") { sent++; ctx.sends++; }
    else if (res.status === "retry" || res.status === "failed") ctx.sends++;
  }
  return { sent, rows: n };
}

// ---------------------------------------------------------------------
// Working through one sending job (a brand announcement or an admin broadcast)
// ---------------------------------------------------------------------
export function audienceSql(audience, cat) {
  const a = String(audience || "all"), B = [];
  if (a === "all") return { where: "1 = 1", binds: B };
  if (a === "owners") return { where: "EXISTS (SELECT 1 FROM profiles p WHERE p.owner_id = u.id)", binds: B };
  if (a === "free") return { where: "EXISTS (SELECT 1 FROM profiles p WHERE p.owner_id = u.id AND p.tier_id IS NULL) AND NOT EXISTS (SELECT 1 FROM profiles p WHERE p.owner_id = u.id AND p.tier_id IS NOT NULL)", binds: B };
  let m;
  if ((m = a.match(/^plan:([a-z0-9_]{2,24})$/))) { const t = tierOfPlan(cat, m[1]); if (!t) return null; return { where: "EXISTS (SELECT 1 FROM profiles p WHERE p.owner_id = u.id AND p.tier_id = ?)", binds: [t] }; }
  if ((m = a.match(/^country:([A-Za-z]{2})$/))) return { where: "u.country_code = ?", binds: [m[1].toUpperCase()] };
  if ((m = a.match(/^category:([a-z0-9_-]{1,40})$/))) return { where: "EXISTS (SELECT 1 FROM profiles p WHERE p.owner_id = u.id AND p.business_category = ?)", binds: [m[1]] };
  if ((m = a.match(/^brand:([a-z0-9-]{2,30})$/))) return { where: "EXISTS (SELECT 1 FROM profiles p WHERE p.owner_id = u.id AND p.slug = ?)", binds: [m[1]] };
  return null;
}
async function loadQuota(ctx, profileId) {
  const { results: pr } = await ctx.env.DB.prepare("SELECT id, tier_id, max_products FROM profiles WHERE id = ?").bind(profileId).all();
  if (!pr[0]) return null;
  const { limits } = await getProfileLimits(ctx.env, pr[0]);
  if (!Number(limits.followers_notifiable)) return null;
  const { results } = await ctx.env.DB.prepare("SELECT channel, n FROM notify_usage WHERE profile_id = ? AND ym = ?").bind(profileId, ymOf(ctx.now)).all();
  const used = {}; for (const r of results) used[r.channel] = r.n;
  const q = {}; for (const ch of CHANNELS) { const v = Number(limits["notify_" + ch + "_per_month"]); q[ch] = { limit: Number.isFinite(v) ? v : 0, used: used[ch] || 0 }; }
  return q;
}
async function processJob(ctx, job, cat) {
  const stats = job.stats ? JSON.parse(job.stats) : { sent: {}, skipped: {}, failed: 0, deferred: 0, reached: 0, considered: 0 };
  const bump = (o, k) => { o[k] = (o[k] || 0) + 1; };
  let cursor = job.cursor, done = false, note = job.note || null;
  const channels = parseChannels(job.channels), important = !!job.important;
  let quota = null;
  const isBrand = job.kind !== "broadcast";
  if (isBrand) {
    quota = await loadQuota(ctx, job.profile_id);
    if (!quota) { done = true; note = "This plan does not include alerts to followers (they still see it in their feed)."; }
    else ctx.usageProfile = job.profile_id;
  }
  const aud = job.kind === "broadcast" ? audienceSql(job.audience, cat) : null;
  if (job.kind === "broadcast" && !aud) { done = true; note = "Unknown audience"; }
  while (!done && !stopNow(ctx)) {
    const size = Math.max(1, Math.min(40, ctx.maxSends - ctx.sends + 5));
    let page;
    if (isBrand) {
      ({ results: page } = await ctx.env.DB.prepare("SELECT f.id AS cur, f.user_id FROM follows f JOIN notify_prefs np ON np.user_id = f.user_id WHERE f.profile_id = ? AND f.status = 'active' AND f.muted = 0 AND f.id > ? AND (np.push_on = 1 OR np.telegram_on = 1 OR np.email_on = 1) ORDER BY f.id LIMIT ?").bind(job.profile_id, cursor, size).all());
    } else {
      const join = important ? "LEFT JOIN" : "JOIN", consent = important ? "" : " AND (np.push_on = 1 OR np.telegram_on = 1 OR np.email_on = 1)";
      ({ results: page } = await ctx.env.DB.prepare(`SELECT u.rowid AS cur, u.id AS user_id FROM users u ${join} notify_prefs np ON np.user_id = u.id WHERE u.rowid > ? AND ${aud.where}${consent} ORDER BY u.rowid LIMIT ?`).bind(cursor, ...aud.binds, size).all());
    }
    if (!page.length) { done = true; break; }
    const rc = await loadRecipients(ctx, page.map((p) => p.user_id)); for (const [k, v] of rc) ctx.rc.set(k, v);
    let processedAll = true;
    for (const row of page) {
      if (stopNow(ctx)) { processedAll = false; break; }
      const r = ctx.rc.get(row.user_id); cursor = row.cur; if (!r) continue;
      stats.considered++;
      const msg = { jobId: job.id, kind: job.kind === "broadcast" ? "broadcast" : job.kind === "brand_message" ? "brand_message" : "item_new", title: job.title, body: job.body, url: job.url, image: job.image_url, brandId: job.profile_id || null, channels, important, quota };
      const res = await deliver(ctx, r, msg);
      if (res.status === "sent") { ctx.sends++; stats.reached++; stats.sent[res.channel] = (stats.sent[res.channel] || 0) + 1; }
      else if (res.status === "deferred") stats.deferred++;
      else if (res.status === "skipped") bump(stats.skipped, res.reason);
      else { stats.failed++; ctx.sends++; }
    }
    if (processedAll && page.length < size) { done = true; }
    if (!processedAll) break;
  }
  const status = done ? "done" : "running";
  ctx.writes.push(ctx.env.DB.prepare("UPDATE notify_jobs SET cursor = ?, stats = ?, status = ?, note = ?, lease_until = NULL, finished_at = ? WHERE id = ?").bind(cursor, JSON.stringify(stats), status, note, done ? sqlTime(ctx.now) : null, job.id));
  return { jobId: job.id, done, stats };
}

/** One run: waiting alerts first, then one sending job. Called every few minutes by the cron, and right after something is announced. */
export async function runNotifyQueue(env, opts = {}) {
  const S = await getSettings(env);
  if (!S.notify_enabled) return { processed: 0, skipped: "alerts are switched off" };
  const ctx = await makeCtx(env, S, opts), out = { processed: 0, sent: 0, errors: 0 };
  try {
    const ob = await processOutbox(ctx); out.sent += ob.sent; out.processed += ob.rows;
    if (!stopNow(ctx)) {
      const { results: jobs } = await ctx.env.DB.prepare("SELECT * FROM notify_jobs WHERE status IN ('queued','running') AND not_before <= ? AND (lease_until IS NULL OR lease_until < ?) ORDER BY id LIMIT 1").bind(sqlTime(ctx.now), sqlTime(ctx.now)).all();
      const job = jobs[0];
      if (job) {
        const lease = await ctx.env.DB.prepare("UPDATE notify_jobs SET lease_until = ?, status = 'running', started_at = COALESCE(started_at, ?) WHERE id = ? AND status IN ('queued','running') AND (lease_until IS NULL OR lease_until < ?)").bind(sqlTime(ctx.now + S.notify_lease_secs * 1000), sqlTime(ctx.now), job.id, sqlTime(ctx.now)).run();
        if (lease.meta && lease.meta.changes === 1) {
          const cat = await getCatalog(ctx.env), before = ctx.sends;
          try { const r = await processJob(ctx, job, cat); out.processed++; out.sent += ctx.sends - before; out.job = r; }
          catch (e) { out.errors++; console.error("Alert job failed:", e); ctx.writes.push(ctx.env.DB.prepare("UPDATE notify_jobs SET lease_until = NULL, note = ? WHERE id = ?").bind(String((e && e.message) || e).slice(0, 120), job.id)); }
        }
      }
    }
  } catch (e) { out.errors++; console.error("Alert run failed:", e); }
  try { await flush(ctx); } catch (e) { out.errors++; console.error("Alert ledger could not be saved:", e); }
  out.calls = ctx.m.b.used; out.budget = ctx.m.b.max;
  return out;
}

// ---------------------------------------------------------------------
// Making things happen: announcements, personal messages, broadcasts
// ---------------------------------------------------------------------
export async function notifyUser(env, userId, kind, vars = {}, { url = null, important } = {}) {
  try {
    const T = (await loadTemplates(env))[kind]; if (!T || !T.enabled || !userId) return { skipped: true };
    const title = renderTpl(T.title_tpl, vars), body = renderTpl(T.body_tpl, vars), imp = important == null ? !!T.important : !!important;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO inbox (user_id, kind, title, body, url) VALUES (?, ?, ?, ?, ?)").bind(userId, kind, title, body, url),
      env.DB.prepare("INSERT INTO notify_outbox (user_id, kind, title, body, url, channels, important, not_before, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')").bind(userId, kind, title, body, url, T.channels, imp ? 1 : 0, sqlTime(Date.now()))
    ]);
    return { ok: true };
  } catch (e) { console.error("notifyUser failed (non-fatal):", e); return { error: true }; }
}
async function once(env, key) { try { const r = await env.DB.prepare("INSERT OR IGNORE INTO notify_once (key) VALUES (?)").bind(key).run(); return !!(r.meta && r.meta.changes === 1); } catch (e) { return false; } }

export async function onItemPublished(env, productId, { run = true, origin } = {}) {
  try {
    const S = await getSettings(env); if (!S.notify_enabled) return { skipped: "off" };
    const { results } = await env.DB.prepare(
      `SELECT pr.id, pr.profile_id, pr.name, pr.slug, pr.price_display, pr.image_url, pr.is_active, pr.is_draft, pr.admin_hidden, pr.plan_hidden,
              p.slug AS bslug, p.business_name, p.owner_id, p.moderation_status, p.suspended_at, p.is_active AS pactive
       FROM products pr JOIN profiles p ON p.id = pr.profile_id WHERE pr.id = ?`).bind(productId).all();
    const x = results[0];
    if (!x || !x.is_active || x.is_draft || x.admin_hidden || x.plan_hidden || !x.pactive || x.moderation_status !== "approved" || x.suspended_at) return { skipped: "not live" };
    const { results: cnt } = await env.DB.prepare("SELECT COUNT(*) AS n FROM products WHERE profile_id = ? AND is_active = 1 AND is_draft = 0").bind(x.profile_id).all();
    if (Number(cnt[0].n) === 1 && await once(env, "first_item:" + x.profile_id)) await notifyUser(env, x.owner_id, "first_item", { item: x.name, brand: x.business_name }, { url: `/product/${encodeURIComponent(x.slug || x.id)}/${encodeURIComponent(x.bslug)}` });
    if (!S.notify_announce_items) return { skipped: "announcements off" };
    const { results: bp } = await env.DB.prepare("SELECT announce_items FROM brand_notify_prefs WHERE profile_id = ?").bind(x.profile_id).all();
    if (bp[0] && !bp[0].announce_items) return { skipped: "brand turned it off" };
    const day = sqlTime(Date.now()).slice(0, 10) + " 00:00:00";
    const { results: today } = await env.DB.prepare("SELECT COUNT(*) AS n FROM brand_events WHERE profile_id = ? AND created_at >= ?").bind(x.profile_id, day).all();
    if (Number(today[0].n) >= S.notify_brand_event_daily) return { skipped: "daily announcement limit" };
    const T = (await loadTemplates(env)).item_new;
    const title = renderTpl(T.title_tpl, { brand: x.business_name, item: x.name }), body = renderTpl(T.body_tpl, { brand: x.business_name, item: x.name, price: x.price_display ? " · " + x.price_display : "" });
    const url = `/product/${encodeURIComponent(x.slug || x.id)}/${encodeURIComponent(x.bslug)}`;
    const ins = await env.DB.prepare("INSERT OR IGNORE INTO brand_events (profile_id, kind, ref_id, title, body, image_url, url) VALUES (?, 'item_new', ?, ?, ?, ?, ?)").bind(x.profile_id, x.id, title, body, x.image_url || null, url).run();
    if (!(ins.meta && ins.meta.changes === 1)) return { skipped: "already announced" };
    await env.DB.prepare("DELETE FROM brand_events WHERE profile_id = ? AND id NOT IN (SELECT id FROM brand_events WHERE profile_id = ? ORDER BY id DESC LIMIT ?)").bind(x.profile_id, x.profile_id, S.notify_feed_keep_per_brand).run();
    if (!T.enabled) return { ok: true, feed: true };
    await env.DB.prepare("INSERT INTO notify_jobs (kind, ref_id, profile_id, title, body, url, image_url, audience, channels, important, created_by) VALUES ('brand_event', ?, ?, ?, ?, ?, ?, ?, ?, 0, 'auto')").bind(x.id, x.profile_id, title, body, url, x.image_url || null, "followers:" + x.profile_id, T.channels).run();
    if (run) { try { await runNotifyQueue(env, { origin, maxBudget: Math.min(S.notify_budget_per_run, 30) }); } catch (e) { /* the 5-minute run will pick it up */ } }
    return { ok: true, feed: true, job: true };
  } catch (e) { console.error("onItemPublished failed (non-fatal):", e); return { error: true }; }
}
export async function notifyFirstReview(env, profileId) {
  try {
    const { results } = await env.DB.prepare("SELECT COUNT(*) AS n FROM brand_reviews WHERE profile_id = ? AND moderation_status = 'approved'").bind(profileId).all();
    if (Number(results[0].n) !== 1 || !(await once(env, "first_review:" + profileId))) return;
    const { results: p } = await env.DB.prepare("SELECT owner_id, business_name, slug FROM profiles WHERE id = ?").bind(profileId).all();
    if (p[0]) await notifyUser(env, p[0].owner_id, "first_review", { brand: p[0].business_name }, { url: `/b/${encodeURIComponent(p[0].slug)}` });
  } catch (e) { console.error("notifyFirstReview failed (non-fatal):", e); }
}

export async function audienceCount(env, audience, important) {
  const cat = await getCatalog(env), a = audienceSql(audience, cat); if (!a) return null;
  const q = async (extra, join) => Number(((await env.DB.prepare(`SELECT COUNT(*) AS n FROM users u ${join} WHERE ${a.where}${extra}`).bind(...a.binds).all()).results[0] || {}).n) || 0;
  const total = await q("", "");
  const optedIn = await q(" AND (np.push_on = 1 OR np.telegram_on = 1 OR np.email_on = 1)", "JOIN notify_prefs np ON np.user_id = u.id");
  return { total, reachable: important ? total : optedIn, optedIn };
}
async function createBroadcast(env, b, S) {
  const title = clean(b.title, 80), body = clean(b.body, 400), audience = String(b.audience || "all").trim();
  let url = clean(b.url, 200); if (url && !/^(\/[^\s]*|https:\/\/[^\s]+)$/.test(url)) return { error: "A link must start with / or https://" };
  if (!title || !body) return { error: "Write a title and a message." };
  const channels = parseChannels((Array.isArray(b.channels) ? b.channels : []).join(",")), inapp = !!b.inapp;
  if (!channels.length && !inapp) return { error: "Choose at least one way to send it." };
  const cat = await getCatalog(env); if (!audienceSql(audience, cat)) return { error: "Choose who should get it." };
  const when = b.when ? Date.parse(String(b.when).replace(" ", "T") + (String(b.when).length <= 16 ? ":00Z" : "")) : Date.now();
  if (!Number.isFinite(when)) return { error: "The date and time look wrong." };
  let jobId = null;
  if (channels.length) { const r = await env.DB.prepare("INSERT INTO notify_jobs (kind, title, body, url, audience, channels, important, not_before, created_by) VALUES ('broadcast', ?, ?, ?, ?, ?, ?, ?, 'admin')").bind(title, body, url || null, audience, channels.join(","), b.important ? 1 : 0, sqlTime(Math.max(when, Date.now() - 1000))).run(); jobId = r.meta && r.meta.last_row_id; }
  let board = false;
  const boardAud = audience === "owners" ? "all" : audience;   // the Studio board is only ever seen by brand owners
  if (inapp && /^(all|free|plan:[a-z0-9_]{2,24}|brand:[a-z0-9-]{2,30})$/.test(boardAud)) {
    try { await env.DB.prepare("INSERT INTO board_messages (title, body, link_url, link_label, audience, starts_at, ends_at, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, 1)").bind(title, body, url || null, url ? "Open" : null, boardAud, sqlTime(when), sqlTime(when + 14 * DAY)).run(); board = true; } catch (e) { /* board table missing */ }
  }
  return { ok: true, jobId, board };
}

// ---------------------------------------------------------------------
// Nightly: reminders, "what you missed", clean-up (all bounded)
// ---------------------------------------------------------------------
export async function runNotifyNightly(env, opts = {}) {
  const S = await getSettings(env), out = { reminders: 0, digests: 0, pruned: 0 };
  if (!S.notify_enabled) return { skipped: "alerts are switched off" };
  const m = meter(env, Math.min(S.notify_budget_per_run, 24)), db = m.env.DB, now = opts.now || Date.now();
  try {   // trial and plan endings (once per threshold)
    const cat = await getCatalog(m.env);
    for (const d of [3, 1]) {
      if (m.left() < 12) break;
      const lo = sqlTime(now + (d - 1) * DAY), hi = sqlTime(now + d * DAY);
      const { results: tr } = await db.prepare("SELECT p.id, p.owner_id, p.business_name, pp.trial_tier_id FROM profile_plan pp JOIN profiles p ON p.id = pp.profile_id WHERE pp.trial_tier_id IS NOT NULL AND pp.paused_at IS NULL AND pp.trial_ends_at > ? AND pp.trial_ends_at <= ? LIMIT 40").bind(lo, hi).all();
      for (const t of tr) if (m.left() > 8 && await once(m.env, `trial_ending:${t.id}:${d}`)) { out.reminders++; await notifyUser(m.env, t.owner_id, "trial_ending", { days: d, plan: (cat.byTier[t.trial_tier_id] || {}).label || "your plan", brand: t.business_name }, { url: `/studio/${encodeURIComponent(t.id)}/plan` }); }
      const { results: sb } = await db.prepare("SELECT p.id, p.slug, p.owner_id, p.business_name, s.plan_id FROM subscriptions s JOIN profiles p ON p.id = s.profile_id WHERE s.status = 'active' AND s.auto_renew = 0 AND s.current_period_end > ? AND s.current_period_end <= ? LIMIT 40").bind(lo, hi).all();
      for (const t of sb) if (m.left() > 8 && await once(m.env, `plan_ending:${t.id}:${d}`)) { out.reminders++; await notifyUser(m.env, t.owner_id, "plan_ending", { days: d, plan: (cat.byId[t.plan_id] || {}).label || "paid", brand: t.business_name }, { url: `/studio/${encodeURIComponent(t.slug)}/plan` }); }
    }
  } catch (e) { console.error("Reminders failed:", e); }
  try {   // "what you missed" for people who have been away
    if (S.notify_digest_enabled && m.left() > 10) {
      const away = sqlTime(now - S.notify_digest_after_days * DAY), every = sqlTime(now - S.notify_digest_every_days * DAY), cutoff = sqlTime(now - S.notify_feed_days * DAY);
      const { results: who } = await db.prepare("SELECT user_id FROM notify_prefs WHERE (push_on = 1 OR telegram_on = 1 OR email_on = 1) AND paused = 0 AND unsub_all = 0 AND COALESCE(feed_seen_at, created_at) < ? AND COALESCE(digest_at, '2000-01-01') < ? LIMIT ?").bind(away, every, S.notify_digest_per_run).all();
      const T = (await loadTemplates(m.env)).digest;
      for (const w of who) {
        if (m.left() < 6 || !T.enabled) break;
        const { results: ev } = await db.prepare("SELECT e.title AS t, p.business_name AS b FROM brand_events e JOIN profiles p ON p.id = e.profile_id WHERE e.profile_id IN (SELECT profile_id FROM follows WHERE user_id = ? AND status != 'left' AND muted = 0) AND e.created_at > ? ORDER BY e.id DESC LIMIT 20").bind(w.user_id, cutoff).all();
        const stamp = db.prepare("UPDATE notify_prefs SET digest_at = ? WHERE user_id = ?").bind(sqlTime(now), w.user_id);
        if (!ev.length) { await stamp.run(); continue; }
        await db.batch([stamp, db.prepare("INSERT INTO notify_outbox (user_id, kind, title, body, url, channels, important, not_before, status) VALUES (?, 'digest', ?, ?, '/updates', ?, 0, ?, 'pending')").bind(w.user_id, renderTpl(T.title_tpl, {}), renderTpl(T.body_tpl, { count: ev.length, brand: ev[0].b }), T.channels, sqlTime(now))]);
        out.digests++;
      }
    }
  } catch (e) { console.error("Digest failed:", e); }
  try {   // clean-up, a bounded amount each night
    const feedCut = sqlTime(now - S.notify_feed_days * DAY), inboxCut = sqlTime(now - S.notify_inbox_days * DAY), failCut = sqlTime(now - S.notify_failed_keep_days * DAY), jobCut = sqlTime(now - 90 * DAY);
    const stmts = [
      db.prepare("DELETE FROM brand_events WHERE id IN (SELECT id FROM brand_events WHERE created_at < ? LIMIT 500)").bind(feedCut),
      db.prepare("DELETE FROM inbox WHERE id IN (SELECT id FROM inbox WHERE created_at < ? LIMIT 500)").bind(inboxCut),
      db.prepare("DELETE FROM notify_outbox WHERE id IN (SELECT id FROM notify_outbox WHERE status IN ('done','dead') AND not_before < ? LIMIT 500)").bind(failCut),
      db.prepare("DELETE FROM notify_jobs WHERE id IN (SELECT id FROM notify_jobs WHERE status IN ('done','failed','cancelled') AND created_at < ? LIMIT 200)").bind(jobCut),
      db.prepare("DELETE FROM telegram_codes WHERE expires_at < ?").bind(sqlTime(now)),
      db.prepare("DELETE FROM notify_once WHERE at < ?").bind(sqlTime(now - 400 * DAY)),
      db.prepare("DELETE FROM notify_user_state WHERE day < ?").bind(new Date(now - 3 * DAY).toISOString().slice(0, 10)),
      db.prepare("DELETE FROM notify_usage WHERE ym < ?").bind(ymOf(now - 400 * DAY))
    ];
    const res = await db.batch(stmts); out.pruned = res.reduce((a, r) => a + (Number(r && r.meta && r.meta.changes) || 0), 0);
  } catch (e) { console.error("Alert clean-up failed:", e); }
  out.processed = out.reminders + out.digests + out.pruned;
  return out;
}

// ---------------------------------------------------------------------
// The service worker: offline page (as before) + showing phone alerts when they arrive
// ---------------------------------------------------------------------
const SW_JS = `const V="bz-offline-v2",OFF="/offline";
self.addEventListener("install",e=>{e.waitUntil(caches.open(V).then(c=>c.add(new Request(OFF,{cache:"reload"}))).then(()=>self.skipWaiting()))});
self.addEventListener("activate",e=>{e.waitUntil(caches.keys().then(k=>Promise.all(k.filter(x=>x!==V).map(x=>caches.delete(x)))).then(()=>self.clients.claim()))});
self.addEventListener("fetch",e=>{const r=e.request;if(r.mode!=="navigate")return;e.respondWith(fetch(r).catch(()=>caches.match(OFF).then(x=>x||new Response("You are offline",{status:503,headers:{"content-type":"text/plain"}}))))});
self.addEventListener("push",e=>{let d={};try{d=e.data.json()}catch(_){d={title:"BiziPlex",body:e.data?e.data.text():""}}
e.waitUntil(self.registration.showNotification(d.title||"BiziPlex",{body:d.body||"",icon:d.icon||"/brand/icon-512.png",badge:"/brand/icon-512.png",image:d.image,tag:d.tag,renotify:false,data:{url:d.url||"/updates"}}))});
self.addEventListener("notificationclick",e=>{e.notification.close();const u=(e.notification.data&&e.notification.data.url)||"/updates";
e.waitUntil(self.clients.matchAll({type:"window",includeUncontrolled:true}).then(l=>{for(const c of l){if(c.url.indexOf(self.location.origin)===0&&"focus"in c){c.navigate(u);return c.focus()}}return self.clients.openWindow(u)}))});`;

// ---------------------------------------------------------------------
// The pages and APIs
// ---------------------------------------------------------------------
function unsubPage(title, body, token, done) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px;background:#F2F5F3;font-family:system-ui,Arial,sans-serif;color:#0F1419}.c{max-width:380px;background:#fff;border-radius:20px;padding:30px 24px;text-align:center;box-shadow:0 8px 26px rgba(0,0,0,.08)}h1{font-size:21px;margin:0 0 8px}p{color:#55615a;line-height:1.55;margin:0 0 20px}button{height:48px;padding:0 26px;border:0;border-radius:999px;background:#00A94F;color:#fff;font:700 15px system-ui;cursor:pointer}a{color:#00A94F;font-weight:700}</style></head><body><div class="c"><h1>${title}</h1><p>${body}</p>${done ? `<a href="/">Go to BiziPlex</a>` : `<form method="post" action="/unsubscribe?t=${encodeURIComponent(token)}"><button type="submit">Yes, stop these emails</button></form>`}</div></body></html>`, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
async function ensurePrefs(env, S, uid, patch = {}) {
  const cols = { push_on: 0, telegram_on: 0, email_on: 0, quiet_from: null, quiet_to: null, tz_min: null, daily_max: 0, paused: 0, unsub_all: 0 };
  await env.DB.prepare("INSERT OR IGNORE INTO notify_prefs (user_id, tz_min, created_at) VALUES (?, ?, ?)").bind(uid, Number.isFinite(patch.tz_min) ? patch.tz_min : 60, sqlTime(Date.now())).run();
  const keys = Object.keys(patch).filter((k) => k in cols && patch[k] !== undefined);
  if (keys.length) await env.DB.prepare(`UPDATE notify_prefs SET ${keys.map((k) => k + " = ?").join(", ")}, updated_at = ? WHERE user_id = ?`).bind(...keys.map((k) => patch[k]), sqlTime(Date.now()), uid).run();
}

async function ownedBrand(env, uid, pid) {
  if (!pid) return null;
  const { results } = await env.DB.prepare("SELECT id, slug, business_name, tier_id, max_products, moderation_status, suspended_at FROM profiles WHERE id = ? AND owner_id = ?").bind(pid, uid).all();
  return results[0] || null;
}
/** Plain numbers for the "Send to my Circle" screen. */
async function circleNumbers(env, S, br, now) {
  const q = async (sql, ...b) => Number(((await env.DB.prepare(sql).bind(...b).all()).results[0] || {}).n) || 0;
  const active = await q("SELECT COUNT(*) AS n FROM follows WHERE profile_id = ? AND status = 'active'", br.id);
  const waiting = await q("SELECT COUNT(*) AS n FROM follows WHERE profile_id = ? AND status = 'waiting'", br.id);
  const reachable = await q("SELECT COUNT(*) AS n FROM follows f JOIN notify_prefs np ON np.user_id = f.user_id WHERE f.profile_id = ? AND f.status = 'active' AND f.muted = 0 AND (np.push_on = 1 OR np.telegram_on = 1 OR np.email_on = 1)", br.id);
  const { limits } = await getProfileLimits(env, br), lim = Number(limits.circle_messages_per_month), limit = Number.isFinite(lim) ? lim : 0;
  const month = sqlTime(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1));
  const used = await q("SELECT COUNT(*) AS n FROM notify_jobs WHERE profile_id = ? AND kind = 'brand_message' AND created_at >= ?", br.id, month);
  return { active, waiting, reachable, limit, used, notifiable: !!Number(limits.followers_notifiable), enabled: !!S.notify_enabled };
}
const feedWhere = "e.profile_id IN (SELECT profile_id FROM follows WHERE user_id = ? AND status != 'left' AND muted = 0 ORDER BY updated_at DESC LIMIT ?)";

export async function routeNotifyApi(request, env, ctx, url) {
  const path = url.pathname, method = request.method;
  if (path === "/sw.js") return new Response(SW_JS, { headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-cache", "service-worker-allowed": "/" } });
  if (path === "/unsubscribe") {
    const t = url.searchParams.get("t"), who = await readUnsubToken(env, t);
    if (!who) return unsubPage("This link has expired", "Please open BiziPlex and change your alerts in the Alerts tab.", "", true);
    if (method === "POST") { await ensurePrefs(env, null, who.uid, who.type === "all" ? { email_on: 0, push_on: 0, telegram_on: 0, unsub_all: 1 } : { email_on: 0 }); return unsubPage("You're unsubscribed", "We won't email you these updates any more. You can turn them back on any time in the Alerts tab.", t, true); }
    return unsubPage("Stop these emails?", "You will still get important messages about your account and payments.", t, false);
  }
  if (path === "/api/notify/telegram/webhook" && method === "POST") {
    if (!env.TELEGRAM_BOT_TOKEN) return new Response("off", { status: 200 });
    const want = await tgSecret(env); if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== want) return new Response("no", { status: 401 });
    try {
      const u = await request.json(), msg = u.message || {}, chat = msg.chat && msg.chat.id, text = String(msg.text || "").trim();
      const say = (t) => fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: chat, text: t }) }).catch(() => {});
      if (chat && /^\/start\s+[A-Z0-9]{6,12}$/i.test(text)) {
        const code = text.split(/\s+/)[1].toUpperCase();
        const { results } = await env.DB.prepare("SELECT user_id FROM telegram_codes WHERE code = ? AND expires_at > ?").bind(code, sqlTime(Date.now())).all();
        if (results[0]) { const uid = results[0].user_id; await ensurePrefs(env, null, uid, { telegram_on: 1 }); await env.DB.batch([env.DB.prepare("INSERT INTO telegram_links (user_id, chat_id, username) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET chat_id = excluded.chat_id, username = excluded.username, linked_at = datetime('now')").bind(uid, String(chat), clean(msg.from && msg.from.username, 40) || null), env.DB.prepare("DELETE FROM telegram_codes WHERE code = ?").bind(code)]); ctx.waitUntil(say("You're connected to BiziPlex alerts ✅ We'll message you here when brands you follow post something new. Send /stop any time to turn this off.")); }
        else ctx.waitUntil(say("That link has expired. Please open BiziPlex and tap Telegram again."));
      } else if (chat && /^\/stop/i.test(text)) { await env.DB.batch([env.DB.prepare("DELETE FROM telegram_links WHERE chat_id = ?").bind(String(chat)), env.DB.prepare("UPDATE notify_prefs SET telegram_on = 0 WHERE user_id IN (SELECT user_id FROM telegram_links WHERE chat_id = ?)").bind(String(chat))]); ctx.waitUntil(say("Okay, Telegram alerts are off. You can turn them on again in BiziPlex.")); }
      else if (chat) ctx.waitUntil(say("Hi! I send BiziPlex alerts. To connect, open BiziPlex > Updates > Alerts and tap Telegram."));
    } catch (e) { console.error("Telegram webhook error:", e); }
    return new Response("ok", { status: 200 });
  }
  if (!path.startsWith("/api/notify/") && !path.startsWith("/api/admin/notify")) return null;
  try {
    // -------------------- admin --------------------
    if (path.startsWith("/api/admin/notify")) {
      if (!isAdminRequest(request, env)) return fail("Not authorized.", 401);
      return await adminApi(request, env, ctx, url);
    }
    const S = await getSettings(env);
    if (method === "GET" && path === "/api/notify/config") {
      const v = await getVapid(env);
      return json({ ok: true, enabled: !!S.notify_enabled, push: { enabled: !!S.notify_enabled && !!S.notify_push_enabled && !!v, publicKey: v ? v.publicKey : null }, telegram: { enabled: !!S.notify_enabled && !!S.notify_telegram_enabled && !!env.TELEGRAM_BOT_TOKEN && !!S.notify_telegram_bot, bot: S.notify_telegram_bot || null }, email: { enabled: !!S.notify_enabled && !!S.notify_email_enabled && emailReady(env, S) }, quiet: { from: S.notify_quiet_from, to: S.notify_quiet_to }, dailyCap: S.notify_daily_cap_user }, 200, { "cache-control": "public, max-age=60" });
    }
    if (method !== "GET" && !sameOrigin(request)) return fail("Not allowed", 403);
    const uid = await sessionUser(request, env);
    if (method === "GET" && path === "/api/notify/badge") {          // tiny: the red number on the header bell
      if (!uid) return json({ ok: true, n: 0, m: 0 });
      const nowB = Date.now(), cutoffB = sqlTime(nowB - S.notify_feed_days * DAY);
      const { results: pb } = await env.DB.prepare("SELECT feed_seen_at FROM notify_prefs WHERE user_id = ?").bind(uid).all();
      const sinceB = pb[0] && pb[0].feed_seen_at && pb[0].feed_seen_at > cutoffB ? pb[0].feed_seen_at : cutoffB;
      const { results: nb } = await env.DB.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM brand_events e WHERE ${feedWhere} AND e.created_at > ? LIMIT 100)`).bind(uid, S.notify_feed_brands, sinceB).all();
      const { results: mb } = await env.DB.prepare("SELECT COUNT(*) AS n FROM (SELECT 1 FROM inbox WHERE user_id = ? AND read_at IS NULL LIMIT 100)").bind(uid).all();
      return json({ ok: true, n: Number(nb[0].n), m: Number(mb[0].n) }, 200, { "cache-control": "private, max-age=30" });
    }
    if (!uid) return fail("Please sign in.", 401);
    const now = Date.now(), stamp = sqlTime(now);

    if (method === "POST" && path === "/api/notify/test") {          // "Send me a test": proves a channel really works
      const b = await readJson(request), ch = String(b.channel || "");
      if (!CHANNELS.includes(ch)) return fail("Choose phone, Telegram or email.");
      if (!(await once(env, `test:${uid}:${Math.floor(now / 30000)}`))) return fail("Please wait a few seconds before testing again.", 429);
      const c = await makeCtx(env, S, { origin: url.origin }), rc = await loadRecipients(c, [uid]), r = rc.get(uid); if (!r) return fail("Account not found.", 404); c.rc.set(uid, r);
      const res = await deliver(c, r, { kind: "test", title: "BiziPlex test ✓", body: "It works! This is how news from brands you follow will reach you.", url: "/updates", channels: [ch], important: true });
      await flush(c);
      const why = res.status === "sent" ? "" : res.reason === "nochannel" ? (ch === "push" ? "No phone is connected yet. Turn on phone alerts first." : ch === "telegram" ? "Telegram is not connected yet." : "Email isn't available yet.") : res.status === "retry" || res.status === "failed" ? "We tried but it didn't go through (" + String(res.error || "").slice(0, 60) + "). Please try again." : "Not sent.";
      return json({ success: res.status === "sent", message: why });
    }
    if (path === "/api/notify/circle/preview" && method === "GET") {
      const pid = String(url.searchParams.get("profile_id") || ""), br = await ownedBrand(env, uid, pid); if (!br) return fail("Not your profile.", 403);
      return json({ ok: true, ...(await circleNumbers(env, S, br, now)) });
    }
    if (path === "/api/notify/circle/sent" && method === "GET") {
      const pid = String(url.searchParams.get("profile_id") || ""), br = await ownedBrand(env, uid, pid); if (!br) return fail("Not your profile.", 403);
      const off = Math.max(0, Math.min(200, Number(url.searchParams.get("offset")) || 0));
      const { results } = await env.DB.prepare("SELECT id, kind, title, body, status, stats, note, created_at FROM notify_jobs WHERE profile_id = ? AND kind IN ('brand_event','brand_message') ORDER BY id DESC LIMIT 7 OFFSET ?").bind(pid, off).all();
      return json({ ok: true, items: results.slice(0, 6).map((j) => ({ ...j, stats: j.stats ? JSON.parse(j.stats) : null })), next: results.length > 6 ? off + 6 : null });
    }
    if (path === "/api/notify/circle/send" && method === "POST") {
      const b = await readJson(request), br = await ownedBrand(env, uid, String(b.profile_id || "")); if (!br) return fail("Not your profile.", 403);
      if (br.suspended_at || br.moderation_status !== "approved") return fail("Your brand can't send messages right now.", 403);
      const title = clean(b.title, 60), text = clean(b.body, 240);
      if (title.length < 3 || text.length < 5) return fail("Write a short title and a message (at least a few words).");
      if (!checkText(title + " " + text).passed) return fail("That message isn't allowed. Please rephrase it.", 422);
      const nums = await circleNumbers(env, S, br, now);
      if (nums.limit === 0) return fail("Messages to your Circle come with a paid plan. Your people still see your new items in their News.", 403);
      if (nums.limit > 0 && nums.used >= nums.limit) return fail(`You've sent ${nums.limit} message${nums.limit === 1 ? "" : "s"} this month, which is what your plan allows. Upgrade to send more.`, 403);
      const { results: recent } = await env.DB.prepare("SELECT COUNT(*) AS n FROM notify_jobs WHERE profile_id = ? AND kind = 'brand_message' AND created_at > ?").bind(br.id, sqlTime(now - 10 * 60000)).all();
      if (Number(recent[0].n) > 0) return fail("You just sent one. Please wait about 10 minutes before the next.", 429);
      const T = (await loadTemplates(env)).brand_message, ref = crypto.randomUUID(), link = `/b/${encodeURIComponent(br.slug)}`, body = `${title}. ${text}`;
      await env.DB.batch([
        env.DB.prepare("INSERT INTO brand_events (profile_id, kind, ref_id, title, body, url) VALUES (?, 'note', ?, ?, ?, ?)").bind(br.id, ref, br.business_name, body, link),
        env.DB.prepare("INSERT INTO notify_jobs (kind, ref_id, profile_id, title, body, url, audience, channels, important, created_by) VALUES ('brand_message', ?, ?, ?, ?, ?, ?, ?, 0, 'owner')").bind(ref, br.id, br.business_name, body, link, "followers:" + br.id, T.channels)
      ]);
      ctx.waitUntil(runNotifyQueue(env, { origin: url.origin, maxBudget: Math.min(S.notify_budget_per_run, 30) }));
      return json({ success: true, willAlert: nums.reachable, inNews: nums.active + nums.waiting, waiting: nums.waiting });
    }

    if (method === "GET" && path === "/api/notify/me") {
      const { results: pr } = await env.DB.prepare("SELECT * FROM notify_prefs WHERE user_id = ?").bind(uid).all();
      const { results: us } = await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(uid).all();
      const { results: pc } = await env.DB.prepare("SELECT COUNT(*) AS n FROM push_subs WHERE user_id = ?").bind(uid).all();
      const { results: tg } = await env.DB.prepare("SELECT username FROM telegram_links WHERE user_id = ?").bind(uid).all();
      const p = pr[0] || null, cutoff = sqlTime(now - S.notify_feed_days * DAY), since = p && p.feed_seen_at && p.feed_seen_at > cutoff ? p.feed_seen_at : cutoff;
      const { results: ur } = await env.DB.prepare(`SELECT COUNT(*) AS n FROM (SELECT 1 FROM brand_events e WHERE ${feedWhere} AND e.created_at > ? LIMIT 100)`).bind(uid, S.notify_feed_brands, since).all();
      const { results: ib } = await env.DB.prepare("SELECT COUNT(*) AS n FROM (SELECT 1 FROM inbox WHERE user_id = ? AND read_at IS NULL LIMIT 100)").bind(uid).all();
      return json({ ok: true, prefs: { push_on: p ? p.push_on : 0, telegram_on: p ? p.telegram_on : 0, email_on: p ? p.email_on : 0, quiet_from: p && p.quiet_from != null ? p.quiet_from : S.notify_quiet_from, quiet_to: p && p.quiet_to != null ? p.quiet_to : S.notify_quiet_to, daily_max: p ? p.daily_max : 0, paused: p ? p.paused : 0 }, platform: { dailyCap: S.notify_daily_cap_user },
        channels: { phones: Number(pc[0].n), telegram: tg[0] ? { username: tg[0].username || "connected" } : null, email: us[0] ? maskEmail(us[0].email) : "" }, unreadFeed: Number(ur[0].n), unreadInbox: Number(ib[0].n) });
    }
    if (method === "POST" && path === "/api/notify/prefs") {
      const b = await readJson(request), patch = {};
      for (const k of ["push_on", "telegram_on", "email_on", "paused"]) if (b[k] !== undefined) patch[k] = b[k] ? 1 : 0;
      for (const k of ["quiet_from", "quiet_to"]) if (b[k] !== undefined) { const n = Math.floor(Number(b[k])); if (!(n >= 0 && n <= 23)) return fail("Choose an hour from 0 to 23."); patch[k] = n; }
      if (b.daily_max !== undefined) { const n = Math.floor(Number(b.daily_max)); if (!(n >= 0 && n <= 50)) return fail("Choose a number from 0 to 50."); patch.daily_max = n; }
      if (b.tz_min !== undefined) { const n = Math.floor(Number(b.tz_min)); if (n >= -720 && n <= 840) patch.tz_min = n; }
      if (patch.email_on === 1 || patch.push_on === 1 || patch.telegram_on === 1) patch.unsub_all = 0;
      await ensurePrefs(env, S, uid, patch);
      return json({ success: true });
    }
    if (method === "POST" && path === "/api/notify/push/subscribe") {
      const b = await readJson(request), s = b.subscription || b, k = s.keys || {};
      let ok = false; try { ok = /^https:\/\//.test(s.endpoint) && String(s.endpoint).length < 600 && b64uDecode(k.p256dh).length === 65 && b64uDecode(k.auth).length >= 8; } catch (e) { ok = false; }
      if (!ok) return fail("That phone could not be set up for alerts.");
      await env.DB.prepare("INSERT INTO push_subs (user_id, endpoint, p256dh, auth, ua) VALUES (?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, fails = 0").bind(uid, s.endpoint, k.p256dh, k.auth, clean(request.headers.get("User-Agent"), 120)).run();
      const { results: c } = await env.DB.prepare("SELECT COUNT(*) AS n FROM push_subs WHERE user_id = ?").bind(uid).all();
      if (Number(c[0].n) > 5) await env.DB.prepare("DELETE FROM push_subs WHERE user_id = ? AND id NOT IN (SELECT id FROM push_subs WHERE user_id = ? ORDER BY id DESC LIMIT 5)").bind(uid, uid).run();
      await ensurePrefs(env, S, uid, { push_on: 1, unsub_all: 0, tz_min: Number.isFinite(Number(b.tz_min)) ? Math.floor(Number(b.tz_min)) : undefined });
      return json({ success: true });
    }
    if (method === "POST" && path === "/api/notify/push/unsubscribe") {
      const b = await readJson(request);
      if (b.endpoint) await env.DB.prepare("DELETE FROM push_subs WHERE user_id = ? AND endpoint = ?").bind(uid, String(b.endpoint)).run(); else await env.DB.prepare("DELETE FROM push_subs WHERE user_id = ?").bind(uid).run();
      await ensurePrefs(env, S, uid, { push_on: 0 });
      return json({ success: true });
    }
    if (method === "POST" && path === "/api/notify/telegram/code") {
      if (!S.notify_telegram_bot || !env.TELEGRAM_BOT_TOKEN) return fail("Telegram alerts aren't ready yet.");
      const code = Array.from(crypto.getRandomValues(new Uint8Array(8))).map((x) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[x % 32]).join("");
      await env.DB.batch([env.DB.prepare("DELETE FROM telegram_codes WHERE user_id = ?").bind(uid), env.DB.prepare("INSERT INTO telegram_codes (code, user_id, expires_at) VALUES (?, ?, ?)").bind(code, uid, sqlTime(now + 15 * 60000))]);
      return json({ success: true, link: `https://t.me/${S.notify_telegram_bot}?start=${code}` });
    }
    if (method === "POST" && path === "/api/notify/telegram/unlink") { await env.DB.batch([env.DB.prepare("DELETE FROM telegram_links WHERE user_id = ?").bind(uid), env.DB.prepare("UPDATE notify_prefs SET telegram_on = 0 WHERE user_id = ?").bind(uid)]); return json({ success: true }); }
    if (method === "GET" && path === "/api/notify/feed") {
      const off = Math.max(0, Math.min(500, Number(url.searchParams.get("offset")) || 0)), cutoff = sqlTime(now - S.notify_feed_days * DAY);
      const { results } = await env.DB.prepare(`SELECT e.id, e.kind, e.title, e.body, e.image_url, e.url, e.created_at, p.business_name AS brand, p.slug, p.logo_url FROM brand_events e JOIN profiles p ON p.id = e.profile_id WHERE ${feedWhere} AND e.created_at > ? ORDER BY e.id DESC LIMIT 21 OFFSET ?`).bind(uid, S.notify_feed_brands, cutoff, off).all();
      const { results: pr } = await env.DB.prepare("SELECT feed_seen_at FROM notify_prefs WHERE user_id = ?").bind(uid).all();
      return json({ ok: true, items: results.slice(0, 20), next: results.length > 20 ? off + 20 : null, seenAt: pr[0] ? pr[0].feed_seen_at : null });
    }
    if (method === "POST" && path === "/api/notify/feed/seen") { await ensurePrefs(env, S, uid, {}); await env.DB.prepare("UPDATE notify_prefs SET feed_seen_at = ? WHERE user_id = ?").bind(stamp, uid).run(); return json({ success: true }); }
    if (method === "GET" && path === "/api/notify/inbox") {
      const { results } = await env.DB.prepare("SELECT id, kind, title, body, url, created_at, read_at FROM inbox WHERE user_id = ? ORDER BY id DESC LIMIT 30").bind(uid).all();
      return json({ ok: true, items: results });
    }
    if (method === "POST" && path === "/api/notify/inbox/read") { await env.DB.prepare("UPDATE inbox SET read_at = ? WHERE user_id = ? AND read_at IS NULL").bind(stamp, uid).run(); return json({ success: true }); }
    if (method === "GET" && path === "/api/notify/brands") {
      const { results } = await env.DB.prepare("SELECT f.profile_id AS id, f.muted, p.business_name AS name, p.slug, p.logo_url FROM follows f JOIN profiles p ON p.id = f.profile_id WHERE f.user_id = ? AND f.status != 'left' ORDER BY f.updated_at DESC LIMIT 100").bind(uid).all();
      return json({ ok: true, brands: results });
    }
    if (method === "POST" && path === "/api/notify/mute") {
      const b = await readJson(request); await env.DB.prepare("UPDATE follows SET muted = ? WHERE user_id = ? AND profile_id = ?").bind(b.muted ? 1 : 0, uid, String(b.profile_id || "")).run(); return json({ success: true });
    }
    if (method === "GET" && path === "/api/notify/studio") {
      const pid = String(url.searchParams.get("profile_id") || ""), { results: pr } = await env.DB.prepare("SELECT id, tier_id, max_products FROM profiles WHERE id = ? AND owner_id = ?").bind(pid, uid).all();
      if (!pr[0]) return fail("Not your profile.", 403);
      const { limits } = await getProfileLimits(env, pr[0]);
      const { results: us } = await env.DB.prepare("SELECT channel, n FROM notify_usage WHERE profile_id = ? AND ym = ?").bind(pid, ymOf(now)).all(), used = {}; for (const r of us) used[r.channel] = r.n;
      const { results: bp } = await env.DB.prepare("SELECT announce_items FROM brand_notify_prefs WHERE profile_id = ?").bind(pid).all();
      const { results: jobs } = await env.DB.prepare("SELECT id, title, status, stats, note, created_at FROM notify_jobs WHERE profile_id = ? ORDER BY id DESC LIMIT 8").bind(pid).all();
      const { results: fc } = await env.DB.prepare("SELECT COUNT(*) AS n FROM follows WHERE profile_id = ? AND status != 'left'").bind(pid).all();
      const { results: inbox } = await env.DB.prepare("SELECT id, kind, title, body, url, created_at, read_at FROM inbox WHERE user_id = ? ORDER BY id DESC LIMIT 20").bind(uid).all();
      const lim = (k) => { const v = Number(limits["notify_" + k + "_per_month"]); return Number.isFinite(v) ? v : 0; };
      return json({ ok: true, enabled: !!S.notify_enabled, notifiable: !!Number(limits.followers_notifiable), announce: bp[0] ? !!bp[0].announce_items : true, announceAllowed: !!S.notify_announce_items, followers: Number(fc[0].n),
        usage: CHANNELS.map((c) => ({ channel: c, used: used[c] || 0, limit: lim(c) })), jobs: jobs.map((j) => ({ ...j, stats: j.stats ? JSON.parse(j.stats) : null })), inbox });
    }
    if (method === "POST" && path === "/api/notify/studio/prefs") {
      const b = await readJson(request), { results: pr } = await env.DB.prepare("SELECT id FROM profiles WHERE id = ? AND owner_id = ?").bind(String(b.profile_id || ""), uid).all();
      if (!pr[0]) return fail("Not your profile.", 403);
      await env.DB.prepare("INSERT INTO brand_notify_prefs (profile_id, announce_items) VALUES (?, ?) ON CONFLICT(profile_id) DO UPDATE SET announce_items = excluded.announce_items").bind(pr[0].id, b.announce ? 1 : 0).run();
      return json({ success: true });
    }
  } catch (err) { console.error("Notify API failed:", err); return fail("Something went wrong on our side. Please try again.", 500); }
  return null;
}
async function tgSecret(env) { const h = new Uint8Array(await crypto.subtle.digest("SHA-256", te.encode("tg|" + env.TELEGRAM_BOT_TOKEN))); return Array.from(h).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 40); }

async function adminApi(request, env, ctx, url) {
  const path = url.pathname, method = request.method, S = await getSettings(env, { fresh: true }), now = Date.now();
  if (method === "GET" && path === "/api/admin/notify") {
    const q = async (sql, ...b) => { try { return (await env.DB.prepare(sql).bind(...b).all()).results; } catch (e) { return []; } };
    const v = await getVapid(env), c1 = async (sql) => Number(((await q(sql))[0] || {}).n) || 0;
    const templates = Object.values(await loadTemplates(env, true));
    return json({ ok: true, enabled: !!S.notify_enabled,
      channels: { push: { ready: !!v, publicKey: v ? v.publicKey : null, phones: await c1("SELECT COUNT(*) AS n FROM push_subs") }, telegram: { botSet: !!S.notify_telegram_bot, tokenSet: !!env.TELEGRAM_BOT_TOKEN, linked: await c1("SELECT COUNT(*) AS n FROM telegram_links") }, email: { provider: S.notify_email_provider, ready: emailReady(env, S), from: S.notify_email_from, adminSecret: !!env.ADMIN_SECRET } },
      breaker: await q("SELECT channel, fails, paused_until, last_error FROM notify_channel_state"), templates,
      jobs: (await q("SELECT id, kind, title, audience, channels, status, stats, note, created_by, created_at, not_before FROM notify_jobs ORDER BY id DESC LIMIT 20")).map((j) => ({ ...j, stats: j.stats ? JSON.parse(j.stats) : null })),
      queued: await c1("SELECT COUNT(*) AS n FROM notify_outbox WHERE status = 'pending'"), failed: await q("SELECT id, user_id, kind, title, channels, tries, last_error, not_before FROM notify_outbox WHERE status = 'dead' ORDER BY id DESC LIMIT 30"),
      people: { withAlerts: await c1("SELECT COUNT(*) AS n FROM notify_prefs WHERE push_on = 1 OR telegram_on = 1 OR email_on = 1") } });
  }
  if (method === "PUT" && path === "/api/admin/notify-template") {
    const b = await readJson(request), kind = String(b.kind || ""); if (!/^[a-z_]{3,30}$/.test(kind)) return fail("Unknown message.");
    const title = clean(b.title_tpl, 120), body = clean(b.body_tpl, 400), ch = parseChannels(b.channels).join(",");
    if (!title || !body || !ch) return fail("Write a title, a message and choose at least one channel.");
    const label = clean(b.label || (DEFAULT_TEMPLATES[kind] || {}).label || kind, 100);
    await env.DB.prepare("INSERT INTO notify_templates (kind, label, title_tpl, body_tpl, channels, enabled, important, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(kind) DO UPDATE SET label = excluded.label, title_tpl = excluded.title_tpl, body_tpl = excluded.body_tpl, channels = excluded.channels, enabled = excluded.enabled, important = excluded.important, updated_at = excluded.updated_at")
      .bind(kind, label, title, body, ch, b.enabled === 0 || b.enabled === false || b.enabled === "0" ? 0 : 1, b.important ? 1 : 0, sqlTime(now)).run();
    clearTemplateCache(); return json({ success: true });
  }
  if (method === "POST" && path === "/api/admin/notify-broadcast") {
    const b = await readJson(request);
    if (b.preview) { const r = await audienceCount(env, String(b.audience || "all"), !!b.important); return r ? json({ ok: true, ...r }) : fail("Choose who should get it."); }
    const r = await createBroadcast(env, b, S); if (r.error) return fail(r.error);
    if (r.jobId && (!b.when || Date.parse(String(b.when).replace(" ", "T") + "Z") <= now)) ctx.waitUntil(runNotifyQueue(env, { origin: url.origin, maxBudget: Math.min(S.notify_budget_per_run, 40) }));
    return json({ success: true, ...r });
  }
  if (method === "POST" && path === "/api/admin/notify-job") {
    const b = await readJson(request), id = Number(b.id) || 0;
    const to = { pause: "paused", resume: "queued", cancel: "cancelled" }[b.action]; if (!to) return fail("Choose pause, resume or cancel.");
    await env.DB.prepare("UPDATE notify_jobs SET status = ?, lease_until = NULL WHERE id = ? AND status IN ('queued','running','paused')").bind(to, id).run(); return json({ success: true });
  }
  if (method === "POST" && path === "/api/admin/notify-retry") { const r = await env.DB.prepare("UPDATE notify_outbox SET status = 'pending', tries = 0, not_before = ? WHERE status = 'dead'").bind(sqlTime(now)).run(); return json({ success: true, retried: Number(r.meta && r.meta.changes) || 0 }); }
  if (method === "POST" && path === "/api/admin/notify-run") { return json({ success: true, ...(await runNotifyQueue(env, { origin: url.origin })) }); }
  if (method === "POST" && path === "/api/admin/notify-keys") {
    const have = await getVapid(env, { fresh: true }); const b = await readJson(request);
    if (have && !b.replace) return json({ success: true, publicKey: have.publicKey, already: true });
    try { return json({ success: true, publicKey: await createVapid(env), note: "Created. Everyone who turned on phone alerts before must turn them on again." }); }
    catch (e) { return fail("Couldn't store the keys safely (" + String((e && e.message) || e).slice(0, 80) + "). Add VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY as secrets instead."); }
  }
  if (method === "POST" && path === "/api/admin/notify-telegram-setup") {
    if (!env.TELEGRAM_BOT_TOKEN) return fail("Add the TELEGRAM_BOT_TOKEN secret first (from @BotFather).");
    const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/setWebhook`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: `${url.origin}/api/notify/telegram/webhook`, secret_token: await tgSecret(env), allowed_updates: ["message"] }) });
    const d = await r.json().catch(() => ({})); return d.ok ? json({ success: true }) : fail("Telegram said: " + String(d.description || r.status).slice(0, 100));
  }
  if (method === "POST" && path === "/api/admin/notify-test") {
    const b = await readJson(request), slug = String(b.slug || "").toLowerCase().trim(), ch = String(b.channel || "");
    if (!CHANNELS.includes(ch)) return fail("Choose phone, Telegram or email.");
    const { results } = await env.DB.prepare("SELECT owner_id FROM profiles WHERE slug = ?").bind(slug).all(); if (!results[0]) return fail("No brand with that link.", 404);
    const c = await makeCtx(env, S, { origin: url.origin }), rc = await loadRecipients(c, [results[0].owner_id]), r = rc.get(results[0].owner_id);
    if (!r) return fail("Person not found.");
    c.rc.set(r.user_id, r);
    const res = await deliver(c, r, { kind: "test", title: "BiziPlex test alert", body: "If you can read this, this channel works.", url: "/updates", channels: [ch], important: true });
    await flush(c); return json({ success: res.status === "sent", result: res });
  }
  return fail("Unknown request.", 404);
}

