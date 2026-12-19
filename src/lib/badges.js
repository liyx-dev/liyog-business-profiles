// =====================================================================
// BIZIPLEX — src/lib/badges.js   (Round 11)
// ONE source for every badge, everywhere. Table-driven:
//   badge_defs     every badge that exists (name, icon, colours, rank, words, where it shows). You edit them in Admin > Badges.
//   profile_badges badges YOU give (Founding, Platform, Awards).
//   Plan badges and "Complete profile" are worked out automatically from the brand's plan and page.
// The result is stored ONCE on the brand (profiles.badges_json) and only worked out again every "badge_refresh_hours"
// (Settings > Badges), or at once when the plan changes / you grant / the owner opens their Studio.
// So a busy page costs the database nothing extra for badges: the brand row it already reads carries them.
// Everything is built on the SERVER from a fixed icon library and validated colours, so nobody can fake or inject a badge.
//   GET  /api/studio/badges?profile_id=           what this brand has, and how to earn the rest (owner only)
//   GET  /api/admin/badges                         all badges + holders + settings help
//   PUT  /api/admin/badge-def     DELETE            create / edit / remove a badge (new ones are Awards)
//   POST /api/admin/badge-grant   badge-revoke      give / take a badge from a brand
//   POST /api/admin/badge-refresh                   recompute one brand, the oldest 40, or apply look changes now
// =====================================================================
import { verifySessionToken } from "./auth.js";
import { isAdminRequest } from "./security.js";
import { getSettings, getCatalog, paidTierOf, parseSql, sqlTime, clearSettingsCache } from "./plan-engine.js";
import { audit } from "./wallet.js";

export const KINDS = ["plan", "complete", "founding", "platform", "award", "trust"];
export const SURFACES = ["brand", "bio", "product", "page", "card", "studio"];
const GRANTABLE = ["founding", "platform", "award"];
const HEX = /^#[0-9a-fA-F]{6}$/;

// A fixed icon library: a badge can only ever use one of these shapes (24x24, drawn in white on the badge colour).
export const ICONS = {
  check: "M9.5 16.2 5.8 12.5l-1.4 1.4 5.1 5.1L20 8.5l-1.4-1.4z",
  shield: "M12 3 4.5 6v5.5c0 4.6 3.1 8.3 7.5 9.5 4.4-1.2 7.5-4.9 7.5-9.5V6zm-1.2 11.6L8 11.8l1.2-1.2 1.6 1.6 4-4 1.2 1.2z",
  diamond: "M6.5 4h11l4 5.5L12 20 2.5 9.5zM8.6 6l-1.7 3.5h10.2L15.4 6z",
  crown: "M3 8l4.5 4L12 5l4.5 7L21 8l-2 11H5z",
  star: "M12 2.8l2.7 5.8 6.3.8-4.6 4.4 1.2 6.3L12 17l-5.6 3.1 1.2-6.3L3 9.4l6.3-.8z",
  bolt: "M13 2 4.5 13.5H11L10 22l8.5-11.5H13z",
  flag: "M5 3v18h2v-7h11l-2-4 2-4H7V3z",
  heart: "M12 20.5S4 15.6 4 9.6A4.1 4.1 0 0 1 12 8a4.1 4.1 0 0 1 8 1.6c0 6-8 10.9-8 10.9z",
  rocket: "M12 2c3 2 5 5.5 5 9l-2 3H9l-2-3c0-3.5 2-7 5-9zm0 6a1.6 1.6 0 1 0 0 3.2A1.6 1.6 0 0 0 12 8zM8 15l-2.5 4 3-1zM16 15l2.5 4-3-1z",
  leaf: "M5 19C5 10 10 5 20 4c-1 10-6 15-15 15z",
  trophy: "M7 4h10v4a5 5 0 0 1-10 0zM4 5h3v3a3 3 0 0 1-3-3zM17 5h3a3 3 0 0 1-3 3zM11 13h2v4h3v2H8v-2h3z",
  medal: "M8 2h3l1 5 1-5h3l-2.5 7.2a6 6 0 1 1-3 0zM12 12a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z",
  gem: "M6 4h12l4 5-10 12L2 9z",
  sparkle: "M12 2l2.2 6.8L21 11l-6.8 2.2L12 20l-2.2-6.8L3 11l6.8-2.2z",
  seal: "M12 2l2.4 2 3.1-.3 1.2 2.9 2.8 1.4-.6 3.1 1.5 2.7-2.2 2.2-.2 3.1-3.1.6-2 2.4-2.6-1.8-3 .8-1.6-2.7-3-1.1.2-3.1L2.4 12l2-2.4-.2-3.1 3.1-.9L8.6 3zm-1 12.5 5-5-1.2-1.2L11 12.1 9.2 10.3 8 11.5z"
};
const iconSvg = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="#fff" fill-rule="evenodd" d="${ICONS[name] || ICONS.check}"/></svg>`;
const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const hex = (c, d) => (HEX.test(String(c || "")) ? String(c) : d);
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "private, no-store" } });
const fail = (m, s = 400) => json({ error: m }, s);
async function readBody(request) { try { const t = await request.text(); return t.length > 20000 ? {} : JSON.parse(t || "{}"); } catch (e) { return {}; } }
function cookie(request, name) { const m = (request.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`)); return m ? m[1] : null; }
const clean = (x, n) => String(x == null ? "" : x).replace(/[\u0000-\u001F<>]/g, " ").trim().slice(0, n);

