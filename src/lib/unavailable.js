// =====================================================================
// BIZIPLEX — src/lib/unavailable.js   (Round 11b)
// ONE place that decides what a visitor sees when a public link can't show what it promised:
//   - an item that was hidden (by the team, or by the plan) or deleted
//   - a brand that is suspended / paused / not there
//   - a catalogue, collection or video page that has gone
// Instead of a bare "Not found", the visitor gets a calm, honest page and something useful to do next,
// so people arriving from Google or from a shared WhatsApp link are kept on BiziPlex.
//
// Rules this file follows:
//  * Public wording is always neutral. It never says "suspended", never shows the team's reason, never accuses anyone.
//  * The brand's OWN visitors are kept with the brand: if the brand is live, we show "More from <brand>" (server-rendered, no ads).
//    Only when the brand itself is gone do we show other brands (sponsored/boosted first, then regular), by the same category.
//  * Search engines: the page is noindex. Deleted items answer 410 (gone), everything else 404.
//  * Every number is an admin setting (Settings > "Unavailable pages"). If anything here fails, the plain 404 is returned.
//  * Reads: 1 brand row + at most 2 small queries; the result may be cached 60 seconds.
// =====================================================================
import { buildSitePageHtml, esc } from "./layout.js";
import { getSettings } from "./plan-engine.js";

const SLUG = /^[A-Za-z0-9_-]{1,80}$/;
const dec = (s) => { try { return decodeURIComponent(s || ""); } catch (e) { return ""; } };

/** Which kind of public link is this? Returns null for paths we don't handle. */
export function classifyPath(pathname) {
  const p = String(pathname || "").split("/").filter(Boolean).map(dec);
  let info = null;
  if (p[0] === "products" && p.length === 2) info = { kind: "catalogue", brandSlug: p[1], ref: "" };
  else if (p[0] === "product" && p.length === 3) info = { kind: "product", ref: p[1], brandSlug: p[2] };
  else if (p[0] === "collection" && p.length === 3) info = { kind: "collection", brandSlug: p[1], ref: p[2] };
  else if (p[0] === "video" && p.length === 3) info = { kind: "video", brandSlug: p[1], ref: p[2] };
  else if (p[0] === "b" && p.length === 2) info = { kind: "brand", brandSlug: p[1], ref: "" };
  if (!info || !SLUG.test(info.brandSlug) || (info.ref && !SLUG.test(info.ref))) return null;
  return info;
}

const COPY = {
  brand_missing: ["We couldn't find this brand", "The link may have a typing mistake, or the brand is no longer on BiziPlex."],
  brand_unavailable: ["This brand isn't available right now", "It may be paused or under review. Please check back a little later."],
  item_hidden: ["This item isn't available right now", "It has been hidden for now. It may come back, so it's worth checking again later."],
  item_deleted: ["This item has been removed", "It isn't sold here any more."],
  item_missing: ["We couldn't find this item", "The link may be old or have a typing mistake."],
  collection_missing: ["This collection isn't available", "It may have been renamed, hidden or removed."],
  video_missing: ["This video isn't available", "It may have been removed or hidden."],
  page_missing: ["We couldn't find this page", "The link may be old or have a typing mistake."]
};

const ICON = '<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5"/><circle cx="12" cy="16.2" r=".6" fill="currentColor"/></svg>';
const PH = '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>';

const CSS = `<style>
.bz-un{max-width:760px;margin:0 auto;padding:clamp(24px,6vw,56px) 16px 40px;color:var(--ink,#111)}
.bz-un-card{text-align:center;background:var(--surface,#fff);border:1px solid var(--line,#e4dfd1);border-radius:26px;padding:clamp(24px,5vw,40px) clamp(18px,4vw,34px);box-shadow:0 10px 34px rgba(17,17,17,.07)}
.bz-un-ic{width:68px;height:68px;margin:0 auto 14px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:var(--liyog-green,#00A94F);background:color-mix(in srgb,var(--liyog-green,#00A94F) 12%,transparent)}
.bz-un h1{margin:0 0 8px;font:800 clamp(21px,4.6vw,28px)/1.2 var(--font-display,inherit)}
.bz-un-lead{margin:0 auto;max-width:46ch;color:var(--ink-soft,#625f53);font-size:15px;line-height:1.6}
.bz-un-name{margin:10px 0 0;font-weight:700;font-size:14px;color:var(--ink,#111)}
.bz-un-actions{display:flex;flex-wrap:wrap;gap:10px;justify-content:center;margin-top:20px}
.bz-un-btn{display:inline-flex;align-items:center;justify-content:center;min-height:46px;padding:0 20px;border-radius:999px;font:700 14.5px var(--font-body,inherit);text-decoration:none;border:1.5px solid var(--liyog-green,#00A94F);color:var(--liyog-green,#00A94F);background:transparent}
.bz-un-btn.is-primary{background:var(--liyog-green,#00A94F);color:#fff}
.bz-un-own{margin:18px 0 0;font-size:12.5px;color:var(--ink-faint,#9b9686)}
.bz-un-own a{color:inherit;text-decoration:underline}
.bz-un-sec{margin-top:30px}
.bz-un-sec h2{margin:0 0 12px;font:800 18px var(--font-display,inherit)}
.bz-un-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
@media(min-width:620px){.bz-un-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}
.bz-un-item{display:flex;flex-direction:column;text-decoration:none;color:inherit;background:var(--surface,#fff);border:1px solid var(--line,#e4dfd1);border-radius:18px;overflow:hidden}
.bz-un-img{aspect-ratio:1/1;display:flex;align-items:center;justify-content:center;background:var(--surface-soft,#f3f1ea);color:var(--ink-faint,#9b9686)}
.bz-un-img img{width:100%;height:100%;object-fit:cover;display:block}
.bz-un-it{padding:10px 12px 12px;min-width:0}
.bz-un-it b{display:block;font-size:13.5px;line-height:1.3;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bz-un-it span{display:block;margin-top:3px;font-size:13px;font-weight:700;color:var(--liyog-green-dark,#0B7A3B)}
.bz-un-chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.bz-un-chips a{padding:8px 14px;border-radius:999px;border:1px solid var(--line,#e4dfd1);background:var(--surface,#fff);color:inherit;text-decoration:none;font-size:13px;font-weight:600}
</style>`;

