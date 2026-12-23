// =====================================================================
// BIZIPLEX — src/lib/admin-api.js
// The small, safe back-office for plans: everything below needs your admin secret (header x-admin-secret).
//   GET  /api/admin/plans-config   settings, plans, limits, prices and a few live numbers, in ONE request
//   PUT  /api/admin/setting        change one setting            { key, value }
//   PUT  /api/admin/limit          change one plan limit         { plan_id, limit_key, value }   (-1 = unlimited)
//   PUT  /api/admin/price          add / change a price          { plan_id, billing, country_code, currency, amount, ngn_amount?, is_active? }
//   DELETE /api/admin/price        remove a price                { plan_id, billing, country_code }
//   POST /api/admin/grant          give a plan                   { slug, plan_id, days? }  (no days = for good; empty plan_id = take it away)
//   POST /api/admin/recheck        re-apply a brand's plan now   { slug }
// The page that uses these is /admin (assets/admin-ui.txt).
// =====================================================================
import { isAdminRequest } from "./security.js";
import { SETTING_DEFS, getSettings, clearSettingsCache, getCatalog, tierOfPlan, applyPlanChange, sqlTime, parseSql, DAY } from "./plan-engine.js";
import { BILLING, audit, clearCountryCache, confirmPayment } from "./subscriptions.js";
import { COUNTRY_NAMES } from "./boost.js";

const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const fail = (m, s = 400) => json({ error: m }, s);
async function body(request) { try { const t = await request.text(); return t.length > 20000 ? {} : JSON.parse(t || "{}"); } catch (e) { return {}; } }
const num = (v, lo, hi) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
const PATHS = ["/api/admin/plans-config", "/api/admin/setting", "/api/admin/limit", "/api/admin/price", "/api/admin/grant", "/api/admin/recheck", "/api/admin/country", "/api/admin/fx", "/api/admin/bank", "/api/admin/payments", "/api/admin/payment", "/api/admin/plan-brands", "/api/admin/plan-action", "/api/admin/user-country", "/api/admin/audit"];

function validSetting(key, raw) {
  const d = SETTING_DEFS[key]; if (!d) return null;
  const v = String(raw == null ? "" : raw).trim();
  if (d.type === "bool") return v === "1" || v === "0" ? v : null;
  if (d.type === "int") { const n = num(v, d.min, d.max); return n == null ? null : String(n); }
  if (d.type === "list") { const items = v.split(",").map((x) => x.trim()).filter(Boolean); return items.every((x) => /^[a-z0-9_]{1,24}$/.test(x)) ? items.join(",") : null; }
  if (d.type === "date") return v === "" ? "" : (Number.isFinite(Date.parse(v)) ? v : null);
  if (d.type === "plan") return /^[a-z0-9_]{2,24}$/.test(v) ? v : null;
  if (d.type === "choice") return d.options.includes(v) ? v : null;
  if (d.type === "text") return v.replace(/[\u0000-\u001F]/g, " ").slice(0, d.max || 300);
  return null;
}

