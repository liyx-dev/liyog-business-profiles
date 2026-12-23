// =====================================================================
// BIZIPLEX — src/lib/plans.js   (Round 10)
// One place that answers "what is this brand allowed to do?".
// Every number lives in D1 (plans + plan_limits), so the admin page can change limits with NO deploy.
// -1 means unlimited. If the tables are missing or empty, safe built-in defaults apply, so a database hiccup can never brick uploads.
//
// NEW in Round 10: a limit can be overridden for ONE brand (table profile_limit_overrides, set on Admin > Brands & plans).
// The override wins over the plan. All overrides are read in ONE small query and remembered for a minute, so this costs
// the database about one read a minute per server, not one per page.
// Public pages should ALWAYS ask this file ("getProfileLimits") what to show, never decide from the browser.
// =====================================================================

export const DEFAULT_LIMITS = Object.freeze({
  max_products: 5,
  max_images_per_product: 1,
  video_allowed: 0,
  max_collections: 2,
  catalogue_collections_strip: 5,
  catalogue_videos_strip: 5,
  catalogue_services_strip: 6,
  max_items_per_collection: 25,
  followers_cap: 50,
  followers_notifiable: 0,
  follower_list_mode: 0,
  follower_list_n: 0
});

const TTL_MS = 60 * 1000;
const limitCache = new Map();
let tierMapCache = null;
let overrideCache = { at: 0, map: null };

export function clearPlanCaches() { limitCache.clear(); tierMapCache = null; overrideCache = { at: 0, map: null }; }

async function tierMap(env) {
  if (tierMapCache && Date.now() - tierMapCache.at < TTL_MS) return tierMapCache.map;
  const map = {};
  try {
    const { results } = await env.DB.prepare("SELECT plan_id, legacy_tier_id FROM plans WHERE legacy_tier_id IS NOT NULL").all();
    for (const r of results) map[r.legacy_tier_id] = r.plan_id;
  } catch (e) { /* plans table not created yet -> everyone is "free" */ }
  tierMapCache = { at: Date.now(), map };
  return map;
}

export async function getPlanId(env, profile) {
  if (!profile || !profile.tier_id) return "free";
  const map = await tierMap(env);
  return map[profile.tier_id] || "free";
}

export async function getPlanLimits(env, planId) {
  const hit = limitCache.get(planId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.limits;
  const limits = { ...DEFAULT_LIMITS };
  try {
    const { results } = await env.DB.prepare("SELECT limit_key, value FROM plan_limits WHERE plan_id = ?").bind(planId).all();
    // any limit name stored in plan_limits is available (BiziFeed, BiziChat, escrow...), not only the built-in ones
    for (const r of results) if (/^[a-z0-9_]{2,40}$/.test(r.limit_key)) limits[r.limit_key] = Number(r.value);
  } catch (e) { /* defaults */ }
  limitCache.set(planId, { at: Date.now(), limits });
  return limits;
}

async function allOverrides(env) {
  if (overrideCache.map && Date.now() - overrideCache.at < TTL_MS) return overrideCache.map;
  const map = new Map();
  try {
    const { results } = await env.DB.prepare("SELECT profile_id, limit_key, value FROM profile_limit_overrides LIMIT 5000").all();
    for (const r of results) { if (!map.has(r.profile_id)) map.set(r.profile_id, {}); map.get(r.profile_id)[r.limit_key] = Number(r.value); }
  } catch (e) { /* table not created yet: nobody has overrides */ }
  overrideCache = { at: Date.now(), map };
  return map;
}

/** Effective limits for one brand: its plan, then the "never lose capacity you already had" floor, then YOUR overrides. */
export async function getProfileLimits(env, profile) {
  const planId = await getPlanId(env, profile);
  const limits = { ...(await getPlanLimits(env, planId)) };
  if (limits.max_products >= 0) {
    const legacy = Number(profile && profile.max_products) || 0;
    if (legacy > limits.max_products) limits.max_products = legacy;
  }
  let overridden = [];
  if (profile && profile.id) {
    const ov = (await allOverrides(env)).get(profile.id);
    if (ov) { for (const k of Object.keys(ov)) limits[k] = ov[k]; overridden = Object.keys(ov); }
  }
  return { planId, limits, overridden };
}

/** true when another item still fits. limit < 0 = unlimited. */
export function hasRoom(used, limit) {
  return limit < 0 || used < limit;
}

/**
 * What a PUBLIC page may show for this brand, decided on the server (so nobody can switch it on by editing the browser code).
 * Pass the limits from getProfileLimits.
 */
export function publicEntitlements(limits) {
  const n = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    videoAllowed: n(limits.video_allowed, 0) > 0,
    maxImages: n(limits.max_images_per_product, 1),          // -1 = unlimited
    maxCollections: n(limits.max_collections, 2),            // -1 = unlimited
    maxItemsPerCollection: n(limits.max_items_per_collection, 25)
  };
}
/** Keeps only the allowed number of photos (the first ones). */
export function limitImages(images, maxImages) {
  return maxImages < 0 || !Array.isArray(images) ? images : images.slice(0, Math.max(1, maxImages));
}