async function lookup(env, info) {
  const { results } = await env.DB.prepare(
    "SELECT id, slug, business_name, business_category, logo_url, is_active, moderation_status, suspended_at FROM profiles WHERE slug = ?"
  ).bind(info.brandSlug.toLowerCase()).all();
  const brand = results[0] || null;
  const live = !!(brand && brand.is_active && brand.moderation_status === "approved" && !brand.suspended_at);
  const out = { brand, live, state: "page_missing", itemName: null, itemId: null, status: 404 };
  if (!brand) { out.state = "brand_missing"; return out; }
  if (!live) { out.state = "brand_unavailable"; return out; }

  if (info.kind === "product" || info.kind === "video") {
    if (info.kind === "video" && info.ref === "brand") { out.state = "video_missing"; return out; }
    const { results: pr } = await env.DB.prepare(
      "SELECT id, name, is_active, is_draft, plan_hidden, admin_hidden FROM products WHERE profile_id = ? AND (slug = ? OR id = ?) LIMIT 1"
    ).bind(brand.id, info.ref, info.ref).all();
    const it = pr[0];
    if (!it || it.is_draft) { out.state = info.kind === "video" ? "video_missing" : "item_missing"; return out; }
    out.itemName = it.name; out.itemId = it.id;
    if (it.admin_hidden || it.plan_hidden) out.state = "item_hidden";
    else if (!it.is_active) { out.state = "item_deleted"; out.status = 410; }
    else out.state = info.kind === "video" ? "video_missing" : "item_missing";
    if (info.kind === "video" && out.state === "item_deleted") out.state = "video_missing";
    if (info.kind === "video" && out.state === "item_hidden") out.state = "video_missing";
    return out;
  }
  out.state = info.kind === "collection" ? "collection_missing" : "page_missing";
  return out;
}

const itemCard = (it, brandSlug) => `<a class="bz-un-item" href="/product/${encodeURIComponent(it.slug || it.id)}/${encodeURIComponent(brandSlug)}"><span class="bz-un-img">${it.image_url ? `<img src="${esc(it.image_url)}" alt="" loading="lazy" decoding="async">` : PH}</span><span class="bz-un-it"><b>${esc(it.name)}</b>${it.price_display ? `<span>${esc(it.price_display)}</span>` : ""}</span></a>`;

async function brandSuggestions(env, brand, info, S) {
  const n = S.unavail_items;
  let items = [], cols = [];
  try {
    ({ results: items } = await env.DB.prepare(
      "SELECT id, name, slug, price_display, image_url FROM products WHERE profile_id = ? AND is_active = 1 AND is_draft = 0 ORDER BY view_count DESC, created_at DESC LIMIT ?"
    ).bind(brand.id, n).all());
  } catch (e) { items = []; }
  if (info.kind === "collection" || info.kind === "video") {
    try {
      ({ results: cols } = await env.DB.prepare(
        "SELECT slug, title FROM collections WHERE profile_id = ? AND status = 'live' AND item_count > 0 ORDER BY position ASC, created_at ASC LIMIT 4"
      ).bind(brand.id).all());
    } catch (e) { cols = []; }
  }
  const bs = encodeURIComponent(brand.slug);
  return `<section class="bz-un-sec" aria-label="More from ${esc(brand.business_name)}"><h2>More from ${esc(brand.business_name)}</h2>
    ${cols.length ? `<div class="bz-un-chips">${cols.map((c) => `<a href="/collection/${bs}/${encodeURIComponent(c.slug)}">${esc(c.title)}</a>`).join("")}</div><div style="height:12px"></div>` : ""}
    ${items.length ? `<div class="bz-un-grid">${items.map((it) => itemCard(it, brand.slug)).join("")}</div>` : `<p class="bz-un-lead" style="margin:0">Visit the brand page to see what they offer.</p>`}
  </section>`;
}