export async function routeAdminApi(request, env, ctx, url) {
  if (!PATHS.includes(url.pathname)) return null;
  if (!isAdminRequest(request, env)) return fail("Not authorized.", 401);
  const m = request.method, p = url.pathname;
  try {
    if (m === "GET" && p === "/api/admin/plans-config") {
      const S = await getSettings(env, { fresh: true });
      const raw = {}, keys = Object.keys(SETTING_DEFS);
      // Chunk IN (...) queries to stay safely under Cloudflare D1's bound-variable limit.
      const CHUNK = 80;
      for (let i = 0; i < keys.length; i += CHUNK) {
        const batch = keys.slice(i, i + CHUNK);
        const { results: sr } = await env.DB.prepare(
          `SELECT key, value FROM app_settings WHERE key IN (${batch.map(() => "?").join(",")})`
        ).bind(...batch).all();
        for (const r of sr) raw[r.key] = r.value;
      }
      const settings = keys.map((k) => ({ key: k, ...SETTING_DEFS[k], value: raw[k] != null && raw[k] !== "" ? raw[k] : SETTING_DEFS[k].def, parsed: S[k] }));
      const { results: plans } = await env.DB.prepare("SELECT plan_id, label, rank, legacy_tier_id, is_active FROM plans ORDER BY rank ASC").all();
      const { results: limits } = await env.DB.prepare("SELECT plan_id, limit_key, value FROM plan_limits ORDER BY plan_id, limit_key").all();
      let prices = [], stats = {};
      try { prices = (await env.DB.prepare("SELECT plan_id, billing, country_code, currency, amount, ngn_amount, is_active FROM plan_prices ORDER BY plan_id, billing, country_code").all()).results; } catch (e) { /* migration not run */ }
      try {
        const q = async (sql) => Number((await env.DB.prepare(sql).all()).results[0].n) || 0;
        stats = {
          activeSubscriptions: await q("SELECT COUNT(*) n FROM subscriptions WHERE status IN ('active','past_due')"),
          pastDue: await q("SELECT COUNT(*) n FROM subscriptions WHERE status = 'past_due'"),
          activeTrials: await q(`SELECT COUNT(*) n FROM profile_plan WHERE trial_tier_id IS NOT NULL AND trial_ends_at > '${sqlTime(Date.now())}'`),
          trialsEver: await q("SELECT COUNT(*) n FROM profile_plan WHERE trial_count > 0"),
          hiddenItems: await q("SELECT COUNT(*) n FROM products WHERE plan_hidden = 1")
        };
      } catch (e) { stats = null; }
      const safe = async (sql) => { try { return (await env.DB.prepare(sql).all()).results; } catch (e) { return []; } };
      const countries = await safe("SELECT country_code, name, currency, is_active FROM pricing_countries ORDER BY name");
      const banks = await safe("SELECT id, country_code, currency, bank_name, account_number, account_name, note, is_active FROM manual_bank_accounts ORDER BY id");
      const fx = await safe("SELECT currency, ngn_per_unit FROM fx_fallback_rates ORDER BY currency");
      const tierCounts = await safe("SELECT COALESCE(tier_id, 'free') AS tier, COUNT(*) AS n FROM profiles GROUP BY tier_id");
      const extra = await safe(`SELECT (SELECT COUNT(*) FROM profile_plan WHERE paused_at IS NOT NULL) AS paused, (SELECT COUNT(*) FROM profile_plan WHERE trial_tier_id IS NOT NULL AND trial_ends_at > '${sqlTime(Date.now())}') AS trial, (SELECT COUNT(*) FROM subscription_payments WHERE status = 'pending' AND method IN ('manual','transfer')) AS pendingPayments`);
      const planCounts = {}; for (const r of tierCounts) { const pl = plans.find((p) => p.legacy_tier_id === r.tier); planCounts[r.tier === "free" ? "free" : (pl ? pl.plan_id : r.tier)] = r.n; }
      return json({ ok: true, settings, plans, limits, prices, billing: Object.keys(BILLING), stats, countries, banks, fx, planCounts, paused: (extra[0] || {}).paused || 0, trialing: (extra[0] || {}).trial || 0, pendingPayments: (extra[0] || {}).pendingPayments || 0, countryList: Object.keys(COUNTRY_NAMES).map((c) => ({ code: c, name: COUNTRY_NAMES[c] })).sort((a, b) => a.name.localeCompare(b.name)) });
    }

    if (m === "PUT" && p === "/api/admin/setting") {
      const b = await body(request), v = validSetting(b.key, b.value);
      if (v == null) return fail("That value isn't allowed for this setting.");
      await env.DB.batch([
        env.DB.prepare("UPDATE app_settings SET value = ? WHERE key = ?").bind(v, b.key),
        env.DB.prepare("INSERT INTO app_settings (key, value) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM app_settings WHERE key = ?)").bind(b.key, v, b.key)
      ]);
      clearSettingsCache();
      return json({ success: true, key: b.key, value: v });
    }

    if (m === "PUT" && p === "/api/admin/limit") {
      const b = await body(request), val = num(b.value, -1, 1000000000);
      if (!/^[a-z0-9_]{2,40}$/.test(b.limit_key || "") || !/^[a-z0-9_]{2,24}$/.test(b.plan_id || "") || val == null) return fail("Check the plan, the limit name and the number (-1 means unlimited).");
      const cat = await getCatalog(env); if (!cat.byId[b.plan_id]) return fail("That plan doesn't exist.", 404);
      await env.DB.prepare("INSERT INTO plan_limits (plan_id, limit_key, value) VALUES (?, ?, ?) ON CONFLICT(plan_id, limit_key) DO UPDATE SET value = excluded.value").bind(b.plan_id, b.limit_key, val).run();
      return json({ success: true, note: "Takes effect within about a minute." });
    }

    if (m === "DELETE" && p === "/api/admin/limit") {
      const b = await body(request);
      if (!/^[a-z0-9_]{2,40}$/.test(b.limit_key || "")) return fail("Check the limit name.");
      if (b.plan_id && b.plan_id !== "*") await env.DB.prepare("DELETE FROM plan_limits WHERE plan_id = ? AND limit_key = ?").bind(b.plan_id, b.limit_key).run();
      else await env.DB.prepare("DELETE FROM plan_limits WHERE limit_key = ?").bind(b.limit_key).run();
      await audit(env, "admin", "delete_limit", b.limit_key, b.plan_id || "*");
      return json({ success: true, note: "Removed. Takes effect within about a minute." });
    }

    if (m === "PUT" && p === "/api/admin/country") {
      const b = await body(request), code = String(b.country_code || "").toUpperCase(), cur = String(b.currency || "").toUpperCase();
      if (!COUNTRY_NAMES[code] || !/^[A-Z]{3}$/.test(cur)) return fail("Choose a country and a 3-letter currency (for example GHS).");
      await env.DB.prepare("INSERT INTO pricing_countries (country_code, name, currency, is_active) VALUES (?, ?, ?, ?) ON CONFLICT(country_code) DO UPDATE SET currency = excluded.currency, is_active = excluded.is_active")
        .bind(code, COUNTRY_NAMES[code], cur, b.is_active === 0 || b.is_active === false || b.is_active === "0" ? 0 : 1).run();
      clearCountryCache(); await audit(env, "admin", "country", code, cur);
      return json({ success: true, note: "Now add prices for this country on the Prices tab. If its money isn't Naira, also check the Exchange rates." });
    }
    if (m === "DELETE" && p === "/api/admin/country") {
      const b = await body(request);
      await env.DB.prepare("DELETE FROM pricing_countries WHERE country_code = ?").bind(String(b.country_code || "").toUpperCase()).run();
      clearCountryCache(); await audit(env, "admin", "country_delete", b.country_code);
      return json({ success: true });
    }
    if (m === "PUT" && p === "/api/admin/fx") {
      const b = await body(request), cur = String(b.currency || "").toUpperCase(), rate = Number(b.ngn_per_unit);
      if (!/^[A-Z]{3}$/.test(cur) || !(rate > 0 && rate < 1e7)) return fail("Type the currency (for example GHS) and how many Naira one unit is worth.");
      await env.DB.prepare("INSERT INTO fx_fallback_rates (currency, ngn_per_unit, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(currency) DO UPDATE SET ngn_per_unit = excluded.ngn_per_unit, updated_at = datetime('now')").bind(cur, rate).run();
      await audit(env, "admin", "fx", cur, rate);
      return json({ success: true, note: "Used only if the live exchange rate can't be reached." });
    }
    if ((m === "PUT" || m === "DELETE") && p === "/api/admin/bank") {
      const b = await body(request);
      if (m === "DELETE") { await env.DB.prepare("DELETE FROM manual_bank_accounts WHERE id = ?").bind(Number(b.id) || 0).run(); await audit(env, "admin", "bank_delete", b.id); return json({ success: true }); }
      const cc = String(b.country_code || "*").toUpperCase(), cur = String(b.currency || "NGN").toUpperCase(), clean = (x, n) => String(x == null ? "" : x).replace(/[\u0000-\u001F<>]/g, " ").trim().slice(0, n);
      const bank = clean(b.bank_name, 60), num = clean(b.account_number, 34), name = clean(b.account_name, 80);
      if (!(cc === "*" || /^[A-Z]{2}$/.test(cc)) || !/^[A-Z]{3}$/.test(cur) || !bank || !/^[A-Za-z0-9 -]{4,34}$/.test(num) || !name) return fail("Check the country, currency, bank name, account number and account name.");
      if (Number(b.id)) await env.DB.prepare("UPDATE manual_bank_accounts SET country_code = ?, currency = ?, bank_name = ?, account_number = ?, account_name = ?, note = ?, is_active = ? WHERE id = ?").bind(cc, cur, bank, num, name, clean(b.note, 160) || null, b.is_active === 0 || b.is_active === "0" ? 0 : 1, Number(b.id)).run();
      else await env.DB.prepare("INSERT INTO manual_bank_accounts (country_code, currency, bank_name, account_number, account_name, note, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)").bind(cc, cur, bank, num, name, clean(b.note, 160) || null).run();
      await audit(env, "admin", "bank_save", cc, bank + " " + num.slice(-4));
      return json({ success: true });
    }

    if (m === "GET" && p === "/api/admin/payments") {
      const st = url.searchParams.get("status") || "pending", lim = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 50));
      const where = st === "pending" ? "sp.status = 'pending' AND sp.method IN ('manual','transfer')" : ["confirmed", "failed"].includes(st) ? "sp.status = '" + st + "'" : "1 = 1";
      const { results } = await env.DB.prepare(
        `SELECT sp.id, sp.created_at, sp.confirmed_at, sp.method, sp.kind, sp.status, sp.currency, sp.amount, sp.ngn_charge_amount, sp.credit_ngn, sp.fee_ngn, p.slug, p.business_name, s.plan_id, s.billing, s.current_period_end
         FROM subscription_payments sp JOIN profiles p ON p.id = sp.profile_id JOIN subscriptions s ON s.id = sp.subscription_id WHERE ${where} ORDER BY sp.created_at DESC LIMIT ?`).bind(lim).all();
      return json({ ok: true, payments: results.map((r) => ({ ...r, ref: r.id.slice(0, 8).toUpperCase() })) });
    }
    if (m === "POST" && p === "/api/admin/payment") {
      const b = await body(request);
      const { results } = await env.DB.prepare("SELECT id, method, status FROM subscription_payments WHERE id = ?").bind(String(b.id || "")).all();
      if (!results.length) return fail("Payment not found.", 404);
      if (b.action === "confirm") {
        if (results[0].method === "card") return fail("Card payments confirm themselves.");
        const r = await confirmPayment(env, results[0].id, null);
        await audit(env, "admin", "confirm_payment", results[0].id, results[0].method);
        return json({ success: true, ...r });
      }
      if (b.action === "reject") {
        await env.DB.prepare("UPDATE subscription_payments SET status = 'failed' WHERE id = ? AND status = 'pending'").bind(results[0].id).run();
        await audit(env, "admin", "reject_payment", results[0].id, results[0].method);
        return json({ success: true });
      }
      return fail("Choose confirm or reject.");
    }

    if (m === "GET" && p === "/api/admin/plan-brands") {
      const cat = await getCatalog(env), plan = String(url.searchParams.get("plan_id") || "free"), q = String(url.searchParams.get("q") || "").trim().slice(0, 40), off = Math.max(0, Number(url.searchParams.get("offset")) || 0);
      let where, binds = [];
      if (plan === "paused") where = "pp.paused_at IS NOT NULL";
      else if (plan === "trial") { where = "pp.trial_tier_id IS NOT NULL AND pp.trial_ends_at > ?"; binds.push(sqlTime(Date.now())); }
      else if (plan === "free") where = "p.tier_id IS NULL";
      else { const tier = tierOfPlan(cat, plan); if (!tier) return fail("Unknown plan.", 404); where = "p.tier_id = ?"; binds.push(tier); }
      if (q) { where += " AND (p.slug LIKE ? OR p.business_name LIKE ?)"; binds.push(`%${q}%`, `%${q}%`); }
      const sub = (col) => `(SELECT ${col} FROM subscriptions s WHERE s.profile_id = p.id AND s.status IN ('active','past_due') ORDER BY s.created_at DESC LIMIT 1)`;
      const { results } = await env.DB.prepare(
        `SELECT p.id, p.slug, p.business_name, p.tier_id, pp.trial_tier_id, pp.trial_ends_at, pp.sub_ends_at, pp.paused_at, pp.grant_tier_id, pp.grant_ends_at, pp.base_tier_id,
                ${sub("status")} AS sub_status, ${sub("current_period_end")} AS period_end, ${sub("billing")} AS billing, ${sub("auto_renew")} AS auto_renew,
                (SELECT confirmed_at FROM subscription_payments sp WHERE sp.profile_id = p.id AND sp.status = 'confirmed' ORDER BY sp.confirmed_at DESC LIMIT 1) AS last_paid
         FROM profiles p LEFT JOIN profile_plan pp ON pp.profile_id = p.id WHERE ${where} ORDER BY p.created_at DESC LIMIT 50 OFFSET ?`).bind(...binds, off).all();
      return json({ ok: true, brands: results, next: results.length === 50 ? off + 50 : null });
    }
    if (m === "POST" && p === "/api/admin/plan-action") {
      const b = await body(request), slug = String(b.slug || "").toLowerCase().trim();
      const { results } = await env.DB.prepare("SELECT id, tier_id FROM profiles WHERE slug = ?").bind(slug).all();
      if (!results.length) return fail("No brand with that link.", 404);
      const id = results[0].id, now = Date.now();
      await env.DB.prepare("INSERT OR IGNORE INTO profile_plan (profile_id, base_tier_id, eff_tier_id) VALUES (?, ?, ?)").bind(id, results[0].tier_id || null, results[0].tier_id || null).run();
      await applyPlanChange(env, id);   // lock in their current plan first
      const { results: rows } = await env.DB.prepare("SELECT * FROM profile_plan WHERE profile_id = ?").bind(id).all(), row = rows[0];
      if (b.action === "pause") {
        if (row.paused_at) return fail("This plan is already paused.");
        await env.DB.batch([
          env.DB.prepare("UPDATE profile_plan SET paused_at = ? WHERE profile_id = ?").bind(sqlTime(now), id),
          env.DB.prepare("UPDATE subscriptions SET last_error = CASE WHEN auto_renew = 1 THEN 'paused_renew' ELSE last_error END, auto_renew = 0, next_charge_at = NULL WHERE profile_id = ? AND status IN ('active','past_due')").bind(id)
        ]);
      } else if (b.action === "resume") {
        if (!row.paused_at) return fail("This plan isn't paused.");
        const dur = Math.max(0, now - parseSql(row.paused_at)), shift = (col) => `CASE WHEN ${col} IS NULL THEN NULL ELSE datetime(${col}, '+' || ? || ' seconds') END`, secs = Math.floor(dur / 1000);
        await env.DB.batch([
          env.DB.prepare(`UPDATE profile_plan SET paused_at = NULL, sub_ends_at = ${shift("sub_ends_at")}, trial_ends_at = ${shift("trial_ends_at")}, grant_ends_at = ${shift("grant_ends_at")} WHERE profile_id = ?`).bind(secs, secs, secs, id),
          env.DB.prepare(`UPDATE subscriptions SET current_period_end = ${shift("current_period_end")}, next_charge_at = CASE WHEN last_error = 'paused_renew' AND authorization_code IS NOT NULL THEN datetime(current_period_end, '+' || ? || ' seconds') ELSE NULL END, auto_renew = CASE WHEN last_error = 'paused_renew' AND authorization_code IS NOT NULL THEN 1 ELSE auto_renew END, last_error = CASE WHEN last_error = 'paused_renew' THEN NULL ELSE last_error END WHERE profile_id = ? AND status IN ('active','past_due')`).bind(secs, secs, id)
        ]);
      } else if (b.action === "revoke") {
        await env.DB.batch([
          env.DB.prepare(`UPDATE profile_plan SET trial_tier_id = NULL, sub_tier_id = NULL, grant_tier_id = NULL, grant_ends_at = NULL, paused_at = NULL${b.revoke_base ? ", base_tier_id = NULL" : ""} WHERE profile_id = ?`).bind(id),
          env.DB.prepare("UPDATE subscriptions SET status = 'cancelled', auto_renew = 0, next_charge_at = NULL, cancelled_at = ? WHERE profile_id = ? AND status IN ('active','past_due','pending')").bind(sqlTime(now), id)
        ]);
      } else return fail("Choose pause, resume or revoke.");
      await audit(env, "admin", "plan_" + b.action, slug, b.revoke_base ? "including their own plan" : "");
      return json({ success: true, result: await applyPlanChange(env, id) });
    }
    if (m === "POST" && p === "/api/admin/user-country") {
      const b = await body(request), code = String(b.country_code || "").toUpperCase();
      if (!COUNTRY_NAMES[code]) return fail("Choose a real country.");
      const { results } = await env.DB.prepare("SELECT owner_id FROM profiles WHERE slug = ?").bind(String(b.slug || "").toLowerCase().trim()).all();
      if (!results.length) return fail("No brand with that link.", 404);
      await env.DB.prepare("UPDATE users SET country_code = ? WHERE id = ?").bind(code, results[0].owner_id).run();
      await audit(env, "admin", "user_country", b.slug, code);
      return json({ success: true });
    }
    if (m === "GET" && p === "/api/admin/audit") {
      const { results } = await env.DB.prepare("SELECT at, actor, action, target, detail FROM audit_log ORDER BY id DESC LIMIT 100").all().catch(() => ({ results: [] }));
      return json({ ok: true, entries: results });
    }

    if (m === "PUT" && p === "/api/admin/price") {
      const b = await body(request), amount = num(b.amount, 1, 100000000000), ngn = b.ngn_amount == null || b.ngn_amount === "" ? null : num(b.ngn_amount, 1, 100000000000);
      const cc = String(b.country_code || "").toUpperCase(), cur = String(b.currency || "").toUpperCase();
      if (!BILLING[b.billing] || !/^[A-Z]{2,3}$/.test(cc) || !/^[A-Z]{3}$/.test(cur) || amount == null || (b.ngn_amount != null && b.ngn_amount !== "" && ngn == null)) return fail("Check the billing choice, country, currency and amount.");
      const cat = await getCatalog(env); if (!cat.byId[b.plan_id] || !cat.byId[b.plan_id].legacy_tier_id) return fail("That plan can't be sold yet (it needs a tier link).", 400);
      await env.DB.prepare(
        `INSERT INTO plan_prices (plan_id, billing, country_code, currency, amount, ngn_amount, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(plan_id, billing, country_code) DO UPDATE SET currency = excluded.currency, amount = excluded.amount, ngn_amount = excluded.ngn_amount, is_active = excluded.is_active`
      ).bind(b.plan_id, b.billing, cc, cur, amount, ngn, b.is_active === 0 || b.is_active === false ? 0 : 1).run();
      return json({ success: true, note: "Customers already subscribed keep the price they signed up at." });
    }
    if (m === "DELETE" && p === "/api/admin/price") {
      const b = await body(request);
      await env.DB.prepare("DELETE FROM plan_prices WHERE plan_id = ? AND billing = ? AND country_code = ?").bind(b.plan_id, b.billing, String(b.country_code || "").toUpperCase()).run();
      return json({ success: true });
    }

    if (m === "POST" && (p === "/api/admin/grant" || p === "/api/admin/recheck")) {
      const b = await body(request), slug = String(b.slug || "").toLowerCase().trim();
      const { results } = await env.DB.prepare("SELECT id, tier_id FROM profiles WHERE slug = ?").bind(slug).all();
      if (!results.length) return fail("No brand with that link.", 404);
      const id = results[0].id;
      if (p === "/api/admin/grant") {
        const cat = await getCatalog(env), planId = String(b.plan_id || "").trim();
        if (planId && !tierOfPlan(cat, planId)) return fail("That plan can't be given (no tier link).");
        const days = b.days == null || b.days === "" ? null : num(b.days, 1, 3650);
        if (b.days != null && b.days !== "" && days == null) return fail("Days must be a number from 1 to 3650.");
        await env.DB.prepare("INSERT OR IGNORE INTO profile_plan (profile_id, base_tier_id, eff_tier_id) VALUES (?, ?, ?)").bind(id, results[0].tier_id || null, results[0].tier_id || null).run();
        await applyPlanChange(env, id);   // lock in their own plan before adding the gift on top
        await env.DB.prepare("UPDATE profile_plan SET grant_tier_id = ?, grant_ends_at = ?, updated_at = datetime('now') WHERE profile_id = ?")
          .bind(planId ? tierOfPlan(cat, planId) : null, planId && days ? sqlTime(Date.now() + days * DAY) : null, id).run();
      }
      return json({ success: true, result: await applyPlanChange(env, id) });
    }
  } catch (err) {
    console.error("Admin API failed:", err);
    return fail("Something went wrong: " + String((err && err.message) || err).slice(0, 160), 500);
  }
  return null;
}

export function adminShellHtml(url) {
  const o = url.origin;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Admin | BiziPlex</title>
<style>:root{color-scheme:light dark}*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#F2F5F3;color:#0F1419}@media(prefers-color-scheme:dark){body{background:#0D1114;color:#E8ECEF}}</style></head>
<body><div id="bz-admin"><p style="padding:24px">Loading…</p></div><script src="${o}/admin-ui.js"></script></body></html>`;
}
