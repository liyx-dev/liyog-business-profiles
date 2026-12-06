// =====================================================================
// BIZIPLEX — src/lib/partner-admin.js
// Your control room for BiziPartner money. Every call needs your admin secret (header x-admin-secret),
// and every action that moves or changes money is written to the audit log.
//   GET  /api/admin/wallet-overview      what we owe, what is waiting, what was paid, who is open for business
//   GET  /api/admin/partners             every partner with their numbers (search, filter)
//   GET  /api/admin/partner              one partner in full: earnings, referrals, payouts
//   POST /api/admin/partner-action       pause / resume / block / unblock / set rate / note / adjust / release or reject held earnings
//   POST /api/admin/referral-flag        mark a referred brand as not real (reverses what it earned) or clear it
//   GET  /api/admin/payouts              cash-out requests (with where to send the money)
//   POST /api/admin/payout-action        approve (sends the bank transfer when that is on) / mark paid / reject
//   POST /api/admin/payout-direct        your veto: pay anyone any amount, any time
//   POST /api/admin/payment-reverse      a refund: takes the commission back
//   POST /api/admin/cleanup              tidy old history (dry run first)
// =====================================================================
import { isAdminRequest } from "./security.js";
import { openToken } from "./crypto-box.js";
import { DAY, getSettings, sqlTime, parseSql } from "./plan-engine.js";
import { audit, balances } from "./wallet.js";
import { approvePayout, markPayoutPaid, rejectPayout, payoutDirect, reverseCommission, flagFakeReferral, clearReferralFlag, cleanupHistory, creditCommission } from "./partner.js";
import { DEFAULT_TERMS_TEXT, clearTermsCache } from "./terms-text.js";
import { clearSettingsCache } from "./plan-engine.js";

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const fail = (m, s = 400) => json({ error: m }, s);
async function body(request) { try { const t = await request.text(); return t.length > 20000 ? {} : JSON.parse(t || "{}"); } catch (e) { return {}; } }
const PATHS = ["/api/admin/wallet-overview", "/api/admin/partners", "/api/admin/partner", "/api/admin/partner-action", "/api/admin/referral-flag", "/api/admin/payouts", "/api/admin/payout-action", "/api/admin/payout-direct", "/api/admin/payment-reverse", "/api/admin/cleanup", "/api/admin/attach-referral", "/api/admin/terms"];

