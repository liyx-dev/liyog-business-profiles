// =====================================================================
// BIZIPLEX — src/lib/steward.js   (Round 12A)
// The Steward: the part that keeps the platform running and tells you the truth about it.
//   runJob(env, name, fn)        runs one automatic job, never throws, writes ONE ledger line (started, finished, how many, errors)
//   runStewardCleanup(env)       trims old ledger lines; stamps deleted items and removes the photos of old deleted ones
//   getHealth(env)               what the admin "System health" page shows
//   routeStewardApi              GET /api/admin/health   POST /api/admin/run-job   (admin secret)
// One write per job per run keeps this cheap on the free plan. A job that never finishes leaves NO line, which the health page shows as "late".
// =====================================================================
import { isAdminRequest } from "./security.js";
import { getSettings, sqlTime, parseSql, DAY } from "./plan-engine.js";

const J = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** Every automatic job, with how often it should run. Add a line here when a new job is wired in. */
export const JOBS = {
  logs_cleanup:      { label: "Old logs and unpaid checkouts", everyHours: 24, when: "every night, 3:00 UTC", what: "Deletes old visit logs, shares, inquiries and checkouts nobody paid for, so the database stays small and cheap." },
  plan_nightly:      { label: "Plans: trials, renewals", everyHours: 24, when: "every night, 3:00 UTC", what: "Ends trials and plans that have run out, and charges saved cards that are due for renewal." },
  partner_nightly:   { label: "BiziPartner earnings", everyHours: 24, when: "every night, 3:00 UTC", what: "Moves earnings from 'safety wait' to 'ready to cash out' and tidies old money history." },
  round11_nightly:   { label: "Messages, quotes, badges", everyHours: 24, when: "every night, 3:00 UTC", what: "Refreshes brand badges, expires old board quotes, and keeps the team-hidden list tidy." },
  reviews_archive:   { label: "Reviews archive", everyHours: 24, when: "every night, 3:10 UTC", what: "Moves old reviews into a small summary so each brand keeps only its newest reviews live." },
  review_insights:   { label: "Brand review insights", everyHours: 24, when: "every night, 3:10 UTC", what: "Writes the short 'what customers say' summary for brands with new reviews (uses Cloudflare AI)." },
  product_insights:  { label: "Product insights", everyHours: 24, when: "every night, 3:10 UTC", what: "Writes the short summary for products that got new ratings (uses Cloudflare AI)." },
  catalogue_insights:{ label: "Catalogue insights", everyHours: 24, when: "every night, 3:10 UTC", what: "Writes the whole-catalogue summary for brands with new activity (uses Cloudflare AI)." },
  shop_maintenance:  { label: "Exchange rates and video checks", everyHours: 24, when: "every night, 3:10 UTC", what: "Refreshes currency rates and checks that YouTube videos on items still work." },
  follow_nightly:    { label: "Circle: recount and caps", everyHours: 24, when: "every night, 3:20 UTC", what: "Recounts every brand's Circle so the numbers never drift, and applies plan limits (who is reachable, who is waiting)." },
  steward_cleanup:   { label: "Steward clean-up", everyHours: 24, when: "every night, 3:20 UTC", what: "Trims this ledger, stamps deleted items, and frees photos of items deleted a long time ago." },
  notify_nightly:    { label: "Alerts: reminders, summaries, clean-up", everyHours: 24, when: "every night, 3:20 UTC", what: "Sends trial and plan ending reminders once, prepares 'what you missed' summaries, and removes old feed items and messages." },
  report_nightly:    { label: "Weekly and monthly reports", everyHours: 24, when: "every night, 3:30 UTC", what: "Sends each brand owner a short report of visits, taps and new people (a few brands a night, spread over the week), with one tip." },
  notify_queue:      { label: "Alerts: sending", everyHours: 1, when: "every 5 minutes (reports once an hour when idle)", what: "Sends phone, Telegram and email alerts in small safe batches, retries failures, and waits for quiet hours to end." }
};
let RUNNERS = {};
/** index.js hands over the list of jobs once, so the admin page can run any of them by hand. */
export function setJobRunners(map) { RUNNERS = map || {}; }
const now = () => sqlTime(Date.now());