// ---------------------------------------------------------------------
// Definitions (remembered; refreshed when you press "Apply badge changes now" or after the refresh hours)
// ---------------------------------------------------------------------
let defsCache = { at: 0, ver: null, map: null };
export function clearBadgeCache() { defsCache = { at: 0, ver: null, map: null }; }
export async function getBadgeDefs(env) {
  const S = await getSettings(env);
  if (defsCache.map && defsCache.ver === S.badge_version && Date.now() - defsCache.at < S.badge_refresh_hours * 3600e3) return defsCache.map;
  const map = new Map();
  try {
    const { results } = await env.DB.prepare("SELECT * FROM badge_defs WHERE is_active = 1 ORDER BY rank DESC LIMIT 200").all();
    for (const r of results) map.set(r.key, r);
  } catch (e) { /* table not created yet: no badges */ }
  defsCache = { at: Date.now(), ver: S.badge_version, map };
  return map;
}

export function badgesFromProfile(profile) {
  try { const a = JSON.parse((profile && profile.badges_json) || "[]"); return Array.isArray(a) ? a.filter((k) => typeof k === "string") : []; } catch (e) { return []; }
}

/** The badges to show on one surface, most prominent first. */
export function resolveBadges(keys, defs, surface) {
  const out = [];
  for (const k of keys || []) {
    const d = defs.get(k); if (!d) continue;
    if (surface && !String(d.show_on || "").split(",").includes(surface)) continue;
    out.push(d);
  }
  return out.sort((a, b) => (b.rank || 0) - (a.rank || 0));
}

export function badgeChipHtml(d, o = {}) {
  const style = `--b1:${hex(d.c1, "#00A94F")};--b2:${hex(d.c2, "#0B7A3B")}`;
  const cls = `bz-bdg bz-bdg-${esc(d.kind)}${d.glow ? " is-glow" : ""}${o.compact ? " is-compact" : ""}${o.locked ? " is-locked" : ""}`;
  return `<button type="button" class="${cls}" style="${style}" data-bdg="${esc(d.key)}" data-n="${esc(d.label)}" data-d="${esc(d.description || "")}" data-h="${esc(d.how_to_get || "")}" data-k="${esc(d.kind)}" aria-label="${esc(d.label)} badge${o.locked ? " (not earned yet)" : ""}"><span class="bz-bdg-ic">${iconSvg(d.icon)}</span>${o.compact ? "" : `<span class="bz-bdg-t">${esc(d.label)}</span>`}</button>`;
}
/** Ready-made HTML for a row of badges (empty string when there is nothing to show). */
export function badgeChipsHtml(keysOrProfile, defs, { surface = "", max = 5, compact = false } = {}) {
  const keys = Array.isArray(keysOrProfile) ? keysOrProfile : badgesFromProfile(keysOrProfile);
  const list = resolveBadges(keys, defs, surface).slice(0, Math.max(1, max));
  return list.length ? list.map((d) => badgeChipHtml(d, { compact })).join("") : "";
}

