// =====================================================================
// BIZIPLEX — src/lib/partner.js
// BiziPartner: earn when the brands you bring pay for a plan. One level only. No joining fee.
//   creditCommission       a confirmed plan payment earns its partner a share, once (called by subscriptions.js)
//   releaseDue / expire    the hold ends -> available; locked earnings unlock when the partner has a paid plan, or expire
//   reverse / flag fake    refunds and fake brands take the earning back
//   cash-out + payouts     window, minimum, fee, approval, bank transfer or manual (your veto: pay anyone, any time)
//   routePartnerApi        what the Studio "Earn" page talks to
// Every rate, day, minimum, fee and switch is a setting (see SETTING_DEFS in plan-engine.js).
// =====================================================================
import { verifySessionToken } from "./auth.js";
import { COUNTRY_NAMES } from "./boost.js";
import { sealToken, openToken } from "./crypto-box.js";
import { DAY, getSettings, getCatalog, parseSql, sqlTime, paidTierOf } from "./plan-engine.js";
import { audit, balances, holdForPayout, settlePayoutEntry } from "./wallet.js";

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "private, no-store" } });
const fail = (msg, status = 400) => json({ error: msg }, status);
function cookie(request, name) { const m = (request.headers.get("Cookie") || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`)); return m ? m[1] : null; }
async function sessionUser(request, env) { const t = cookie(request, "liyog_session"); return t ? await verifySessionToken(env, t) : null; }
function sameOrigin(request) { const o = request.headers.get("Origin"); if (!o) return true; try { return new URL(o).hostname === new URL(request.url).hostname; } catch (e) { return false; } }
async function readJson(request) { try { const t = await request.text(); return t.length > 20000 ? {} : JSON.parse(t || "{}"); } catch (e) { return {}; } }
const clean = (x, n) => String(x == null ? "" : x).replace(/[\u0000-\u001F<>]/g, " ").trim().slice(0, n);

// ---------------------------------------------------------------------
// Rates, minimums, money helpers
// ---------------------------------------------------------------------
export function parseRates(text) {
  const m = {};
  for (const part of String(text || "").split(",")) {
    const [k, v] = part.split(":"); const p = parseFloat(v);
    if (k && Number.isFinite(p) && p >= 0 && p <= 90) m[k.trim()] = Math.round(p * 100);   // basis points
  }
  return m;
}
function parseCountryMin(text) {
  const m = {};
  for (const part of String(text || "").split(",")) { const [k, v] = part.split(":"); const n = Number(v); if (k && /^[A-Za-z]{2}$/.test(k.trim()) && n > 0) m[k.trim().toUpperCase()] = Math.floor(n); }
  return m;
}
async function ngnPerUnit(env, cur) {
  if (cur === "NGN") return 1;
  try { const { results } = await env.DB.prepare("SELECT ngn_per_unit FROM fx_fallback_rates WHERE currency = ?").bind(cur).all(); if (results[0] && results[0].ngn_per_unit > 0) return Number(results[0].ngn_per_unit); } catch (e) { /* none */ }
  try { const r = await fetch(`https://open.er-api.com/v6/latest/${cur}`); if (r.ok) { const d = await r.json(); if (d.rates && d.rates.NGN) return Number(d.rates.NGN); } } catch (e) { /* offline */ }
  return null;
}
async function minimumKobo(env, S, country) {
  const ov = parseCountryMin(S.payout_min_country)[country];
  if (ov) return ov * 100;
  if (country === "NG" || !country) return S.payout_min_ngn * 100;
  const rate = await ngnPerUnit(env, "USD");
  return rate ? Math.round(S.payout_min_usd * rate * 100) : S.payout_min_ngn * 300;
}
function feeKobo(S, amount) {
  if (S.payout_fee_mode === "percent") return Math.floor(amount * S.payout_fee_percent / 100);
  if (S.payout_fee_mode === "flat") return S.payout_fee_flat_ngn * 100;
  return 0;
}

/** Is the cash-out door open right now, and when does it open next? Days are counted in your time zone (payout_tz_hours). */
export function payoutWindow(S, now = Date.now()) {
  const off = S.payout_tz_hours * 3600e3, mode = S.payout_window_mode, WD = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  const start = S.payout_window_start ? Date.parse(S.payout_window_start) : NaN, end = S.payout_window_end ? Date.parse(S.payout_window_end) : NaN;
  const dates = S.payout_window_dates.map(Number);
  const isOpen = (ms) => {
    if (mode === "always") return true;
    const d = new Date(ms + off);
    if (mode === "weekdays") return S.payout_window_weekdays.includes(WD[d.getUTCDay()]);
    if (mode === "month_dates") return dates.includes(d.getUTCDate());
    if (mode === "period") return Number.isFinite(start) && Number.isFinite(end) && ms >= start && ms <= end;
    return true;
  };
  const label = mode === "always" ? "Cash-outs are open any time."
    : mode === "weekdays" ? `Cash-outs open every ${S.payout_window_weekdays.map((x) => x.charAt(0).toUpperCase() + x.slice(1)).join(", ")}.`
    : mode === "month_dates" ? `Cash-outs open on day ${S.payout_window_dates.join(", ")} of each month.`
    : Number.isFinite(start) && Number.isFinite(end) ? `Cash-outs are open from ${new Date(start).toISOString().slice(0, 10)} to ${new Date(end).toISOString().slice(0, 10)}.` : "Cash-outs open soon.";
  if (isOpen(now)) return { open: true, label, nextOpen: null };
  let next = null;
  if (mode === "period") next = Number.isFinite(start) && now < start ? start : null;
  else for (let i = 1; i <= 62 && !next; i++) { const ms = now + i * DAY; if (isOpen(ms)) next = Math.floor((ms + off) / DAY) * DAY - off; }
  return { open: false, label, nextOpen: next ? new Date(next).toISOString() : null };
}

// ---------------------------------------------------------------------
// Partners
// ---------------------------------------------------------------------
export async function getPartner(env, userId) {
  try { const { results } = await env.DB.prepare("SELECT * FROM partners WHERE user_id = ?").bind(userId).all(); return results[0] || null; } catch (e) { return null; }
}

/** The PAID plan of each brand in the list (old one-time purchase or running subscription). Trials and plans you gifted do not count. */
async function paidPlansOf(env, S, ids, now) {
  const out = new Map(); if (!ids.length) return out;
  const cat = await getCatalog(env);
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.slug, p.business_name, p.tier_id, pp.profile_id AS has_row, pp.base_tier_id, pp.sub_tier_id, pp.sub_ends_at, pp.paused_at,
            pp.grant_tier_id, pp.grant_ends_at, pp.trial_tier_id, pp.trial_ends_at
     FROM profiles p LEFT JOIN profile_plan pp ON pp.profile_id = p.id WHERE p.id IN (${ids.map(() => "?").join(",")})`).bind(...ids).all();
  for (const r of results) {
    const row = r.has_row ? r : null, tier = paidTierOf(row, { tier_id: r.tier_id }, cat, S, now), plan = tier && cat.byTier[tier] ? cat.byTier[tier] : null;
    const giftOn = r.grant_tier_id && !r.paused_at && (!r.grant_ends_at || parseSql(r.grant_ends_at) > now) && cat.byTier[r.grant_tier_id];
    out.set(r.id, { id: r.id, slug: r.slug, name: r.business_name, planId: plan ? plan.plan_id : "free", label: plan ? plan.label : "Free", rank: plan ? Number(plan.rank) : 0,
      gift: giftOn ? { label: cat.byTier[r.grant_tier_id].label, endsAt: r.grant_ends_at || null } : null, trial: !!(r.trial_tier_id && parseSql(r.trial_ends_at) > now && !r.paused_at) });
  }
  return out;
}
/** Which plan sets the share for ONE payment: the inviting brand's own paid plan (default), or the best paid plan on the account. */
async function planForCommission(env, S, referrerProfileId, partnerUser, now) {
  let ids = [referrerProfileId];
  if (S.partner_plan_basis === "account") ids = (await env.DB.prepare("SELECT id FROM profiles WHERE owner_id = ?").bind(partnerUser).all()).results.map((r) => r.id);
  const m = await paidPlansOf(env, S, ids, now); let best = { planId: "free", rank: -1 };
  for (const v of m.values()) if (v.rank > best.rank) best = v;
  return best.planId;
}
/** Every brand of a partner with its plan, share and state: the Earn page shows this so nobody has to guess. */
async function partnerBrands(env, S, partner, now) {
  const { results } = await env.DB.prepare("SELECT id FROM profiles WHERE owner_id = ? ORDER BY created_at ASC LIMIT 10").bind(partner.user_id).all();
  const m = await paidPlansOf(env, S, results.map((r) => r.id), now), rates = parseRates(S.partner_rates), list = [...m.values()];
  const bestRank = list.reduce((a, v) => Math.max(a, v.rank), 0), bestPlan = list.find((v) => v.rank === bestRank) || { planId: "free" };
  return list.map((v) => {
    const effPlan = S.partner_plan_basis === "account" ? bestPlan.planId : v.planId;
    const bp = partner.rate_override_bp != null ? Number(partner.rate_override_bp) : (rates[effPlan] != null ? rates[effPlan] : (rates.free || 0));
    return { id: v.id, slug: v.slug, name: v.name, paidPlan: v.planId, planLabel: v.label, ratePct: bp / 100, bp, earning: effPlan !== "free", gift: v.gift, trial: v.trial };
  });
}

// ---------------------------------------------------------------------
// Commissions
// ---------------------------------------------------------------------
export async function creditCommission(env, paymentId, { now = Date.now() } = {}) {
  const S = await getSettings(env);
  if (!S.commissions_enabled) return { skipped: "switched off" };
  const { results } = await env.DB.prepare(
    `SELECT sp.id, sp.profile_id, sp.subscription_id, sp.method, sp.ngn_charge_amount, sp.fee_ngn, sp.card_sig,
            p.owner_id AS payer_owner, p.business_name, p.referred_by_profile_id, p.created_at AS referee_created
     FROM subscription_payments sp JOIN profiles p ON p.id = sp.profile_id WHERE sp.id = ? AND sp.status = 'confirmed'`).bind(paymentId).all();
  const pay = results[0];
  if (!pay || !pay.referred_by_profile_id) return { skipped: "no referrer" };
  if (pay.method === "wallet" && !S.commission_on_wallet) return { skipped: "paid from earnings" };
  const { results: ref } = await env.DB.prepare("SELECT owner_id FROM profiles WHERE id = ?").bind(pay.referred_by_profile_id).all();
  if (!ref[0]) return { skipped: "referrer gone" };
  const partnerUser = ref[0].owner_id;
  if (partnerUser === pay.payer_owner) return { skipped: "self referral" };
  const { results: flag } = await env.DB.prepare("SELECT 1 FROM referral_flags WHERE profile_id = ? AND status = 'fake'").bind(pay.profile_id).all();
  if (flag.length) return { skipped: "flagged as fake" };
  const partner = await getPartner(env, partnerUser);
  if (!partner) return { skipped: "not a partner" };
  if (partner.status === "blocked") { await audit(env, "system", "commission_skipped", partnerUser, "partner blocked"); return { skipped: "blocked" }; }
  const act = parseSql(partner.activated_at), joined = parseSql(pay.referee_created);
  if (Number.isFinite(act) && Number.isFinite(joined) && joined < act - S.partner_backfill_days * DAY) return { skipped: "joined too long before activation" };

  const planId = await planForCommission(env, S, pay.referred_by_profile_id, partnerUser, now), rates = parseRates(S.partner_rates);
  const bp = partner.rate_override_bp != null ? Number(partner.rate_override_bp) : (rates[planId] != null ? rates[planId] : (rates.free || 0));
  const base = Math.max(0, Number(pay.ngn_charge_amount) - Number(pay.fee_ngn || 0));
  const amount = Math.floor(base * bp / 10000);
  if (amount <= 0) return { skipped: "nothing to earn" };

  let sig = pay.card_sig;
  if (!sig) { try { const { results: s } = await env.DB.prepare("SELECT card_sig FROM subscription_payments WHERE subscription_id = ? AND card_sig IS NOT NULL ORDER BY created_at DESC LIMIT 1").bind(pay.subscription_id).all(); sig = s[0] && s[0].card_sig; } catch (e) { /* none */ } }
  let reason = null;
  if (partner.status === "paused") reason = "partner_paused";
  if (!reason && sig) {
    const { results: same } = await env.DB.prepare("SELECT 1 FROM subscription_payments x JOIN profiles pr ON pr.id = x.profile_id WHERE x.card_sig = ? AND x.status = 'confirmed' AND pr.owner_id = ? LIMIT 1").bind(sig, partnerUser).all();
    if (same.length) reason = "same_card";
  }
  let status, availableAt = null, expiresAt = null;
  if (reason) status = "review";
  else if (planId === "free") { status = "locked"; expiresAt = sqlTime(now + S.partner_locked_days * DAY); }
  else if (S.partner_hold_days <= 0) status = "available";
  else { status = "pending"; availableAt = sqlTime(now + S.partner_hold_days * DAY); }

  try {
    await env.DB.prepare(
      `INSERT INTO wallet_entries (id, user_id, kind, bucket, amount_ngn, status, available_at, expires_at, ref_type, ref_id, profile_id, memo, meta, created_at)
       VALUES (?, ?, 'commission', 'earnings', ?, ?, ?, ?, 'sub_payment', ?, ?, ?, ?, ?)`
    ).bind(crypto.randomUUID(), partnerUser, amount, status, availableAt, expiresAt, paymentId, pay.profile_id, `From ${pay.business_name}`.slice(0, 80), JSON.stringify({ bp, base, plan: planId, reason, ref: pay.referred_by_profile_id, basis: S.partner_plan_basis }), sqlTime(now)).run();
  } catch (e) {
    if (/UNIQUE/i.test(String(e && e.message))) return { skipped: "already credited" };
    throw e;
  }
try { const { notifyUser } = await import("./notify.js"); await notifyUser(env, partnerUser, "earnings", { amount: "₦" + Math.round(amount / 100).toLocaleString("en-NG"), brand: pay.business_name }, { url: "/studio" }); } catch (e) { /* never blocks earning */ }

  return { credited: amount, status, partner: partnerUser };
}

/** Takes an earning back (refund, chargeback, mistake). Works at any stage; if it was already paid out the balance simply shows what is owed back. */
export async function reverseCommission(env, paymentId, reason, actor = "admin") {
  const r = await env.DB.prepare("UPDATE wallet_entries SET status = 'reversed', memo = COALESCE(memo, '') || ' (reversed)' WHERE kind = 'commission' AND ref_type = 'sub_payment' AND ref_id = ? AND status IN ('pending','locked','review','available')").bind(paymentId).run();
  const n = Number(r.meta && r.meta.changes) || 0;
  if (n) await audit(env, actor, "commission_reversed", paymentId, reason || "");
  return { reversed: n };
}
export async function flagFakeReferral(env, profileId, reason, actor = "admin") {
  await env.DB.prepare("INSERT INTO referral_flags (profile_id, status, reason, flagged_by) VALUES (?, 'fake', ?, ?) ON CONFLICT(profile_id) DO UPDATE SET status = 'fake', reason = excluded.reason, flagged_by = excluded.flagged_by, flagged_at = datetime('now')").bind(profileId, clean(reason, 160) || null, actor).run();
  const r = await env.DB.prepare("UPDATE wallet_entries SET status = 'reversed' WHERE kind = 'commission' AND profile_id = ? AND status IN ('pending','locked','review','available')").bind(profileId).run();
  await audit(env, actor, "referral_flagged_fake", profileId, `${Number(r.meta && r.meta.changes) || 0} earnings reversed`);
  return { reversed: Number(r.meta && r.meta.changes) || 0 };
}
export async function clearReferralFlag(env, profileId, actor = "admin") {
  await env.DB.prepare("DELETE FROM referral_flags WHERE profile_id = ?").bind(profileId).run();
  await audit(env, actor, "referral_flag_cleared", profileId);
}

/** Nightly: holds end, locked earnings unlock for partners who upgraded, old locked earnings expire. */
export async function releaseDue(env, { now = Date.now() } = {}) {
  const S = await getSettings(env), stamp = sqlTime(now), hold = S.partner_hold_days;
  const a = await env.DB.prepare("UPDATE wallet_entries SET status = 'available' WHERE status = 'pending' AND available_at IS NOT NULL AND available_at <= ?").bind(stamp).run();
  const paidExists = (cond) => `EXISTS (SELECT 1 FROM profiles pr WHERE ${cond} AND (EXISTS (SELECT 1 FROM profile_plan pp WHERE pp.profile_id = pr.id AND (pp.base_tier_id IS NOT NULL OR (pp.sub_tier_id IS NOT NULL AND pp.sub_ends_at > ? AND pp.paused_at IS NULL))) OR (NOT EXISTS (SELECT 1 FROM profile_plan pp2 WHERE pp2.profile_id = pr.id) AND pr.tier_id IS NOT NULL)))`;
  const byBrand = S.partner_plan_basis !== "account";
  const cond = byBrand
    ? `((json_extract(wallet_entries.meta, '$.ref') IS NOT NULL AND ${paidExists("pr.id = json_extract(wallet_entries.meta, '$.ref')")}) OR (json_extract(wallet_entries.meta, '$.ref') IS NULL AND ${paidExists("pr.owner_id = wallet_entries.user_id")}))`
    : paidExists("pr.owner_id = wallet_entries.user_id");
  const u = await env.DB.prepare(
    `UPDATE wallet_entries SET status = CASE WHEN datetime(created_at, '+' || ? || ' days') <= ? THEN 'available' ELSE 'pending' END,
       available_at = datetime(created_at, '+' || ? || ' days'), expires_at = NULL
     WHERE status = 'locked' AND kind = 'commission' AND ${cond}`).bind(hold, stamp, hold, ...(byBrand ? [stamp, stamp] : [stamp])).run();
  const e = await env.DB.prepare("UPDATE wallet_entries SET status = 'expired' WHERE status = 'locked' AND expires_at IS NOT NULL AND expires_at <= ?").bind(stamp).run();
  return { released: Number(a.meta.changes) || 0, unlocked: Number(u.meta.changes) || 0, expired: Number(e.meta.changes) || 0 };
}

// ---------------------------------------------------------------------
// Cash-out
// ---------------------------------------------------------------------
async function cashOutCheck(env, S, partner, bal, now) {
  const w = payoutWindow(S, now), country = partner.country_code || "NG", min = await minimumKobo(env, S, country);
  const base = { window: w, minKobo: min, availableKobo: bal.spendable };
  if (!S.payouts_enabled) return { ok: false, reason: "Cash-outs are paused for a short while. Your earnings are safe.", ...base };
  if (partner.status !== "active") return { ok: false, reason: partner.status === "paused" ? "Your BiziPartner account is paused. Please contact support." : "Your BiziPartner account is on hold. Please contact support.", ...base };
  if (partner.terms_version !== S.partner_terms_version) return { ok: false, reason: "We updated the BiziPartner terms. Please read and accept them to cash out. Your earnings keep growing meanwhile.", needTerms: true, ...base };
  if (!partner.payout_method || !partner.account_enc) return { ok: false, reason: "Add where we should send your money first.", needDetails: true, ...base };
  const changed = parseSql(partner.payout_changed_at);
  if (S.payout_details_cooldown_hours > 0 && Number.isFinite(changed) && now - changed < S.payout_details_cooldown_hours * 3600e3) return { ok: false, reason: `You changed your payout details recently. For your safety, cash-out opens again ${new Date(changed + S.payout_details_cooldown_hours * 3600e3).toISOString().slice(0, 16).replace("T", " ")} UTC.`, ...base };
  const age = parseSql(partner.activated_at);
  if (Number.isFinite(age) && now - age < S.partner_min_age_days * DAY) return { ok: false, reason: `New partners can cash out after ${S.partner_min_age_days} days.`, ...base };
  const { results: open } = await env.DB.prepare("SELECT id FROM payouts WHERE user_id = ? AND status IN ('requested','approved','processing') LIMIT 1").bind(partner.user_id).all();
  if (open.length) return { ok: false, reason: "You already have a cash-out on its way.", ...base };
  if (!w.open) return { ok: false, reason: w.label + (w.nextOpen ? " Next: " + w.nextOpen.slice(0, 10) + "." : ""), ...base };
  if (bal.spendable < min) return { ok: false, reason: bal.locked > 0 && bal.spendable <= 0 ? `You have ${Math.round(bal.locked / 100).toLocaleString()} Naira saved for you. It unlocks when the brand that invited them is on a paid plan.` : "You can cash out once you have at least the minimum.", ...base };
  return { ok: true, ...base };
}

export async function requestCashout(env, userId, now = Date.now()) {
  const S = await getSettings(env), partner = await getPartner(env, userId);
  if (!partner) return { error: "Join BiziPartner first." };
  const bal = await balances(env, userId), chk = await cashOutCheck(env, S, partner, bal, now);
  if (!chk.ok) return { error: chk.reason };
  const amount = bal.spendable, fee = feeKobo(S, amount), net = amount - fee;
  if (net <= 0) return { error: "That amount is too small after the fee." };
  const id = crypto.randomUUID();
  let disp = {};
  if ((partner.country_code || "NG") !== "NG") { const rate = await ngnPerUnit(env, "USD"); if (rate) disp = { displayCurrency: "USD", displayAmount: Math.round(net / rate), fx: rate }; }
  const ok = await holdForPayout(env, { payoutId: id, userId, amountNgn: amount, row: { fee, net, method: partner.payout_method, country: partner.country_code, bankName: partner.bank_name, accountName: partner.account_name, last4: partner.account_last4, detailsEnc: partner.account_enc, ...disp } });
  if (!ok) return { error: "Your available earnings changed. Please try again." };
  await audit(env, "partner:" + userId, "cashout_requested", id, `${amount} kobo`);
  const S2 = S;
  if (S2.payout_auto_bank && partner.payout_method === "bank" && S2.payout_auto_approve_max_ngn > 0 && net <= S2.payout_auto_approve_max_ngn * 100) await approvePayout(env, id, "auto", { now });
  return { ok: true, payoutId: id, amount, fee, net };
}

export async function cancelCashout(env, userId, payoutId) {
  const r = await env.DB.prepare("UPDATE payouts SET status = 'cancelled', decided_at = datetime('now') WHERE id = ? AND user_id = ? AND status = 'requested'").bind(payoutId, userId).run();
  if (!(r.meta && r.meta.changes === 1)) return { error: "That cash-out can't be cancelled any more." };
  await settlePayoutEntry(env, payoutId, "void");
  await audit(env, "partner:" + userId, "cashout_cancelled", payoutId);
  return { ok: true };
}

// ---- bank transfer through Paystack (needs Transfers switched on in your Paystack account) ----
async function paystack(env, path, method, body) {
  const r = await fetch("https://api.paystack.co" + path, { method, headers: { Authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}`, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { ok: r.ok, body: await r.json().catch(() => ({})) };
}
export async function sendBankTransfer(env, payout) {
  if (!env.PAYSTACK_SECRET_KEY) return { ok: false, error: "Paystack isn't connected." };
  const partner = await getPartner(env, payout.user_id);
  if (!partner || partner.payout_method !== "bank") return { ok: false, error: "This partner doesn't use a bank account." };
  let recipient = partner.paystack_recipient;
  if (!recipient) {
    const acct = await openToken(env, partner.account_enc);
    const r = await paystack(env, "/transferrecipient", "POST", { type: "nuban", name: partner.account_name, account_number: acct, bank_code: partner.bank_code, currency: "NGN" });
    if (!r.ok || !r.body.status) return { ok: false, error: (r.body && r.body.message) || "Paystack couldn't add this bank account." };
    recipient = r.body.data.recipient_code;
    await env.DB.prepare("UPDATE partners SET paystack_recipient = ? WHERE user_id = ?").bind(recipient, payout.user_id).run();
  }
  const t = await paystack(env, "/transfer", "POST", { source: "balance", amount: payout.net_ngn, recipient, reason: "BiziPartner earnings", reference: payout.id });
  if (!t.ok || !t.body.status) return { ok: false, error: (t.body && t.body.message) || "Paystack didn't accept the transfer." };
  const st = t.body.data && t.body.data.status;
  if (st === "otp") return { ok: false, error: "Paystack is asking for an OTP. Turn off 'Confirm transfers with OTP' for API transfers in your Paystack settings, or pay this one by hand." };
  return { ok: true, status: st, code: t.body.data && t.body.data.transfer_code };
}

export async function approvePayout(env, payoutId, actor, { now = Date.now() } = {}) {
  const { results } = await env.DB.prepare("SELECT * FROM payouts WHERE id = ?").bind(payoutId).all();
  const p = results[0]; if (!p) return { error: "Cash-out not found." };
  if (!["requested", "approved"].includes(p.status)) return { error: "This cash-out was already dealt with." };
  const S = await getSettings(env);
  if (p.method === "bank" && S.payout_auto_bank) {
    const r = await sendBankTransfer(env, p);
    if (!r.ok) { await env.DB.prepare("UPDATE payouts SET status = 'approved', admin_note = ?, admin_actor = ?, decided_at = ? WHERE id = ?").bind(clean(r.error, 200), actor, sqlTime(now), payoutId).run(); await audit(env, actor, "payout_transfer_failed", payoutId, r.error); return { error: r.error, status: "approved" }; }
    await env.DB.prepare("UPDATE payouts SET status = 'processing', transfer_code = ?, admin_actor = ?, decided_at = ? WHERE id = ?").bind(r.code || null, actor, sqlTime(now), payoutId).run();
    await audit(env, actor, "payout_sent", payoutId, "bank transfer started");
    return { ok: true, status: "processing" };
  }
  await env.DB.prepare("UPDATE payouts SET status = 'approved', admin_actor = ?, decided_at = ? WHERE id = ?").bind(actor, sqlTime(now), payoutId).run();
  await audit(env, actor, "payout_approved", payoutId, "pay it by hand, then mark it paid");
  return { ok: true, status: "approved" };
}
export async function markPayoutPaid(env, payoutId, actor, reference, note, { now = Date.now() } = {}) {
  const r = await env.DB.prepare("UPDATE payouts SET status = 'paid', paid_at = ?, reference = COALESCE(?, reference), admin_note = COALESCE(?, admin_note), admin_actor = ? WHERE id = ? AND status IN ('requested','approved','processing')").bind(sqlTime(now), clean(reference, 80) || null, clean(note, 200) || null, actor, payoutId).run();
  if (!(r.meta && r.meta.changes === 1)) return { error: "This cash-out was already dealt with." };
  await settlePayoutEntry(env, payoutId, "paid");
  await audit(env, actor, "payout_paid", payoutId, clean(reference, 80));
  return { ok: true };
}
export async function rejectPayout(env, payoutId, actor, note, status = "rejected") {
  const r = await env.DB.prepare("UPDATE payouts SET status = ?, decided_at = datetime('now'), admin_note = ?, admin_actor = ? WHERE id = ? AND status IN ('requested','approved','processing')").bind(status, clean(note, 200) || null, actor, payoutId).run();
  if (!(r.meta && r.meta.changes === 1)) return { error: "This cash-out was already dealt with." };
  await settlePayoutEntry(env, payoutId, "void");     // the money goes back to their earnings
  await audit(env, actor, "payout_" + status, payoutId, clean(note, 200));
  return { ok: true };
}
/** Your veto: pay a partner a chosen amount straight away, ignoring the window, the minimum and the free-plan rule. */
export async function payoutDirect(env, userId, amountNgn, { reference, note, actor = "admin", now = Date.now() } = {}) {
  const partner = await getPartner(env, userId); if (!partner) return { error: "That person isn't a BiziPartner." };
  const amount = Math.floor(Number(amountNgn) * 100); if (!(amount > 0)) return { error: "Type the amount in Naira." };
  const id = crypto.randomUUID();
  const ok = await holdForPayout(env, { payoutId: id, userId, amountNgn: amount, row: { fee: 0, net: amount, method: partner.payout_method || "manual", status: "approved", country: partner.country_code, bankName: partner.bank_name, accountName: partner.account_name, last4: partner.account_last4, detailsEnc: partner.account_enc, direct: 1, actor, reference: clean(reference, 80) || null, note: clean(note, 200) || null } });
  if (!ok) return { error: "They don't have that much available." };
  await audit(env, actor, "payout_direct", id, `${amount} kobo to ${userId}`);
  return { ok: true, payoutId: id };
}

export async function handleTransferWebhook(request, env) {
  if (!env.PAYSTACK_SECRET_KEY) return new Response("Not configured", { status: 503 });
  const raw = await request.text(), sig = request.headers.get("x-paystack-signature");
  const enc = new TextEncoder(), key = await crypto.subtle.importKey("raw", enc.encode(env.PAYSTACK_SECRET_KEY), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  const expect = Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(raw)))).map((b) => b.toString(16).padStart(2, "0")).join("");
  if (!sig || sig !== expect) return new Response("Invalid signature", { status: 401 });
  let ev; try { ev = JSON.parse(raw); } catch (e) { return new Response("Bad payload", { status: 400 }); }
  const ref = ev.data && ev.data.reference;
  if (ref && ev.event === "transfer.success") await markPayoutPaid(env, ref, "paystack", ev.data.transfer_code || "paystack", null);
  else if (ref && (ev.event === "transfer.failed" || ev.event === "transfer.reversed")) await rejectPayout(env, ref, "paystack", "The bank transfer " + ev.event.split(".")[1], "failed");
  return new Response("ok", { status: 200 });
}

