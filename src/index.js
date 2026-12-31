// index.js edited for boost analytics:
import PROFILE_CSS from "./assets/profile-css.txt";
import PROFILE_JS from "./assets/profile-js.txt";
import PRODUCT_PAGES_CLIENT_JS from "./assets/product-pages-client.txt";
import PRODUCT_PAGES_CSS from "./assets/product-pages.txt";
import PROFILE_TEMPLATE_HTML from "./assets/profile-template.html";
import AUTH_UI_JS from "./assets/auth-ui-js.txt";
import AUTH_UI_CSS from "./assets/auth-ui-css.txt";
import REVIEWS_UI_JS from "./assets/reviews-ui-js.txt";
import TIERS_UI_JS from "./assets/tiers-ui.txt";
import BOOST_UI_JS from "./assets/boost-ui.txt";
import SPONSORED_UI_JS from "./assets/sponsored-ui.txt";
import { verifyGoogleToken, findOrCreateUser, createSessionToken, verifySessionToken } from "./lib/auth.js";
import { checkText, checkImage, saveModerationFlags, getReadableRejectionMessage } from "./lib/moderation.js";
import * as reviews from "./lib/reviews.js";
import { handleCreateProduct, handleUpdateProduct, handleDeleteProduct, handleListProducts, handleUploadProductImage } from "./lib/products.js";
import * as productsEngagement from "./lib/products-engagement.js";
import { handleProductsListingPage, handleProductDetailPage, handleCollectionPage, handleVideoPage } from "./lib/product-pages.js";
import { maybeCreditReferral, getMyReferrals } from "./lib/referral.js";
import {
  handleBoostStatus, handleActivateBoost, handleBoostConfig,
  handleGetBoostPricing, handleBoostCheckout, handleBoostPaystackCallback,
  handleBoostPaystackWebhook, handleActivateBoostPurchase, handleActiveBoosts, handleBoostRecap, COUNTRY_NAMES
} from "./lib/boost.js";
import { handleSponsoredProfiles, handleSponsoredProducts, handleSponsoredCatalogues } from "./lib/discovery.js";
import { handleAdTrack, handleBoostInsights, handleBoostInsightDetail } from "./lib/ad-analytics.js";
import { runBoostMaintenance, handleMaintenanceRequest } from "./lib/maintenance.js";
import { handleGetPricing, handleCheckout, handlePaystackCallback, handlePaystackWebhook, handleActivateTier, handleTierStatus } from "./lib/tiers.js";
import { parseRichText, stripRichTextSyntax, RICHTEXT_MAX_LENGTH } from "./lib/richtext.js";
import SITE_CSS from "./assets/site-css.txt";
import SITE_JS from "./assets/site-js.txt";
import { serveBrandAsset, serveManifest, profileShellHtml } from "./lib/layout.js";
import { renderHomePage, renderExplorePage } from "./lib/site-pages.js";
import SHOP_CSS from "./assets/shop-css.txt";
import SHOP_UI_JS from "./assets/shop-ui.txt";
import STUDIO_UI_JS from "./assets/studio-ui.txt";
import { routeShopApi, runShopMaintenance } from "./lib/shop-api.js";
import { brandSeoEnhance } from "./lib/brand-seo.js";
import STUDIO_APP_JS from "./assets/studio-app.txt";
import STUDIO_CSS from "./assets/studio-css.txt";
import { studioShellHtml } from "./lib/studio-shell.js";
import { routeStudioApi } from "./lib/studio-api.js";
import PLANS_UI_JS from "./assets/plans-ui.txt";
import ADMIN_UI_JS from "./assets/admin-ui.txt";
import { routePlansApi, runPlanNightly } from "./lib/subscriptions.js";
import { routeAdminApi, adminShellHtml } from "./lib/admin-api.js";
import { routePartnerApi, runPartnerNightly } from "./lib/partner.js";
import { routePartnerAdminApi } from "./lib/partner-admin.js";
import { routeBoardApi } from "./lib/board.js";
import { renderPartnerTerms } from "./lib/partner-terms.js";
import { routeBrandAdminApi, runRound11Nightly } from "./lib/brand-admin.js";
import { getProfileLimits, publicEntitlements } from "./lib/plans.js";
import { getBadgeDefs, badgesFromProfile, badgeChipsHtml, maybeRefreshBadges, routeBadgesApi } from "./lib/badges.js";
import BADGES_CSS from "./assets/badges-css.txt";
import { smartNotFound, renderBrandUnavailable } from "./lib/unavailable.js";
import FOLLOW_UI_JS from "./assets/follow-ui.txt";
import FOLLOW_CSS from "./assets/follow-css.txt";
import { routeFollowApi, runFollowNightly } from "./lib/follow.js";
import { routeStewardApi, runJob, runStewardCleanup, setJobRunners } from "./lib/steward.js";
import NOTIFY_UI_JS from "./assets/notify-ui.txt";
import { routeNotifyApi, runNotifyQueue, runNotifyNightly, onItemPublished, notifyFirstReview } from "./lib/notify.js";
import { routePerfApi, bump, classifyReferrer, runReportsNightly } from "./lib/perf.js";
import { updatesShellHtml } from "./lib/updates-page.js";

const GOOGLE_CLIENT_ID = "339189715859-r0ieuulq2932t2s4paq0muvmj0mlkln1.apps.googleusercontent.com";

// ---- Biziplex: new-site gate. Old domain keeps its exact old behavior. ----
function isNewSite(url) {
  return url.hostname === "biziplex.com" || url.hostname.endsWith(".biziplex.com");
}

function escAttrServer(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" }
  });
}

// Minimal real HTML document for /b/:slug and /join on the new domain.
// profile.js (brands.js) still renders the page, but title/description/
// canonical/OG are now server-side, so Google and link previews see them.
function appShellHtml(url, { slug = null, profile = null } = {}) {
  const o = url.origin;
  const title = profile ? `${profile.business_name} | Biziplex` : "Biziplex — Brand profiles & catalogues";
  const desc = profile
    ? (profile.tagline || `${profile.business_name} on Biziplex.`)
    : "Create your free brand profile on Biziplex.";
  const canonical = slug ? `${o}/b/${encodeURIComponent(slug)}` : `${o}/join`;
  const image = profile ? (profile.logo_url || profile.cover_url || "") : "";
  const noindex = slug && !profile ? '<meta name="robots" content="noindex">' : "";
  const slugJs = JSON.stringify(slug || null).replace(/</g, "\\u003c");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escAttrServer(title)}</title>
<meta name="description" content="${escAttrServer(desc)}">
<link rel="canonical" href="${escAttrServer(canonical)}">
${noindex}
<meta property="og:title" content="${escAttrServer(title)}">
<meta property="og:description" content="${escAttrServer(desc)}">
<meta property="og:url" content="${escAttrServer(canonical)}">
${image ? `<meta property="og:image" content="${escAttrServer(image)}">` : ""}
<style>html,body{margin:0}</style>
<link rel="stylesheet" href="${o}/brands.css">
<link rel="stylesheet" href="${o}/auth-ui.css">
<script>
(function(){try{var t=localStorage.getItem("liyog_shop_theme");if(t==="dark"||t==="light")document.documentElement.setAttribute("data-theme",t);}catch(e){}})();
window.__LIYOG_SLUG__ = ${slugJs};
</script>
</head>
<body>
<div id="liyog-profile-root"></div>
<script src="${o}/auth-ui.js"></script>
<script src="${o}/reviews-ui.js"></script>
<script src="${o}/tiers-ui.js"></script>
<script src="${o}/boost-ui.js"></script>
<script src="${o}/sponsored-ui.js"></script>
<script src="${o}/brands.js"></script>
</body>
</html>`;
}

function computeIsVerified(profile) {
  const daysSinceCreated = (Date.now() - new Date(profile.created_at.replace(" ", "T") + "Z").getTime()) / (1000 * 60 * 60 * 24);
  if (daysSinceCreated < 7) return false;
  if (profile.moderation_status !== "approved") return false;

  const hasContact = !!(profile.whatsapp_number || profile.phone_number);
  const hasMedia = !!profile.logo_url && !!profile.cover_url;
  const hasContent = !!profile.tagline && !!profile.bio_html;
  const photos = safeParseArray(profile.store_photos);
  const hasGallery = photos.length > 0;

  return hasContact && hasMedia && hasContent && hasGallery;
}

function safeParseArray(val) {
  try { const parsed = JSON.parse(val || "[]"); return Array.isArray(parsed) ? parsed : []; }
  catch (e) { return []; }
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function getCookie(request, name) {
  const cookieHeader = request.headers.get("Cookie") || "";
  const match = cookieHeader.match(new RegExp(`${name}=([^;]+)`));
  return match ? match[1] : null;
}

/**
 * Parses a contact string (phone or email) and returns a clean, clickable action URL.
 * Automatically handles WhatsApp formatting or mailto syntax.
 */
function formatContactLink(contact) {
  if (!contact) return "";
  const trimmed = contact.trim();
  
  // Simple check: if it contains '@' and looks like an email, use mailto
  if (trimmed.includes("@") && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    return `mailto:${trimmed}`;
  }
  
  // Treat as phone number / WhatsApp link
  // Strip non-numeric characters except +
  const numericOnly = trimmed.replace(/[^\d+]/g, "");
  // Ensure we have a valid country code (clean leading 0s for WhatsApp direct links if necessary)
  let cleanNumber = numericOnly;
  if (cleanNumber.startsWith("0") && !cleanNumber.startsWith("+")) {
    // If it starts with 0 (typical for local Nigerian numbers) we assume country prefix +234
    cleanNumber = "234" + cleanNumber.slice(1);
  } else if (cleanNumber.startsWith("+")) {
    cleanNumber = cleanNumber.replace("+", "");
  }
  
  return `https://wa.me/${cleanNumber}`;
}