// ---------------------------------------------------------------------
// Working badges out
// ---------------------------------------------------------------------
/** The checklist for the "Complete profile" badge, from YOUR settings. The Studio shows it to the owner as a to-do list. */
export async function getCompleteness(env, profile, S, now = Date.now()) {
  const steps = [];
  const add = (id, label, done, hint, go) => steps.push({ id, label, done: !!done, hint, go });
  let photos = []; try { photos = JSON.parse(profile.store_photos || "[]"); } catch (e) { /* none */ }
  if (S.complete_need_logo) add("logo", "Add your logo", profile.logo_url, "A logo makes your brand look trusted.", "profile");
  if (S.complete_need_cover) add("cover", "Add a cover photo", profile.cover_url, "The cover is the first thing people see.", "profile");
  if (S.complete_need_tagline) add("tagline", "Write a short tagline", profile.tagline, "One line that says what you sell.", "profile");
  if (S.complete_need_story) add("story", "Tell your brand story", profile.bio_html, "A few lines about who you are.", "profile");
  if (S.complete_need_contact) add("contact", "Add a WhatsApp or phone number", profile.whatsapp_number || profile.phone_number, "So customers can reach you.", "profile");
  if (S.complete_need_location) add("location", "Say where you are", profile.store_city || profile.store_address || profile.map_address, "Your city or address.", "profile");
  if (S.complete_min_gallery > 0) add("gallery", `Add ${S.complete_min_gallery} gallery photo${S.complete_min_gallery === 1 ? "" : "s"}`, Array.isArray(photos) && photos.length >= S.complete_min_gallery, `You have ${Array.isArray(photos) ? photos.length : 0}. Real photos build trust.`, "profile");
  if (S.complete_min_items > 0) {
    let n = 0;
    try { const { results } = await env.DB.prepare("SELECT COUNT(*) AS n FROM products WHERE profile_id = ? AND is_active = 1 AND is_draft = 0 AND image_url IS NOT NULL AND image_url != '' AND description IS NOT NULL AND length(description) >= ?").bind(profile.id, S.complete_item_min_chars).all(); n = Number(results[0].n) || 0; } catch (e) { /* not ready */ }
    add("items", `Add ${S.complete_min_items} finished listing${S.complete_min_items === 1 ? "" : "s"}`, n >= S.complete_min_items, `You have ${n}. Each needs a photo and a description${S.complete_item_min_chars ? " of at least " + S.complete_item_min_chars + " letters" : ""}.`, "items");
  }
  if (S.complete_min_socials > 0) {
    const n = ["social_facebook", "social_instagram", "social_twitter", "social_tiktok", "social_youtube", "social_website"].filter((k) => profile[k]).length;
    add("socials", `Link ${S.complete_min_socials} social page${S.complete_min_socials === 1 ? "" : "s"}`, n >= S.complete_min_socials, `You have ${n}.`, "profile");
  }
  const created = parseSql(profile.created_at), ageDays = Number.isFinite(created) ? (now - created) / 86400e3 : 999;
  const wait = S.complete_min_age_days > 0 ? Math.max(0, Math.ceil(S.complete_min_age_days - ageDays)) : 0;
  const done = steps.filter((s) => s.done).length;
  return { steps, done, total: steps.length, waitDays: wait, ok: !!S.badge_complete_enabled && done === steps.length && wait === 0 };
}