// ---------------------------------------------------------------------
// Clean-up of old history (you control it from the admin page)
// Only rows that no longer change anyone's balance are ever removed.
// ---------------------------------------------------------------------
export async function cleanupHistory(env, { dry = true, now = Date.now() } = {}) {
  const S = await getSettings(env), out = { entries: 0, payouts: 0, payments: 0, audit: 0, archived: false, dry };
  const cut = (months) => sqlTime(now - months * 30 * DAY);
  const jobs = [];
  if (S.history_months > 0) {
    const c = cut(S.history_months);
    jobs.push(["entries", "SELECT * FROM wallet_entries WHERE status IN ('void','expired','reversed') AND created_at < ? LIMIT 300", "wallet_entries", c]);
    jobs.push(["payouts", "SELECT * FROM payouts WHERE status IN ('paid','rejected','failed','cancelled') AND requested_at < ? LIMIT 300", "payouts", c]);
    jobs.push(["payments", "SELECT id FROM subscription_payments WHERE status = 'failed' AND created_at < ? LIMIT 300", "subscription_payments", c]);
  }
  if (S.audit_months > 0) jobs.push(["audit", "SELECT id FROM audit_log WHERE at < ? LIMIT 500", "audit_log", cut(S.audit_months)]);
  for (const [key, sql, table, c] of jobs) {
    let rows = []; try { rows = (await env.DB.prepare(sql).bind(c).all()).results; } catch (e) { continue; }
    out[key] = rows.length;
    if (dry || !rows.length) continue;
    if (S.history_archive_r2 && env.ASSETS && key !== "audit" && key !== "payments") {
      try { await env.ASSETS.put(`archive/history/${table}/${new Date(now).toISOString().slice(0, 10)}-${crypto.randomUUID().slice(0, 8)}.json`, JSON.stringify(rows), { httpMetadata: { contentType: "application/json" } }); out.archived = true; }
      catch (e) { console.error("History archive failed: nothing deleted:", e); out[key] = 0; continue; }
    }
    const ids = rows.map((r) => r.id);
    for (let i = 0; i < ids.length; i += 80) { const part = ids.slice(i, i + 80); await env.DB.prepare(`DELETE FROM ${table} WHERE id IN (${part.map(() => "?").join(",")})`).bind(...part).run(); }
  }
  return out;
}