// Each cron run has its own small budget on Workers Free, so the work is split into groups.
const JOB_FUNCS = {
  logs_cleanup: (env) => cleanupOldLogs(env),
  plan_nightly: (env) => runPlanNightly(env),
  partner_nightly: (env) => runPartnerNightly(env),
  round11_nightly: (env) => runRound11Nightly(env),
  reviews_archive: (env) => reviews.runScheduledArchive(env),
  review_insights: (env) => reviews.runScheduledInsights(env),
  product_insights: (env) => productsEngagement.runScheduledProductInsights(env),
  catalogue_insights: (env) => productsEngagement.runScheduledCatalogueInsights(env),
  shop_maintenance: (env) => runShopMaintenance(env),
  follow_nightly: (env) => runFollowNightly(env),
  steward_cleanup: (env) => runStewardCleanup(env),
  notify_nightly: (env) => runNotifyNightly(env),
  notify_queue: (env) => runNotifyQueue(env),
  report_nightly: (env) => runReportsNightly(env)
};

const JOB_GROUPS = {
  "0 3 * * *": ["logs_cleanup", "plan_nightly", "partner_nightly", "round11_nightly"],
  "10 3 * * *": ["reviews_archive", "review_insights", "product_insights", "catalogue_insights", "shop_maintenance"],
  "20 3 * * *": ["follow_nightly", "steward_cleanup"],
  "30 3 * * *": ["notify_nightly", "report_nightly"],
  "*/5 * * * *": ["notify_queue"]
};
setJobRunners(JOB_FUNCS);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // -----------------------------------------------------------------
    // Static assets
    //
    // NOTE: These are served with an explicit "no-store" Cache-Control
    // header. Without it, Cloudflare's edge commonly caches .css/.js
    // responses by file extension regardless of what the Worker sends,
    // independent of any browser-side hard refresh — so a real deploy
    // can silently keep serving a stale asset to visitors. If that
    // matters more than always-fresh assets (e.g. traffic grows and the
    // extra origin hits become a cost/latency concern), replace
    // "no-store" with a short max-age plus a cache-busting version
    // query param on the <link>/<script> tags in the Blogger template
    // instead of removing this header outright.
    // -----------------------------------------------------------------
    const NO_CACHE_HEADERS = { "cache-control": "no-store" };
    if (url.pathname === "/brands.css") {
      return new Response(PROFILE_CSS, { headers: { "content-type": "text/css; charset=utf-8", ...NO_CACHE_HEADERS } });
    }
    if (url.pathname === "/brands.js") {
      return new Response(PROFILE_JS, { headers: { "content-type": "application/javascript; charset=utf-8", ...NO_CACHE_HEADERS } });
    }
    if (url.pathname === "/product-pages-client.js") {
      return new Response(PRODUCT_PAGES_CLIENT_JS, { headers: { "content-type": "application/javascript; charset=utf-8", ...NO_CACHE_HEADERS } });
    }
    if (url.pathname === "/product-pages.css") {
      return new Response(PRODUCT_PAGES_CSS, { headers: { "content-type": "text/css; charset=utf-8", ...NO_CACHE_HEADERS } });
    }
if (url.pathname === "/reviews-ui.js") {
      return new Response(REVIEWS_UI_JS, { headers: { "content-type": "application/javascript; charset=utf-8", ...NO_CACHE_HEADERS } });
    }
    if (url.pathname === "/tiers-ui.js") {
      return new Response(TIERS_UI_JS, { headers: { "content-type": "application/javascript; charset=utf-8", ...NO_CACHE_HEADERS } });
    }
    if (url.pathname === "/boost-ui.js") {
      return new Response(BOOST_UI_JS, { headers: { "content-type": "application/javascript; charset=utf-8", ...NO_CACHE_HEADERS } });
    }
    if (url.pathname === "/sponsored-ui.js") {
      return new Response(SPONSORED_UI_JS, { headers: { "content-type": "application/javascript; charset=utf-8", ...NO_CACHE_HEADERS } });
    }
    if (url.pathname === "/brands-template.html") {
      return new Response(PROFILE_TEMPLATE_HTML, { headers: { "content-type": "text/html; charset=utf-8", ...NO_CACHE_HEADERS } });
    }
    if (url.pathname === "/auth-ui.js") {
      return new Response(AUTH_UI_JS, { headers: { "content-type": "application/javascript; charset=utf-8", ...NO_CACHE_HEADERS } });
    }
    if (url.pathname === "/auth-ui.css") {
      return new Response(AUTH_UI_CSS, { headers: { "content-type": "text/css; charset=utf-8", ...NO_CACHE_HEADERS } });
    }
if (url.pathname === "/site.css") {
      return new Response(SITE_CSS, { headers: { "content-type": "text/css; charset=utf-8", ...NO_CACHE_HEADERS } });
    }
    if (url.pathname === "/site.js") {
      return new Response(SITE_JS, { headers: { "content-type": "application/javascript; charset=utf-8", ...NO_CACHE_HEADERS } });
    }

if (url.pathname === "/shop.css") return new Response(SHOP_CSS, { headers: { "content-type": "text/css; charset=utf-8", ...NO_CACHE_HEADERS } });
if (url.pathname === "/badges.css") return new Response(BADGES_CSS, { headers: { "content-type": "text/css; charset=utf-8", ...NO_CACHE_HEADERS } });
   if (url.pathname === "/follow.css") return new Response(FOLLOW_CSS, { headers: { "content-type": "text/css; charset=utf-8", ...NO_CACHE_HEADERS } });
if (url.pathname === "/follow-ui.js") return new Response(FOLLOW_UI_JS, { headers: { "content-type": "application/javascript; charset=utf-8", ...NO_CACHE_HEADERS } });
if (url.pathname === "/notify-ui.js") return new Response(NOTIFY_UI_JS, { headers: { "content-type": "application/javascript; charset=utf-8", ...NO_CACHE_HEADERS } });
 if (url.pathname === "/shop-ui.js") return new Response(SHOP_UI_JS, { headers: { "content-type": "application/javascript; charset=utf-8", ...NO_CACHE_HEADERS } });
    if (url.pathname === "/studio-ui.js") return new Response(STUDIO_UI_JS, { headers: { "content-type": "application/javascript; charset=utf-8", ...NO_CACHE_HEADERS } });

if (url.pathname === "/studio.css") return new Response(STUDIO_CSS, { headers: { "content-type": "text/css; charset=utf-8", ...NO_CACHE_HEADERS } });
    if (url.pathname === "/studio-app.js") return new Response(STUDIO_APP_JS, { headers: { "content-type": "application/javascript; charset=utf-8", ...NO_CACHE_HEADERS } });

