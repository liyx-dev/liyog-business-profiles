// =====================================================================
// BIZIPLEX — src/lib/referral.js   (Round 10: now follows the BiziPartner method)
//
// OLD idea (retired): a referral unlocked product listings. That no longer exists: every brand gets its free
// listings from its PLAN (see plans.js), so nothing here can lock or unlock anyone.
//
// NEW idea: a referral is the link between a brand and the brand that invited it (profiles.referred_by_profile_id).
// MONEY follows it in partner.js: when the invited brand PAYS for a plan, the partner earns a share.
// What this file still does:
//   * isReferralQualifyingProfile / maybeCreditReferral: records that an invited brand finished a REAL profile.
//     It is a trust signal ("complete profile"), shown to the inviter and useful for spotting fake sign-ups.
//     It does NOT decide earnings: only a paid plan does.
//   * getMyReferrals: the list used by the old "Referrals" sheet on the brand page.
//   * canAddMoreProducts: now answers from the plan (plans.js), never from the old referral counter.
// =====================================================================
import { getProfileLimits, hasRoom } from "./plans.js";

/** A "complete, real-looking" profile: contact, logo + cover, tagline + story, at least 3 gallery photos. */
export function isReferralQualifyingProfile(profile) {
  if (profile.moderation_status !== "approved") return false;
  const hasContact = !!(profile.whatsapp_number || profile.phone_number);
  const hasMedia = !!profile.logo_url && !!profile.cover_url;
  const hasContent = !!profile.tagline && !!profile.bio_html;
  let photos = [];
  try { photos = JSON.parse(profile.store_photos || "[]"); } catch (e) { /* none */ }
  return hasContact && hasMedia && hasContent && Array.isArray(photos) && photos.length >= 3;
}

/** Called after every profile save. Records once that an invited brand became a complete profile. Safe to call repeatedly. */
export async function maybeCreditReferral(env, profile) {
  if (!profile.referred_by_profile_id) return;
  if (!isReferralQualifyingProfile(profile)) return;
  const { results: existing } = await env.DB.prepare("SELECT id FROM referral_credits WHERE referred_profile_id = ?").bind(profile.id).all();
  if (existing.length > 0) return;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO referral_credits (referred_profile_id, referring_profile_id, credited_at) VALUES (?, ?, datetime('now'))").bind(profile.id, profile.referred_by_profile_id),
    env.DB.prepare("UPDATE profiles SET completed_referrals_count = completed_referrals_count + 1 WHERE id = ?").bind(profile.referred_by_profile_id)
  ]);
}

/** Kept so older callers keep working. Listings now come from the plan, so this is always true. */
export function hasUnlockedProducts() { return true; }

/** Room for one more listing, from the brand's PLAN (and any override you set), not from referrals. */
export async function canAddMoreProducts(env, profileId) {
  const { results } = await env.DB.prepare("SELECT id, tier_id, max_products FROM profiles WHERE id = ?").bind(profileId).all();
  if (!results.length) return { allowed: false, max: 0, current: 0 };
  const { limits } = await getProfileLimits(env, results[0]);
  const { results: c } = await env.DB.prepare("SELECT COUNT(*) AS n FROM products WHERE profile_id = ? AND is_active = 1 AND is_draft = 0").bind(profileId).all();
  const current = Number(c[0].n) || 0;
  return { allowed: hasRoom(current, limits.max_products), max: limits.max_products, current };
}

/**
 * Brands invited through this brand's link: those with a complete profile, and those still setting up.
 * Each also says whether it is on a paid plan right now (that is what earns the partner money).
 */
export async function getMyReferrals(env, profileId) {
  const { results: completed } = await env.DB.prepare(
    `SELECT p.id, p.business_name, p.slug, p.logo_url, p.tier_id, rc.credited_at
     FROM referral_credits rc JOIN profiles p ON p.id = rc.referred_profile_id
     WHERE rc.referring_profile_id = ? ORDER BY rc.credited_at DESC LIMIT 100`).bind(profileId).all();
  const { results: pending } = await env.DB.prepare(
    `SELECT p.id, p.business_name, p.slug, p.logo_url, p.tier_id, p.created_at
     FROM profiles p WHERE p.referred_by_profile_id = ?
       AND p.id NOT IN (SELECT referred_profile_id FROM referral_credits WHERE referring_profile_id = ?)
     ORDER BY p.created_at DESC LIMIT 100`).bind(profileId, profileId).all();
  const tag = (r) => ({ ...r, on_plan: !!r.tier_id });
  return { completed: completed.map(tag), pending: pending.map(tag) };
}

