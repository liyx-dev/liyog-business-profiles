// =====================================================================
// BIZIPLEX — src/lib/updates-page.js   (Round 12B)   the /updates page
// News from the brands a person follows, their personal messages, and their alert choices.
// Uses the same site header, footer and bottom bar as every other page (buildSitePageHtml in layout.js).
// =====================================================================
import { buildSitePageHtml } from "./layout.js";

export function updatesShellHtml(url) {
  const o = url.origin;
  return buildSitePageHtml(url, {
    title: "Your updates | BiziPlex",
    description: "News from the brands you follow and your alert choices.",
    canonicalPath: "/updates",
    noindex: true,
    active: "",
    extraHead: `<link rel="stylesheet" href="${o}/brands.css"><link rel="stylesheet" href="${o}/follow.css">`,
    bodyHtml: `<div class="lp-root lp-embed"><div id="bz-updates-root"><p style="padding:24px">Loading…</p></div></div>`,
    scripts: ["/notify-ui.js"]   // buildSitePageHtml adds the site address itself
  });
}