if (url.pathname === "/plans-ui.js") return new Response(PLANS_UI_JS, { headers: { "content-type": "application/javascript; charset=utf-8", ...NO_CACHE_HEADERS } });
if (url.pathname === "/admin-ui.js") return new Response(ADMIN_UI_JS, { headers: { "content-type": "application/javascript; charset=utf-8", ...NO_CACHE_HEADERS } });

    if (url.pathname === "/manifest.webmanifest") return serveManifest(url.origin);
    const brandFile = serveBrandAsset(url.pathname);
    if (brandFile) return brandFile;

    if (url.pathname === "/api/config") {
      const pagePath = await getSetting(env, "blogger_profile_page", "/p/brands.html");
      return jsonResponse({ blogger_profile_page: pagePath, google_client_id: GOOGLE_CLIENT_ID });
    }

    // -----------------------------------------------------------------
    // Auth: sign in with Google
    // -----------------------------------------------------------------
    if (url.pathname === "/api/auth/google" && request.method === "POST") {
      const body = await request.json();
      const payload = await verifyGoogleToken(body.credential, GOOGLE_CLIENT_ID);
      if (!payload) return jsonResponse({ error: "Invalid Google token" }, 401);

      const user = await findOrCreateUser(env, payload, body.marketingOptIn === true);
      const sessionToken = await createSessionToken(env, user.id);

        // UPDATED: Added business_name and moderation_status to fix UNDEFINED in auth-ui.js
      const { results: existingProfiles } = await env.DB.prepare(
        "SELECT id, slug, business_name, moderation_status FROM profiles WHERE owner_id = ?"
      ).bind(user.id).all();

      const response = jsonResponse({
        user: { id: user.id, email: user.email, name: user.display_name, avatar: user.avatar_url },
        profiles: existingProfiles
      });
      response.headers.set(
        "Set-Cookie",
        `liyog_session=${sessionToken}; Path=/; Max-Age=2592000; Secure; HttpOnly; SameSite=Lax`
      );
      return response;
    }

    // Returns the current logged-in user
    if (url.pathname === "/api/auth/me") {
      const sessionToken = getCookie(request, "liyog_session");
      if (!sessionToken) return jsonResponse({ loggedIn: false });

      const userId = await verifySessionToken(env, sessionToken);
      if (!userId) return jsonResponse({ loggedIn: false });

      const { results } = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(userId).all();
      if (!results.length) return jsonResponse({ loggedIn: false });

      const { results: profiles } = await env.DB.prepare(
        "SELECT id, slug, business_name, moderation_status FROM profiles WHERE owner_id = ?"
      ).bind(userId).all();

      return jsonResponse({
        loggedIn: true,
        user: { id: results[0].id, email: results[0].email, name: results[0].display_name, avatar: results[0].avatar_url },
        profiles
      });
    }

    if (url.pathname === "/api/auth/logout" && request.method === "POST") {
      const response = jsonResponse({ success: true });
      response.headers.set("Set-Cookie", "liyog_session=; Path=/; Max-Age=0");
      return response;
    }

    // Slug availability check
    if (url.pathname === "/api/check-slug") {
      const slug = (url.searchParams.get("slug") || "").toLowerCase().trim();
      const validFormat = /^[a-z0-9](?:[a-z0-9-]{1,18}[a-z0-9])?$/.test(slug);
      if (!validFormat) return jsonResponse({ available: false, reason: "invalid_format" });

      const { results: reserved } = await env.DB.prepare(
        "SELECT slug FROM reserved_slugs WHERE slug = ?"
      ).bind(slug).all();
      if (reserved.length) return jsonResponse({ available: false, reason: "reserved" });

      const { results: taken } = await env.DB.prepare(
        "SELECT slug FROM profiles WHERE slug = ?"
      ).bind(slug).all();
      if (taken.length) return jsonResponse({ available: false, reason: "taken" });

      return jsonResponse({ available: true });
    }

    // Categories endpoint
    if (url.pathname === "/api/categories") {
      const { results } = await env.DB.prepare(
        "SELECT slug, label FROM business_categories WHERE is_allowed = 1"
      ).all();
      return jsonResponse({ categories: results });
    }

    // -----------------------------------------------------------------
    // Image Upload — Instant DB persistence + R2 replacement to prevent orphaned files.
    // -----------------------------------------------------------------
    if (url.pathname === "/api/upload-image" && request.method === "POST") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);

      const contentType = request.headers.get("content-type") || "";
      if (!contentType.includes("image/webp")) {
        return jsonResponse({ error: "Only WebP images are accepted" }, 400);
      }

      // Rate limiting checks
      const listResult = await env.ASSETS.list({ prefix: `profile-images/${userId}/` });
      const oneHourAgo = Date.now() - 60 * 60 * 1000;
      const recentUploads = listResult.objects.filter((obj) => new Date(obj.uploaded).getTime() > oneHourAgo);
      if (recentUploads.length >= 20) {
        return jsonResponse({ error: "Upload limit reached — please try again in an hour" }, 429);
      }

      const arrayBuffer = await request.arrayBuffer();
      const sizeInMb = arrayBuffer.byteLength / (1024 * 1024);
      if (sizeInMb > 2) {
        return jsonResponse({ error: "Image too large — please use a smaller image" }, 400);
      }

      // Image content moderation
      const moderationResult = await checkImage(arrayBuffer, env);
      if (!moderationResult.passed) {
        return jsonResponse({ error: getReadableRejectionMessage(moderationResult.reason) }, 422);
      }

      const fieldName = url.searchParams.get("field"); // e.g. "logo_url", "cover_url", "store_photos"
      const profileId = url.searchParams.get("profile_id");

      if (!fieldName || !profileId) {
        return jsonResponse({ error: "Missing destination field or profile ID parameters" }, 400);
      }

      // Verify ownership before altering the database row or bucket
      const { results: ownerCheck } = await env.DB.prepare(
        "SELECT owner_id, logo_url, cover_url, store_photos FROM profiles WHERE id = ?"
      ).bind(profileId).all();

      if (!ownerCheck.length) return jsonResponse({ error: "Profile not found" }, 404);
      if (ownerCheck[0].owner_id !== userId) return jsonResponse({ error: "Not authorized to edit this profile" }, 403);

      const profileRow = ownerCheck[0];

      // Generate unique name
      const requestedName = (url.searchParams.get("name") || "").replace(/[^a-z0-9-]/gi, "").toLowerCase();
      const uniqueSuffix = crypto.randomUUID().slice(0, 8);
      const filename = requestedName ? `${requestedName}-${uniqueSuffix}` : crypto.randomUUID();
      const key = `profile-images/${userId}/${filename}.webp`;

      // Upload key to R2
      await env.ASSETS.put(key, arrayBuffer, {
        httpMetadata: { contentType: "image/webp" }
      });

      const imageOrigin = await getSetting(env, "image_origin", url.origin);
      const publicUrl = `${imageOrigin}/api/image/${key}`;

      // Handle Immediate DB and R2 replacements
      let oldImageToDelete = null;
      let dbValueToStore = publicUrl;

      if (fieldName === "logo_url" || fieldName === "cover_url") {
        oldImageToDelete = profileRow[fieldName];
        await env.DB.prepare(
          `UPDATE profiles SET ${fieldName} = ?, updated_at = datetime('now') WHERE id = ?`
        ).bind(dbValueToStore, profileId).run();
      } else if (fieldName === "store_photos") {
        // The gallery grid on the frontend (wireGalleryUpload in profile-js.txt)
        // has 5 fixed slots. When the user taps an OCCUPIED slot to replace its
        // photo, the client sends the old URL back as "replace_url" so we can
        // swap it in place. When the user taps an EMPTY slot, no replace_url is
        // sent and we just append. Without this distinction, replacing a slot
        // would silently leave the old gallery file behind in R2 forever.
        const replaceUrl = url.searchParams.get("replace_url");
        const currentPhotos = safeParseArray(profileRow.store_photos);

        if (replaceUrl && currentPhotos.includes(replaceUrl)) {
          const idx = currentPhotos.indexOf(replaceUrl);
          currentPhotos[idx] = publicUrl;
          oldImageToDelete = replaceUrl;
        } else {
          currentPhotos.push(publicUrl);
        }

        dbValueToStore = JSON.stringify(currentPhotos);
        await env.DB.prepare(
          "UPDATE profiles SET store_photos = ?, updated_at = datetime('now') WHERE id = ?"
        ).bind(dbValueToStore, profileId).run();
      } else {
        return jsonResponse({ error: "Invalid upload destination field" }, 400);
      }

      // Delete the old file immediately to avoid orphaned storage leaks
      if (oldImageToDelete) {
        const oldKey = extractR2KeyFromUrl(oldImageToDelete);
        if (oldKey) {
          ctx.waitUntil(env.ASSETS.delete(oldKey));
        }
      }

      // Moderation review registration
      if (moderationResult.needsReview) {
        ctx.waitUntil(
          env.DB.prepare(
            "INSERT INTO moderation_queue (profile_id, check_type, field_name, flagged_value, status) VALUES (?, ?, ?, ?, 'open')"
          ).bind(profileId, "image_caution", fieldName, moderationResult.reason).run()
        );
      }

      return jsonResponse({ success: true, url: publicUrl });
    }

    // -----------------------------------------------------------------
    // Remove Image Endpoint — Solves orphaned media immediately on removal
    // -----------------------------------------------------------------
    if (url.pathname === "/api/remove-image" && request.method === "POST") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);

      // NOTE: profile-js.txt calls this endpoint as a body-less POST with the
      // profile_id / field / url all in the query string. The previous code
      // called `await request.json()` on that empty body, which throws before
      // any storage/DB logic runs. That uncaught exception is exactly what
      // produced the "<!DOCTYPE ... is not valid JSON" error the user saw in
      // the browser — Cloudflare's own HTML error page was being served
      // instead of our jsonResponse(). Reading from url.searchParams matches
      // what the client actually sends, and lets this handler run at all.
      const profile_id = url.searchParams.get("profile_id");
      const field = url.searchParams.get("field");
      const target_url = url.searchParams.get("url"); // client's param name is "url", not "target_url"

      if (!profile_id || !field) {
        return jsonResponse({ error: "Missing required parameters" }, 400);
      }

      const { results: ownerCheck } = await env.DB.prepare(
        "SELECT owner_id, logo_url, cover_url, store_photos FROM profiles WHERE id = ?"
      ).bind(profile_id).all();

      if (!ownerCheck.length) return jsonResponse({ error: "Profile not found" }, 404);
      if (ownerCheck[0].owner_id !== userId) return jsonResponse({ error: "Not authorized" }, 403);

      const profileRow = ownerCheck[0];
      let keyToDelete = null;

      if (field === "logo_url" || field === "cover_url") {
        keyToDelete = extractR2KeyFromUrl(profileRow[field]);
        await env.DB.prepare(
          `UPDATE profiles SET ${field} = NULL, updated_at = datetime('now') WHERE id = ?`
        ).bind(profile_id).run();
      } else if (field === "store_photos" && target_url) {
        const photos = safeParseArray(profileRow.store_photos);
        const filteredPhotos = photos.filter(u => u !== target_url);
        keyToDelete = extractR2KeyFromUrl(target_url);
        await env.DB.prepare(
          "UPDATE profiles SET store_photos = ?, updated_at = datetime('now') WHERE id = ?"
        ).bind(JSON.stringify(filteredPhotos), profile_id).run();
      }

      if (keyToDelete) {
        await env.ASSETS.delete(keyToDelete);
      }

      return jsonResponse({ success: true });
    }

    // Serves an uploaded image out of R2
  if (url.pathname.startsWith("/api/image/")) {
      const key = url.pathname.replace("/api/image/", "");
      // Only public images are served here; anything else in the bucket stays private.
      if (!/^(profile-images|products)\//.test(key)) return new Response("Not found", { status: 404 });  
      const object = await env.ASSETS.get(key);
      if (!object) return new Response("Not found", { status: 404 });
      return new Response(object.body, {
        headers: { "content-type": "image/webp", "cache-control": "public, max-age=31536000" }
      });
    }

    // -----------------------------------------------------------------
    // Create a new brand profile
    // -----------------------------------------------------------------
    if (url.pathname === "/api/profiles" && request.method === "POST") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);