export async function runPartnerNightly(env) {
  const out = {};
  try { out.release = await releaseDue(env); } catch (e) { console.error("Earnings release failed:", e); }
  try { out.cleanup = await cleanupHistory(env, { dry: false }); } catch (e) { console.error("History clean-up failed:", e); }
  return out;
}

// ---------------------------------------------------------------------
// What the Studio "Earn" page talks to
// ---------------------------------------------------------------------
let bankCache = { at: 0, v: null };
async function nigerianBanks(env) {
  if (bankCache.v && Date.now() - bankCache.at < 12 * 3600e3) return bankCache.v;
  const r = await paystack(env, "/bank?country=nigeria&perPage=100&use_cursor=false", "GET");
  const list = r.ok && Array.isArray(r.body.data) ? r.body.data.filter((b) => b.active !== false).map((b) => ({ name: b.name, code: b.code })).sort((a, b) => a.name.localeCompare(b.name)) : [];
  if (list.length) bankCache = { at: Date.now(), v: list };
  return list;
}

async function overviewFor(env, userId, now) {
  const S = await getSettings(env), partner = await getPartner(env, userId);
  const { results: u } = await env.DB.prepare("SELECT country_code FROM users WHERE id = ?").bind(userId).all().catch(() => ({ results: [] }));
  const out = { enabled: !!S.partner_enabled, termsVersion: S.partner_terms_version, userCountry: (u[0] && u[0].country_code) || null, userCountryName: (u[0] && COUNTRY_NAMES[u[0].country_code]) || null, partner: null };
  const cat = await getCatalog(env), rates = parseRates(S.partner_rates);
  out.rates = Object.fromEntries(Object.entries(rates).map(([k, v]) => [k, v / 100]));
  out.rules = { holdDays: S.partner_hold_days, lockedDays: S.partner_locked_days, feeMode: S.payout_fee_mode, feePercent: S.payout_fee_percent, feeFlatNgn: S.payout_fee_flat_ngn, minNgn: S.payout_min_ngn, minUsd: S.payout_min_usd };
  try {
    const { results } = await env.DB.prepare("SELECT plan_id, amount FROM plan_prices WHERE billing = 'monthly' AND country_code = 'NG' AND is_active = 1").all();
    out.prices = results.filter((r) => cat.byId[r.plan_id]).map((r) => ({ planId: r.plan_id, label: cat.byId[r.plan_id].label, monthlyNgn: Math.round(r.amount / 100) }));
  } catch (e) { out.prices = []; }
  if (!partner) return out;
  const bal = await balances(env, userId), chk = await cashOutCheck(env, S, partner, bal, now), brands = await partnerBrands(env, S, partner, now);
  const top = brands.slice().sort((x, y) => y.bp - x.bp)[0], bps = top ? top.bp : (rates.free || 0), plan = top ? top.paidPlan : "free";
  const changed = parseSql(partner.payout_changed_at);
  out.partner = { status: partner.status, activatedAt: partner.activated_at, country: partner.country_code, countryName: COUNTRY_NAMES[partner.country_code] || null, plan, ratePct: bps / 100, brands, basis: S.partner_plan_basis, needsTerms: partner.terms_version !== S.partner_terms_version,
    payout: { method: partner.payout_method, bankName: partner.bank_name, accountName: partner.account_name, last4: partner.account_last4, changedAt: partner.payout_changed_at, cooldownUntil: S.payout_details_cooldown_hours > 0 && Number.isFinite(changed) ? new Date(changed + S.payout_details_cooldown_hours * 3600e3).toISOString() : null } };
  out.wallet = bal;
  if ((partner.country_code || "NG") !== "NG") { try { const rate = await ngnPerUnit(env, "USD"); if (rate) out.fx = { currency: "USD", ngnPerUnit: rate }; } catch (e) { /* estimate only */ } }
  out.cashOut = { ok: chk.ok, reason: chk.ok ? null : chk.reason, needDetails: !!chk.needDetails, minKobo: chk.minKobo, window: chk.window, payoutsEnabled: !!S.payouts_enabled };
  const { results: pays } = await env.DB.prepare("SELECT id, amount_ngn, fee_ngn, net_ngn, status, method, display_currency, display_amount, requested_at, paid_at, reference FROM payouts WHERE user_id = ? ORDER BY requested_at DESC LIMIT 10").bind(userId).all();
  out.payouts = pays;
  return out;
}

