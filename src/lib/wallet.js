// =====================================================================
// BIZIPLEX — src/lib/wallet.js
// The earnings ledger. Rules that never bend:
//   * amounts are whole kobo and are NEVER edited: only the status of a row moves forward
//   * a debit (cash-out or spending) is written by ONE statement that checks the balance in the same instant,
//     so two taps at once can never spend the same money twice
//   * "spendable" = rows that are available, plus debits already held or done (those are negative)
// =====================================================================

export async function audit(env, actor, action, target, detail) {
  try {
    await env.DB.prepare("INSERT INTO audit_log (actor, action, target, detail) VALUES (?, ?, ?, ?)")
      .bind(String(actor || "admin").slice(0, 40), String(action).slice(0, 60), target == null ? null : String(target).slice(0, 80),
        detail == null ? null : String(typeof detail === "string" ? detail : JSON.stringify(detail)).slice(0, 500)).run();
  } catch (e) { /* the log must never stop a money action */ }
}

const SPENDABLE = "('available','held','done')";

/** All the numbers a person sees about their earnings, in one query. */
export async function balances(env, userId) {
  const { results } = await env.DB.prepare("SELECT status, kind, COALESCE(SUM(amount_ngn), 0) AS s, COUNT(*) AS n FROM wallet_entries WHERE user_id = ? GROUP BY status, kind").bind(userId).all();
  const out = { pending: 0, locked: 0, review: 0, spendable: 0, requested: 0, paidOut: 0, spent: 0, lifetime: 0, pendingCount: 0 };
  for (const r of results) {
    const s = Number(r.s) || 0;
    if (r.kind === "commission" && r.status === "pending") { out.pending += s; out.pendingCount += r.n; }
    if (r.kind === "commission" && r.status === "locked") out.locked += s;
    if (r.kind === "commission" && r.status === "review") out.review += s;
    if (r.kind === "commission" && ["pending", "locked", "available", "review"].includes(r.status)) out.lifetime += s;
    if (["available", "held", "done"].includes(r.status)) out.spendable += s;
    if (r.kind === "payout" && r.status === "held") out.requested += -s;
    if (r.kind === "payout" && r.status === "done") out.paidOut += -s;
    if (r.kind === "spend" && r.status === "done") out.spent += -s;
  }
  return out;
}

/** Writes a debit only if enough is available, all in one statement. Returns true when it was written. */
async function conditionalDebit(env, { id, userId, kind, amount, status, refType, refId, profileId, payoutId, memo }) {
  const r = await env.DB.prepare(
    `INSERT INTO wallet_entries (id, user_id, kind, bucket, amount_ngn, status, ref_type, ref_id, profile_id, payout_id, memo)
     SELECT ?, ?, ?, 'earnings', ?, ?, ?, ?, ?, ?, ?
     WHERE (SELECT COALESCE(SUM(amount_ngn), 0) FROM wallet_entries WHERE user_id = ? AND status IN ${SPENDABLE}) >= ?`
  ).bind(id, userId, kind, -Math.abs(amount), status, refType || null, refId || null, profileId || null, payoutId || null, memo || null, userId, Math.abs(amount)).run();
  return !!(r.meta && r.meta.changes === 1);
}

/** Pay for something from earnings. Switches are checked by the caller. */
export async function spendFromWallet(env, userId, amountNgn, { refType, refId, profileId, memo } = {}) {
  const amt = Math.floor(Number(amountNgn));
  if (!(amt > 0)) return { ok: false, error: "Nothing to pay." };
  try {
    const ok = await conditionalDebit(env, { id: crypto.randomUUID(), userId, kind: "spend", amount: amt, status: "done", refType, refId, profileId, memo });
    return ok ? { ok: true } : { ok: false, error: "You don't have enough earnings available for this." };
  } catch (e) {
    if (/UNIQUE/i.test(String(e && e.message))) return { ok: true, already: true };
    console.error("spendFromWallet failed:", e);
    return { ok: false, error: "We couldn't use your earnings just now. Please try again." };
  }
}

/** Give the money back if what it paid for could not be completed. */
export async function reverseSpend(env, refType, refId) {
  await env.DB.prepare("UPDATE wallet_entries SET status = 'void' WHERE kind = 'spend' AND ref_type = ? AND ref_id = ? AND status = 'done'").bind(refType, refId).run();
}

/** Puts a cash-out on hold (and writes the payout record) in ONE transaction, only if the money is there. */
export async function holdForPayout(env, { payoutId, userId, amountNgn, row }) {
  const amt = Math.floor(Number(amountNgn));
  const res = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO payouts (id, user_id, amount_ngn, fee_ngn, net_ngn, method, status, country_code, display_currency, display_amount, fx_rate, bank_name, account_name, account_last4, details_enc, direct, admin_actor, reference, admin_note)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE (SELECT COALESCE(SUM(amount_ngn), 0) FROM wallet_entries WHERE user_id = ? AND status IN ${SPENDABLE}) >= ?`
    ).bind(payoutId, userId, amt, row.fee, row.net, row.method, row.status || "requested", row.country || null, row.displayCurrency || null, row.displayAmount || null, row.fx || null,
      row.bankName || null, row.accountName || null, row.last4 || null, row.detailsEnc || null, row.direct ? 1 : 0, row.actor || null, row.reference || null, row.note || null, userId, amt),
    env.DB.prepare(
      `INSERT INTO wallet_entries (id, user_id, kind, bucket, amount_ngn, status, ref_type, ref_id, payout_id, memo)
       SELECT ?, ?, 'payout', 'earnings', ?, 'held', 'payout', ?, ?, 'Cash out'
       WHERE EXISTS (SELECT 1 FROM payouts WHERE id = ?)`
    ).bind(crypto.randomUUID(), userId, -amt, payoutId, payoutId, payoutId)
  ]);
  return !!(res[0].meta && res[0].meta.changes === 1);
}

/** Settles the debit that belongs to a payout: paid (done) or returned to the person (void). */
export async function settlePayoutEntry(env, payoutId, outcome) {
  await env.DB.prepare("UPDATE wallet_entries SET status = ? WHERE payout_id = ? AND kind = 'payout' AND status = 'held'").bind(outcome === "paid" ? "done" : "void", payoutId).run();
}