// ADDED: Maximum profiles allowed per Google account
      const MAX_PROFILES_PER_USER = 5; 
      const { results: profileCount } = await env.DB.prepare(
        "SELECT COUNT(*) as count FROM profiles WHERE owner_id = ?"
      ).bind(userId).all();

      if (profileCount[0].count >= MAX_PROFILES_PER_USER) {
        return jsonResponse({
          error: `You have reached the maximum limit of ${MAX_PROFILES_PER_USER} brand profiles allowed per account.`
        }, 400);
      }
      
      const body = await request.json();
      const slug = (body.slug || "").toLowerCase().trim();
      const businessName = (body.business_name || "").trim();
      const category = body.business_category;

      if (!slug || !businessName || !category) {
        return jsonResponse({ error: "Missing required fields" }, 400);
      }

      const { results: categoryCheck } = await env.DB.prepare(
        "SELECT slug FROM business_categories WHERE slug = ? AND is_allowed = 1"
      ).bind(category).all();
      if (!categoryCheck.length) return jsonResponse({ error: "Invalid category" }, 400);

      const { results: slugTaken } = await env.DB.prepare(
        "SELECT slug FROM profiles WHERE slug = ? UNION SELECT slug FROM reserved_slugs WHERE slug = ?"
      ).bind(slug, slug).all();
      if (slugTaken.length) return jsonResponse({ error: "Slug already taken" }, 409);

      // -----------------------------------------------------------------
      // Resolve referral code (if present) to an actual referring profile.
      // Invalid/unknown/self codes are silently ignored rather than
      // blocking signup — a bad ref param should never stop someone from
      // joining, it just means no referral gets attributed.
      // -----------------------------------------------------------------
      let referringProfileId = null;
      const refCode = (body.referred_by || "").trim();
      if (refCode && refCode.toLowerCase() !== slug.toLowerCase()) {
        const { results: referrer } = await env.DB.prepare(
          "SELECT id, owner_id FROM profiles WHERE referral_code = ? AND moderation_status = 'approved'"
        ).bind(refCode.toLowerCase()).all();
        // Anti-cheat: the referring profile must exist, be approved, and
        // must not belong to the same Google account creating this new
        // profile (no self-referral via a second brand under one owner).
        if (referrer.length && referrer[0].owner_id !== userId) {
          referringProfileId = referrer[0].id;
        }
      }

      // Perform text check before inserting
      const nameCheck = checkText(businessName);
      const taglineCheck = checkText(body.tagline || "");
      const flags = [];
      const validationErrors = {};

      if (!nameCheck.passed) {
        validationErrors.business_name = { error: "Prohibited language detected", term: nameCheck.matchedTerm };
        flags.push({ checkType: "text_auto", fieldName: "business_name", flaggedValue: nameCheck.matchedTerm });
      }
      if (!taglineCheck.passed) {
        validationErrors.tagline = { error: "Prohibited language detected", term: taglineCheck.matchedTerm };
        flags.push({ checkType: "text_auto", fieldName: "tagline", flaggedValue: taglineCheck.matchedTerm });
      }

      // If text validation fails, reject immediately with precise feedback
      if (Object.keys(validationErrors).length > 0) {
        return jsonResponse({
          error: "Some text fields contain inappropriate words. Please revise them.",
          fields: validationErrors
        }, 422);
      }

      const profileId = crypto.randomUUID();
      try {
        // max_products is set explicitly to 1 here rather than relying
        // on the D1 column's schema-level DEFAULT (which is 10) — that
        // default predates the tier-upgrade system and is now the wrong
        // baseline. Being explicit here means correctness never again
        // depends on remembering to fix the schema default separately.
        await env.DB.prepare(
          `INSERT INTO profiles (id, owner_id, slug, business_name, business_category, tagline, moderation_status, referral_code, referred_by_profile_id, max_products)
           VALUES (?, ?, ?, ?, ?, ?, 'approved', ?, ?, 1)`
        ).bind(profileId, userId, slug, businessName, category, body.tagline || null, slug, referringProfileId).run();
      } catch (dbErr) {
        console.error("Profile creation DB error:", dbErr);
        return jsonResponse(
          { error: "We couldn't create your profile — please check your brand name and link, then try again." },
          400
        );
      }
// Country locked at sign-up (saved once; older members keep using the detected country)
      const signupCountry = String(body.country_code || "").toUpperCase();
      if (/^[A-Z]{2}$/.test(signupCountry)) {
        try { await env.DB.prepare("UPDATE users SET country_code = ? WHERE id = ? AND (country_code IS NULL OR country_code = '')").bind(signupCountry, userId).run(); }
        catch (e) { console.error("Saving the sign-up country failed (non-fatal):", e); }
      }

try {
        const { results: uc } = await env.DB.prepare("SELECT country_code FROM users WHERE id = ?").bind(userId).all();
        const cc = uc[0] && uc[0].country_code;
        if (cc && COUNTRY_NAMES[cc]) await env.DB.prepare("UPDATE profiles SET store_country = ? WHERE id = ? AND (store_country IS NULL OR store_country = '')").bind(COUNTRY_NAMES[cc], profileId).run();
      } catch (e) { console.error("Setting the brand country failed (non-fatal):", e); }

      return jsonResponse({ success: true, profileId, slug, moderationStatus: "approved" });
    }

    // -----------------------------------------------------------------
    // Update an existing brand profile
    // -----------------------------------------------------------------
    if (url.pathname.startsWith("/api/profiles/") && request.method === "PATCH") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);

      const profileId = url.pathname.split("/")[3];
      const { results } = await env.DB.prepare("SELECT * FROM profiles WHERE id = ?").bind(profileId).all();
      if (!results.length) return jsonResponse({ error: "Profile not found" }, 404);
      if (results[0].owner_id !== userId) return jsonResponse({ error: "Not your profile" }, 403);
if (results[0].suspended_at || results[0].moderation_status === "rejected") return jsonResponse({ error: "This brand is suspended, so it can't be edited. Please contact BiziPlex support." }, 403);

      const body = await request.json();

      // Check for Strike-Out limit (15 failed edits per session)
      const attemptKey = `attempts:${userId}`;
      const failedAttemptsStr = getCookie(request, "liyog_strikes") || "0";
      let failedAttempts = parseInt(failedAttemptsStr, 10);

      let slugUpdate = null;
      if (body.slug !== undefined && body.slug !== results[0].slug) {
        const newSlug = String(body.slug).toLowerCase().trim();
        const validFormat = /^[a-z0-9](?:[a-z0-9-]{1,18}[a-z0-9])?$/.test(newSlug);
        if (!validFormat) {
          return jsonResponse({ error: "Your link can only use lowercase letters, numbers, and hyphens, and must be 3-20 characters." }, 400);
        }

        if (results[0].slug_updated_at) {
          const daysSinceChange = (Date.now() - new Date(results[0].slug_updated_at.replace(" ", "T") + "Z").getTime()) / (1000 * 60 * 60 * 24);
          if (daysSinceChange < 7) {
            const daysLeft = Math.ceil(7 - daysSinceChange);
            return jsonResponse({ error: `You can change your link again in ${daysLeft} day${daysLeft === 1 ? "" : "s"}.` }, 429);
          }
        }

        const { results: reserved } = await env.DB.prepare(
          "SELECT slug FROM reserved_slugs WHERE slug = ?"
        ).bind(newSlug).all();
        if (reserved.length) return jsonResponse({ error: "That link isn't available. Please choose another." }, 400);

        const { results: taken } = await env.DB.prepare(
          "SELECT slug FROM profiles WHERE slug = ? AND id != ?"
        ).bind(newSlug, profileId).all();
        if (taken.length) return jsonResponse({ error: "That link is already taken. Please choose another." }, 409);

        slugUpdate = newSlug;
      }

      const editableFields = [
        "business_name", "tagline", "bio_html", "year_established", "whatsapp_number", "wa_message",
        "phone_number", "response_time", "store_address", "store_city", "store_country",
        "map_address", "logo_url", "cover_url", "store_photos", "youtube_url", "key_points",
        "social_facebook", "social_instagram", "social_twitter", "social_tiktok",
        "social_youtube", "social_website"
      ];

      const updates = {};
      const validationErrors = {};
      const flags = [];

      for (const field of editableFields) {
        if (body[field] !== undefined) {
          if (field === "bio_html") {
            const rawSyntax = String(body[field] ?? "").slice(0, RICHTEXT_MAX_LENGTH);
            const plainTextForModeration = stripRichTextSyntax(rawSyntax);
            const check = checkText(plainTextForModeration);
            if (!check.passed) {
              validationErrors.bio_html = { error: "Inappropriate language detected", term: check.matchedTerm };
              flags.push({ checkType: "text_auto", fieldName: field, flaggedValue: check.matchedTerm });
            }
            updates[field] = parseRichText(rawSyntax);
          } else {
            updates[field] = body[field];
            if (["business_name", "tagline"].includes(field)) {
              const check = checkText(body[field]);
              if (!check.passed) {
                validationErrors[field] = { error: "Inappropriate language detected", term: check.matchedTerm };
                flags.push({ checkType: "text_auto", fieldName: field, flaggedValue: check.matchedTerm });
              }
            }
          }
        }
      }

if (updates.store_country !== undefined) {
        try {
          const { results: uc } = await env.DB.prepare("SELECT country_code FROM users WHERE id = ?").bind(userId).all();
          const cc = uc[0] && uc[0].country_code;
          if (cc && COUNTRY_NAMES[cc]) updates.store_country = COUNTRY_NAMES[cc]; // the sign-up country always wins
        } catch (e) { /* keep what was typed */ }
      }

      // Handle validation failure
      if (Object.keys(validationErrors).length > 0) {
        failedAttempts += 1;

        // Auto-lock into pending manual review if user exceeds 15 sequential strikes
        if (failedAttempts >= 15) {
          await env.DB.prepare(
            "UPDATE profiles SET moderation_status = 'pending', updated_at = datetime('now') WHERE id = ?"
          ).bind(profileId).run();

          if (flags.length) await saveModerationFlags(env, profileId, flags);

          const errorResponse = jsonResponse({
            error: "Too many failed edits. Your profile has been locked and put in the queue for manual team review.",
            locked: true,
            fields: validationErrors
          }, 422);
          errorResponse.headers.set("Set-Cookie", `liyog_strikes=0; Path=/; Max-Age=86400; Secure; HttpOnly; SameSite=Lax`);
          return errorResponse;
        }

        const errorResponse = jsonResponse({
          error: "Validation failed. Please correct the marked fields.",
          fields: validationErrors,
          strikesRemaining: 15 - failedAttempts
        }, 422);
        errorResponse.headers.set("Set-Cookie", `liyog_strikes=${failedAttempts}; Path=/; Max-Age=86400; Secure; HttpOnly; SameSite=Lax`);
        return errorResponse;
      }

      if (!Object.keys(updates).length && !slugUpdate) {
        return jsonResponse({ error: "No valid fields to update" }, 400);
      }

      // Cleared validation, reset strikes
      if (results[0].moderation_status !== "pending") updates.moderation_status = "approved"; // a brand waiting for manual review stays waiting

      if (slugUpdate) {
        updates.slug = slugUpdate;
        updates.slug_updated_at = new Date().toISOString().slice(0, 19).replace("T", " ");
      }

      const setClauses = Object.keys(updates).map((k) => `${k} = ?`).join(", ");
      const values = Object.values(updates);

      try {
        await env.DB.prepare(
          `UPDATE profiles SET ${setClauses}, updated_at = datetime('now') WHERE id = ?`
        ).bind(...values, profileId).run();
      } catch (dbErr) {
        console.error("Profile update DB error:", dbErr);
        return jsonResponse(
          { error: "One of your fields is too long or contains an unexpected value. Please review your entries and try again." },
          400
        );
      }