export async function computeBadgeKeys(env, profile, S, now = Date.now()) {
  const keys = [], cat = await getCatalog(env);
  let row = null;
  try { const { results } = await env.DB.prepare("SELECT * FROM profile_plan WHERE profile_id = ?").bind(profile.id).all(); row = results[0] || null; } catch (e) { /* no plan table yet */ }
  const cands = [], paid = paidTierOf(row, profile, cat, S, now);
  if (paid) cands.push(paid);
  if (S.badge_plan_includes_gift && row && row.grant_tier_id && !row.paused_at && (!row.grant_ends_at || parseSql(row.grant_ends_at) > now)) cands.push(row.grant_tier_id);
  if (S.badge_plan_includes_trial && row && row.trial_tier_id && !row.paused_at && parseSql(row.trial_ends_at) > now) cands.push(row.trial_tier_id);
  let best = null, r = -1;
  for (const t of cands) { const m = cat.byTier[t]; if (m && Number(m.rank) > r) { best = m; r = Number(m.rank); } }
  if (best && best.plan_id !== "free") keys.push("plan_" + best.plan_id);
  try {
    const { results } = await env.DB.prepare("SELECT badge_key FROM profile_badges WHERE profile_id = ? AND (expires_at IS NULL OR expires_at > ?)").bind(profile.id, sqlTime(now)).all();
    for (const g of results) keys.push(g.badge_key);
  } catch (e) { /* none given */ }
  if (S.badge_complete_enabled) { const c = await getCompleteness(env, profile, S, now); if (c.ok) keys.push("complete"); }
  return Array.from(new Set(keys));
}

/** Works a brand's badges out and stores them on the brand. Cheap (3 reads) and rare. */
export async function refreshBadges(env, profileId, { now = Date.now() } = {}) {
  const { results } = await env.DB.prepare("SELECT * FROM profiles WHERE id = ?").bind(profileId).all();
  if (!results[0]) return [];
  const S = await getSettings(env), keys = await computeBadgeKeys(env, results[0], S, now);
  await env.DB.prepare("UPDATE profiles SET badges_json = ?, badges_at = ? WHERE id = ?").bind(JSON.stringify(keys), sqlTime(now), profileId).run();
  return keys;
}
const inFlight = new Set();
/** Called from public pages inside ctx.waitUntil(): does nothing unless the stored badges are older than the refresh hours. */
export async function maybeRefreshBadges(env, profile) {
  try {
    if (!profile || !profile.id || inFlight.has(profile.id)) return;
    const S = await getSettings(env), at = parseSql(profile.badges_at);
    if (profile.badges_json && Number.isFinite(at) && Date.now() - at < S.badge_refresh_hours * 3600e3) return;
    inFlight.add(profile.id);
    try { await refreshBadges(env, profile.id); } finally { inFlight.delete(profile.id); }
  } catch (e) { console.error("maybeRefreshBadges failed (non-fatal):", e); }
}

async function setSetting(env, key, value) {
  await env.DB.batch([
    env.DB.prepare("UPDATE app_settings SET value = ? WHERE key = ?").bind(value, key),
    env.DB.prepare("INSERT INTO app_settings (key, value) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = ?)").bind(key, value, key)
  ]);
}
async function bumpVersion(env) { await setSetting(env, "badge_version", String(Date.now()).slice(-9)); clearSettingsCache(); clearBadgeCache(); }

