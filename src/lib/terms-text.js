// =====================================================================
// BIZIPLEX — src/lib/terms-text.js
// The BiziPartner terms are TEXT you can rewrite on the admin page (Admin > Terms). No deploy needed.
// Writing format (kept simple on purpose):
//   # A heading
//   A paragraph (a blank line starts the next paragraph).
//   - A bullet point
// If you have not written anything yet, the default text below is shown. It is read from the database at most once a minute
// per server, so a busy page costs almost nothing.
// =====================================================================
export const DEFAULT_TERMS_TEXT = `# What BiziPartner is
BiziPartner lets you earn a share when a brand you personally bring to BiziPlex pays for a plan. It is not a job, an investment, a partnership or a franchise, and you do not become an employee or agent of BiziPlex.

It has one level only. You earn from brands you bring yourself. You do not earn from other partners, and you never earn from signing people up to BiziPartner.

# Joining
Joining is free. You need a BiziPlex account (one BiziPartner account per Google account) and you must be allowed by the law of your country to receive payments.

You choose your country when you sign up. It decides your prices and payout method.

# How you earn
When a brand that signed up with your link or code pays for a plan, you earn a percentage of what BiziPlex actually receives from that payment, after the payment processor's fee. The percentage depends on your own plan and is shown on your Earn page. It applies to every payment that brand makes while it stays on a paid plan, including renewals.

Rates can change. A change applies to payments made after the change.

Each new earning waits for a short period (shown on your Earn page) before you can cash it out. This protects everyone against refunds. If a payment is refunded or reversed, the earning from it is taken back, even if you have already cashed it out. If you have already been paid, the amount is taken from your future earnings.

If you are on the Free plan, your earnings are saved for a limited time. They unlock when you choose a paid plan. If you do not upgrade in that time, they expire.

# What does not earn
Brands you create yourself or for someone you control, payments made with your own card or money for brands you brought, fake or duplicate accounts, and brands we find were not real. We may reverse these earnings at any time.

# Cashing out
You can cash out when your available earnings reach the minimum shown on your Earn page and the cash-out window is open. A fee may apply. We may ask you to confirm details, and we may delay or refuse a cash-out we believe is unsafe or unlawful.

In Nigeria we pay to the bank account you give us. In other countries we pay by the method we agree with you. Amounts shown in another currency are estimates. The Naira amount in your earnings is what counts, and bank or exchange charges on your side are yours.

When you change where your money goes, cash-out stays closed for a short safety period.

# Using earnings
When we switch it on, you may use your earnings to pay for BiziPlex plans or boosts. Earnings used this way are spent and cannot be turned back into cash, except if what they paid for could not be delivered.

# Honest promotion
Tell the truth about BiziPlex. Do not promise income. Do not use spam, bulk messages, fake reviews or misleading adverts, and do not pretend to be BiziPlex. Examples of earnings are only examples, never a promise. What you earn depends only on real brands paying for real plans.

# Our rights
We may pause or remove a partner, hold or reverse earnings, and change or end BiziPartner if we suspect abuse, fraud, a breach of these terms, or a legal need. We keep records of money movements and may share them with authorities when the law requires it.

# Taxes and your information
You are responsible for any tax on what you earn. We keep the information you give us (such as payout details) locked and use it only to run BiziPartner and to follow the law.

# Changes and contact
We may update these terms. When we do, we will ask you to accept the new version before you cash out. Questions? Message us through the BiziPlex contact options.`;

/** Text -> [{type:'h'|'p'|'ul', text|items}] (never HTML: the page escapes everything). */
export function parseTermsText(text) {
  const blocks = []; let para = [], list = null;
  const flush = () => { if (para.length) { blocks.push({ type: "p", text: para.join(" ") }); para = []; } if (list) { blocks.push({ type: "ul", items: list }); list = null; } };
  for (const raw of String(text || "").replace(/\r/g, "").split("\n")) {
    const line = raw.trim();
    if (!line) { flush(); continue; }
    if (line.startsWith("# ")) { flush(); blocks.push({ type: "h", text: line.slice(2).trim() }); continue; }
    if (line.startsWith("- ")) { if (para.length) { blocks.push({ type: "p", text: para.join(" ") }); para = []; } (list = list || []).push(line.slice(2).trim()); continue; }
    if (list) { blocks.push({ type: "ul", items: list }); list = null; }
    para.push(line);
  }
  flush();
  return blocks;
}

let cache = { at: 0, v: null };
export function clearTermsCache() { cache = { at: 0, v: null }; }
export async function getTermsText(env) {
  if (cache.v !== null && Date.now() - cache.at < 60000) return cache.v;
  let text = "";
  try { const { results } = await env.DB.prepare("SELECT value FROM app_settings WHERE key = 'partner_terms_text'").all(); text = (results[0] && results[0].value) || ""; } catch (e) { /* default */ }
  cache = { at: Date.now(), v: text.trim() ? text : DEFAULT_TERMS_TEXT };
  return cache.v;
}