ctx.waitUntil(maybeCreditReferral(env, { ...results[0], ...updates }));

      const response = jsonResponse({ success: true, moderationStatus: "approved", newSlug: slugUpdate || null });
      response.headers.set("Set-Cookie", "liyog_strikes=0; Path=/; Max-Age=86400; Secure; HttpOnly; SameSite=Lax");
      return response;
    }

    // Owner-only: fetch inquiries sent to a specific profile
    if (url.pathname.match(/^\/api\/profiles\/[^/]+\/inquiries$/) && request.method === "GET") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);

      const profileId = url.pathname.split("/")[3];
      const { results: profileRows } = await env.DB.prepare(
        "SELECT owner_id FROM profiles WHERE id = ?"
      ).bind(profileId).all();
      if (!profileRows.length) return jsonResponse({ error: "Profile not found" }, 404);
      if (profileRows[0].owner_id !== userId) return jsonResponse({ error: "Not your profile" }, 403);

      const { results: inquiries } = await env.DB.prepare(
        "SELECT sender_name, sender_contact, message, created_at FROM inquiries WHERE profile_id = ? ORDER BY created_at DESC"
      ).bind(profileId).all();

      // Transform sender contacts dynamically into actionable URLs
      const formattedInquiries = inquiries.map(inq => ({
        ...inq,
        action_url: formatContactLink(inq.sender_contact)
      }));

      return jsonResponse({ inquiries: formattedInquiries });
    }

    // -----------------------------------------------------------------
    // Inquiries Form Submission
    // -----------------------------------------------------------------
    if (url.pathname === "/api/inquiries" && request.method === "POST") {
      const body = await request.json();
      const { profile_id, sender_name, sender_contact, message } = body;

      if (!profile_id || !sender_name || !sender_contact || !message) {
        return jsonResponse({ error: "Please fill in all fields" }, 400);
      }
      if (message.length > 500) {
        return jsonResponse({ error: "Message is too long" }, 400);
      }

      const { results: recentCount } = await env.DB.prepare(
        "SELECT COUNT(*) as count FROM inquiries WHERE sender_contact = ? AND created_at > datetime('now', '-1 hour')"
      ).bind(sender_contact).all();
      if (recentCount[0].count >= 3) {
        return jsonResponse({ error: "You've sent several inquiries recently — please wait a bit before sending more" }, 429);
      }

      const messageCheck = checkText(message);
      if (!messageCheck.passed) {
        return jsonResponse({ error: "Your message couldn't be sent — please rephrase and try again" }, 400);
      }

      const { results } = await env.DB.prepare(
        "SELECT id FROM profiles WHERE id = ? AND is_active = 1"
      ).bind(profile_id).all();
      if (!results.length) return jsonResponse({ error: "This brand profile is no longer available" }, 404);

      await env.DB.prepare(
        `INSERT INTO inquiries (profile_id, sender_name, sender_contact, message)
         VALUES (?, ?, ?, ?)`
      ).bind(profile_id, sender_name.slice(0, 60), sender_contact.slice(0, 100), message.slice(0, 500)).run();
ctx.waitUntil(bump(env, profile_id, { inquiries: 1 }));

      return jsonResponse({ success: true });
    }

// ---- Products: create ----
    if (url.pathname === "/api/products" && request.method === "POST") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);

      const createResponse = await handleCreateProduct(request, env, userId);

      // Backfill a shareable/deep-linkable slug right after creation,
      // without touching products.js's own internals — read the id it
      // just returned, then generate+store the slug as a follow-up
      // step. If anything here fails, product creation itself has
      // already succeeded and returned to the caller; the product
      // simply falls back to its id-derived slug until the next edit.
      try {
        const cloned = createResponse.clone();
        const body = await cloned.json();
        const newProductId = body?.productId || body?.product?.id || body?.id;
        if (newProductId) {
            const { results } = await env.DB.prepare("SELECT profile_id, name, slug, is_draft FROM products WHERE id = ?").bind(newProductId).all();
          if (results.length && !results[0].slug && !results[0].is_draft) { 
            const slug = await productsEngagement.generateUniqueProductSlug(env, results[0].profile_id, results[0].name);
            await env.DB.prepare("UPDATE products SET slug = ? WHERE id = ?").bind(slug, newProductId).run();
          }
        }
      } catch (err) {
        console.error("Product slug backfill failed (non-fatal):", err);
      }

try { const _b = await createResponse.clone().json(); const _pid = _b && (_b.productId || (_b.product && _b.product.id) || _b.id); if (_pid) ctx.waitUntil(onItemPublished(env, _pid, { origin: url.origin })); } catch (e) { /* never blocks saving */ }

      return createResponse;
    }

    // ---- Products: update ----
    if (url.pathname.match(/^\/api\/products\/[^/]+$/) && request.method === "PATCH") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);
      const productId = url.pathname.split("/")[3];
      // Announce a new added item
const upd = await handleUpdateProduct(request, env, userId, productId);
      if (upd.ok) ctx.waitUntil(onItemPublished(env, productId, { origin: url.origin }));
      return upd;
    }

    // ---- Products: delete ----
    if (url.pathname.match(/^\/api\/products\/[^/]+$/) && request.method === "DELETE") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);
      const productId = url.pathname.split("/")[3];
      return handleDeleteProduct(env, userId, productId);
    }

    // ---- Products: list (public, used by both profile view and edit panel) ----
    if (url.pathname.match(/^\/api\/profiles\/[^/]+\/products$/) && request.method === "GET") {
      const profileId = url.pathname.split("/")[3];
      const sessionToken = getCookie(request, "liyog_session");
      const requesterId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      let includeDrafts = false;
      if (requesterId) {
        const { results: ownerCheck } = await env.DB.prepare(
          "SELECT owner_id FROM profiles WHERE id = ?"
        ).bind(profileId).all();
        includeDrafts = ownerCheck.length > 0 && ownerCheck[0].owner_id === requesterId;
      }
      // Fire-and-forget: catalogue insight only actually regenerates
      // once every ~30 days or after enough new signals accumulate
      // (see maybeGenerateCatalogueInsight's own threshold check), so
      // this is cheap to call on every product-list fetch rather than
      // needing a separate trigger point.
      ctx.waitUntil(productsEngagement.maybeGenerateCatalogueInsight(env, profileId));

      return handleListProducts(env, profileId, includeDrafts);
    }

    // ---- Products: image upload (reuses the same moderation pipeline) ----
    if (url.pathname === "/api/upload-product-image" && request.method === "POST") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);
      return handleUploadProductImage(request, env, userId, url);
    }

// serves /sw.js with phone-alert support
{ const notifyResponse = await routeNotifyApi(request, env, ctx, url); if (notifyResponse) return notifyResponse; }
// For performance reports 
{ const perfResponse = await routePerfApi(request, env, ctx, url); if (perfResponse) return perfResponse; }

// Shop API
{ const shopResponse = await routeShopApi(request, env, ctx, url); if (shopResponse) return shopResponse; }

{ const studioResponse = await routeStudioApi(request, env, ctx, url); if (studioResponse) return studioResponse; }

