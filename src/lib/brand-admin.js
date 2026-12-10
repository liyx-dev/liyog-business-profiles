// =====================================================================
// BIZIPLEX — src/lib/brand-admin.js   (Round 10)
// The BRAND INSPECTOR: look inside any brand, and act on it. Every call needs your admin secret and is written to the audit log.
//   GET  /api/admin/brand?slug=            the whole picture: owner, plan (and gift/trial), the exact counts, the limits that really apply
//                                          (plan limit, your override, what is used), BiziPartner link, last payments
//   GET  /api/admin/brand-products?slug=   its items (search, filter by state), 30 at a time
//   POST /api/admin/product-action         hide / restore / delete one item (your hide is permanent until YOU restore it)
//   POST /api/admin/limit-override         set or clear one limit for ONE brand (wins over the plan)
//   POST /api/admin/brand-action           suspend / reinstate the whole brand, or save a private note
// =====================================================================
import { isAdminRequest } from "./security.js";
import { getProfileLimits, getPlanLimits, clearPlanCaches, DEFAULT_LIMITS } from "./plans.js";
import { getPlanStatus, applyPlanChange } from "./plan-engine.js";
import { audit } from "./subscriptions.js";

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const fail = (m, s = 400) => json({ error: m }, s);
async function body(request) { try { const t = await request.text(); return t.length > 20000 ? {} : JSON.parse(t || "{}"); } catch (e) { return {}; } }
const PATHS = ["/api/admin/brand", "/api/admin/brand-products", "/api/admin/product-action", "/api/admin/limit-override", "/api/admin/brand-action"];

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

export async function routeBrandAdminApi(request, env, ctx, url) {
  if (!PATHS.includes(url.pathname)) return null;
  if (!isAdminRequest(request, env)) return fail("Not authorized.", 401);
  const m = request.method, p = url.pathname;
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
      const keys = Array.from(new Set([...Object.keys(DEFAULT_LIMITS), ...Object.keys(eff.limits)]));
      const used = { max_products: counts.products + counts.services, max_collections: cols.n, video_allowed: counts.videos };
      return json({ ok: true,
        brand: { id: prof.id, slug: prof.slug, name: prof.business_name, status: prof.moderation_status, active: prof.is_active, views: prof.profile_views, created: prof.created_at, category: prof.business_category, country: prof.store_country, city: prof.store_city, whatsapp: !!prof.whatsapp_number, phone: !!prof.phone_number, legacyMax: prof.max_products },
        owner, plan: { id: eff.planId, status }, counts: { ...counts, collections: cols.n, images: imgs.n },
        limits: keys.map((k) => ({ key: k, plan: planLimits[k] != null ? planLimits[k] : null, effective: eff.limits[k], overridden: eff.overridden.includes(k), used: used[k] != null ? used[k] : null })),
        overrides: ovs, inviter: inviter && inviter.slug ? inviter : null, invited: invited.n, payments: pays });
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
      const { results } = await env.DB.prepare(`SELECT id, name, kind, image_url, price_display, is_active, is_draft, plan_hidden, admin_hidden, created_at, slug FROM products WHERE ${where} ORDER BY created_at DESC LIMIT 30 OFFSET ?`).bind(...binds, off).all();
      return json({ ok: true, items: results, next: results.length === 30 ? off + 30 : null });
    }

    if (m === "POST" && p === "/api/admin/product-action") {
      const b = await body(request), id = String(b.id || ""), a = String(b.action || "");
      const { results } = await env.DB.prepare("SELECT id, profile_id, name FROM products WHERE id = ?").bind(id).all();
      if (!results[0]) return fail("Item not found.", 404);
      const it = results[0];
      if (a === "hide") await env.DB.prepare("UPDATE products SET is_active = 0, plan_hidden = 0, admin_hidden = 1 WHERE id = ?").bind(id).run();
      else if (a === "restore") await env.DB.prepare("UPDATE products SET is_active = 1, admin_hidden = 0, plan_hidden = 0 WHERE id = ? AND is_draft = 0").bind(id).run();
      else if (a === "delete") await env.DB.prepare("UPDATE products SET is_active = 0, plan_hidden = 0, admin_hidden = 0, video_id = NULL, video_status = 'none' WHERE id = ?").bind(id).run();
      else return fail("Choose hide, restore or delete.");
      await recountCollections(env, it.profile_id);
      if (a === "restore") await applyPlanChange(env, it.profile_id);   // if the brand is over its limit, the engine hides the newest extras again
      await audit(env, "admin", "item_" + a, it.profile_id, `${it.name} (${id.slice(0, 8)}) ${String(b.reason || "").slice(0, 100)}`);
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
      const r = await applyPlanChange(env, prof.id);   // a changed item limit hides or shows items right away
      return json({ success: true, result: r });
    }

    if (m === "POST" && p === "/api/admin/brand-action") {
      const b = await body(request), prof = await profileBySlug(env, b.slug), a = String(b.action || "");
      if (!prof) return fail("No brand with that link.", 404);
      if (a === "suspend") await env.DB.prepare("UPDATE profiles SET moderation_status = 'suspended', updated_at = datetime('now') WHERE id = ?").bind(prof.id).run();
      else if (a === "reinstate") await env.DB.prepare("UPDATE profiles SET moderation_status = 'approved', updated_at = datetime('now') WHERE id = ?").bind(prof.id).run();
      else return fail("Choose suspend or reinstate.");
      await audit(env, "admin", "brand_" + a, prof.slug, String(b.reason || "").slice(0, 120));
      return json({ success: true });
    }
  } catch (err) {
    console.error("Brand admin failed:", err);
    return fail("Something went wrong: " + String((err && err.message) || err).slice(0, 160), 500);
  }
  return null;
}

