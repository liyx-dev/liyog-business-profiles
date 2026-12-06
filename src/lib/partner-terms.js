// =====================================================================
// BIZIPLEX — src/lib/partner-terms.js
// The public page biziplex.com/partner-terms. The words come from Admin > Terms (see terms-text.js), not from code.
// Have a lawyer in your country read what you publish.
// =====================================================================
import { renderSitePage, esc } from "./layout.js";
import { getTermsText, parseTermsText } from "./terms-text.js";
import { getSettings } from "./plan-engine.js";

export async function renderPartnerTerms(url, env) {
  const [text, S] = await Promise.all([getTermsText(env), getSettings(env)]);
  const html = parseTermsText(text).map((b) =>
    b.type === "h" ? `<h2 style="font:800 19px var(--font-display,inherit);margin:24px 0 8px">${esc(b.text)}</h2>`
      : b.type === "ul" ? `<ul style="line-height:1.7;margin:0 0 10px;padding-left:20px">${b.items.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>`
      : `<p style="line-height:1.7;margin:0 0 10px">${esc(b.text)}</p>`).join("");
  const body = `<section class="bz-section"><div class="bz-container" style="max-width:760px;margin:0 auto;padding:24px 16px 60px">
<h1 style="font:800 30px/1.2 var(--font-display,inherit);margin:0 0 6px">BiziPartner terms</h1>
<p style="color:var(--ink-soft,#4B5A66);margin:0 0 22px">Bring brands to BiziPlex. Earn when they grow. Please read this before you join.</p>
${html}
<p style="color:var(--ink-soft,#4B5A66);margin:28px 0 0;font-size:13px">Terms version: ${esc(S.partner_terms_version)}</p>
</div></section>`;
  return renderSitePage(url, { title: "BiziPartner terms | BiziPlex", description: "How BiziPartner works: how you earn, when you can cash out, and the rules.", canonicalPath: "/partner-terms", active: "", bodyHtml: body });
}