/** Runs fn, times it, and writes one ledger line. Never throws, so one bad job can never stop the others. */
export async function runJob(env, name, fn, opts = {}) {
  const t0 = Date.now(), started = sqlTime(t0);
  let status = "ok", processed = 0, errors = 0, note = null, result;
  try {
    result = await fn();
    if (result && typeof result === "object") {
      processed = Number(result.processed) || 0; errors = Number(result.errors) || 0;
      if (result.note) note = String(result.note).slice(0, 300);
      if (errors > 0) status = "warn";
    }
  } catch (e) { status = "failed"; errors = 1; note = String((e && e.message) || e).slice(0, 300); console.error(`Job ${name} failed:`, e); }
  if (opts.skipIdle && status === "ok" && processed === 0 && errors === 0 && new Date().getUTCMinutes() >= 5) return result;   // a quiet 5-minute run writes nothing; the first run of each hour still reports
  try {
    await env.DB.prepare("INSERT INTO steward_ledger (kind, job, started_at, finished_at, ms, status, processed, errors, note) VALUES ('job', ?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(name, started, sqlTime(Date.now()), Date.now() - t0, status, processed, errors, note).run();
  } catch (e) { console.error("Ledger write failed (the job itself already ran):", e); }
  return result;
}

const IDS = (n) => Array(n).fill("?").join(",");
function r2Key(url) { const m = typeof url === "string" ? url.match(/\/api\/image\/(products\/.+)$/) : null; return m ? decodeURIComponent(m[1]) : null; }

/** Trims history; stamps newly deleted items; frees the photos of items deleted long ago (the row stays so old links keep working). */
export async function runStewardCleanup(env) {
  const S = await getSettings(env), out = { processed: 0, errors: 0, note: "" };
  try { await env.DB.prepare("DELETE FROM steward_ledger WHERE finished_at < ?").bind(sqlTime(Date.now() - S.steward_ledger_days * DAY)).run(); } catch (e) { out.errors++; }
  try {
    // 1. an item that is switched off, and is not hidden by the plan or by us, is a deleted item: remember WHEN we first saw that
    await env.DB.prepare("UPDATE products SET deleted_at = ? WHERE deleted_at IS NULL AND is_active = 0 AND plan_hidden = 0 AND admin_hidden = 0 AND is_draft = 0").bind(now()).run();
    // 2. an item that came back (restored) is no longer 'deleted'
    await env.DB.prepare("UPDATE products SET deleted_at = NULL WHERE deleted_at IS NOT NULL AND (is_active = 1 OR plan_hidden = 1 OR admin_hidden = 1)").run();
  } catch (e) { out.errors++; console.error("Deleted-item stamping failed:", e); }
  if (S.deleted_scrub_days > 0) {
    try {
      const { results } = await env.DB.prepare("SELECT id, image_url FROM products WHERE deleted_at IS NOT NULL AND deleted_at < ? AND (image_url IS NOT NULL OR EXISTS (SELECT 1 FROM product_images pi WHERE pi.product_id = products.id)) LIMIT 40").bind(sqlTime(Date.now() - S.deleted_scrub_days * DAY)).all();
      for (const it of results) {
        try {
          const { results: imgs } = await env.DB.prepare("SELECT url FROM product_images WHERE product_id = ?").bind(it.id).all();
          const urls = new Set(imgs.map((i) => i.url).concat(it.image_url ? [it.image_url] : []));
          for (const u of urls) {
            const key = r2Key(u); if (!key) continue;
            const { results: still } = await env.DB.prepare("SELECT 1 FROM product_images WHERE url = ? AND product_id != ? LIMIT 1").bind(u, it.id).all();
            const { results: still2 } = await env.DB.prepare("SELECT 1 FROM products WHERE image_url = ? AND id != ? AND is_active = 1 LIMIT 1").bind(u, it.id).all();
            if (!still.length && !still2.length) { try { await env.ASSETS.delete(key); } catch (e) { /* the sweep tries again tomorrow if the row still shows a photo */ } }
          }
          await env.DB.batch([env.DB.prepare("DELETE FROM product_images WHERE product_id = ?").bind(it.id), env.DB.prepare("UPDATE products SET image_url = NULL, video_id = NULL, video_status = 'none' WHERE id = ?").bind(it.id)]);
          out.processed++;
        } catch (e) { out.errors++; console.error("Scrub failed for one deleted item:", e); }
      }
      if (results.length === 40) out.note = "more old deleted items continue tomorrow";
    } catch (e) { out.errors++; console.error("Deleted-item scrub failed:", e); }
  }
  return out;
}

/** What the admin page shows. */
export async function getHealth(env, nowMs = Date.now()) {
  const jobs = [];
  let ledgerRows = 0;
  try {
    const { results } = await env.DB.prepare(
      `SELECT l.job, l.finished_at, l.ms, l.status, l.processed, l.errors, l.note FROM steward_ledger l
       WHERE l.kind = 'job' AND l.id = (SELECT MAX(id) FROM steward_ledger x WHERE x.job = l.job AND x.kind = 'job')`).all();
    const last = {}; for (const r of results) last[r.job] = r;
    const { results: f } = await env.DB.prepare("SELECT job, COUNT(*) AS n FROM steward_ledger WHERE kind = 'job' AND status = 'failed' AND finished_at > ? GROUP BY job").bind(sqlTime(nowMs - DAY * 2)).all();
    const fails = {}; for (const r of f) fails[r.job] = Number(r.n);
    for (const name of Object.keys(JOBS)) {
      const d = JOBS[name], r = last[name], at = r ? parseSql(r.finished_at) : NaN, age = Number.isFinite(at) ? (nowMs - at) / 3600e3 : null;
      let state = "never";
      if (r) state = r.status === "failed" ? "failed" : age > d.everyHours * 1.6 ? "late" : r.status === "warn" ? "warn" : "ok";
      jobs.push({ job: name, label: d.label, everyHours: d.everyHours, state, lastRun: r ? r.finished_at : null, ageHours: age == null ? null : Math.round(age * 10) / 10, ms: r ? r.ms : null, processed: r ? r.processed : 0, errors: r ? r.errors : 0, note: r ? r.note : null, failures2d: fails[name] || 0, what: d.what || "", when: d.when || "", runnable: !!(RUNNERS[name] || name === "follow_nightly" || name === "steward_cleanup"), lastNote: r && (r.status === "failed" || r.status === "warn") ? r.note : null });
    }
    ledgerRows = Number((await env.DB.prepare("SELECT COUNT(*) AS n FROM steward_ledger").all()).results[0].n) || 0;
  } catch (e) { return { ok: true, ready: false, jobs: [], events: [], totals: {}, note: "The 12A tables are not created yet. Run 08-round12a-migration.sql." }; }
  const events = (await env.DB.prepare("SELECT finished_at, job, status, note FROM steward_ledger WHERE kind = 'event' OR status IN ('failed','warn') ORDER BY id DESC LIMIT 20").all().catch(() => ({ results: [] }))).results;
  const one = async (sql) => { try { return Number((await env.DB.prepare(sql).all()).results[0].n) || 0; } catch (e) { return 0; } };
  const totals = {
    brandsWithCircle: await one("SELECT COUNT(*) AS n FROM profile_follow_stats WHERE active_count + waiting_count > 0"),
    reachable: await one("SELECT COALESCE(SUM(active_count),0) AS n FROM profile_follow_stats"),
    waiting: await one("SELECT COALESCE(SUM(waiting_count),0) AS n FROM profile_follow_stats"),
    watches: await one("SELECT COUNT(*) AS n FROM item_watch WHERE notified_at IS NULL"),
    deletedItems: await one("SELECT COUNT(*) AS n FROM products WHERE deleted_at IS NOT NULL"),
    ledgerRows,
    alertsWaiting: await one("SELECT COUNT(*) AS n FROM notify_outbox WHERE status = 'pending'"),
    alertsFailed: await one("SELECT COUNT(*) AS n FROM notify_outbox WHERE status = 'dead'")
  };
  const bad = jobs.filter((j) => j.state === "failed" || j.state === "late").length;
  return { ok: true, ready: true, overall: bad ? "attention" : jobs.every((j) => j.state === "never") ? "new" : "good", jobs, events, totals };
}

export async function routeStewardApi(request, env, ctx, url) {
  if (url.pathname !== "/api/admin/health" && url.pathname !== "/api/admin/run-job") return null;
  if (!isAdminRequest(request, env)) return J({ error: "Not authorized." }, 401);
  try {
    if (request.method === "GET" && url.pathname === "/api/admin/health") return J(await getHealth(env));
    if (request.method === "POST" && url.pathname === "/api/admin/run-job") {
      const b = await request.json().catch(() => ({}));
      const runnable = { follow_nightly: async () => (await import("./follow.js")).runFollowNightly(env), steward_cleanup: () => runStewardCleanup(env) };
      for (const [k, fn] of Object.entries(RUNNERS)) runnable[k] = () => fn(env);
      if (!runnable[b.job]) return J({ error: "That job can't be run by hand here." }, 400);
      const r = await runJob(env, b.job, runnable[b.job]);   // each press is its own request, so it has its own full budget
      return J({ ok: true, result: r || null });
    }
  } catch (e) { console.error("Steward API failed:", e); return J({ error: "Something went wrong." }, 500); }
  return null;
}

