// =====================================================================
// BIZIPLEX — src/lib/board.js
// The Studio Board ("For you"): what each brand sees to know what to do next.
//   GET  /api/studio/board?profile_id=   the messages you wrote for this brand, today's quote, and a tiny BiziPartner summary
//   Admin (x-admin-secret):
//   GET  /api/admin/board                messages, quotes, today's quote
//   PUT  /api/admin/board-message        add / change a message         DELETE removes it
//   PUT  /api/admin/board-quotes         your list of quotes (one per line)
//   POST /api/admin/board-quote-ai       write today's quote with the AI now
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
let linesCache = { at: 0, lines: null };
let aiCache = { at: 0, v: null };
let aiBusy = false;
export function clearBoardCache() { msgCache = { at: 0, rows: null }; linesCache = { at: 0, lines: null }; aiCache = { at: 0, v: null }; }

async function activeMessages(env) {
  if (msgCache.rows && Date.now() - msgCache.at < 60000) return msgCache.rows;
  let rows = [];
  try { rows = (await env.DB.prepare("SELECT id, title, body, link_url, link_label, audience, starts_at, ends_at FROM board_messages WHERE is_active = 1 ORDER BY id DESC LIMIT 50").all()).results; } catch (e) { /* table not created yet */ }
  msgCache = { at: Date.now(), rows };
  return rows;
}
async function quoteLines(env) {
  if (linesCache.lines && Date.now() - linesCache.at < 300000) return linesCache.lines;
  let text = "";
  try { const { results } = await env.DB.prepare("SELECT value FROM app_settings WHERE key = 'board_quotes_text'").all(); text = (results[0] && results[0].value) || ""; } catch (e) { /* none */ }
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 400);
  linesCache = { at: Date.now(), lines };
  return lines;
}
async function setSetting(env, key, value) {
  await env.DB.batch([
    env.DB.prepare("UPDATE app_settings SET value = ? WHERE key = ?").bind(value, key),
    env.DB.prepare("INSERT INTO app_settings (key, value) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = ?)").bind(key, value, key)
  ]);
}
const dayKey = (now) => new Date(now).toISOString().slice(0, 10);

/** Today's quote. 'admin' = one of your lines (a new one each day). 'ai' = written by your Worker AI once a day, with your lines as the back-up. */
export async function getQuote(env, S, now = Date.now()) {
  if (S.board_quote_mode === "off") return null;
  const lines = await quoteLines(env), pick = () => (lines.length ? { text: lines[Math.floor(now / DAY) % lines.length], source: "admin" } : null);
  if (S.board_quote_mode !== "ai") return pick();
  const today = dayKey(now);
  if (!aiCache.v || Date.now() - aiCache.at > 300000) {
    let v = null; try { const { results } = await env.DB.prepare("SELECT value FROM app_settings WHERE key = 'board_ai_quote'").all(); v = results[0] ? JSON.parse(results[0].value) : null; } catch (e) { /* none yet */ }
    aiCache = { at: Date.now(), v: v || { day: "", text: "" } };
  }
  if (aiCache.v.day !== today && !aiBusy) await generateAiQuote(env, now);
  return aiCache.v.day === today && aiCache.v.text ? { text: aiCache.v.text, source: "ai" } : pick();
}

// The same Workers AI model your image check already uses (moderation.js), so it is already switched on and licensed for your account.
const AI_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";
export let lastAiError = "";
export async function generateAiQuote(env, now = Date.now()) {
  aiBusy = true; lastAiError = "";
  const today = dayKey(now); let text = "";
  const prompt = "You write one short, warm, practical thought for small business owners in Africa who sell online. Maximum 18 words. No hashtags, no emojis, no quotation marks, no author name. Reply with ONLY the sentence. Make it different from common sayings. Seed: " + today;
  try {
    if (!env.AI || !env.AI.run) throw new Error("The AI binding (env.AI) is not connected to this Worker");
    const run = () => env.AI.run(AI_MODEL, { prompt, max_tokens: 60 });
    let r;
    try { r = await run(); }
    catch (e) {
      // Meta's licence gate: the first use of the model asks for the word "agree" (moderation.js does the same dance)
      if (/agree|licen[cs]e|5016/i.test(String(e && e.message))) { await env.AI.run(AI_MODEL, { prompt: "agree" }); r = await run(); } else throw e;
    }
    const raw = typeof r === "string" ? r : (r && (r.response || r.result || (r.choices && r.choices[0] && r.choices[0].text))) || "";
    text = clean(String(raw).split("\n")[0].replace(/^["'“”\s]+|["'“”\s]+$/g, ""), 160);
    if (!text) throw new Error("The AI answered with nothing");
  } catch (e) {
    lastAiError = String((e && e.message) || e).slice(0, 220);
    console.error("AI quote failed (the written quotes are used instead):", lastAiError);
  }
  // save even an empty answer, so a failing AI is tried once a day, not on every visit
  try { await setSetting(env, "board_ai_quote", JSON.stringify({ day: today, text })); } catch (e) { /* the quote is still used this time */ }
  aiCache = { at: Date.now(), v: { day: today, text } };
  aiBusy = false;
  return text;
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
  if (!["/api/admin/board", "/api/admin/board-message", "/api/admin/board-quotes", "/api/admin/board-quote-ai"].includes(p)) return null;
  if (!isAdminRequest(request, env)) return fail("Not authorized.", 401);
  try {
    if (m === "GET" && p === "/api/admin/board") {
      const msgs = (await env.DB.prepare("SELECT * FROM board_messages ORDER BY id DESC LIMIT 100").all()).results;
      const { results } = await env.DB.prepare("SELECT value FROM app_settings WHERE key = 'board_quotes_text'").all();
      const S = await getSettings(env, { fresh: true });
      return json({ ok: true, messages: msgs, quotesText: (results[0] && results[0].value) || "", mode: S.board_quote_mode, today: await getQuote(env, S) });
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
    if (m === "PUT" && p === "/api/admin/board-quotes") {
      const b = await readJson(request), text = String(b.text || "").replace(/\r/g, "").split("\n").map((l) => clean(l, 200)).filter(Boolean).slice(0, 400).join("\n");
      await setSetting(env, "board_quotes_text", text); clearBoardCache(); await audit(env, "admin", "board_quotes", "", `${text ? text.split("\n").length : 0} lines`);
      return json({ success: true, count: text ? text.split("\n").length : 0 });
    }
    if (m === "POST" && p === "/api/admin/board-quote-ai") {
      const text = await generateAiQuote(env); clearBoardCache();
      return text ? json({ success: true, text }) : fail("The AI didn't answer: " + (lastAiError || "no reason given") + ". Your written quotes are used instead.", 502);
    }
  } catch (err) { console.error("Board admin failed:", err); return fail("Something went wrong: " + String((err && err.message) || err).slice(0, 160), 500); }
  return null;
}