export async function routePartnerAdminApi(request, env, ctx, url) {
  if (!PATHS.includes(url.pathname)) return null;
  if (!isAdminRequest(request, env)) return fail("Not authorized.", 401);
  const m = request.method, p = url.pathname, now = Date.now();
  try {
    if (m === "GET" && p === "/api/admin/wallet-overview") {
      const S = await getSettings(env, { fresh: true });
      const { results } = await env.DB.prepare("SELECT status, kind, COUNT(*) AS n, COALESCE(SUM(amount_ngn), 0) AS s FROM wallet_entries GROUP BY status, kind").all();
      const o = { owedAvailable: 0, pending: 0, locked: 0, review: 0, reviewCount: 0, onHold: 0, paidOut: 0, spent: 0, lifetime: 0 };
      for (const r of results) {
        const s = Number(r.s) || 0;
        if (["available", "held", "done"].includes(r.status)) o.owedAvailable += s;
        if (r.kind === "commission" && r.status === "pending") o.pending += s;
        if (r.kind === "commission" && r.status === "locked") o.locked += s;
        if (r.kind === "commission" && r.status === "review") { o.review += s; o.reviewCount += r.n; }
        if (r.kind === "payout" && r.status === "held") o.onHold += -s;
        if (r.kind === "payout" && r.status === "done") o.paidOut += -s;
        if (r.kind === "spend" && r.status === "done") o.spent += -s;
        if (r.kind === "commission" && ["pending", "locked", "available", "review"].includes(r.status)) o.lifetime += s;
      }
      const ps = (await env.DB.prepare("SELECT status, COUNT(*) AS n FROM partners GROUP BY status").all()).results;
      const po = (await env.DB.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(net_ngn), 0) AS s FROM payouts WHERE status IN ('requested','approved','processing')").all()).results[0];
      return json({ ok: true, totals: o, partners: Object.fromEntries(ps.map((r) => [r.status, r.n])), openPayouts: { count: po.n, net: po.s },
        switches: { partner_enabled: S.partner_enabled, commissions_enabled: S.commissions_enabled, payouts_enabled: S.payouts_enabled, payout_auto_bank: S.payout_auto_bank, wallet_spend_plans: S.wallet_spend_plans, wallet_spend_boosts: S.wallet_spend_boosts, wallet_spend_purchases: S.wallet_spend_purchases } });
    }

    if (m === "GET" && p === "/api/admin/partners") {
      const st = url.searchParams.get("status") || "", q = String(url.searchParams.get("q") || "").trim().slice(0, 40), off = Math.max(0, Number(url.searchParams.get("offset")) || 0);
      let where = "1 = 1"; const binds = [];
      if (["active", "paused", "blocked"].includes(st)) { where += " AND pa.status = ?"; binds.push(st); }
      if (q) { where += " AND (u.email LIKE ? OR u.display_name LIKE ?)"; binds.push(`%${q}%`, `%${q}%`); }
      const sum = (cond) => `(SELECT COALESCE(SUM(amount_ngn), 0) FROM wallet_entries w WHERE w.user_id = pa.user_id AND ${cond})`;
      const { results } = await env.DB.prepare(
        `SELECT pa.user_id, pa.status, pa.activated_at, pa.country_code, pa.rate_override_bp, pa.payout_method, u.email, u.display_name,
                (SELECT COUNT(*) FROM profiles r WHERE r.referred_by_profile_id IN (SELECT id FROM profiles WHERE owner_id = pa.user_id)) AS referred,
                ${sum("w.status IN ('available','held','done')")} AS spendable, ${sum("w.kind = 'commission' AND w.status = 'pending'")} AS pending,
                ${sum("w.kind = 'commission' AND w.status = 'locked'")} AS locked, ${sum("w.kind = 'commission' AND w.status = 'review'")} AS review,
                ${sum("w.kind = 'commission' AND w.status IN ('pending','locked','available','review')")} AS lifetime
         FROM partners pa LEFT JOIN users u ON u.id = pa.user_id WHERE ${where} ORDER BY pa.activated_at DESC LIMIT 30 OFFSET ?`).bind(...binds, off).all();
      return json({ ok: true, partners: results, next: results.length === 30 ? off + 30 : null });
    }

    if (m === "GET" && p === "/api/admin/partner") {
      const uid = String(url.searchParams.get("user_id") || "");
      const { results } = await env.DB.prepare("SELECT pa.*, u.email, u.display_name FROM partners pa LEFT JOIN users u ON u.id = pa.user_id WHERE pa.user_id = ?").bind(uid).all();
      if (!results[0]) return fail("Partner not found.", 404);
      const partner = { ...results[0] }; delete partner.account_enc;
      const entries = (await env.DB.prepare("SELECT id, kind, amount_ngn, status, memo, profile_id, available_at, expires_at, created_at, meta FROM wallet_entries WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 60").bind(uid).all()).results;
      const payouts = (await env.DB.prepare("SELECT id, amount_ngn, fee_ngn, net_ngn, status, method, requested_at, paid_at, reference, direct, admin_note FROM payouts WHERE user_id = ? ORDER BY requested_at DESC LIMIT 20").bind(uid).all()).results;
      const referrals = (await env.DB.prepare(
        `SELECT p.id, p.slug, p.business_name, p.created_at, p.tier_id, (SELECT status FROM referral_flags f WHERE f.profile_id = p.id) AS flag,
                (SELECT COALESCE(SUM(amount_ngn), 0) FROM wallet_entries w WHERE w.user_id = ? AND w.kind = 'commission' AND w.profile_id = p.id AND w.status IN ('pending','locked','available','review')) AS earned
         FROM profiles p WHERE p.referred_by_profile_id IN (SELECT id FROM profiles WHERE owner_id = ?) ORDER BY p.created_at DESC LIMIT 60`).bind(uid, uid).all()).results;
      const brands = (await env.DB.prepare("SELECT slug, business_name, tier_id FROM profiles WHERE owner_id = ?").bind(uid).all()).results;
      return json({ ok: true, partner, balances: await balances(env, uid), entries, payouts, referrals, brands });
    }

    if (m === "POST" && p === "/api/admin/partner-action") {
      const b = await body(request), uid = String(b.user_id || ""), a = String(b.action || "");
      const { results } = await env.DB.prepare("SELECT status FROM partners WHERE user_id = ?").bind(uid).all();
      if (!results[0]) return fail("Partner not found.", 404);
      const reason = String(b.reason || "").slice(0, 160);
      if (a === "pause" || a === "resume") await env.DB.prepare("UPDATE partners SET status = ? WHERE user_id = ?").bind(a === "pause" ? "paused" : "active", uid).run();
      else if (a === "block") await env.DB.prepare("UPDATE partners SET status = 'blocked', blocked_reason = ? WHERE user_id = ?").bind(reason || null, uid).run();
      else if (a === "unblock") await env.DB.prepare("UPDATE partners SET status = 'active', blocked_reason = NULL WHERE user_id = ?").bind(uid).run();
      else if (a === "set_rate") {
        const pct = b.percent === "" || b.percent == null ? null : Number(b.percent);
        if (pct != null && !(pct >= 0 && pct <= 90)) return fail("A rate must be between 0 and 90 percent.");
        await env.DB.prepare("UPDATE partners SET rate_override_bp = ? WHERE user_id = ?").bind(pct == null ? null : Math.round(pct * 100), uid).run();
      } else if (a === "note") await env.DB.prepare("UPDATE partners SET admin_note = ? WHERE user_id = ?").bind(String(b.note || "").slice(0, 300) || null, uid).run();
      else if (a === "release_review") {
        const S = await getSettings(env);
        await env.DB.prepare("UPDATE wallet_entries SET status = CASE WHEN datetime(created_at, '+' || ? || ' days') <= ? THEN 'available' ELSE 'pending' END, available_at = datetime(created_at, '+' || ? || ' days') WHERE user_id = ? AND kind = 'commission' AND status = 'review'").bind(S.partner_hold_days, sqlTime(now), S.partner_hold_days, uid).run();
      } else if (a === "reject_review") await env.DB.prepare("UPDATE wallet_entries SET status = 'reversed' WHERE user_id = ? AND kind = 'commission' AND status = 'review'").bind(uid).run();
      else if (a === "adjust") {
        const amt = Math.round(Number(b.amount_ngn) * 100);
        if (!Number.isFinite(amt) || amt === 0 || !reason) return fail("Type the amount in Naira (a minus takes money off) and a reason.");
        await env.DB.prepare("INSERT INTO wallet_entries (id, user_id, kind, bucket, amount_ngn, status, ref_type, ref_id, memo) VALUES (?, ?, 'adjustment', 'earnings', ?, 'available', 'adjust', ?, ?)").bind(crypto.randomUUID(), uid, amt, crypto.randomUUID(), ("Adjustment: " + reason).slice(0, 120)).run();
      } else return fail("Unknown action.");
      await audit(env, "admin", "partner_" + a, uid, reason || b.percent || b.amount_ngn || "");
      return json({ success: true, balances: await balances(env, uid) });
    }

    if (m === "POST" && p === "/api/admin/referral-flag") {
      const b = await body(request); let pid = String(b.profile_id || "");
      if (!pid && b.slug) { const { results } = await env.DB.prepare("SELECT id FROM profiles WHERE slug = ?").bind(String(b.slug).toLowerCase()).all(); pid = results[0] && results[0].id; }
      if (!pid) return fail("Brand not found.", 404);
      if (b.action === "clear") { await clearReferralFlag(env, pid); return json({ success: true }); }
      return json({ success: true, ...(await flagFakeReferral(env, pid, b.reason)) });
    }

    if (m === "GET" && p === "/api/admin/payouts") {
      const st = url.searchParams.get("status") || "open";
      const where = st === "open" ? "po.status IN ('requested','approved','processing')" : st === "all" ? "1 = 1" : "po.status = '" + (["paid", "rejected", "failed", "cancelled"].includes(st) ? st : "requested") + "'";
      const { results } = await env.DB.prepare(`SELECT po.*, u.email, u.display_name FROM payouts po LEFT JOIN users u ON u.id = po.user_id WHERE ${where} ORDER BY po.requested_at DESC LIMIT 60`).all();
      const rows = [];
      for (const r of results) {
        let details = null; if (r.details_enc) { try { details = await openToken(env, r.details_enc); } catch (e) { details = "(couldn't unlock)"; } }
        const { details_enc, ...rest } = r; rows.push({ ...rest, details });
      }
      return json({ ok: true, payouts: rows });
    }
    if (m === "POST" && p === "/api/admin/payout-action") {
      const b = await body(request), id = String(b.id || ""); let r;
      if (b.action === "approve") r = await approvePayout(env, id, "admin", { now });
      else if (b.action === "paid") r = await markPayoutPaid(env, id, "admin", b.reference, b.note, { now });
      else if (b.action === "reject") r = await rejectPayout(env, id, "admin", b.note, "rejected");
      else return fail("Choose approve, paid or reject.");
      return r.error ? fail(r.error) : json({ success: true, ...r });
    }
    if (m === "POST" && p === "/api/admin/payout-direct") {
      const b = await body(request), r = await payoutDirect(env, String(b.user_id || ""), b.amount_ngn, { reference: b.reference, note: b.note, now });
      if (r.error) return fail(r.error);
      if (b.mode === "send") { const s = await approvePayout(env, r.payoutId, "admin", { now }); if (s.error) return json({ success: true, payoutId: r.payoutId, warning: s.error }); }
      else if (b.mode === "paid") await markPayoutPaid(env, r.payoutId, "admin", b.reference, b.note, { now });
      return json({ success: true, payoutId: r.payoutId });
    }
    if (m === "POST" && p === "/api/admin/payment-reverse") {
      const b = await body(request), id = String(b.id || "");
      const { results } = await env.DB.prepare("SELECT status FROM subscription_payments WHERE id = ?").bind(id).all();
      if (!results[0]) return fail("Payment not found.", 404);
      await env.DB.prepare("UPDATE subscription_payments SET status = 'refunded' WHERE id = ? AND status = 'confirmed'").bind(id).run();
      const r = await reverseCommission(env, id, b.reason || "refund", "admin");
      await audit(env, "admin", "payment_refunded", id, String(b.reason || "").slice(0, 160));
      return json({ success: true, ...r, note: "The plan itself is untouched. Use Brands & plans to remove it if you want." });
    }
    if (m === "POST" && p === "/api/admin/attach-referral") {
      const b = await body(request), slug = String(b.slug || "").toLowerCase().trim();
      const { results } = await env.DB.prepare("SELECT id, owner_id, referred_by_profile_id FROM profiles WHERE slug = ?").bind(slug).all();
      const referee = results[0]; if (!referee) return fail("No brand with that link.", 404);
      if (b.action === "detach") {
        await env.DB.prepare("UPDATE profiles SET referred_by_profile_id = NULL WHERE id = ?").bind(referee.id).run();
        const r = await env.DB.prepare("UPDATE wallet_entries SET status = 'reversed' WHERE kind = 'commission' AND profile_id = ? AND status IN ('pending','locked','review','available')").bind(referee.id).run();
        await audit(env, "admin", "referral_detached", slug, `${Number(r.meta && r.meta.changes) || 0} earnings reversed`);
        return json({ success: true, reversed: Number(r.meta && r.meta.changes) || 0 });
      }
      const code = String(b.code || "").toLowerCase().trim();
      if (!code) return fail("Type the referrer's code (or their brand link).");
      const found = (await env.DB.prepare("SELECT id, owner_id, slug FROM profiles WHERE referral_code = ? OR slug = ? LIMIT 1").bind(code, code).all()).results[0];
      if (!found) return fail("No brand has that code.", 404);
      if (found.id === referee.id || found.owner_id === referee.owner_id) return fail("A brand can't be referred by its own account.");
      if (referee.referred_by_profile_id && !b.replace) return fail("This brand already has a referrer. Tick 'replace' to change it.");
      await env.DB.prepare("UPDATE profiles SET referred_by_profile_id = ? WHERE id = ?").bind(found.id, referee.id).run();
      let credited = 0;
      if (b.credit_past) {
        const pays = (await env.DB.prepare("SELECT id FROM subscription_payments WHERE profile_id = ? AND status = 'confirmed' ORDER BY created_at ASC LIMIT 24").bind(referee.id).all()).results;
        for (const x of pays) { const r = await creditCommission(env, x.id, { now }); if (r && r.credited) credited++; }
      }
      await audit(env, "admin", "referral_attached", slug, `to ${found.slug}${b.replace ? " (replaced)" : ""}, ${credited} past payments credited`);
      return json({ success: true, referrer: found.slug, credited });
    }
    if ((m === "GET" || m === "PUT") && p === "/api/admin/terms") {
      if (m === "GET") {
        const { results } = await env.DB.prepare("SELECT key, value FROM app_settings WHERE key IN ('partner_terms_text','partner_terms_version')").all();
        const v = Object.fromEntries(results.map((r) => [r.key, r.value]));
        return json({ ok: true, text: v.partner_terms_text || "", defaultText: DEFAULT_TERMS_TEXT, version: v.partner_terms_version || (await getSettings(env)).partner_terms_version });
      }
      const b = await body(request), text = String(b.text == null ? "" : b.text).replace(/\r/g, "").replace(/[\u0000-\u0008\u000B-\u001F]/g, " ").slice(0, 20000);
      const up = async (k, v) => env.DB.batch([env.DB.prepare("UPDATE app_settings SET value = ? WHERE key = ?").bind(v, k), env.DB.prepare("INSERT INTO app_settings (key, value) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = ?)").bind(k, v, k)]);
      await up("partner_terms_text", text);
      let version = null;
      if (b.bump) { version = new Date(now).toISOString().slice(0, 16).replace("T", "-").replace(":", ""); await up("partner_terms_version", version); clearSettingsCache(); }
      clearTermsCache(); await audit(env, "admin", "terms_saved", "", b.bump ? "partners must accept again (" + version + ")" : "text only");
      return json({ success: true, version });
    }
    if (m === "POST" && p === "/api/admin/cleanup") {
      const b = await body(request), r = await cleanupHistory(env, { dry: b.dry !== false });
      if (!r.dry) await audit(env, "admin", "history_cleanup", "", JSON.stringify(r));
      return json({ success: true, ...r });
    }
  } catch (err) {
    console.error("Partner admin API failed:", err);
    return fail("Something went wrong: " + String((err && err.message) || err).slice(0, 160), 500);
  }
  return null;
}