export async function routePartnerApi(request, env, ctx, url) {
  const path = url.pathname, method = request.method;
  if (!path.startsWith("/api/partner/") && path !== "/api/wallet/summary") return null;
  const now = Date.now();
  try {
    if (method !== "GET" && !sameOrigin(request)) return fail("Not allowed", 403);
    const userId = await sessionUser(request, env);
    if (!userId) return fail("Not authenticated", 401);
    const S = await getSettings(env);

    if (method === "GET" && path === "/api/wallet/summary") {
      const b = await balances(env, userId);
      return json({ ok: true, spendable: Math.max(0, b.spendable), plans: !!S.wallet_spend_plans, boosts: !!S.wallet_spend_boosts, purchases: !!S.wallet_spend_purchases });
    }
    if (method === "GET" && path === "/api/partner/me") return json({ ok: true, ...(await overviewFor(env, userId, now)) });

    if (method === "POST" && path === "/api/partner/activate") {
      const b = await readJson(request);
      if (!S.partner_enabled) return fail("BiziPartner isn't open for new partners right now.");
      if (!b.accept) return fail("Please accept the BiziPartner terms.");
      if (await getPartner(env, userId)) return json({ success: true, already: true });
      const { results: u } = await env.DB.prepare("SELECT country_code FROM users WHERE id = ?").bind(userId).all();
      let country = u[0] && u[0].country_code;
      if (!country) {
        const c = String(b.country_code || "").toUpperCase();
        if (!COUNTRY_NAMES[c]) return fail("Please choose your country.");
        await env.DB.prepare("UPDATE users SET country_code = ? WHERE id = ? AND (country_code IS NULL OR country_code = '')").bind(c, userId).run();
        country = c;
      }
      await env.DB.prepare("INSERT OR IGNORE INTO partners (user_id, status, country_code, terms_version, terms_at) VALUES (?, 'active', ?, ?, datetime('now'))").bind(userId, country, S.partner_terms_version).run();
      await audit(env, "partner:" + userId, "partner_activated", userId, country);
      return json({ success: true });
    }

    const partner = await getPartner(env, userId);
    if (path === "/api/partner/banks" && method === "GET") return json({ ok: true, banks: await nigerianBanks(env) });
    if (!partner) return fail("Join BiziPartner first.", 403);

    if (method === "GET" && path === "/api/partner/referrals") {
      const off = Math.max(0, Number(url.searchParams.get("offset")) || 0), q = clean(url.searchParams.get("q") || "", 40), f = url.searchParams.get("f") || "all", brand = clean(url.searchParams.get("brand") || "", 60);
      let where = "p.referred_by_profile_id IN (SELECT id FROM profiles WHERE owner_id = ?) AND p.id NOT IN (SELECT profile_id FROM referral_flags WHERE status = 'fake')"; const binds = [userId];
      if (f === "paid") where += " AND p.tier_id IS NOT NULL"; else if (f === "free") where += " AND p.tier_id IS NULL";
      if (q) { where += " AND (p.business_name LIKE ? OR p.slug LIKE ?)"; binds.push(`%${q}%`, `%${q}%`); }
      if (brand) { where += " AND p.referred_by_profile_id IN (SELECT id FROM profiles WHERE owner_id = ? AND slug = ?)"; binds.push(userId, brand); }
      const { results } = await env.DB.prepare(
        `SELECT p.id, p.slug, p.business_name, p.logo_url, p.created_at, p.tier_id, (SELECT slug FROM profiles r WHERE r.id = p.referred_by_profile_id) AS via,
                (SELECT COALESCE(SUM(amount_ngn), 0) FROM wallet_entries w WHERE w.user_id = ? AND w.kind = 'commission' AND w.profile_id = p.id AND w.status IN ('pending','locked','available','review')) AS earned
         FROM profiles p WHERE ${where} ORDER BY p.created_at DESC LIMIT 20 OFFSET ?`).bind(userId, ...binds, off).all();
      return json({ ok: true, referrals: results.map((r) => ({ id: r.id, slug: r.slug, name: r.business_name, logo: r.logo_url, joined: r.created_at, onPlan: !!r.tier_id, earned: r.earned, via: r.via })), next: results.length === 20 ? off + 20 : null });
    }
    if (method === "GET" && path === "/api/partner/history") {
      const off = Math.max(0, Number(url.searchParams.get("offset")) || 0), f = url.searchParams.get("f") || "all";
      const kindSql = f === "earnings" ? " AND kind = 'commission'" : f === "money" ? " AND kind IN ('payout','spend','adjustment')" : "";
      const { results } = await env.DB.prepare(`SELECT kind, amount_ngn, status, memo, available_at, created_at FROM wallet_entries WHERE user_id = ? AND status NOT IN ('void')${kindSql} ORDER BY created_at DESC, id DESC LIMIT 25 OFFSET ?`).bind(userId, off).all();
      return json({ ok: true, entries: results, next: results.length === 25 ? off + 25 : null });
    }

    if (method === "POST" && path === "/api/partner/resolve") {
      const b = await readJson(request);
      if (!env.PAYSTACK_SECRET_KEY || !/^\d{10}$/.test(String(b.account_number || "")) || !/^[0-9A-Za-z]{2,10}$/.test(String(b.bank_code || ""))) return fail("Check the bank and the 10-digit account number.");
      const r = await paystack(env, `/bank/resolve?account_number=${encodeURIComponent(b.account_number)}&bank_code=${encodeURIComponent(b.bank_code)}`, "GET");
      if (!r.ok || !r.body.status) return fail("We couldn't find that account. Please check the details.");
      return json({ ok: true, accountName: r.body.data.account_name });
    }
    if (method === "POST" && path === "/api/partner/payout-details") {
      const b = await readJson(request), country = partner.country_code || "NG";
      let upd;
      if (country === "NG" && !b.manual) {
        const bank = clean(b.bank_name, 60), code = clean(b.bank_code, 10), num = String(b.account_number || "");
        if (!bank || !/^[0-9A-Za-z]{2,10}$/.test(code) || !/^\d{10}$/.test(num)) return fail("Choose your bank and type your 10-digit account number.");
        let name = clean(b.account_name, 80);
        if (env.PAYSTACK_SECRET_KEY) { const r = await paystack(env, `/bank/resolve?account_number=${num}&bank_code=${encodeURIComponent(code)}`, "GET"); if (!r.ok || !r.body.status) return fail("We couldn't confirm that account. Please check the details."); name = r.body.data.account_name; }
        if (!name) return fail("We couldn't confirm the account name.");
        upd = { method: "bank", bank_code: code, bank_name: bank, account_name: name, last4: num.slice(-4), enc: await sealToken(env, num) };
      } else {
        const text = clean(b.details, 300);
        if (text.length < 8) return fail("Tell us how to pay you (for example: bank name, account number and name, or your mobile-money number).");
        upd = { method: "manual", bank_code: null, bank_name: clean(b.label, 60) || "Manual payment", account_name: clean(b.account_name, 80) || null, last4: text.replace(/\D/g, "").slice(-4) || null, enc: await sealToken(env, text) };
      }
      await env.DB.prepare("UPDATE partners SET payout_method = ?, bank_code = ?, bank_name = ?, account_name = ?, account_last4 = ?, account_enc = ?, paystack_recipient = NULL, payout_changed_at = datetime('now') WHERE user_id = ?")
        .bind(upd.method, upd.bank_code, upd.bank_name, upd.account_name, upd.last4, upd.enc, userId).run();
      await audit(env, "partner:" + userId, "payout_details_changed", userId, upd.bank_name + " ..." + upd.last4);
      return json({ success: true, accountName: upd.account_name });
    }
    if (method === "POST" && path === "/api/partner/accept-terms") {
      const b = await readJson(request); if (!b.accept) return fail("Please tick that you agree.");
      await env.DB.prepare("UPDATE partners SET terms_version = ?, terms_at = datetime('now') WHERE user_id = ?").bind(S.partner_terms_version, userId).run();
      await audit(env, "partner:" + userId, "terms_accepted", userId, S.partner_terms_version);
      return json({ success: true });
    }
    if (method === "POST" && path === "/api/partner/cashout") { const r = await requestCashout(env, userId, now); return r.error ? fail(r.error) : json({ success: true, ...r }); }
    if (method === "POST" && path === "/api/partner/cashout-cancel") { const b = await readJson(request), r = await cancelCashout(env, userId, String(b.id || "")); return r.error ? fail(r.error) : json({ success: true }); }
  } catch (err) {
    console.error("Partner API failed:", err);
    return fail("Something went wrong on our side. Please try again.", 500);
  }
  return null;
}