{ const plansResponse = await routePlansApi(request, env, ctx, url); if (plansResponse) return plansResponse; }
{ const adminResponse = await routeAdminApi(request, env, ctx, url); if (adminResponse) return adminResponse; }
{ const partnerResponse = await routePartnerApi(request, env, ctx, url); if (partnerResponse) return partnerResponse; }
{ const partnerAdminResponse = await routePartnerAdminApi(request, env, ctx, url); if (partnerAdminResponse) return partnerAdminResponse; }
{ const boardResponse = await routeBoardApi(request, env, ctx, url); if (boardResponse) return boardResponse; }
{ const brandAdminResponse = await routeBrandAdminApi(request, env, ctx, url); if (brandAdminResponse) return brandAdminResponse; }
{ const badgesResponse = await routeBadgesApi(request, env, ctx, url); if (badgesResponse) return badgesResponse; }
{ const followResponse = await routeFollowApi(request, env, ctx, url); if (followResponse) return followResponse; }
{ const stewardResponse = await routeStewardApi(request, env, ctx, url); if (stewardResponse) return stewardResponse; }
    // -----------------------------------------------------------------
    // Product engagement — views, likes, star ratings (preset-text,
    // no free-text reviews), shares, reports, LiyX AI summaries.
    // Mirrors the Brand Reputation Engine routes just below in shape.
    // -----------------------------------------------------------------

    // GET /api/products/rating-presets — the full preset catalogue the
    // frontend needs to render the rating picker. Static per-deploy,
    // safe to cache client-side for the session.
    if (url.pathname === "/api/products/rating-presets" && request.method === "GET") {
      return jsonResponse({ presets: productsEngagement.getRatingPresets() });
    }

    // GET /api/profiles/:profileId/catalogue-insight — the cached
    // LiyX AI summary of the whole catalogue's performance, shown in
    // the "See All" sheet. Public — same visibility as the products
    // themselves; generation itself is triggered separately (product
    // list fetch + scheduled cron), this route only ever reads the
    // cached row.
    if (url.pathname.match(/^\/api\/profiles\/[^/]+\/catalogue-insight$/) && request.method === "GET") {
      const profileId = url.pathname.split("/")[3];
      const insight = await productsEngagement.getCatalogueInsight(env, profileId);
      return jsonResponse({ insight });
    }

    // GET /api/products/:productId/engagement — everything a product
    // card/detail page needs in one call: stats, my rating, my like,
    // LiyX AI insight. Public — same visibility rule as product
    // listings themselves.
    if (url.pathname.match(/^\/api\/products\/[^/]+\/engagement$/) && request.method === "GET") {
      const productId = url.pathname.split("/")[3];
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;

      const stats = await productsEngagement.getProductStats(env, productId);
      const counters = await productsEngagement.getProductCounters(env, productId);
      const myRating = await productsEngagement.getMyRating(env, productId, request, url.searchParams.get("ds"));
      const myLike = await productsEngagement.getMyLike(env, productId, userId);
      const insight = await productsEngagement.getProductInsight(env, productId);

      return jsonResponse({ stats: { ...stats, ...counters }, my_rating: myRating, my_like: myLike, insight });
    }

    // POST /api/products/:productId/view — record a view (simple
    // ever-incrementing counter, no per-visitor dedup).
    if (url.pathname.match(/^\/api\/products\/[^/]+\/view$/) && request.method === "POST") {
      const productId = url.pathname.split("/")[3];
      try {
        const result = await productsEngagement.recordView(env, productId);
        return jsonResponse(result);
      } catch (err) {
        if (err instanceof productsEngagement.UserFacingError) return jsonResponse({ error: err.message }, err.status);
        console.error("recordView failed:", err);
        return jsonResponse({ error: "Something went wrong." }, 500);
      }
    }

    // POST /api/products/:productId/like — toggle like. Requires
    // sign-in (product decision — no anonymous likes, unlike reactions).
    if (url.pathname.match(/^\/api\/products\/[^/]+\/like$/) && request.method === "POST") {
      const productId = url.pathname.split("/")[3];
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      try {
        const result = await productsEngagement.toggleLike(env, { productId, userId });
        return jsonResponse(result);
      } catch (err) {
        if (err instanceof productsEngagement.UserFacingError) return jsonResponse({ error: err.message }, err.status);
        console.error("toggleLike failed:", err);
        return jsonResponse({ error: "Something went wrong." }, 500);
      }
    }

    // POST /api/products/:productId/rating — submit/update a star
    // rating + one preset primary text + up to 2 preset tags.
    if (url.pathname.match(/^\/api\/products\/[^/]+\/rating$/) && request.method === "POST") {
      const productId = url.pathname.split("/")[3];
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      const body = await request.json().catch(() => ({}));
      try {
        const result = await productsEngagement.submitRating(env, {
          productId,
          userId,
          rating: parseInt(body.rating, 10),
          primaryPresetId: body.primary_preset_id,
          tagPresetIds: body.tag_preset_ids,
          request,
          clientDeviceSignal: body.device_signal
        });
        const response = jsonResponse(result);
        // LiyX AI: fire-and-forget, exactly like the brand-review insight
        // rule — never awaited, never able to delay or fail this response.
        ctx.waitUntil(productsEngagement.maybeGenerateProductInsight(env, productId));
        return response;
      } catch (err) {
        if (err instanceof productsEngagement.UserFacingError) return jsonResponse({ error: err.message }, err.status);
        console.error("submitRating failed:", err);
        return jsonResponse({ error: "Something went wrong." }, 500);
      }
    }

    // POST /api/products/:productId/share — log a share event (also
    // used by the deep-link page to bump share_count when someone
    // taps a share button, independent of which channel they chose).
    if (url.pathname.match(/^\/api\/products\/[^/]+\/share$/) && request.method === "POST") {
      const productId = url.pathname.split("/")[3];
      const body = await request.json().catch(() => ({}));
      try {
        const result = await productsEngagement.recordShare(env, productId, body.channel);
        return jsonResponse(result);
      } catch (err) {
        if (err instanceof productsEngagement.UserFacingError) return jsonResponse({ error: err.message }, err.status);
        console.error("recordShare failed:", err);
        return jsonResponse({ error: "Something went wrong." }, 500);
      }
    }

    // POST /api/products/:productId/report — anyone can report; never
    // auto-hides, only queues for manual review (same philosophy as
    // review_reports).
    if (url.pathname.match(/^\/api\/products\/[^/]+\/report$/) && request.method === "POST") {
      const productId = url.pathname.split("/")[3];
      const body = await request.json().catch(() => ({}));
      try {
        const result = await productsEngagement.reportProduct(env, {
          productId,
          reason: body.reason,
          details: body.details,
          request,
          clientDeviceSignal: body.device_signal
        });
        return jsonResponse(result);
      } catch (err) {
        if (err instanceof productsEngagement.UserFacingError) return jsonResponse({ error: err.message }, err.status);
        console.error("reportProduct failed:", err);
        return jsonResponse({ error: "Something went wrong." }, 500);
      }
    }

    // GET /api/products/:productId/chart?days=30 — daily-bucketed
    // views/shares/ratings for the per-product engagement chart.
    // Owner-only — this is a management-facing metric view, not
    // something every visitor needs to fetch.
    if (url.pathname.match(/^\/api\/products\/[^/]+\/chart$/) && request.method === "GET") {
      const productId = url.pathname.split("/")[3];
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);

      const { results: ownerCheck } = await env.DB.prepare(
        `SELECT p.owner_id FROM products pr JOIN profiles p ON p.id = pr.profile_id WHERE pr.id = ?`
      ).bind(productId).all();
      if (!ownerCheck.length || ownerCheck[0].owner_id !== userId) return jsonResponse({ error: "Not authorized" }, 403);

      const days = parseInt(url.searchParams.get("days") || "30", 10) || 30;
      const chart = await productsEngagement.getProductEngagementChart(env, productId, days);
      return jsonResponse({ chart });
    }

    // ---- Boost: public config (admin WhatsApp number for the handoff link) ----
    if (url.pathname === "/api/boost-config" && request.method === "GET") {
      return handleBoostConfig(env);
    }

    // ---- Boost: status (profile + optional batch of product ids) ----
    // Public — same visibility rule as product listings themselves,
    // since the badge needs to render for every visitor, not just the owner.
    if (url.pathname.match(/^\/api\/profiles\/[^/]+\/boost-status$/) && request.method === "GET") {
      const profileId = url.pathname.split("/")[3];
      const productIds = url.searchParams.get("products");
      return handleBoostStatus(env, profileId, productIds);
    }

    // ---- Boost: manual activation (admin-only, called by you after
    // confirming payment over WhatsApp — never exposed to end users) ----
    if (url.pathname === "/api/boost/activate" && request.method === "POST") {
      return handleActivateBoost(request, env);
    }

    // -----------------------------------------------------------------
    // Boost — pricing, checkout (Paystack redirect + manual),
    // verification, admin manual-confirm. Same pattern as the tier
    // routes below: thin wiring only, all real logic in lib/boost.js.
    // -----------------------------------------------------------------

    // ---- Boost: public pricing, country-detected + feature-flag
    // filtered (only unlocked tier_groups are returned) ----
    if (url.pathname === "/api/boost/pricing" && request.method === "GET") {
      return handleGetBoostPricing(request, env);
    }

    // ---- Boost: start checkout (Paystack or manual) — owner-only ----
    if (url.pathname === "/api/boost/checkout" && request.method === "POST") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);
      return handleBoostCheckout(request, env, userId);
    }

    // ---- Boost: Paystack redirects the browser back here after
    // checkout — verifies server-side, then redirects on to the
    // Blogger profile page with a result flag ----
    if (url.pathname === "/api/boost/paystack-callback" && request.method === "GET") {
      return handleBoostPaystackCallback(request, env);
    }

    // ---- Boost: Paystack's server-to-server webhook — the reliable
    // confirmation path, independent of whether the user's browser
    // made it back to the callback above ----
    if (url.pathname === "/api/boost/paystack-webhook" && request.method === "POST") {
      return handleBoostPaystackWebhook(request, env);
    }

    // ---- Boost: manual activation for a tracked boost_purchases row
    // (admin-only, same guard pattern as /api/boost/activate above) ----
    if (url.pathname === "/api/boost/manual-activate" && request.method === "POST") {
      return handleActivateBoostPurchase(request, env);
    }

    // import: add handleBoostRecap to your existing boost.js import list
if (url.pathname === "/api/boost/recap" && request.method === "GET") {
  const sessionToken = getCookie(request, "liyog_session");
  const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
  if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);
  return handleBoostRecap(request, env, userId);
                                         }
    // ---- Boost: full list of every currently-active boost for a
    // profile (profile + catalogue + every boosted product), used by
    // the "Your Active Boosts" summary panel in the manage-products
    // modal — public read, no auth needed since boost status is not
    // sensitive information. ----
    if (url.pathname.match(/^\/api\/profiles\/[^/]+\/active-boosts$/) && request.method === "GET") {
      const profileId = url.pathname.split("/")[3];
      return handleActiveBoosts(env, profileId);
    }

    // -----------------------------------------------------------------
    // Discovery — sponsored (boosted) items, fairly rotated, with
    // graceful fallback fill from regular items when there aren't
    // enough active boosts yet. Public reads, no auth needed. See
    // lib/discovery.js for the fairness/hydration logic; this stays
    // thin route wiring only.
    // -----------------------------------------------------------------

    if (url.pathname === "/api/discover/profiles" && request.method === "GET") {
      return handleSponsoredProfiles(request, env);
    }
    if (url.pathname === "/api/discover/products" && request.method === "GET") {
      return handleSponsoredProducts(request, env);
    }
    if (url.pathname === "/api/discover/catalogues" && request.method === "GET") {
      return handleSponsoredCatalogues(request, env);
    }

