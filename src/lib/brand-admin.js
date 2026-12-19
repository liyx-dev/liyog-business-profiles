// =====================================================================
// BIZIPLEX — src/lib/brand-admin.js   (Round 11)
// The BRAND INSPECTOR (admin) and the messages brands see in their Studio about it (owner side).
//
//  ADMIN (needs x-admin-secret; every action is written to the activity log)
//   GET  /api/admin/brand?slug=            the whole picture of one brand
//   GET  /api/admin/brand-products         its items (filter by state, search)
//   POST /api/admin/product-action         hide / restore / delete an item    (reason is shown to the owner)
//   POST /api/admin/limit-override         set or clear one limit for ONE brand
//   POST /api/admin/brand-action           suspend / reinstate a brand        (reason is shown to the owner)
//  OWNER (signed in, own brand only)
//   GET  /api/studio/notices               the team's messages for this brand
//   GET  /api/studio/admin-hidden          items the team hid: read-only
//   POST /api/studio/notice-dismiss        close a message
//
// WHAT "HIDE", "DELETE" AND "SUSPEND" MEAN
//   Hide item    : gone from every public page. The owner still sees it in Studio under "Hidden by the BiziPlex team",
//                  read-only (cannot edit, boost or delete it). You can restore it any time.
//   Delete item  : gone from public pages AND from the owner's item list. The owner sees a message that expires by itself.
//   Suspend brand: the whole brand disappears from the public (page, products, search, sitemap). The owner can still sign
//                  in, sees why, and cannot edit. Stored as moderation_status "rejected" + suspended_at (the database only
//                  allows pending / approved / rejected, so no new status value is needed).
// =====================================================================
import { isAdminRequest } from "./security.js";
import { verifySessionToken } from "./auth.js";
import { getProfileLimits, getPlanLimits, clearPlanCaches, DEFAULT_LIMITS } from "./plans.js";
import { getPlanStatus, applyPlanChange, getSettings, sqlTime, parseSql, DAY } from "./plan-engine.js";
import { audit } from "./wallet.js";
import { getCompleteness, refreshBadges, badgesFromProfile } from "./badges.js";
import { cleanupQuotes } from "./board.js";

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const fail = (m, s = 400) => json({ error: m }, s);
async function body(request) { try { const t = await request.text(); return t.length > 20000 ? {} : JSON.parse(t || "{}"); } catch (e) { return {}; } }
const clean = (x, n) => String(x == null ? "" : x).replace(/[\u0000-\u0008\u000B-\u001F<>]/g, " ").trim().slice(0, n);
function cookie(request, name) { const m = (request.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`)); return m ? m[1] : null; }
function sameOrigin(request) { const o = request.headers.get("Origin"); if (!o) return true; try { return new URL(o).hostname === new URL(request.url).hostname; } catch (e) { return false; } }
const ADMIN_PATHS = ["/api/admin/brand", "/api/admin/brand-products", "/api/admin/product-action", "/api/admin/limit-override", "/api/admin/brand-action"];
const OWNER_PATHS = ["/api/studio/notices", "/api/studio/admin-hidden", "/api/studio/notice-dismiss"];

async function profileBySlug(env, slug) {
  const { results } = await env.DB.prepare("SELECT * FROM profiles WHERE slug = ?").bind(String(slug || "").toLowerCase().trim()).all();
  return results[0] || null;
}
/** Keeps every collection's count and cover in step with what is visible (same rule the plan engine uses). */
async function recountCollections(env, profileId) {
  await env.DB.prepare(
    `UPDATE collections SET
       item_count = (SELECT COUNT(*) FROM collection_items ci JOIN products p ON p.id = ci.product_id WHERE ci.collection_id = collections.id AND p.is_active = 1 AND p.is_draft = 0),
       cover_url = (SELECT p.image_url FROM collection_items ci JOIN products p ON p.id = ci.product_id WHERE ci.collection_id = collections.id AND p.is_active = 1 AND p.is_draft = 0 ORDER BY ci.position ASC LIMIT 1),
       cover_color = (SELECT p.img_color FROM collection_items ci JOIN products p ON p.id = ci.product_id WHERE ci.collection_id = collections.id AND p.is_active = 1 AND p.is_draft = 0 ORDER BY ci.position ASC LIMIT 1),
       updated_at = datetime('now')
     WHERE profile_id = ?`).bind(profileId).run().catch(() => {});
}

// ---------------------------------------------------------------------
// Messages for the brand
// ---------------------------------------------------------------------
/** days: how long the owner sees it (0 = no message at all, null = until dismissed / reinstated). */
async function addNotice(env, S, profileId, { kind, title, text, productId = null, days = null, dismissible = 1 }) {
  if (days === 0) return;
  const now = Date.now(), body = (clean(text, 400) + (S.notice_footer ? "\n\n" + S.notice_footer : "")).trim();
  await env.DB.prepare("INSERT INTO brand_notices (profile_id, kind, title, body, product_id, dismissible, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(profileId, kind, clean(title, 90), body, productId, dismissible ? 1 : 0, days ? sqlTime(now + days * DAY) : null).run();
}
const daysFrom = (v, dflt) => { if (v === "" || v == null) return dflt; const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= 0 && n <= 365 ? n : dflt; };
const needReason = (b) => { const r = clean(b.reason, 300); return r.length >= 3 ? r : null; };

// ---------------------------------------------------------------------
// Pausing / resuming a brand's plan (used when you suspend with "also pause billing")
// ---------------------------------------------------------------------
async function pausePlan(env, prof) {
  await env.DB.prepare("INSERT OR IGNORE INTO profile_plan (profile_id, base_tier_id, eff_tier_id) VALUES (?, ?, ?)").bind(prof.id, prof.tier_id || null, prof.tier_id || null).run();
  await applyPlanChange(env, prof.id);
  const { results } = await env.DB.prepare("SELECT paused_at FROM profile_plan WHERE profile_id = ?").bind(prof.id).all();
  if (results[0] && results[0].paused_at) return false;
  await env.DB.batch([
    env.DB.prepare("UPDATE profile_plan SET paused_at = ? WHERE profile_id = ?").bind(sqlTime(Date.now()), prof.id),
    env.DB.prepare("UPDATE subscriptions SET last_error = CASE WHEN auto_renew = 1 THEN 'paused_renew' ELSE last_error END, auto_renew = 0, next_charge_at = NULL WHERE profile_id = ? AND status IN ('active','past_due')").bind(prof.id)
  ]);
  await applyPlanChange(env, prof.id);
  return true;
}
async function resumePlan(env, prof) {
  const { results } = await env.DB.prepare("SELECT paused_at FROM profile_plan WHERE profile_id = ?").bind(prof.id).all();
  if (!results[0] || !results[0].paused_at) return false;
  const secs = Math.floor(Math.max(0, Date.now() - parseSql(results[0].paused_at)) / 1000);
  const shift = (col) => `CASE WHEN ${col} IS NULL THEN NULL ELSE datetime(${col}, '+' || ? || ' seconds') END`;
  await env.DB.batch([
    env.DB.prepare(`UPDATE profile_plan SET paused_at = NULL, sub_ends_at = ${shift("sub_ends_at")}, trial_ends_at = ${shift("trial_ends_at")}, grant_ends_at = ${shift("grant_ends_at")} WHERE profile_id = ?`).bind(secs, secs, secs, prof.id),
    env.DB.prepare(`UPDATE subscriptions SET current_period_end = ${shift("current_period_end")}, next_charge_at = CASE WHEN last_error = 'paused_renew' AND authorization_code IS NOT NULL THEN datetime(current_period_end, '+' || ? || ' seconds') ELSE NULL END, auto_renew = CASE WHEN last_error = 'paused_renew' AND authorization_code IS NOT NULL THEN 1 ELSE auto_renew END, last_error = CASE WHEN last_error = 'paused_renew' THEN NULL ELSE last_error END WHERE profile_id = ? AND status IN ('active','past_due')`).bind(secs, secs, prof.id)
  ]);
  await applyPlanChange(env, prof.id);
  return true;
}

export async function routeBrandAdminApi(request, env, ctx, url) {
  const m = request.method, p = url.pathname;
  if (OWNER_PATHS.includes(p)) return ownerRoutes(request, env, url, m, p);
  if (!ADMIN_PATHS.includes(p)) return null;
  if (!isAdminRequest(request, env)) return fail("Not authorized.", 401);
  try {
    if (m === "GET" && p === "/api/admin/brand") {
      const prof = await profileBySlug(env, url.searchParams.get("slug"));
      if (!prof) return fail("No brand with that link.", 404);
      const q = async (sql, ...a) => (await env.DB.prepare(sql).bind(...a).all()).results[0] || {};
      const counts = await q(
        `SELECT COALESCE(SUM(CASE WHEN is_active = 1 AND is_draft = 0 AND kind != 'service' THEN 1 ELSE 0 END), 0) AS products,
                COALESCE(SUM(CASE WHEN is_active = 1 AND is_draft = 0 AND kind = 'service' THEN 1 ELSE 0 END), 0) AS services,
                COALESCE(SUM(CASE WHEN is_active = 1 AND is_draft = 1 THEN 1 ELSE 0 END), 0) AS drafts,
                COALESCE(SUM(CASE WHEN plan_hidden = 1 THEN 1 ELSE 0 END), 0) AS plan_hidden,
                COALESCE(SUM(CASE WHEN admin_hidden = 1 THEN 1 ELSE 0 END), 0) AS admin_hidden,
                COALESCE(SUM(CASE WHEN is_active = 1 AND is_draft = 0 AND video_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS videos
         FROM products WHERE profile_id = ?`, prof.id);
      const cols = await q("SELECT COUNT(*) AS n FROM collections WHERE profile_id = ?", prof.id);
      const imgs = await q("SELECT COUNT(*) AS n FROM product_images pi JOIN products pr ON pr.id = pi.product_id WHERE pr.profile_id = ? AND pr.is_active = 1", prof.id);
      const owner = await q("SELECT email, display_name, country_code FROM users WHERE id = ?", prof.owner_id);
      const eff = await getProfileLimits(env, prof), planLimits = await getPlanLimits(env, eff.planId);
      const { results: ovs } = await env.DB.prepare("SELECT limit_key, value, note, set_at FROM profile_limit_overrides WHERE profile_id = ?").bind(prof.id).all().catch(() => ({ results: [] }));
      const status = await getPlanStatus(env, prof).catch(() => null);
      const inviter = prof.referred_by_profile_id ? await q("SELECT slug, business_name FROM profiles WHERE id = ?", prof.referred_by_profile_id) : null;
      const invited = await q("SELECT COUNT(*) AS n FROM profiles WHERE referred_by_profile_id = ?", prof.id);
      const { results: pays } = await env.DB.prepare("SELECT id, method, status, ngn_charge_amount, created_at, confirmed_at FROM subscription_payments WHERE profile_id = ? ORDER BY created_at DESC LIMIT 5").bind(prof.id).all().catch(() => ({ results: [] }));
      const notices = await q("SELECT COUNT(*) AS n FROM brand_notices WHERE profile_id = ? AND dismissed = 0 AND (expires_at IS NULL OR expires_at > ?)", prof.id, sqlTime(Date.now())).catch(() => ({ n: 0 }));
      const S = await getSettings(env), comp = await getCompleteness(env, prof, S).catch(() => null);
      const keys = Object.keys(DEFAULT_LIMITS).concat(Object.keys(eff.limits)).filter((k, i, a) => a.indexOf(k) === i);
      const used = { max_products: counts.products + counts.services, max_collections: cols.n, video_allowed: counts.videos };
      return json({ ok: true,
        brand: { id: prof.id, slug: prof.slug, name: prof.business_name, status: prof.moderation_status, suspended: !!prof.suspended_at, suspendedAt: prof.suspended_at, suspendedReason: prof.suspended_reason, active: prof.is_active, views: prof.profile_views, created: prof.created_at, category: prof.business_category, country: prof.store_country, city: prof.store_city, whatsapp: !!prof.whatsapp_number, phone: !!prof.phone_number, legacyMax: prof.max_products },
        owner, plan: { id: eff.planId, status }, counts: { ...counts, collections: cols.n, images: imgs.n },
        limits: keys.map((k) => ({ key: k, plan: planLimits[k] != null ? planLimits[k] : null, effective: eff.limits[k], overridden: eff.overridden.includes(k), used: used[k] != null ? used[k] : null })),
        overrides: ovs, inviter: inviter && inviter.slug ? inviter : null, invited: invited.n, payments: pays, notices: notices.n,
        badges: badgesFromProfile(prof), badgesAt: prof.badges_at, completeness: comp ? { done: comp.done, total: comp.total, waitDays: comp.waitDays, ok: comp.ok } : null });
    }

    if (m === "GET" && p === "/api/admin/brand-products") {
      const prof = await profileBySlug(env, url.searchParams.get("slug"));
      if (!prof) return fail("No brand with that link.", 404);
      const st = url.searchParams.get("state") || "all", q = String(url.searchParams.get("q") || "").trim().slice(0, 40), off = Math.max(0, Number(url.searchParams.get("offset")) || 0);
      let where = "profile_id = ?"; const binds = [prof.id];
      if (st === "live") where += " AND is_active = 1 AND is_draft = 0";
      else if (st === "plan_hidden") where += " AND plan_hidden = 1";
      else if (st === "admin_hidden") where += " AND admin_hidden = 1";
      else if (st === "drafts") where += " AND is_draft = 1 AND is_active = 1";
      else if (st === "removed") where += " AND is_active = 0 AND plan_hidden = 0 AND admin_hidden = 0";
      if (q) { where += " AND name LIKE ?"; binds.push(`%${q}%`); }
      const { results } = await env.DB.prepare(`SELECT id, name, kind, image_url, price_display, is_active, is_draft, plan_hidden, admin_hidden, admin_reason, created_at, slug FROM products WHERE ${where} ORDER BY created_at DESC LIMIT 30 OFFSET ?`).bind(...binds, off).all();
      return json({ ok: true, items: results, next: results.length === 30 ? off + 30 : null });
    }

    if (m === "POST" && p === "/api/admin/product-action") {
      const b = await body(request), id = String(b.id || ""), a = String(b.action || "");
      const { results } = await env.DB.prepare("SELECT id, profile_id, name FROM products WHERE id = ?").bind(id).all();
      if (!results[0]) return fail("Item not found.", 404);
      const it = results[0], S = await getSettings(env), days = daysFrom(b.notice_days, S.notice_days_item);
      if (a === "hide" || a === "delete") { if (!needReason(b)) return fail("Write a short reason (at least 3 letters). The owner will see it."); }
      const reason = needReason(b);
      if (a === "hide") {
        await env.DB.prepare("UPDATE products SET is_active = 0, plan_hidden = 0, admin_hidden = 1, admin_reason = ?, admin_hidden_at = ? WHERE id = ?").bind(reason, sqlTime(Date.now()), id).run();
        await env.DB.prepare("DELETE FROM brand_notices WHERE product_id = ? AND kind = 'item_hidden'").bind(id).run();
        await addNotice(env, S, it.profile_id, { kind: "item_hidden", title: "An item was hidden by the BiziPlex team", text: `"${it.name}" is hidden from customers. It is still in your Studio, under "Hidden by the BiziPlex team". Reason: ${reason}`, productId: id, days });
      } else if (a === "restore") {
        await env.DB.prepare("UPDATE products SET is_active = 1, admin_hidden = 0, plan_hidden = 0, admin_reason = NULL, admin_hidden_at = NULL WHERE id = ? AND is_draft = 0").bind(id).run();
        await env.DB.prepare("DELETE FROM brand_notices WHERE product_id = ? AND kind = 'item_hidden'").bind(id).run();
        await addNotice(env, S, it.profile_id, { kind: "item_restored", title: "An item is showing again", text: `"${it.name}" was checked and is visible to customers again.`, productId: id, days });
      } else if (a === "delete") {
        await env.DB.prepare("UPDATE products SET is_active = 0, plan_hidden = 0, admin_hidden = 0, admin_reason = NULL, admin_hidden_at = NULL, video_id = NULL, video_status = 'none' WHERE id = ?").bind(id).run();
        await env.DB.prepare("DELETE FROM brand_notices WHERE product_id = ? AND kind = 'item_hidden'").bind(id).run();
        await addNotice(env, S, it.profile_id, { kind: "item_removed", title: "An item was removed by the BiziPlex team", text: `"${it.name}" was removed from your brand. Reason: ${reason}`, productId: id, days });
      } else return fail("Choose hide, restore or delete.");
      await recountCollections(env, it.profile_id);
      if (a === "restore") await applyPlanChange(env, it.profile_id);   // if the brand is over its limit, the engine hides the newest extras again
      await audit(env, "admin", "item_" + a, it.profile_id, `${it.name} (${id.slice(0, 8)}) ${reason || ""}`.trim());
      return json({ success: true });
    }

    if (m === "POST" && p === "/api/admin/limit-override") {
      const b = await body(request), prof = await profileBySlug(env, b.slug), key = String(b.limit_key || "");
      if (!prof) return fail("No brand with that link.", 404);
      if (!/^[a-z0-9_]{2,40}$/.test(key)) return fail("Check the limit name.");
      if (b.value === null || b.value === "" || b.value === undefined) {
        await env.DB.prepare("DELETE FROM profile_limit_overrides WHERE profile_id = ? AND limit_key = ?").bind(prof.id, key).run();
        await audit(env, "admin", "limit_override_cleared", prof.slug, key);
      } else {
        const v = Math.floor(Number(b.value));
        if (!Number.isFinite(v) || v < -1 || v > 1e9) return fail("Type a whole number (-1 means unlimited, 0 means none).");
        await env.DB.prepare("INSERT INTO profile_limit_overrides (profile_id, limit_key, value, note, set_by) VALUES (?, ?, ?, ?, 'admin') ON CONFLICT(profile_id, limit_key) DO UPDATE SET value = excluded.value, note = excluded.note, set_at = datetime('now')").bind(prof.id, key, v, String(b.note || "").slice(0, 120) || null).run();
        await audit(env, "admin", "limit_override", prof.slug, `${key} = ${v}`);
      }
      clearPlanCaches();
      const r = await applyPlanChange(env, prof.id);
      return json({ success: true, result: r });
    }

    if (m === "POST" && p === "/api/admin/brand-action") {
      const b = await body(request), prof = await profileBySlug(env, b.slug), a = String(b.action || "");
      if (!prof) return fail("No brand with that link.", 404);
      const S = await getSettings(env);
      if (a === "suspend") {
        const reason = needReason(b); if (!reason) return fail("Write a short reason (at least 3 letters). The owner will see it.");
        // "rejected" is a value the database already allows; suspended_at is what tells a suspension apart from an ordinary rejection
        await env.DB.prepare("UPDATE profiles SET moderation_status = 'rejected', suspended_at = ?, suspended_reason = ?, updated_at = datetime('now') WHERE id = ?").bind(sqlTime(Date.now()), reason, prof.id).run();
        await env.DB.prepare("DELETE FROM brand_notices WHERE profile_id = ? AND kind IN ('suspended','reinstated')").bind(prof.id).run();
        await addNotice(env, S, prof.id, { kind: "suspended", title: "Your brand is suspended", text: `Customers cannot see your brand right now. Reason: ${reason}`, days: null, dismissible: 0 });
        const paused = b.pause_plan ? await pausePlan(env, prof) : false;
        await audit(env, "admin", "brand_suspend", prof.slug, reason + (paused ? " (plan paused)" : ""));
        return json({ success: true, paused });
      }
      if (a === "reinstate") {
        await env.DB.prepare("UPDATE profiles SET moderation_status = 'approved', suspended_at = NULL, suspended_reason = NULL, updated_at = datetime('now') WHERE id = ?").bind(prof.id).run();
        await env.DB.prepare("DELETE FROM brand_notices WHERE profile_id = ? AND kind IN ('suspended','reinstated')").bind(prof.id).run();
        await addNotice(env, S, prof.id, { kind: "reinstated", title: "Your brand is back", text: "Your brand is visible to customers again.", days: daysFrom(b.notice_days, S.notice_days_brand) });
        const resumed = b.resume_plan ? await resumePlan(env, prof) : false;
        await audit(env, "admin", "brand_reinstate", prof.slug, resumed ? "plan resumed" : "");
        return json({ success: true, resumed });
      }
      return fail("Choose suspend or reinstate.");
    }
  } catch (err) {
    console.error("Brand admin failed:", err);
    return fail("Something went wrong: " + String((err && err.message) || err).slice(0, 160), 500);
  }
  return null;
}

// ---------------------------------------------------------------------
// What the OWNER sees
// ---------------------------------------------------------------------
async function ownerRoutes(request, env, url, m, p) {
  try {
    if (m !== "GET" && !sameOrigin(request)) return fail("Not allowed", 403);
    const tok = cookie(request, "liyog_session"), uid = tok ? await verifySessionToken(env, tok) : null;
    if (!uid) return fail("Please sign in.", 401);
    let pid, b = null;
    if (m === "GET") pid = String(url.searchParams.get("profile_id") || ""); else { b = await body(request); pid = String(b.profile_id || ""); }
    const { results } = await env.DB.prepare("SELECT id, suspended_at, suspended_reason FROM profiles WHERE id = ? AND owner_id = ?").bind(pid, uid).all();
    const prof = results[0]; if (!prof) return fail("Not your profile.", 403);

    if (m === "GET" && p === "/api/studio/notices") {
      const { results: rows } = await env.DB.prepare("SELECT id, kind, title, body, dismissible, created_at, expires_at FROM brand_notices WHERE profile_id = ? AND dismissed = 0 AND (expires_at IS NULL OR expires_at > ?) ORDER BY id DESC LIMIT 8").bind(pid, sqlTime(Date.now())).all();
      const { results: c } = await env.DB.prepare("SELECT COUNT(*) AS n FROM products WHERE profile_id = ? AND admin_hidden = 1").bind(pid).all();
      return new Response(JSON.stringify({ ok: true, suspended: !!prof.suspended_at, notices: rows, adminHidden: Number(c[0].n) || 0 }), { headers: { "content-type": "application/json", "cache-control": "private, no-store" } });
    }
    if (m === "GET" && p === "/api/studio/admin-hidden") {
      const { results: rows } = await env.DB.prepare("SELECT id, name, kind, image_url, price_display, admin_reason, admin_hidden_at FROM products WHERE profile_id = ? AND admin_hidden = 1 ORDER BY admin_hidden_at DESC LIMIT 100").bind(pid).all();
      return new Response(JSON.stringify({ ok: true, items: rows }), { headers: { "content-type": "application/json", "cache-control": "private, no-store" } });
    }
    if (m === "POST" && p === "/api/studio/notice-dismiss") {
      await env.DB.prepare("UPDATE brand_notices SET dismissed = 1 WHERE id = ? AND profile_id = ? AND dismissible = 1").bind(Number(b.id) || 0, pid).run();
      return new Response(JSON.stringify({ success: true }), { headers: { "content-type": "application/json" } });
    }
  } catch (e) { console.error("Owner notices failed:", e); return fail("This couldn't load right now.", 500); }
  return null;
}

/** Nightly: old messages, expired quotes, and the oldest 30 stale badge caches. Wired in index.js scheduled(). */
export async function runRound11Nightly(env) {
  const out = {}, now = Date.now();
  try {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM brand_notices WHERE expires_at IS NOT NULL AND expires_at < ?").bind(sqlTime(now - DAY)),
      env.DB.prepare("DELETE FROM brand_notices WHERE dismissed = 1 AND created_at < ?").bind(sqlTime(now - 30 * DAY))
    ]);
  } catch (e) { console.error("Notice clean-up failed:", e); }
  try { out.quotes = await cleanupQuotes(env); } catch (e) { console.error("Quote clean-up failed:", e); }
  try {
    const S = await getSettings(env);
    const { results } = await env.DB.prepare("SELECT id FROM profiles WHERE is_active = 1 AND moderation_status = 'approved' AND (badges_at IS NULL OR badges_at < ?) ORDER BY badges_at ASC LIMIT 30").bind(sqlTime(now - S.badge_refresh_hours * 3600e3)).all();
    let n = 0; for (const r of results) { try { await refreshBadges(env, r.id); n++; } catch (e) { /* next */ } }
    out.badges = n;
  } catch (e) { console.error("Badge refresh failed:", e); }
  return out;
}