// ---------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------
export async function routeBadgesApi(request, env, ctx, url) {
  const p = url.pathname, m = request.method;

  // ---- the owner's view: what I have, what I can still earn ----
  if (p === "/api/studio/badges" && m === "GET") {
    try {
      const tok = cookie(request, "liyog_session"), uid = tok ? await verifySessionToken(env, tok) : null;
      if (!uid) return fail("Please sign in.", 401);
      const { results } = await env.DB.prepare("SELECT * FROM profiles WHERE id = ? AND owner_id = ?").bind(String(url.searchParams.get("profile_id") || ""), uid).all();
      const prof = results[0]; if (!prof) return fail("Not your profile.", 403);
      const S = await getSettings(env), defs = await getBadgeDefs(env), keys = await refreshBadges(env, prof.id);
      const mine = resolveBadges(keys, defs, "studio"), comp = await getCompleteness(env, prof, S);
      const plans = [...defs.values()].filter((d) => d.kind === "plan").sort((a, b) => a.rank - b.rank).map((d) => ({ key: d.key, label: d.label, description: d.description, how: d.how_to_get, have: keys.includes(d.key), html: badgeChipHtml(d, { locked: !keys.includes(d.key) }) }));
      const complete = defs.get("complete");
      return json({ ok: true, mineHtml: mine.map((d) => badgeChipHtml(d)).join(""), mineKeys: keys, plans,
        complete: complete ? { key: "complete", label: complete.label, description: complete.description, have: keys.includes("complete"), html: badgeChipHtml(complete, { locked: !keys.includes("complete") }) } : null,
        completeness: comp, refreshHours: S.badge_refresh_hours });
    } catch (e) { console.error("Studio badges failed:", e); return fail("The badges couldn't load.", 500); }
  }

  const adminPaths = ["/api/admin/badges", "/api/admin/badge-def", "/api/admin/badge-grant", "/api/admin/badge-revoke", "/api/admin/badge-refresh"];
  if (!adminPaths.includes(p)) return null;
  if (!isAdminRequest(request, env)) return fail("Not authorized.", 401);
  try {
    if (p === "/api/admin/badges" && m === "GET") {
      const { results } = await env.DB.prepare("SELECT * FROM badge_defs ORDER BY rank DESC, key ASC LIMIT 200").all();
      const { results: cnt } = await env.DB.prepare("SELECT badge_key, COUNT(*) AS n FROM profile_badges GROUP BY badge_key").all();
      const holders = Object.fromEntries(cnt.map((r) => [r.badge_key, r.n]));
      const S = await getSettings(env, { fresh: true });
      return json({ ok: true, version: S.badge_version, refreshHours: S.badge_refresh_hours, icons: Object.keys(ICONS), kinds: KINDS, surfaces: SURFACES, grantable: GRANTABLE,
        defs: results.map((d) => ({ ...d, holders: holders[d.key] || 0, preview: badgeChipHtml(d) })) });
    }

    if (p === "/api/admin/badge-def" && m === "PUT") {
      const b = await readBody(request);
      let key = String(b.key || "").toLowerCase().trim().replace(/[^a-z0-9_]/g, "_");
      const label = clean(b.label, 30), icon = String(b.icon || "check");
      if (!label) return fail("Give the badge a name.");
      if (!ICONS[icon]) return fail("Choose an icon from the list.");
      if (!HEX.test(b.c1 || "") || !HEX.test(b.c2 || "")) return fail("Choose both colours.");
      const rank = Math.max(1, Math.min(200, Math.floor(Number(b.rank) || 10)));
      const surfaces = (Array.isArray(b.show_on) ? b.show_on : String(b.show_on || "").split(",")).map((x) => String(x).trim()).filter((x) => SURFACES.includes(x));
      const vals = [label, icon, b.c1, b.c2, b.glow ? 1 : 0, rank, clean(b.description, 200) || null, clean(b.how_to_get, 200) || null, surfaces.join(",") || "brand", b.is_active === 0 || b.is_active === false || b.is_active === "0" ? 0 : 1];
      const { results: ex } = key ? await env.DB.prepare("SELECT key, is_system FROM badge_defs WHERE key = ?").bind(key).all() : { results: [] };
      if (ex[0]) {
        await env.DB.prepare("UPDATE badge_defs SET label = ?, icon = ?, c1 = ?, c2 = ?, glow = ?, rank = ?, description = ?, how_to_get = ?, show_on = ?, is_active = ? WHERE key = ?").bind(...vals, key).run();
      } else {
        if (!key) key = "award_" + label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 22);
        if (!key.startsWith("award_")) key = "award_" + key.slice(0, 22);
        if (key.length < 8) return fail("Choose a longer name.");
        const { results: dup } = await env.DB.prepare("SELECT 1 FROM badge_defs WHERE key = ?").bind(key).all();
        if (dup.length) return fail("A badge with a very similar name already exists. Edit that one or pick another name.");
        await env.DB.prepare("INSERT INTO badge_defs (label, icon, c1, c2, glow, rank, description, how_to_get, show_on, is_active, key, kind, is_system) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'award', 0)").bind(...vals, key).run();
      }
      await bumpVersion(env); await audit(env, "admin", "badge_def", key, label);
      return json({ success: true, key });
    }
    if (p === "/api/admin/badge-def" && m === "DELETE") {
      const b = await readBody(request), key = String(b.key || "");
      const { results } = await env.DB.prepare("SELECT kind, is_system FROM badge_defs WHERE key = ?").bind(key).all();
      if (!results[0]) return fail("That badge doesn't exist.", 404);
      if (results[0].is_system || results[0].kind !== "award") return fail("Built-in badges can't be deleted. Switch it off instead.");
      await env.DB.batch([env.DB.prepare("DELETE FROM profile_badges WHERE badge_key = ?").bind(key), env.DB.prepare("DELETE FROM badge_defs WHERE key = ?").bind(key)]);
      await bumpVersion(env); await audit(env, "admin", "badge_def_delete", key);
      return json({ success: true });
    }

    if (p === "/api/admin/badge-grant" && m === "POST") {
      const b = await readBody(request), key = String(b.key || "");
      const { results: d } = await env.DB.prepare("SELECT kind FROM badge_defs WHERE key = ?").bind(key).all();
      if (!d[0]) return fail("That badge doesn't exist.", 404);
      if (!GRANTABLE.includes(d[0].kind)) return fail("Plan and Complete-profile badges are worked out by themselves. You can only give Founding, Platform and Award badges.");
      const { results: pr } = await env.DB.prepare("SELECT id, slug FROM profiles WHERE slug = ?").bind(String(b.slug || "").toLowerCase().trim()).all();
      if (!pr[0]) return fail("No brand with that link.", 404);
      const days = b.days === "" || b.days == null ? null : Math.floor(Number(b.days));
      if (days != null && !(days >= 1 && days <= 3650)) return fail("Days must be a number from 1 to 3650 (or empty for no end).");
      await env.DB.prepare("INSERT INTO profile_badges (profile_id, badge_key, granted_by, note, expires_at) VALUES (?, ?, 'admin', ?, ?) ON CONFLICT(profile_id, badge_key) DO UPDATE SET note = excluded.note, expires_at = excluded.expires_at, granted_at = datetime('now')")
        .bind(pr[0].id, key, clean(b.note, 120) || null, days ? sqlTime(Date.now() + days * 86400e3) : null).run();
      await refreshBadges(env, pr[0].id); await audit(env, "admin", "badge_grant", pr[0].slug, key);
      return json({ success: true });
    }
    if (p === "/api/admin/badge-revoke" && m === "POST") {
      const b = await readBody(request), { results: pr } = await env.DB.prepare("SELECT id, slug FROM profiles WHERE slug = ?").bind(String(b.slug || "").toLowerCase().trim()).all();
      if (!pr[0]) return fail("No brand with that link.", 404);
      await env.DB.prepare("DELETE FROM profile_badges WHERE profile_id = ? AND badge_key = ?").bind(pr[0].id, String(b.key || "")).run();
      await refreshBadges(env, pr[0].id); await audit(env, "admin", "badge_revoke", pr[0].slug, b.key);
      return json({ success: true });
    }
    if (p === "/api/admin/badge-refresh" && m === "POST") {
      const b = await readBody(request);
      if (b.apply) { await bumpVersion(env); return json({ success: true, note: "New badge looks apply everywhere within a minute." }); }
      if (b.slug) {
        const { results: pr } = await env.DB.prepare("SELECT id FROM profiles WHERE slug = ?").bind(String(b.slug).toLowerCase().trim()).all();
        if (!pr[0]) return fail("No brand with that link.", 404);
        return json({ success: true, badges: await refreshBadges(env, pr[0].id) });
      }
      const S = await getSettings(env), old = sqlTime(Date.now() - S.badge_refresh_hours * 3600e3);
      const { results } = await env.DB.prepare("SELECT id FROM profiles WHERE is_active = 1 AND moderation_status = 'approved' AND (badges_at IS NULL OR badges_at < ?) ORDER BY badges_at ASC LIMIT 40").bind(old).all();
      let n = 0; for (const r of results) { try { await refreshBadges(env, r.id); n++; } catch (e) { console.error("badge refresh failed for one brand:", e); } }
      return json({ success: true, refreshed: n, more: results.length === 40 });
    }
  } catch (err) { console.error("Badges admin failed:", err); return fail("Something went wrong: " + String((err && err.message) || err).slice(0, 160), 500); }
  return null;
}