// ---- Ad analytics: tracking beacons from sponsored cards. Public,
    // tiny, and ALWAYS answers 204 (it can never affect a page). Does
    // nothing while the analytics switch is off. See lib/ad-analytics.js.
    if (url.pathname === "/api/ads/track" && request.method === "POST") {
      return handleAdTrack(request, env);
    }

    // ---- Boost insights for the owner of a profile (owner-only).
    // ?h=N asks for more ended-boost history (the app uses it for "Show older"). ----
    if (url.pathname.match(/^\/api\/profiles\/[^/]+\/boost-insights$/) && request.method === "GET") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);
      const profileId = url.pathname.split("/")[3];
      return handleBoostInsights(env, profileId, userId, { history: url.searchParams.get("h") });
    }

    // ---- Chart detail for ONE boost (owner-only), opened from "Charts & details". ----
    if (url.pathname.match(/^\/api\/profiles\/[^/]+\/boost-insights\/[^/]+$/) && request.method === "GET") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);
      const parts = url.pathname.split("/");
      let boostKey = "";
      try { boostKey = decodeURIComponent(parts[5]); } catch (e) { /* malformed: the handler answers 404 */ }
      return handleBoostInsightDetail(env, parts[3], userId, boostKey);
    }

    // ---- Admin only: run the nightly boost housekeeping NOW. It is a DRY RUN
    // (changes nothing, just reports) unless you add ?dry=0. Needs x-admin-secret. ----
    if (url.pathname === "/api/boost/maintenance" && request.method === "POST") {
      return handleMaintenanceRequest(request, env);
    }

    // ---- Ads: report a sponsored item — logs to D1 for manual review.
    // Fire-and-forget from the frontend, so this stays deliberately
    // simple: no auth required (a report shouldn't be gated behind
    // sign-in), no rate limiting yet (add if this is ever abused). ----
    if (url.pathname === "/api/ads/report" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      try {
        await env.DB.prepare(
          "INSERT INTO ad_reports (advertiser, url, reported_at) VALUES (?, ?, datetime('now'))"
        ).bind(body.advertiser || null, body.url || null).run();
      } catch (err) {
        console.error("Ad report insert failed:", err);
      }
      return jsonResponse({ success: true });
    }

    // -----------------------------------------------------------------
    // Product tier upgrades — pricing, checkout (Paystack redirect +
    // manual), verification, admin manual-confirm. See lib/tiers.js
    // for the full logic; this stays thin route wiring only, same
    // pattern as the boost routes just above.
    // -----------------------------------------------------------------

    // ---- Tiers: public pricing, country-detected via request.cf ----
    if (url.pathname === "/api/tiers/pricing" && request.method === "GET") {
      return handleGetPricing(request, env);
    }

    // ---- Tiers: status for a given profile (current tier + cap) ----
    if (url.pathname.match(/^\/api\/profiles\/[^/]+\/tier-status$/) && request.method === "GET") {
      const profileId = url.pathname.split("/")[3];
      return handleTierStatus(env, profileId);
    }

    // ---- Tiers: start checkout (Paystack or manual) — owner-only ----
    if (url.pathname === "/api/tiers/checkout" && request.method === "POST") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);
      return handleCheckout(request, env, userId);
    }

    // ---- Tiers: Paystack redirects the browser back here after
    // checkout — verifies server-side, then redirects on to the
    // Blogger profile page with a result flag ----
    if (url.pathname === "/api/tiers/paystack-callback" && request.method === "GET") {
      return handlePaystackCallback(request, env);
    }

    // ---- Tiers: Paystack's server-to-server webhook — the reliable
    // confirmation path, independent of whether the user's browser
    // made it back to the callback above ----
    if (url.pathname === "/api/tiers/paystack-webhook" && request.method === "POST") {
      return handlePaystackWebhook(request, env);
    }

    // ---- Tiers: manual activation (admin-only, same guard pattern
    // as /api/boost/activate) ----
    if (url.pathname === "/api/tiers/activate" && request.method === "POST") {
      return handleActivateTier(request, env);
    }

    // ---- Referrals: who this profile's owner has successfully referred,
    // plus anyone pending — owner-only, shown in the Products edit tab ----
    if (url.pathname.match(/^\/api\/profiles\/[^/]+\/referrals$/) && request.method === "GET") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);
      const profileId = url.pathname.split("/")[3];
      const { results: profileRows } = await env.DB.prepare(
        "SELECT owner_id FROM profiles WHERE id = ?"
      ).bind(profileId).all();
      if (!profileRows.length) return jsonResponse({ error: "Profile not found." }, 404);
      if (profileRows[0].owner_id !== userId) return jsonResponse({ error: "Not your profile." }, 403);
      const data = await getMyReferrals(env, profileId);
      return jsonResponse(data);
    }


   // -----------------------------------------------------------------
    // Brand Reputation Engine — reviews, reactions, owner replies
    // -----------------------------------------------------------------

    // GET /api/reviews/:profileId?sort=recent&offset=0 — list live reviews
    if (url.pathname.startsWith("/api/reviews/") && request.method === "GET" && !url.pathname.endsWith("/stats")) {
      const profileId = url.pathname.split("/")[3];
      const sort = url.searchParams.get("sort") || "recent";
      const offset = parseInt(url.searchParams.get("offset") || "0", 10) || 0;

      const sessionToken = getCookie(request, "liyog_session");
      const viewerUserId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      const viewerFingerprint = viewerUserId ? null : await reviews.buildFingerprint(request, url.searchParams.get("ds"));

      const list = await reviews.listReviews(env, profileId, { sort, offset, limit: 20, viewerUserId, viewerFingerprint });
      return jsonResponse({ reviews: list });
    }

    // GET /api/reviews/:profileId/stats — cached stats + badges (lightweight, cacheable)
    if (url.pathname.startsWith("/api/reviews/") && url.pathname.endsWith("/stats") && request.method === "GET") {
      const profileId = url.pathname.split("/")[3];
      const stats = await reviews.getStats(env, profileId);
      const badges = reviews.computeBadges(stats);
      return jsonResponse({ stats, badges });
    }

    // POST /api/reviews — submit a new review (logged-in, brand-as-author, or anonymous)
    if (url.pathname === "/api/reviews" && request.method === "POST") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;

      const body = await request.json();
      try {
        const result = await reviews.createReview(env, {
          profileId: body.profile_id,
          userId,
          authorProfileId: body.author_profile_id || null, // set only if user is posting AS one of their own brand profiles
          authorName: body.author_name,
          rating: parseInt(body.rating, 10),
          recommend: typeof body.recommend === "boolean" ? body.recommend : null,
          title: body.title,
          reviewText: body.review_text,
          photos: body.photos,
          request,
          clientDeviceSignal: body.device_signal,
          checkText
        });
        const response = jsonResponse({ success: true, ...result });
        // LiyX AI: fire-and-forget. Runs after the response above is already
        // being sent — never awaited, never able to delay or fail review
        // submission. maybeGenerateInsight() itself also swallows its own
        // errors as a second layer of protection.
        ctx.waitUntil(reviews.maybeGenerateInsight(env, body.profile_id));
ctx.waitUntil(notifyFirstReview(env, body.profile_id));
        return response;
      } catch (err) {
        if (err instanceof reviews.UserFacingError) return jsonResponse({ error: err.message }, err.status);
        console.error("createReview failed:", err);
        return jsonResponse({ error: "Something went wrong. Please try again." }, 500);
      }
    }

    // POST /api/reviews/:reviewId/helpful — mark a review as helpful
    if (url.pathname.match(/^\/api\/reviews\/[^/]+\/helpful$/) && request.method === "POST") {
      const reviewId = url.pathname.split("/")[3];
      const body = await request.json().catch(() => ({}));
      const result = await reviews.voteHelpful(env, { reviewId, request, clientDeviceSignal: body.device_signal });
      return jsonResponse(result);
    }

    // POST /api/reviews/:reviewId/reply — owner replies to a review on their own profile
    if (url.pathname.match(/^\/api\/reviews\/[^/]+\/reply$/) && request.method === "POST") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);

      const reviewId = url.pathname.split("/")[3];
      const body = await request.json();
      try {
        const result = await reviews.ownerReply(env, { reviewId, ownerId: userId, replyText: body.reply_text });
        return jsonResponse(result);
      } catch (err) {
        if (err instanceof reviews.UserFacingError) return jsonResponse({ error: err.message }, err.status);
        console.error("ownerReply failed:", err);
        return jsonResponse({ error: "Something went wrong. Please try again." }, 500);
      }
    }

    // POST /api/reviews/:reviewId/feature — owner pins/unpins a review (max 50 featured)
    if (url.pathname.match(/^\/api\/reviews\/[^/]+\/feature$/) && request.method === "POST") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;
      if (!userId) return jsonResponse({ error: "Not authenticated" }, 401);

      const reviewId = url.pathname.split("/")[3];
      const body = await request.json();
      try {
        const result = await reviews.setFeatured(env, { reviewId, ownerId: userId, featured: !!body.featured });
        return jsonResponse(result);
      } catch (err) {
        if (err instanceof reviews.UserFacingError) return jsonResponse({ error: err.message }, err.status);
        console.error("setFeatured failed:", err);
        return jsonResponse({ error: "Something went wrong. Please try again." }, 500);
      }
    }

    // PATCH /api/reviews/:reviewId — the review's own author edits it.
    // Deliberately NOT gated behind ownerId/profile ownership — this is
    // an author-only action, checked entirely inside reviews.editReview
    // via the same userId/fingerprint identity used at creation time.
    if (url.pathname.match(/^\/api\/reviews\/[^/]+$/) && request.method === "PATCH") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;

      const reviewId = url.pathname.split("/")[3];
      const body = await request.json();
      try {
        const result = await reviews.editReview(env, {
          reviewId,
          userId,
          request,
          clientDeviceSignal: body.device_signal,
          rating: parseInt(body.rating, 10),
          recommend: typeof body.recommend === "boolean" ? body.recommend : null,
          title: body.title,
          reviewText: body.review_text,
          checkText
        });
        ctx.waitUntil(reviews.maybeGenerateInsight(env, result.profileId));
        return jsonResponse(result);
      } catch (err) {
        if (err instanceof reviews.UserFacingError) return jsonResponse({ error: err.message }, err.status);
        console.error("editReview failed:", err);
        return jsonResponse({ error: "Something went wrong. Please try again." }, 500);
      }
    }

    // DELETE /api/reviews/:reviewId — the review's own author deletes it.
    // Same author-only scoping as PATCH above — never available to the
    // profile owner, only to whoever originally wrote the review.
    if (url.pathname.match(/^\/api\/reviews\/[^/]+$/) && request.method === "DELETE") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;

      const reviewId = url.pathname.split("/")[3];
      const body = await request.json().catch(() => ({}));
      try {
        const result = await reviews.deleteReview(env, {
          reviewId,
          userId,
          request,
          clientDeviceSignal: body.device_signal
        });
        return jsonResponse(result);
      } catch (err) {
        if (err instanceof reviews.UserFacingError) return jsonResponse({ error: err.message }, err.status);
        console.error("deleteReview failed:", err);
        return jsonResponse({ error: "Something went wrong. Please try again." }, 500);
      }
    }

    // POST /api/reviews/:reviewId/report — anyone (visitor or profile
    // owner) flags a review for manual review. Never auto-hides
    // anything — just queues it in review_reports for a human to check.
    if (url.pathname.match(/^\/api\/reviews\/[^/]+\/report$/) && request.method === "POST") {
      const reviewId = url.pathname.split("/")[3];
      const body = await request.json().catch(() => ({}));
      try {
        const result = await reviews.reportReview(env, {
          reviewId,
          reason: body.reason,
          details: body.details,
          request,
          clientDeviceSignal: body.device_signal
        });
        return jsonResponse(result);
      } catch (err) {
        if (err instanceof reviews.UserFacingError) return jsonResponse({ error: err.message }, err.status);
        console.error("reportReview failed:", err);
        return jsonResponse({ error: "Something went wrong. Please try again." }, 500);
      }
    }

    // POST /api/reactions — like or dislike a brand profile (upsert)
    if (url.pathname === "/api/reactions" && request.method === "POST") {
      const sessionToken = getCookie(request, "liyog_session");
      const userId = sessionToken ? await verifySessionToken(env, sessionToken) : null;

      const body = await request.json();
      try {
        const result = await reviews.setReaction(env, {
          profileId: body.profile_id,
          userId,
          reaction: body.reaction,
          request,
          clientDeviceSignal: body.device_signal
        });
        return jsonResponse(result);
      } catch (err) {
        if (err instanceof reviews.UserFacingError) return jsonResponse({ error: err.message }, err.status);
        console.error("setReaction failed:", err);
        return jsonResponse({ error: "Something went wrong. Please try again." }, 500);
      }
    }

    // -----------------------------------------------------------------
    // Product pages — two real, standalone, server-rendered documents
    // (not SPA-redirect shims like the old /p/.../product/... route
    // this replaces). Handlers live in lib/product-pages.js so this
    // stays a thin router — see that file for the full SEO/JSON-LD/
    // OG-tag logic and why each route is shaped the way it is.
    // -----------------------------------------------------------------
    if (url.pathname.match(/^\/products\/[^/]+$/)) {
      return smartNotFound(await handleProductsListingPage(request, env, ctx, url), request, env, ctx, url);
    }
    if (url.pathname.match(/^\/product\/[^/]+\/[^/]+$/)) {
      return smartNotFound(await handleProductDetailPage(request, env, ctx, url), request, env, ctx, url);
    }