function otherBrandsSlots(brand, S) {
  if (!S.unavail_use_ads) return "";
  const cat = brand && brand.business_category && /^[a-z0-9_-]{1,40}$/.test(brand.business_category) ? ` data-category="${esc(brand.business_category)}"` : "";
  return `<section class="bz-un-sec"><div class="bz-ad-slot" data-liyog-ads="products" data-format="grid" data-title="You might like these" data-limit="6"${cat}></div></section>
  <section class="bz-un-sec"><div class="bz-ad-slot" data-liyog-ads="catalogues" data-format="strip" data-title="Discover more shops" data-limit="8"${cat}></div></section>`;
}

export async function renderUnavailable(url, env, ctx, info, S) {
  const r = await lookup(env, info);
  const copy = COPY[r.state] || COPY.page_missing;
  const brand = r.brand;
  const status = r.status === 410 && S.unavail_deleted_status !== "410" ? 404 : r.status;
  const showOwnerHint = ["brand_unavailable", "item_hidden", "item_deleted"].includes(r.state);

  const actions = r.live
    ? `<a class="bz-un-btn is-primary" href="/b/${encodeURIComponent(brand.slug)}">Visit ${esc(brand.business_name)}</a><a class="bz-un-btn" href="/products/${encodeURIComponent(brand.slug)}">See all products</a>`
    : `<a class="bz-un-btn is-primary" href="/explore">Explore BiziPlex</a><a class="bz-un-btn" href="/">Go home</a>`;
  const nameLine = r.itemName ? `<p class="bz-un-name">“${esc(r.itemName)}”</p>` : (brand && !r.live && r.state !== "brand_missing" ? `<p class="bz-un-name">${esc(brand.business_name)}</p>` : "");
  const suggestions = !S.unavail_enabled ? "" : (r.live ? await brandSuggestions(env, brand, info, S) : otherBrandsSlots(brand, S));

  // Round 12A: "Want to hear when it's back?" and the Circle button (live brands only; the buttons come from follow-ui.js)
  const watchable = r.live && r.itemId && (r.state === "item_hidden" || r.state === "item_deleted");
  const followHtml = r.live && brand ? `<div class="bz-fl-slot" style="flex-direction:column;margin:16px 0 0"><p class="bz-un-lead" style="margin:0 0 6px">${watchable ? "Want to hear when it's back?" : `Want to hear when ${esc(brand.business_name)} adds new items?`}</p><div data-follow-brand="${esc(brand.id)}" data-follow-name="${esc(brand.business_name)}" data-follow-variant="full" data-follow-surface="unavailable"></div>${watchable ? `<div data-watch-product="${esc(r.itemId)}" data-watch-kind="back" data-follow-offer="${esc(brand.id)}"></div>` : ""}</div>` : "";

  const bodyHtml = `${CSS}<div class="bz-un lp-root-wide"><div class="bz-un-card" role="status">
    <div class="bz-un-ic">${ICON}</div><h1>${esc(copy[0])}</h1><p class="bz-un-lead">${esc(copy[1])}</p>${nameLine}
    <div class="bz-un-actions">${actions}</div>
    ${followHtml}
    ${showOwnerHint ? `<p class="bz-un-own">Are you the owner? <a href="/studio">Open your Studio</a> to see what happened.</p>` : ""}
  </div>${suggestions}</div>`;

  const html = buildSitePageHtml(url, {
    title: `${copy[0]} | BiziPlex`, description: copy[1], canonicalPath: url.pathname, noindex: true, bodyHtml,
    extraHead: `<link rel="stylesheet" href="${url.origin}/product-pages.css"><link rel="stylesheet" href="${url.origin}/shop.css"><link rel="stylesheet" href="${url.origin}/follow.css">`,
    scripts: ["/brands.js", "/sponsored-ui.js"]
  });
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60", "x-robots-tag": "noindex" } });
}

/** Wrap a handler's answer: only a plain 404 for one of our public links is replaced. Anything else passes through untouched. */
export async function smartNotFound(response, request, env, ctx, url) {
  try {
    if (!response || response.status !== 404) return response;
    const info = classifyPath(url.pathname);
    if (!info || info.kind === "brand") return response;
    const S = await getSettings(env);
    if (!S.unavail_enabled) return response;
    return await renderUnavailable(url, env, ctx, info, S);
  } catch (e) { console.error("Smart not-found failed (plain 404 kept):", e); return response; }
}

/** For /b/<slug> when the brand exists but is suspended or paused. An unknown slug keeps the normal "claim this link" screen. */
export async function renderBrandUnavailable(url, env, ctx, slug) {
  try {
    const S = await getSettings(env);
    if (!S.unavail_enabled) return null;
    return await renderUnavailable(url, env, ctx, { kind: "brand", brandSlug: slug, ref: "" }, S);
  } catch (e) { console.error("Brand unavailable page failed:", e); return null; }
}
