// =====================================================================
// BIZIPLEX — src/lib/board.js
// The Studio Board ("For you"): what each brand sees to know what to do next.
//   GET  /api/studio/board?profile_id=   the messages you wrote for this brand, today's quote, and a tiny BiziPartner summary
//   Admin (x-admin-secret):
//   GET  /api/admin/board                messages, quotes, today's quote
//   PUT  /api/admin/board-message        add / change a message         DELETE removes it
//   PUT/DELETE /api/admin/board-quote    add / edit / delete one quote
//   POST /api/admin/board-quote-action   approve or reject a quote that is waiting for you
//   POST /api/admin/board-quote-ai       ask the AI for a quote now (it waits for your approval when that setting is on)
// The smart tips themselves ("add your logo", "you're using 3 of 100 items") are worked out in the browser from data the
// Studio already has, so they cost the database nothing. Messages and quotes are remembered in the server's memory for a
// minute or more, and the browser keeps the result for 10 minutes, so a busy day never overloads the database.
// =====================================================================
import { verifySessionToken } from "./auth.js";
import { isAdminRequest } from "./security.js";
import { DAY, getSettings, getCatalog, parseSql } from "./plan-engine.js";
import { balances, audit } from "./wallet.js";
import { getPartner } from "./partner.js";

const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "private, no-store", ...extra } });
const fail = (m, s = 400) => json({ error: m }, s);
function cookie(request, name) { const m = (request.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`)); return m ? m[1] : null; }
async function sessionUser(request, env) { const t = cookie(request, "liyog_session"); return t ? await verifySessionToken(env, t) : null; }
async function readJson(request) { try { const t = await request.text(); return t.length > 30000 ? {} : JSON.parse(t || "{}"); } catch (e) { return {}; } }
const clean = (x, n) => String(x == null ? "" : x).replace(/[\u0000-\u0008\u000B-\u001F<>]/g, " ").trim().slice(0, n);

// ---- remembered in the server's memory ----
let msgCache = { at: 0, rows: null };
let liveCache = { at: 0, rows: null };
let aiDay = { at: 0, v: null };
let aiBusy = false, legacyChecked = false;
export function clearBoardCache() { msgCache = { at: 0, rows: null }; liveCache = { at: 0, rows: null }; aiDay = { at: 0, v: null }; }

async function activeMessages(env) {
  if (msgCache.rows && Date.now() - msgCache.at < 60000) return msgCache.rows;
  let rows = [];
  try { rows = (await env.DB.prepare("SELECT id, title, body, link_url, link_label, audience, starts_at, ends_at FROM board_messages WHERE is_active = 1 ORDER BY id DESC LIMIT 50").all()).results; } catch (e) { /* table not created yet */ }
  msgCache = { at: Date.now(), rows };
  return rows;
}
async function setSetting(env, key, value) {
  await env.DB.batch([
    env.DB.prepare("UPDATE app_settings SET value = ? WHERE key = ?").bind(value, key),
    env.DB.prepare("INSERT INTO app_settings (key, value) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = ?)").bind(key, value, key)
  ]);
}
async function getSettingRaw(env, key) { try { const { results } = await env.DB.prepare("SELECT value FROM app_settings WHERE key = ?").bind(key).all(); return results[0] ? results[0].value : null; } catch (e) { return null; } }
const dayKey = (now) => new Date(now).toISOString().slice(0, 10);
const pad2 = (n) => String(n).padStart(2, "0");
const sqlT = (ms) => { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`; };

/** Quotes you wrote before Round 11 (one per line in a single setting) move into the new list, once. */
async function ensureLegacyImport(env) {
  if (legacyChecked) return; legacyChecked = true;
  try {
    const { results } = await env.DB.prepare("SELECT COUNT(*) AS n FROM board_quotes").all();
    if (Number(results[0].n) > 0 || (await getSettingRaw(env, "board_quotes_imported")) === "1") return;
    const text = (await getSettingRaw(env, "board_quotes_text")) || "";
    const lines = text.split("\n").map((l) => clean(l, 200)).filter(Boolean).slice(0, 400);
    for (let i = 0; i < lines.length; i += 40) await env.DB.batch(lines.slice(i, i + 40).map((l) => env.DB.prepare("INSERT INTO board_quotes (text, source, status) VALUES (?, 'admin', 'live')").bind(l)));
    await setSetting(env, "board_quotes_imported", "1");
  } catch (e) { legacyChecked = false; console.error("Legacy quote import failed (will retry):", e); }
}
async function liveQuotes(env, now) {
  if (liveCache.rows && Date.now() - liveCache.at < 300000) return liveCache.rows;
  let rows = [];
  try { rows = (await env.DB.prepare("SELECT id, text, source FROM board_quotes WHERE status = 'live' AND (starts_at IS NULL OR starts_at <= ?) AND (ends_at IS NULL OR ends_at > ?) ORDER BY id ASC LIMIT 400").bind(sqlT(now), sqlT(now)).all()).results; } catch (e) { /* table not created yet */ }
  liveCache = { at: Date.now(), rows };
  return rows;
}

/** Makes whatever the AI wrote into one clean sentence, or "" if it isn't one. No code, no HTML, no dates, no scattered text. */
export function cleanQuote(raw) {
  let t = String(raw == null ? "" : raw);
  t = t.replace(/```[\s\S]*?```/g, " ").replace(/<[^>]*>/g, " ").replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, "");
  const lines = t.split(/\n+/).map((l) => l.replace(/^\s*(?:[-*•\d.)]+\s*)?/, "").replace(/^(?:here(?:'s| is)[^:]{0,60}:|sure[^:]{0,40}:|quote:|answer:)\s*/i, "").trim()).filter(Boolean);
  let q = (lines.find((l) => l.split(/\s+/).length >= 5) || "").replace(/^["'“”‘’*_\s]+|["'“”‘’*_\s]+$/g, "");
  const m = q.match(/^(.+?[.!?])(\s|$)/); if (m) q = m[1];
  q = q.replace(/\s+/g, " ").trim();
  const words = q.split(" ").filter(Boolean).length;
  if (words < 5 || words > 26 || q.length > 170) return "";
  if (/[{}\[\]<>`|\\]|https?:|www\.|\b\d{1,2}:\d{2}\b|\b(19|20)\d{2}\b|seed|undefined|null|^\W*$/i.test(q)) return "";
  return q.charAt(0).toUpperCase() + q.slice(1);
}

const THEMES = ["pricing honestly", "answering customers quickly", "taking good photos", "being consistent", "earning trust", "starting small", "listening to customers", "being patient", "keeping quality high", "following up with customers", "telling your story", "keeping your promises"];
// The same Workers AI model your image check already uses (moderation.js), so it is already switched on and licensed for your account.
const AI_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";

/** Asks the AI for ONE quote. Returns { ok, text, raw, error, id, status } so you can always see what it really said. */
export async function generateAiQuote(env, now = Date.now(), { manual = false } = {}) {
  aiBusy = true;
  const out = { ok: false, text: "", raw: "", error: "", id: null, status: null };
  try {
    if (!env.AI || !env.AI.run) throw new Error("The AI binding (env.AI) is not connected to this Worker");
    const theme = THEMES[(Math.floor(now / DAY) + (manual ? Math.floor(Math.random() * THEMES.length) : 0)) % THEMES.length];
    const system = "You write short, warm, practical encouragement for small business owners in Africa who sell online. You always answer with exactly ONE plain sentence and nothing else.";
    const user = `Write one original sentence of encouragement about ${theme}. Between 8 and 18 words. Plain text only: no quotation marks, no emojis, no hashtags, no numbers, no date, no author name.`;
    const call = (payload) => env.AI.run(AI_MODEL, { ...payload, max_tokens: 60, temperature: 0.8 });
    let r;
    const attempt = async () => { try { return await call({ messages: [{ role: "system", content: system }, { role: "user", content: user }] }); } catch (e) { if (/agree|licen[cs]e|5016/i.test(String(e && e.message))) throw e; return await call({ prompt: system + "\n\n" + user }); } };
    try { r = await attempt(); }
    catch (e) { if (/agree|licen[cs]e|5016/i.test(String(e && e.message))) { await env.AI.run(AI_MODEL, { prompt: "agree" }); r = await attempt(); } else throw e; }
    out.raw = String(typeof r === "string" ? r : (r && (r.response || r.result || (r.choices && r.choices[0] && (r.choices[0].text || (r.choices[0].message && r.choices[0].message.content))))) || "").slice(0, 600);
    out.text = cleanQuote(out.raw);
    if (!out.text) throw new Error("The AI's answer was not a clean quote, so it was thrown away");
    const S = await getSettings(env, { fresh: true }), approval = !!S.board_ai_approval, days = S.board_ai_quote_days;
    const { results: dup } = await env.DB.prepare("SELECT id FROM board_quotes WHERE lower(text) = lower(?) LIMIT 1").bind(out.text).all();
    if (dup.length) throw new Error("The AI wrote a quote you already have");
    const status = approval ? "pending" : "live";
    const r2 = await env.DB.prepare("INSERT INTO board_quotes (text, source, status, days, starts_at, ends_at, raw) VALUES (?, 'ai', ?, ?, ?, ?, ?)")
      .bind(out.text, status, days, approval ? null : sqlT(now), approval ? null : sqlT(now + days * DAY), out.raw).run();
    out.id = (r2.meta && r2.meta.last_row_id) || ((await env.DB.prepare("SELECT id FROM board_quotes WHERE text = ? ORDER BY id DESC LIMIT 1").bind(out.text).all()).results[0] || {}).id || null;
    out.status = status; out.ok = true;
    clearBoardCache();
  } catch (e) {
    out.error = String((e && e.message) || e).slice(0, 220);
    console.error("AI quote failed (your written quotes are used instead):", out.error);
  }
  aiBusy = false;
  return out;
}

/** In "AI" mode: ask for today's quote once a day (a failing AI is NOT asked again until tomorrow). */
async function maybeGenerateToday(env, now) {
  const today = dayKey(now);
  if (!aiDay.v || Date.now() - aiDay.at > 300000) aiDay = { at: Date.now(), v: (await getSettingRaw(env, "board_ai_last_day")) || "" };
  if (aiDay.v === today || aiBusy) return;
  aiDay = { at: Date.now(), v: today };
  await setSetting(env, "board_ai_last_day", today);
  await generateAiQuote(env, now);
}

/** Today's quote. 'admin' = one of your live quotes. 'ai' = a live AI quote (if you approved one), with yours as the back-up. */
export async function getQuote(env, S, now = Date.now()) {
  if (S.board_quote_mode === "off") return null;
  await ensureLegacyImport(env);
  let all = await liveQuotes(env, now);
  let list = all.filter((q) => q.source === "admin");
  if (S.board_quote_mode === "ai") {
    await maybeGenerateToday(env, now);
    all = await liveQuotes(env, now);
    const ai = all.filter((q) => q.source === "ai");
    list = ai.length ? ai : all.filter((q) => q.source === "admin");
  }
  if (!list.length) return null;
  const q = list[Math.floor(now / DAY) % list.length];
  return { text: q.text, source: q.source };
}

/** Nightly: expired quotes and old unapproved AI quotes delete themselves. */
export async function cleanupQuotes(env, now = Date.now()) {
  try {
    const a = await env.DB.prepare("DELETE FROM board_quotes WHERE ends_at IS NOT NULL AND ends_at < ?").bind(sqlT(now - DAY)).run();
    const b = await env.DB.prepare("DELETE FROM board_quotes WHERE status = 'pending' AND created_at < ?").bind(sqlT(now - 14 * DAY)).run();
    clearBoardCache();
    return { expired: Number(a.meta && a.meta.changes) || 0, stale: Number(b.meta && b.meta.changes) || 0 };
  } catch (e) { console.error("Quote clean-up failed:", e); return { expired: 0, stale: 0 }; }
}

// ---- who sees a message ----
function audienceMatches(aud, ctx) {
  const a = String(aud || "all");
  if (a === "all") return true;
  if (a === "free") return ctx.planId === "free";
  if (a === "new") return ctx.ageDays != null && ctx.ageDays <= 14;
  if (a === "partners") return ctx.partnerJoined;
  if (a === "nopartners") return !ctx.partnerJoined;
  if (a.startsWith("plan:")) return ctx.planId === a.slice(5);
  if (a.startsWith("brand:")) return ctx.slug === a.slice(6).toLowerCase();
  return false;
}

async function studioBoard(request, env, url) {
  const uid = await sessionUser(request, env);
  if (!uid) return fail("Please sign in.", 401);
  const pid = String(url.searchParams.get("profile_id") || "");
  const { results } = await env.DB.prepare("SELECT id, slug, tier_id, created_at FROM profiles WHERE id = ? AND owner_id = ?").bind(pid, uid).all();
  if (!results[0]) return fail("Not your profile.", 403);
  const S = await getSettings(env);
  if (!S.board_enabled) return json({ ok: true, enabled: false });
  const prof = results[0], cat = await getCatalog(env), now = Date.now();
  const planId = prof.tier_id && cat.byTier[prof.tier_id] ? cat.byTier[prof.tier_id].plan_id : "free";
  let partner = { enabled: !!S.partner_enabled, joined: false }, partnerRow = null;
  if (S.partner_enabled) {
    partnerRow = await getPartner(env, uid);
    if (partnerRow) { const b = await balances(env, uid); partner = { enabled: true, joined: true, status: partnerRow.status, ready: Math.max(0, b.spendable), pending: b.pending, locked: b.locked }; }
  }
  const created = parseSql(prof.created_at), ctx = { slug: String(prof.slug).toLowerCase(), planId, partnerJoined: !!partnerRow, ageDays: Number.isFinite(created) ? (now - created) / DAY : null };
  const stamp = new Date(now).toISOString().slice(0, 19).replace("T", " ");
  const messages = (await activeMessages(env))
    .filter((m) => (!m.starts_at || m.starts_at <= stamp) && (!m.ends_at || m.ends_at > stamp) && audienceMatches(m.audience, ctx))
    .slice(0, 8).map((m) => ({ id: m.id, title: m.title, body: m.body, linkUrl: m.link_url, linkLabel: m.link_label }));
  return json({ ok: true, enabled: true, serverTime: new Date(now).toISOString(), messages, quote: await getQuote(env, S, now), partner, maxCards: S.board_max_cards, planId }, 200, { "cache-control": "private, max-age=120" });
}

export async function routeBoardApi(request, env, ctx, url) {
  const p = url.pathname, m = request.method;
  if (p === "/api/studio/board" && m === "GET") { try { return await studioBoard(request, env, url); } catch (e) { console.error("Board failed:", e); return fail("The board couldn't load.", 500); } }
  if (!["/api/admin/board", "/api/admin/board-message", "/api/admin/board-quote", "/api/admin/board-quote-action", "/api/admin/board-quote-ai"].includes(p)) return null;
  if (!isAdminRequest(request, env)) return fail("Not authorized.", 401);
  try {
    if (m === "GET" && p === "/api/admin/board") {
      const msgs = (await env.DB.prepare("SELECT * FROM board_messages ORDER BY id DESC LIMIT 100").all()).results;
      await ensureLegacyImport(env);
      const quotes = (await env.DB.prepare("SELECT id, text, source, status, days, starts_at, ends_at, created_at, raw FROM board_quotes ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, id DESC LIMIT 200").all()).results;
      const S = await getSettings(env, { fresh: true });
      return json({ ok: true, messages: msgs, quotes, mode: S.board_quote_mode, approval: !!S.board_ai_approval, today: await getQuote(env, S) });
    }
    if (m === "PUT" && p === "/api/admin/board-message") {
      const b = await readJson(request), title = clean(b.title, 90), body = clean(b.body, 600), aud = clean(b.audience || "all", 60).toLowerCase();
      let link = clean(b.link_url, 200); const label = clean(b.link_label, 30);
      if (!title || !body) return fail("Write a title and a message.");
      if (!/^(all|free|new|partners|nopartners|plan:[a-z0-9_]{2,24}|brand:[a-z0-9-]{2,30})$/.test(aud)) return fail("Choose who should see it.");
      if (link && !/^(\/[^\s]*|https:\/\/[^\s]+)$/.test(link)) return fail("A link must start with / (inside BiziPlex) or https://");
      const starts = clean(b.starts_at, 19) || null, ends = clean(b.ends_at, 19) || null, active = b.is_active === 0 || b.is_active === "0" || b.is_active === false ? 0 : 1;
      if (Number(b.id)) await env.DB.prepare("UPDATE board_messages SET title = ?, body = ?, link_url = ?, link_label = ?, audience = ?, starts_at = ?, ends_at = ?, is_active = ? WHERE id = ?").bind(title, body, link || null, label || null, aud, starts, ends, active, Number(b.id)).run();
      else await env.DB.prepare("INSERT INTO board_messages (title, body, link_url, link_label, audience, starts_at, ends_at, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(title, body, link || null, label || null, aud, starts, ends, active).run();
      clearBoardCache(); await audit(env, "admin", "board_message", title.slice(0, 40), aud);
      return json({ success: true });
    }
    if (m === "DELETE" && p === "/api/admin/board-message") {
      const b = await readJson(request); await env.DB.prepare("DELETE FROM board_messages WHERE id = ?").bind(Number(b.id) || 0).run(); clearBoardCache(); return json({ success: true });
    }
    if (m === "PUT" && p === "/api/admin/board-quote") {
      const b = await readJson(request), text = clean(String(b.text || "").replace(/<[^>]*>/g, " "), 200);
      if (text.split(/\s+/).filter(Boolean).length < 3) return fail("Write the quote (at least a few words).");
      const S = await getSettings(env), now = Date.now();
      const days = b.days === "" || b.days == null ? S.board_admin_quote_days : Math.max(0, Math.min(365, Math.floor(Number(b.days)) || 0));
      if (Number(b.id)) {
        await env.DB.prepare("UPDATE board_quotes SET text = ?, days = ?, ends_at = CASE WHEN status = 'live' THEN ? ELSE ends_at END WHERE id = ?").bind(text, days || null, days ? sqlT(now + days * DAY) : null, Number(b.id)).run();
      } else {
        await env.DB.prepare("INSERT INTO board_quotes (text, source, status, days, starts_at, ends_at) VALUES (?, 'admin', 'live', ?, ?, ?)").bind(text, days || null, sqlT(now), days ? sqlT(now + days * DAY) : null).run();
      }
      clearBoardCache(); await audit(env, "admin", "board_quote", "", text.slice(0, 60));
      return json({ success: true });
    }
    if (m === "DELETE" && p === "/api/admin/board-quote") {
      const b = await readJson(request); await env.DB.prepare("DELETE FROM board_quotes WHERE id = ?").bind(Number(b.id) || 0).run(); clearBoardCache(); await audit(env, "admin", "board_quote_delete", String(b.id || "")); return json({ success: true });
    }
    if (m === "POST" && p === "/api/admin/board-quote-action") {
      const b = await readJson(request), id = Number(b.id) || 0, S = await getSettings(env), now = Date.now();
      const { results } = await env.DB.prepare("SELECT id, days, status FROM board_quotes WHERE id = ?").bind(id).all();
      if (!results[0]) return fail("That quote doesn't exist any more.", 404);
      if (b.action === "reject") { await env.DB.prepare("DELETE FROM board_quotes WHERE id = ?").bind(id).run(); clearBoardCache(); return json({ success: true }); }
      if (b.action !== "approve") return fail("Choose approve or reject.");
      const days = b.days === "" || b.days == null ? (results[0].days || S.board_ai_quote_days) : Math.max(1, Math.min(365, Math.floor(Number(b.days)) || 1));
      const text = b.text ? clean(String(b.text).replace(/<[^>]*>/g, " "), 200) : null;
      if (text !== null && text.split(/\s+/).filter(Boolean).length < 3) return fail("The quote is too short.");
      await env.DB.prepare("UPDATE board_quotes SET status = 'live', text = COALESCE(?, text), days = ?, starts_at = ?, ends_at = ? WHERE id = ?").bind(text, days, sqlT(now), sqlT(now + days * DAY), id).run();
      clearBoardCache(); await audit(env, "admin", "board_quote_approved", String(id));
      return json({ success: true });
    }
    if (m === "POST" && p === "/api/admin/board-quote-ai") {
      const r = await generateAiQuote(env, Date.now(), { manual: true });
      clearBoardCache();
      return r.ok ? json({ success: true, quote: { id: r.id, text: r.text, status: r.status }, raw: r.raw }) : json({ error: "The AI didn't give a usable quote: " + (r.error || "no reason given"), raw: r.raw }, 502);
    }
  } catch (err) { console.error("Board admin failed:", err); return fail("Something went wrong: " + String((err && err.message) || err).slice(0, 160), 500); }
  return null;
}