if (url.pathname.match(/^\/collection\/[^/]+\/[^/]+$/)) {
      return smartNotFound(await handleCollectionPage(request, env, ctx, url), request, env, ctx, url);
    }
    if (url.pathname.match(/^\/video\/[^/]+\/[^/]+$/)) {
      return smartNotFound(await handleVideoPage(request, env, ctx, url), request, env, ctx, url);
    }

// ---- Biziplex only: temporary root + signup page ----
    if (isNewSite(url)) {
      if (url.pathname === "/") return renderHomePage(url);
      if (url.pathname === "/explore") return renderExplorePage(url);
      if (url.pathname === "/join") return htmlResponse(profileShellHtml(url));
if (url.pathname === "/updates") return htmlResponse(updatesShellHtml(url));
if (url.pathname === "/studio" || url.pathname.startsWith("/studio/")) return htmlResponse(studioShellHtml(url));
if (url.pathname === "/admin") return htmlResponse(adminShellHtml(url));
if (url.pathname === "/partner-terms") return await renderPartnerTerms(url, env);
    }

    // -----------------------------------------------------------------
    // Public profile routes
    // -----------------------------------------------------------------
    if (!url.pathname.startsWith("/b/")) {
      return new Response("Not a profile route", { status: 404 });
    }

    const slug = url.pathname.split("/")[2];
    if (!slug) return new Response("Missing profile slug", { status: 400 });

    const wantsJson = url.searchParams.get("format") === "json";
    if (!wantsJson) {
      if (isNewSite(url)) {
        let shellProfile = null;
        try {
          const { results: shellRows } = await env.DB.prepare(
            "SELECT business_name, tagline, logo_url, cover_url, moderation_status, suspended_at FROM profiles WHERE slug = ? AND is_active = 1"
          ).bind(slug.toLowerCase()).all();
if (shellRows.length && shellRows[0].suspended_at) { const gone = await renderBrandUnavailable(url, env, ctx, slug); if (gone) return gone; }
          if (shellRows.length && shellRows[0].moderation_status === "approved") shellProfile = shellRows[0];
        } catch (e) { console.error("Shell profile lookup failed:", e); }
        const shellHtml = profileShellHtml(url, { slug, profile: shellProfile });
        return htmlResponse(shellProfile ? await brandSeoEnhance(shellHtml, env, url, slug) : shellHtml, shellProfile ? 200 : 404);
      }
      const pagePath = await getSetting(env, "blogger_profile_page", "/p/brands.html");
      const redirectUrl = new URL(pagePath, url.origin);
      redirectUrl.searchParams.set("biz", slug);
      return Response.redirect(redirectUrl.toString(), 302);
    }

    const { results } = await env.DB.prepare(
      "SELECT * FROM profiles WHERE slug = ? AND is_active = 1"
    ).bind(slug).all();

    if (results.length === 0) return jsonResponse({ found: false, slug }, 404);

    const profile = results[0];
    if (profile.suspended_at) return jsonResponse({ found: true, status: "suspended", slug });
    if (profile.moderation_status !== "approved") {
      return jsonResponse({ found: true, status: "pending_review", slug });
    }

profile.is_verified = 0;   // the old "Verified" tick is retired; badges now come from lib/badges.js
delete profile.suspended_reason;
try {
  const bdefs = await getBadgeDefs(env), bkeys = badgesFromProfile(profile);
  profile.badges_html = badgeChipsHtml(bkeys, bdefs, { surface: "brand", max: 5 });
  profile.badges_bio_html = badgeChipsHtml(bkeys, bdefs, { surface: "bio", max: 5 });
  ctx.waitUntil(maybeRefreshBadges(env, profile));
} catch (e) { /* badges must never break the page */ }
try {
  const { limits: pl } = await getProfileLimits(env, profile);
  if (!publicEntitlements(pl).videoAllowed && profile.youtube_url) {
    const tok = getCookie(request, "liyog_session");
    const uid = tok ? await verifySessionToken(env, tok) : null;
    if (uid !== profile.owner_id) profile.youtube_url = null;   // visitors don't see it; the owner still can, so saving the form never erases it
  }
} catch (e) { /* never block the page */ }

    ctx.waitUntil(logProfileView(request, env, profile));

    const reviewStats = await reviews.getStats(env, profile.id);
    profile.review_stats = reviewStats;
    profile.review_badges = reviews.computeBadges(reviewStats);
    profile.my_reaction = await reviews.getMyReaction(env, profile.id, request, url.searchParams.get("ds"));
    profile.review_insight = await reviews.getInsight(env, profile.id); // LiyX AI — null if none generated yet

    return jsonResponse({ found: true, profile });

  },

async scheduled(event, env, ctx) {
    const group = JOB_GROUPS[event.cron] || JOB_GROUPS["0 3 * * *"];
    for (const name of group) ctx.waitUntil(runJob(env, name, () => JOB_FUNCS[name](env), name === "notify_queue" ? { skipIdle: true } : {}));
  }  
};

// How long an UNPAID boost request (manual WhatsApp request or abandoned card
async function cleanupOldLogs(env) {
  try {
    const result = await env.DB.batch([
      env.DB.prepare("DELETE FROM profile_views WHERE viewed_at < datetime('now', '-30 days')"),
      env.DB.prepare("DELETE FROM share_events WHERE shared_at < datetime('now', '-90 days')"),
      env.DB.prepare("DELETE FROM inquiries WHERE created_at < datetime('now', '-7 days')"),
      // Manual tier purchases that never got confirmed within 24h — mostly
      // people exploring the new upgrade flow without actually paying.
      // Only ever touches 'pending' rows; anything 'confirmed' is kept
      // forever as the purchase record/audit trail, and 'failed' rows
      // (from a Paystack verify that didn't match) are left for you to
      // review rather than silently deleted.
      env.DB.prepare("DELETE FROM tier_purchases WHERE status = 'pending' AND method = 'manual' AND created_at < datetime('now', '-1 day')")
    ]);
    console.log("Cleanup complete:", JSON.stringify(result.map(r => r.meta)));
  } catch (err) {
    console.error("Scheduled cleanup failed:", err);
  }

  // Boost housekeeping: ended live boosts, unpaid/failed/paid purchase records,
  // and the hourly -> daily analytics roll-up. Every rule is a SETTING (see
  // SETTINGS-CHEATSHEET.txt) and the whole thing can be switched off. Kept in its
  // OWN try/catch so a problem here can never stop the clean-ups above.
  try {
    const report = await runBoostMaintenance(env);
    console.log("Boost maintenance:", JSON.stringify(report.steps || report));
  } catch (err) {
    console.error("Boost maintenance failed (other clean-ups unaffected):", err);
  }
  // Product engagement event logs: the charts only look back 30 days, so keep 90.
  // Own try/catch so a problem here can never stop the clean-ups above.
  try {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM product_view_events WHERE created_at < datetime('now', '-90 days')"),
      env.DB.prepare("DELETE FROM product_shares WHERE created_at < datetime('now', '-90 days')")
    ]);
  } catch (err) {
    console.error("Product event cleanup failed (other clean-ups unaffected):", err);
  }
}

async function logProfileView(request, env, profile) {
  try {
    const url = new URL(request.url);
    const ownerParam = url.searchParams.get("viewer_id");
    const isOwnerViewing = ownerParam && ownerParam === profile.owner_id;
    if (isOwnerViewing) return;

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const ua = request.headers.get("User-Agent") || "unknown";
    const referrer = request.headers.get("Referer") || null;
    const viewerHash = await sha256(`${ip}:${ua}`);
await bump(env, profile.id, { views: 1, ["v_" + classifyReferrer(referrer, url.hostname)]: 1 });
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO profile_views (profile_id, viewer_hash, referrer) VALUES (?, ?, ?)"
      ).bind(profile.id, viewerHash, referrer),
      env.DB.prepare(
        "UPDATE profiles SET profile_views = profile_views + 1 WHERE id = ?"
      ).bind(profile.id)
    ]);
  } catch (err) {
    console.error("View logging failed:", err);
  }
}

async function sha256(message) {
  const data = new TextEncoder().encode(message);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, "0")).join("");
}

async function getSetting(env, key, fallback) {
  try {
    const { results } = await env.DB.prepare(
      "SELECT value FROM app_settings WHERE key = ?"
    ).bind(key).all();
    return results.length > 0 ? results[0].value : fallback;
  } catch (err) {
    console.error("getSetting failed:", err);
    return fallback;
  }
}

function extractR2KeyFromUrl(url) {
  if (!url || typeof url !== "string") return null;
  const match = url.match(/\/api\/image\/(.+)$/);
  return match ? decodeURIComponent(match[1]) : null;
}

