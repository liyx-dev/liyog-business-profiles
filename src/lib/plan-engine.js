// =====================================================================
// BIZIPLEX — src/lib/plan-engine.js
// "What plan is this brand on RIGHT NOW?": one place that answers it, whatever the source:
//   an old one-time purchase (kept for good), a plan you gave them, a paid subscription, or a free trial.
// The answer is written onto profiles.tier_id, which every existing page already reads (plans.js), so nothing
// else in the system has to change. Reads stay cheap: nothing here runs per page view.
//
//   recomputeEffectivePlan   picks the best plan and writes it         (only when something changed)
//   enforceVisibility        hides items beyond the plan's limit, shows them again after an upgrade (never deletes)
//   applyPlanChange          both of the above, then reports
//   startTrial               "Try Premium": starts the free trial
//   getPlanStatus            everything the Studio needs to show the plan, trial and reminders
//   syncIfDue                applies a trial/plan that ended since the last look
//   runPlanMaintenance       the nightly sweep: ends expired trials/subscriptions, tidies stale pending rows
// Every number you may want to tune is a SETTING (see SETTING_DEFS), editable on the admin page.
// =====================================================================
import { getProfileLimits } from "./plans.js";

export const DAY = 86400e3;

export const SETTING_DEFS = {
  trial_enabled:        { def: "1", type: "bool", group: "Free trial", label: "Free trial switched on" },
  trial_days:           { def: "14", type: "int", min: 1, max: 90, group: "Free trial", label: "Trial length (days)" },
  trial_plan_id:        { def: "plus", type: "plan", group: "Free trial", label: "Plan given during the trial" },
  trial_per_user:       { def: "1", type: "int", min: 1, max: 5, group: "Free trial", label: "Trials allowed per person (across all their brands)" },
  reminder_days:        { def: "3,1", type: "list", group: "Free trial", label: "Remind them when this many days are left (e.g. 3,1)" },
  gift_blocks_trial:    { def: "1", type: "bool", group: "Free trial", label: "A brand on a plan YOU gave cannot start the free trial (it already has a free experience)" },
  on_paid_trial:        { def: "extend", type: "choice", options: ["extend", "end", "keep"], group: "When a brand pays", label: "When a brand on a free trial pays: extend = trial stops and its remaining days are ADDED to the paid plan, end = trial just stops, keep = trial runs to its end (the better plan wins meanwhile)" },
  on_paid_gift:         { def: "end", type: "choice", options: ["end", "extend", "keep"], group: "When a brand pays", label: "When a brand on a plan YOU gave pays: end = the gift stops at once, extend = its remaining days are ADDED to the paid plan, keep = the gift runs to its end (the better plan wins meanwhile)" },
  paid_extend_cap_days: { def: "30", type: "int", min: 0, max: 365, group: "When a brand pays", label: "The most bonus days a trial or gift can add to a paid plan" },
  sub_enabled:          { def: "1", type: "bool", group: "Paid plans", label: "Monthly / yearly plans switched on" },
  sub_billing_offered:  { def: "monthly,quarterly,semiannual,yearly", type: "list", group: "Paid plans", label: "Billing choices shown (monthly, quarterly, semiannual, yearly)" },
  sub_methods:          { def: "card,transfer,manual", type: "list", group: "Paid plans", label: "Ways to pay shown (card, transfer, manual)" },
  sub_grace_days:       { def: "3", type: "int", min: 0, max: 30, group: "Paid plans", label: "Days a plan stays on after a payment is missed" },
  sub_retry_days:       { def: "3", type: "int", min: 1, max: 14, group: "Paid plans", label: "Daily payment retries before giving up" },
  sub_renewals_per_run: { def: "10", type: "int", min: 1, max: 200, group: "Paid plans", label: "Renewals charged per nightly run" },
  sub_upgrade_credit:   { def: "1", type: "bool", group: "Paid plans", label: "Give credit for unused time when upgrading" },
  country_priority:     { def: "signup_first", type: "choice", options: ["signup_first", "detected_first", "signup_only", "detected_only"], group: "Prices by country", label: "Which country decides the price (signup_first = the country they chose at sign-up, else detected)" },
  trial_pitch_title:    { def: "Unlock {plan} free for {days} days", type: "text", max: 90, group: "Trial popup wording", label: "Popup headline ({plan} {days} {free_items} {plan_items} {hidden_items} can be used)" },
  trial_pitch_hook:     { def: "Brands on {plan} get seen more and sell more. Try it before you decide.", type: "text", max: 220, group: "Trial popup wording", label: "Popup opening line" },
  trial_pitch_extra:    { def: "No card needed.|Nothing to pay today.", type: "text", max: 300, group: "Trial popup wording", label: "Extra good things to show (separate lines with |)" },
  trial_pitch_loss:     { def: "", type: "text", max: 300, group: "Trial popup wording", label: "Extra 'what you lose' lines (separate with |). The main ones are written for you." },
  trial_pitch_button:   { def: "Start my {days} days", type: "text", max: 40, group: "Trial popup wording", label: "Popup button" },
  partner_enabled:      { def: "1", type: "bool", group: "BiziPartner", label: "BiziPartner is open for new partners" },
  commissions_enabled:  { def: "1", type: "bool", group: "BiziPartner", label: "New commissions are credited (switch off to pause all earning)" },
  partner_rates:        { def: "free:20,basic:20,plus:25,business:30,elite:40", type: "text", max: 200, group: "BiziPartner", label: "Commission % by the PARTNER's own plan (plan:percent, separated by commas). Free partners earn at their listed rate but can't cash out until they upgrade" },
  partner_hold_days:    { def: "14", type: "int", min: 0, max: 90, group: "BiziPartner", label: "Days an earning waits before it can be cashed out (protects against refunds)" },
  partner_locked_days:  { def: "90", type: "int", min: 1, max: 365, group: "BiziPartner", label: "Days a free partner's earnings are kept waiting for an upgrade before they expire" },
  partner_backfill_days:{ def: "30", type: "int", min: 0, max: 365, group: "BiziPartner", label: "Friends who joined up to this many days BEFORE the partner activated still count" },
  partner_plan_basis:   { def: "brand", type: "choice", options: ["brand", "account"], group: "BiziPartner", label: "Which plan sets a partner's share and unlocks their earnings: the plan of the BRAND that invited (brand), or the best paid plan on the whole Google account (account)" },
  commission_on_wallet: { def: "0", type: "bool", group: "BiziPartner", label: "Pay commission when the referred brand paid using earnings (normally off)" },
  partner_terms_version:{ def: "2026-12", type: "text", max: 20, group: "BiziPartner", label: "Terms version (change it to ask partners to accept again)" },
  payouts_enabled:      { def: "0", type: "bool", group: "Payouts", label: "Partners can request cash-outs (the master switch for money going out)" },
  payout_auto_bank:     { def: "0", type: "bool", group: "Payouts", label: "Send Nigerian bank payouts automatically through Paystack (needs Transfers switched on)" },
  payout_auto_approve_max_ngn: { def: "0", type: "int", min: 0, max: 10000000, group: "Payouts", label: "Cash-outs up to this many Naira are sent without waiting for you (0 = you approve every one)" },
  payout_min_ngn:       { def: "5000", type: "int", min: 0, max: 10000000, group: "Payouts", label: "Minimum cash-out for Nigeria (Naira)" },
  payout_min_usd:       { def: "10", type: "int", min: 0, max: 100000, group: "Payouts", label: "Minimum cash-out for every other country (US dollars)" },
  payout_min_country:   { def: "", type: "text", max: 200, group: "Payouts", label: "Different minimum for a country, in Naira (example: GH:7000,KE:7000)" },
  payout_fee_mode:      { def: "none", type: "choice", options: ["none", "percent", "flat"], group: "Payouts", label: "Cash-out fee" },
  payout_fee_percent:   { def: "0", type: "int", min: 0, max: 20, group: "Payouts", label: "Fee percent (used when the fee is 'percent')" },
  payout_fee_flat_ngn:  { def: "0", type: "int", min: 0, max: 100000, group: "Payouts", label: "Fee in Naira (used when the fee is 'flat')" },
  payout_window_mode:   { def: "always", type: "choice", options: ["always", "weekdays", "month_dates", "period"], group: "Payouts", label: "When cash-out is open" },
  payout_window_weekdays:{ def: "fri", type: "list", group: "Payouts", label: "Open on these days (mon,tue,wed,thu,fri,sat,sun). Used when 'weekdays'" },
  payout_window_dates:  { def: "1,15", type: "list", group: "Payouts", label: "Open on these days of the month (example 1,15). Used when 'month_dates'" },
  payout_window_start:  { def: "", type: "date", group: "Payouts", label: "Open from this date (used when 'period', example 2026-12-20)" },
  payout_window_end:    { def: "", type: "date", group: "Payouts", label: "Open until this date (used when 'period', example 2026-12-27)" },
  payout_tz_hours:      { def: "1", type: "int", min: -12, max: 14, group: "Payouts", label: "Your time zone, hours from UTC (Lagos = 1)" },
  payout_details_cooldown_hours: { def: "48", type: "int", min: 0, max: 720, group: "Payouts", label: "Hours cash-out stays closed after a partner changes where their money goes" },
  partner_min_age_days: { def: "3", type: "int", min: 0, max: 90, group: "Payouts", label: "A new partner can cash out after this many days" },
  wallet_spend_plans:   { def: "0", type: "bool", group: "Using earnings", label: "Partners may pay for a plan using their earnings" },
  wallet_spend_boosts:  { def: "0", type: "bool", group: "Using earnings", label: "Partners may pay for boosts using their earnings" },
  wallet_spend_purchases:{ def: "0", type: "bool", group: "Using earnings", label: "Partners may pay for other purchases using their earnings (for later)" },
  history_months:       { def: "0", type: "int", min: 0, max: 120, group: "Clean-up", label: "Remove finished history older than this many months (0 = keep everything). Never touches anything that changes a balance" },
  history_archive_r2:   { def: "1", type: "bool", group: "Clean-up", label: "Save a copy of removed history to storage first" },
  audit_months:         { def: "0", type: "int", min: 0, max: 120, group: "Clean-up", label: "Remove admin activity-log lines older than this many months (0 = keep)" },
  badge_refresh_hours:  { def: "24", type: "int", min: 1, max: 720, group: "Badges", label: "How often (hours) a brand's badges are worked out again. Longer = fewer database reads. Changes you make by hand apply at once" },
  badge_version:        { def: "1", type: "text", max: 24, group: "Badges", label: "Badge look version (it changes by itself when you press 'Apply badge changes now' in Admin > Badges)" },
  badge_plan_includes_gift: { def: "1", type: "bool", group: "Badges", label: "A plan you GAVE a brand shows its plan badge" },
  badge_plan_includes_trial:{ def: "0", type: "bool", group: "Badges", label: "A free TRIAL shows the plan badge (usually off: a badge should mean the brand pays)" },
  badge_complete_enabled: { def: "1", type: "bool", group: "Badges", label: "The 'Complete profile' badge is switched on" },
  complete_min_age_days:{ def: "1", type: "int", min: 0, max: 90, group: "Badges", label: "Complete profile: the page must be at least this many days old" },
  complete_need_logo:   { def: "1", type: "bool", group: "Badges", label: "Complete profile needs a logo" },
  complete_need_cover:  { def: "1", type: "bool", group: "Badges", label: "Complete profile needs a cover photo" },
  complete_need_tagline:{ def: "1", type: "bool", group: "Badges", label: "Complete profile needs a tagline" },
  complete_need_story:  { def: "1", type: "bool", group: "Badges", label: "Complete profile needs a brand story" },
  complete_need_contact:{ def: "1", type: "bool", group: "Badges", label: "Complete profile needs a WhatsApp or phone number" },
  complete_need_location:{ def: "1", type: "bool", group: "Badges", label: "Complete profile needs a city, address or map location" },
  complete_min_gallery: { def: "3", type: "int", min: 0, max: 5, group: "Badges", label: "Complete profile needs at least this many gallery photos" },
  complete_min_items:   { def: "3", type: "int", min: 0, max: 50, group: "Badges", label: "Complete profile needs at least this many finished listings (with a photo and a description)" },
  complete_item_min_chars:{ def: "20", type: "int", min: 0, max: 500, group: "Badges", label: "A listing's description must have at least this many letters to count" },
  complete_min_socials: { def: "0", type: "int", min: 0, max: 6, group: "Badges", label: "Complete profile needs at least this many social links (0 = not required)" },
  notice_days_item:     { def: "14", type: "int", min: 0, max: 365, group: "Messages to brands", label: "Days a brand sees a message after you hide, restore or remove one of its items (0 = no message). You can change it for one action too" },
  notice_days_brand:    { def: "30", type: "int", min: 0, max: 365, group: "Messages to brands", label: "Days a brand sees the 'your brand is back' message after you reinstate it" },
  notice_footer:        { def: "If you think this is a mistake, please contact BiziPlex support.", type: "text", max: 200, group: "Messages to brands", label: "Line added at the end of every message to a brand" },
  board_ai_approval:    { def: "1", type: "bool", group: "Studio Board", label: "The AI's quote must be approved by you before it shows" },
  board_ai_quote_days:  { def: "1", type: "int", min: 1, max: 30, group: "Studio Board", label: "Days an AI quote shows once live (then it deletes itself)" },
  board_admin_quote_days:{ def: "0", type: "int", min: 0, max: 365, group: "Studio Board", label: "Days a quote you write shows (0 = until you delete it)" },
  unavail_enabled:      { def: "1", type: "bool", group: "Unavailable pages", label: "Show a friendly page (with suggestions) when a link can't show an item, shop or brand, instead of a bare 'Not found'" },
  unavail_items:        { def: "6", type: "int", min: 2, max: 12, group: "Unavailable pages", label: "How many items to suggest on that page" },
  unavail_use_ads:      { def: "1", type: "bool", group: "Unavailable pages", label: "When the brand itself is gone, suggest other brands (boosted ones first, same category)" },
  unavail_deleted_status:{ def: "410", type: "choice", options: ["410", "404"], group: "Unavailable pages", label: "What Google is told for a DELETED item: 410 = gone for good (drops out faster), 404 = not found" },
  board_enabled:        { def: "1", type: "bool", group: "Studio Board", label: "Show the 'For you' board in every Studio" },
  board_quote_mode:     { def: "admin", type: "choice", options: ["off", "admin", "ai"], group: "Studio Board", label: "Quote of the day: off, written by you (Admin > Board), or written by the AI each day" },
  board_max_cards:      { def: "3", type: "int", min: 1, max: 8, group: "Studio Board", label: "How many tips show on the Studio home page" },
  follow_enabled:       { def: "1", type: "bool", group: "Circle (followers)", label: "People can join a brand's Circle (switch off to pause joining everywhere)" },
  follow_text_join:     { def: "Join the Circle", type: "text", max: 30, group: "Circle (followers)", label: "Button words: join (change these to rename the whole feature, for example Follow or Kin)" },
  follow_text_joined:   { def: "In the Circle", type: "text", max: 30, group: "Circle (followers)", label: "Button words: already joined" },
  follow_text_count:    { def: "in the Circle", type: "text", max: 30, group: "Circle (followers)", label: "Words after the number (1.2k in the Circle)" },
  follow_text_member:   { def: "Circle member", type: "text", max: 30, group: "Circle (followers)", label: "What one person is called" },
  follow_text_nudge:    { def: "Want to hear when {brand} adds new items?", type: "text", max: 90, group: "Circle (followers)", label: "Gentle question after a like, rating or contact ({brand} = the brand's name)" },
  follow_list_mode:     { def: "masked", type: "choice", options: ["off", "masked", "full"], group: "Circle (followers)", label: "What a brand owner sees of the people list: off, masked (J*** O. and an unclickable picture) or full names. A plan can override this on Plans & limits (follower_list_mode)" },
  follow_list_n:        { def: "10", type: "int", min: 0, max: 500, group: "Circle (followers)", label: "How many people a brand sees on the list (a plan can raise it: follower_list_n)" },
  follow_public_count:  { def: "total", type: "choice", options: ["total", "active"], group: "Circle (followers)", label: "The public number: everyone who joined (total), or only the ones the plan lets the brand reach (active)" },
  follow_nudge_enabled: { def: "1", type: "bool", group: "Circle (followers)", label: "Ask people gently to join after a like, rating, WhatsApp tap or inquiry" },
  follow_nudge_days:    { def: "14", type: "int", min: 1, max: 365, group: "Circle (followers)", label: "Do not ask again for the same brand for this many days" },
  follow_nudge_per_session:{ def: "2", type: "int", min: 0, max: 10, group: "Circle (followers)", label: "Most gentle questions one visitor sees in one visit" },
  follow_rate_user_hour:{ def: "30", type: "int", min: 1, max: 500, group: "Circle (followers)", label: "Joins and leaves one person can do per hour (stops abuse)" },
  follow_rate_device_hour:{ def: "40", type: "int", min: 1, max: 1000, group: "Circle (followers)", label: "Joins and leaves one device can do per hour" },
  follow_max_per_user:  { def: "0", type: "int", min: 0, max: 100000, group: "Circle (followers)", label: "Most Circles one person can be in (0 = no limit at all)" },
  follow_burst_per_min: { def: "120", type: "int", min: 5, max: 5000, group: "Circle (followers)", label: "Most new people one brand can get per minute on one server (slows down floods)" },
  watch_enabled:        { def: "1", type: "bool", group: "Circle (followers)", label: "\"Tell me when it's back\" is switched on" },
  watch_max_per_user:   { def: "0", type: "int", min: 0, max: 100000, group: "Circle (followers)", label: "Most items one person can watch at once (0 = no limit)" },
  watch_text_back:      { def: "Tell me when it's back", type: "text", max: 40, group: "Circle (followers)", label: "Button words: tell me when it's back" },
  watch_text_back_done: { def: "We'll let you know", type: "text", max: 40, group: "Circle (followers)", label: "Button words after tapping it" },
  watch_text_drop:      { def: "Tell me if the price drops", type: "text", max: 40, group: "Circle (followers)", label: "Button words: price drop" },
  steward_ledger_days:  { def: "30", type: "int", min: 3, max: 365, group: "Steward (keeps things running)", label: "Days the job history is kept (health page)" },
  steward_recount_per_run:{ def: "40", type: "int", min: 1, max: 500, group: "Steward (keeps things running)", label: "Brands whose follower numbers are re-checked each night (the oldest check first)" },
  steward_recount_row_budget:{ def: "150000", type: "int", min: 1000, max: 5000000, group: "Steward (keeps things running)", label: "Most rows the nightly follower check may read (it stops early and continues tomorrow). Keeps the free plan safe" },
  steward_burst_hourly: { def: "300", type: "int", min: 5, max: 100000, group: "Steward (keeps things running)", label: "Warn on the health page when one brand gets this many new people in one hour" },
  deleted_scrub_days:   { def: "30", type: "int", min: 0, max: 3650, group: "Clean-up", label: "Days after an item is deleted before its photos are removed from storage (0 = never). The item's name and link stay, so old links still show the friendly 'removed' page" },
  notify_enabled:       { def: "1", type: "bool", group: "Alerts & messages", label: "Alerts are switched on (master switch: off stops every push, Telegram and email; the in-app feed keeps working)" },
  notify_push_enabled:  { def: "1", type: "bool", group: "Alerts & messages", label: "Phone alerts (web push) switched on" },
  notify_telegram_enabled:{ def: "1", type: "bool", group: "Alerts & messages", label: "Telegram alerts switched on" },
  notify_email_enabled: { def: "1", type: "bool", group: "Alerts & messages", label: "Email alerts switched on" },
  notify_email_provider:{ def: "none", type: "choice", options: ["none", "cloudflare", "resend"], group: "Alerts & messages", label: "Where emails are sent from: none, cloudflare (Email Service binding; any recipient needs Workers Paid) or resend (needs the RESEND_API_KEY secret)" },
  notify_email_from:    { def: "BiziPlex <hello@biziplex.com>", type: "text", max: 100, group: "Alerts & messages", label: "Emails come from (must be an address on a domain you have verified with your email provider)" },
  notify_email_binding: { def: "EMAIL", type: "text", max: 30, group: "Alerts & messages", label: "Name of the Cloudflare email binding (only for the cloudflare provider)" },
  notify_telegram_bot:  { def: "", type: "text", max: 60, group: "Alerts & messages", label: "Your Telegram bot's name without the @ (made with @BotFather; the TELEGRAM_BOT_TOKEN secret must also be added)" },
  notify_vapid_subject: { def: "mailto:admin@biziplex.com", type: "text", max: 120, group: "Alerts & messages", label: "Contact address sent with phone alerts (a mailto: address or your https site)" },
  notify_sends_per_run: { def: "20", type: "int", min: 1, max: 2000, group: "Alerts & messages", label: "Most alerts sent in one run. A run happens every few minutes. Workers Free: keep 20 or less. After you move to Workers Paid you can raise it to hundreds" },
  notify_budget_per_run:{ def: "40", type: "int", min: 10, max: 900, group: "Alerts & messages", label: "Most database and network calls one run may make. Workers Free allows 50 per run (so keep 40). Workers Paid allows 1000 (so you can use 800)" },
  notify_lease_secs:    { def: "90", type: "int", min: 20, max: 900, group: "Alerts & messages", label: "Seconds one run owns a sending job (stops two runs sending the same thing)" },
  notify_retry_max:     { def: "3", type: "int", min: 0, max: 10, group: "Alerts & messages", label: "Tries before a failed alert is given up on" },
  notify_retry_minutes: { def: "15", type: "int", min: 1, max: 1440, group: "Alerts & messages", label: "Minutes to wait before trying a failed alert again" },
  notify_daily_cap_user:{ def: "3", type: "int", min: 0, max: 50, group: "Alerts & messages", label: "Most promotional alerts one person gets per day from ALL brands together (0 = no limit). Payment and account messages ignore this" },
  notify_quiet_from:    { def: "21", type: "int", min: 0, max: 23, group: "Alerts & messages", label: "Quiet hours start (hour of the person's own day, 0 to 23). New people start with this" },
  notify_quiet_to:      { def: "7", type: "int", min: 0, max: 23, group: "Alerts & messages", label: "Quiet hours end (hour of the person's own day). New people start with this" },
  notify_announce_items:{ def: "1", type: "bool", group: "Alerts & messages", label: "Tell a brand's Circle when it adds a new item (each brand can turn this off for itself)" },
  notify_brand_event_daily:{ def: "5", type: "int", min: 1, max: 100, group: "Alerts & messages", label: "Most new-item announcements one brand can make per day" },
  notify_feed_days:     { def: "30", type: "int", min: 3, max: 365, group: "Alerts & messages", label: "Days the feed shows (older updates drop off)" },
  notify_feed_keep_per_brand:{ def: "20", type: "int", min: 5, max: 200, group: "Alerts & messages", label: "Most feed updates kept per brand (the oldest are cleaned up each night)" },
  notify_feed_brands:   { def: "150", type: "int", min: 10, max: 1000, group: "Alerts & messages", label: "Most brands one person's feed is built from (keeps the feed fast)" },
  notify_digest_enabled:{ def: "1", type: "bool", group: "Alerts & messages", label: "Send a \"what you missed\" summary to people who have been away" },
  notify_digest_after_days:{ def: "3", type: "int", min: 1, max: 60, group: "Alerts & messages", label: "A person counts as away after this many days without opening their feed" },
  notify_digest_every_days:{ def: "7", type: "int", min: 1, max: 60, group: "Alerts & messages", label: "Send that summary at most this often" },
  notify_digest_per_run:{ def: "10", type: "int", min: 1, max: 500, group: "Alerts & messages", label: "Summaries prepared in one night's run" },
  notify_breaker_fails: { def: "8", type: "int", min: 2, max: 100, group: "Alerts & messages", label: "A channel that fails this many times in a row is paused for a while, and others are used instead" },
  notify_breaker_minutes:{ def: "30", type: "int", min: 1, max: 1440, group: "Alerts & messages", label: "Minutes a failing channel stays paused" },
  notify_inbox_days:    { def: "90", type: "int", min: 7, max: 730, group: "Alerts & messages", label: "Days personal messages (payments, plan, earnings) stay in a person's inbox" },
  notify_failed_keep_days:{ def: "14", type: "int", min: 1, max: 180, group: "Alerts & messages", label: "Days failed-alert records are kept on the admin page" },
  perf_reports_enabled: { def: "1", type: "bool", group: "Performance & reports", label: "Send weekly and monthly reports to brand owners" },
  perf_reports_per_run: { def: "2", type: "int", min: 1, max: 500, group: "Performance & reports", label: "Brands reported on in one night's run (Workers Free: keep 2; Workers Paid: raise to 50 or more)" },
  coach_week_days:      { def: "7", type: "int", min: 1, max: 60, group: "Performance & reports", label: "Days a brand keeps seeing the same piece of advice (one action a week, so nobody is nagged)" },
  legacy_ends_at:       { def: "", type: "date", group: "Old one-time plans", label: "End date for old one-time plans (empty = they keep them for good)" }
};

let settingsCache = { at: 0, v: null };
export function clearSettingsCache() { settingsCache = { at: 0, v: null }; }

export function parseSetting(key, raw) {
  const d = SETTING_DEFS[key]; if (!d) return null;
  const v = raw == null || raw === "" ? d.def : String(raw).trim();
  if (d.type === "bool") return v === "1" || v === "true" || v === "on";
  if (d.type === "int") { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.min(d.max, Math.max(d.min, n)) : Number(d.def); }
  if (d.type === "list") return String(v).split(",").map((x) => x.trim()).filter(Boolean);
  if (d.type === "choice") return d.options.includes(v) ? v : d.def;
  if (d.type === "text") return String(v).slice(0, d.max || 300);
  return v;
}

export async function getSettings(env, { fresh = false } = {}) {
  if (!fresh && settingsCache.v && Date.now() - settingsCache.at < 45000) return settingsCache.v;
  const keys = Object.keys(SETTING_DEFS), raw = {};
  // D1 allows only ~100 bound values in one query, and this list now has more than that. Read in chunks (a short list per query).
  try {
    const CHUNK = 80;
    for (let i = 0; i < keys.length; i += CHUNK) {
      const part = keys.slice(i, i + CHUNK);
      const { results } = await env.DB.prepare(`SELECT key, value FROM app_settings WHERE key IN (${part.map(() => "?").join(",")})`).bind(...part).all();
      for (const r of results) raw[r.key] = r.value;
    }
  } catch (e) { /* defaults */ }
  const out = {};
  for (const k of keys) out[k] = parseSetting(k, raw[k]);
  settingsCache = { at: Date.now(), v: out };
  return out;
}

// ---- time (the database stores UTC "YYYY-MM-DD HH:MM:SS") ----
const pad = (n) => String(n).padStart(2, "0");
export function sqlTime(ms) { const d = new Date(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`; }
export function parseSql(s) { return s ? Date.parse(String(s).replace(" ", "T") + (/[zZ]$/.test(s) ? "" : "Z")) : NaN; }
export function addMonths(ms, n) {
  const d = new Date(ms), day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.getTime();
}

// ---- plan catalogue (plans table), cached a minute ----
let catCache = { at: 0, v: null };
export function clearCatalogCache() { catCache = { at: 0, v: null }; }
export async function getCatalog(env) {
  if (catCache.v && Date.now() - catCache.at < 60000) return catCache.v;
  const byId = {}, byTier = {};
  try {
    const { results } = await env.DB.prepare("SELECT plan_id, label, rank, legacy_tier_id, is_active FROM plans").all();
    for (const r of results) { byId[r.plan_id] = r; if (r.legacy_tier_id) byTier[r.legacy_tier_id] = r; }
  } catch (e) { /* plans table missing: everyone is free */ }
  catCache = { at: Date.now(), v: { byId, byTier } };
  return catCache.v;
}
const rankOfTier = (cat, tier) => (tier && cat.byTier[tier] ? Number(cat.byTier[tier].rank) : -1);
export const tierOfPlan = (cat, planId) => (cat.byId[planId] && cat.byId[planId].legacy_tier_id) || null;


/**
 * The plan a brand really PAYS for: an old one-time purchase (kept for good) or a running subscription.
 * A free trial and a plan YOU gave (gift) do NOT count here: they unlock features, but they are not money,
 * so BiziPartner treats them like the Free plan and the free trial stays available.
 */
export function paidTierOf(row, profile, cat, S, now = Date.now()) {
  const cands = [];
  if (!row) { if (profile && profile.tier_id) cands.push(profile.tier_id); }
  else {
    const legacyEnd = S && S.legacy_ends_at ? Date.parse(S.legacy_ends_at) : NaN;
    if (row.base_tier_id && !(Number.isFinite(legacyEnd) && now > legacyEnd)) cands.push(row.base_tier_id);
    if (row.sub_tier_id && parseSql(row.sub_ends_at) > now && !row.paused_at) cands.push(row.sub_tier_id);
  }
  let best = null, r = -1;
  for (const t of cands) { const k = rankOfTier(cat, t); if (k > r) { best = t; r = k; } }
  return best;
}

async function getRow(env, profileId) {
  try {
    const { results } = await env.DB.prepare("SELECT * FROM profile_plan WHERE profile_id = ?").bind(profileId).all();
    return results[0] || null;
  } catch (e) { return null; }
}

// ---------------------------------------------------------------------
// Which plan is in force?
// ---------------------------------------------------------------------
export async function recomputeEffectivePlan(env, profileId, { now = Date.now() } = {}) {
  const { results: pr } = await env.DB.prepare("SELECT id, tier_id, max_products FROM profiles WHERE id = ?").bind(profileId).all();
  if (!pr.length) return null;
  const profile = pr[0], cat = await getCatalog(env), S = await getSettings(env);

  let row = await getRow(env, profileId);
  if (!row) {
    await env.DB.prepare("INSERT OR IGNORE INTO profile_plan (profile_id, base_tier_id, eff_tier_id, eff_max_products) VALUES (?, ?, ?, ?)")
      .bind(profileId, profile.tier_id || null, profile.tier_id || null, profile.max_products == null ? null : profile.max_products).run();
    row = await getRow(env, profileId);
  }
  let base = row.base_tier_id || null;
  // The plan was changed outside this engine (an old one-time purchase, or you in SQL): that becomes their own plan.
  if ((profile.tier_id || null) !== (row.eff_tier_id || null) || (profile.max_products ?? null) !== (row.eff_max_products ?? null)) base = profile.tier_id || null;

  const legacyEnd = S.legacy_ends_at ? Date.parse(S.legacy_ends_at) : NaN;
  const cands = [];
  if (base && !(Number.isFinite(legacyEnd) && now > legacyEnd)) cands.push(base);
  const paused = !!row.paused_at;     // a paused plan gives nothing until you resume it (the days are kept)
  const grantOn = !paused && row.grant_tier_id && (!row.grant_ends_at || parseSql(row.grant_ends_at) > now);
  const subOn = !paused && row.sub_tier_id && parseSql(row.sub_ends_at) > now;
  const trialOn = !paused && row.trial_tier_id && parseSql(row.trial_ends_at) > now;
  if (grantOn) cands.push(row.grant_tier_id);
  if (subOn) cands.push(row.sub_tier_id);
  if (trialOn) cands.push(row.trial_tier_id);

  let best = null, bestRank = -1;
  for (const t of cands) { const r = rankOfTier(cat, t); if (r > bestRank) { best = t; bestRank = r; } }

  const clearTrial = !paused && row.trial_tier_id && !trialOn, clearSub = !paused && row.sub_tier_id && !subOn, clearGrant = !paused && row.grant_tier_id && !grantOn;
  const changed = (profile.tier_id || null) !== best;
  await env.DB.batch([
    ...(changed ? [env.DB.prepare("UPDATE profiles SET tier_id = ? WHERE id = ?").bind(best, profileId)] : []),
    env.DB.prepare(
      `UPDATE profile_plan SET base_tier_id = ?, eff_tier_id = ?, eff_max_products = ?,
         trial_tier_id = ${clearTrial ? "NULL" : "trial_tier_id"}, sub_tier_id = ${clearSub ? "NULL" : "sub_tier_id"},
         grant_tier_id = ${clearGrant ? "NULL" : "grant_tier_id"}, grant_ends_at = ${clearGrant ? "NULL" : "grant_ends_at"},
         updated_at = datetime('now') WHERE profile_id = ?`
    ).bind(base, best, profile.max_products == null ? null : profile.max_products, profileId)
  ]);
  return { tierId: best, planId: best && cat.byTier[best] ? cat.byTier[best].plan_id : "free", changed };
}

// ---------------------------------------------------------------------
// Hide / show items to match the plan. NEVER deletes. "First N stay visible" = the N earliest-added items.
// ---------------------------------------------------------------------
const IN = (n) => Array(n).fill("?").join(",");
async function runChunks(env, stmts) { for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40)); }

export async function enforceVisibility(env, profileId) {
  const { results: pr } = await env.DB.prepare("SELECT id, tier_id, max_products FROM profiles WHERE id = ?").bind(profileId).all();
  if (!pr.length) return { hidden: 0, restored: 0 };
  const { limits } = await getProfileLimits(env, pr[0]);
  const quota = Number(limits.max_products);
  const { results: vis } = await env.DB.prepare(
    "SELECT id FROM products WHERE profile_id = ? AND is_active = 1 AND is_draft = 0 ORDER BY created_at ASC, id ASC LIMIT 20000").bind(profileId).all();
  const { results: hid } = await env.DB.prepare(
    "SELECT id FROM products WHERE profile_id = ? AND plan_hidden = 1 AND is_draft = 0 ORDER BY created_at ASC, id ASC LIMIT 20000").bind(profileId).all();

  let toHide = [], toShow = [];
  if (quota >= 0 && vis.length > quota) toHide = vis.slice(quota).map((r) => r.id);
  else if (hid.length && (quota < 0 || vis.length < quota)) toShow = hid.slice(0, quota < 0 ? hid.length : quota - vis.length).map((r) => r.id);
  if (!toHide.length && !toShow.length) return { hidden: 0, restored: 0 };

  const stmts = [];
  for (let i = 0; i < toHide.length; i += 80) { const c = toHide.slice(i, i + 80); stmts.push(env.DB.prepare(`UPDATE products SET is_active = 0, plan_hidden = 1 WHERE profile_id = ? AND id IN (${IN(c.length)})`).bind(profileId, ...c)); }
  for (let i = 0; i < toShow.length; i += 80) { const c = toShow.slice(i, i + 80); stmts.push(env.DB.prepare(`UPDATE products SET is_active = 1, plan_hidden = 0 WHERE profile_id = ? AND id IN (${IN(c.length)}) AND plan_hidden = 1`).bind(profileId, ...c)); }
  await runChunks(env, stmts);
  // collections keep their counts and cover in step with what is visible
  await env.DB.prepare(
    `UPDATE collections SET
       item_count = (SELECT COUNT(*) FROM collection_items ci JOIN products p ON p.id = ci.product_id WHERE ci.collection_id = collections.id AND p.is_active = 1 AND p.is_draft = 0),
       cover_url = (SELECT p.image_url FROM collection_items ci JOIN products p ON p.id = ci.product_id WHERE ci.collection_id = collections.id AND p.is_active = 1 AND p.is_draft = 0 ORDER BY ci.position ASC LIMIT 1),
       cover_color = (SELECT p.img_color FROM collection_items ci JOIN products p ON p.id = ci.product_id WHERE ci.collection_id = collections.id AND p.is_active = 1 AND p.is_draft = 0 ORDER BY ci.position ASC LIMIT 1),
       updated_at = datetime('now')
     WHERE profile_id = ?`).bind(profileId).run();
  return { hidden: toHide.length, restored: toShow.length };
}

export async function applyPlanChange(env, profileId, opts = {}) {
  const eff = await recomputeEffectivePlan(env, profileId, opts);
  if (!eff) return null;
  const vis = await enforceVisibility(env, profileId);
  if (eff.changed) { try { const b = await import("./badges.js"); await b.refreshBadges(env, profileId); } catch (e) { console.error("Badge refresh failed (non-fatal):", e); } }
  if (eff.changed) { try { const f = await import("./follow.js"); await f.rebalanceFollowers(env, profileId); } catch (e) { console.error("Follower rebalance failed (non-fatal):", e); } }
  return { ...eff, ...vis };
}

/** Cheap check used when the owner opens the Studio: if a trial / plan / gift has ended since the last look, apply it now. */
export async function syncIfDue(env, profileId, { now = Date.now() } = {}) {
  const row = await getRow(env, profileId);
  if (!row || row.paused_at) return false;
  const gone = (tier, end) => tier && Number.isFinite(parseSql(end)) && parseSql(end) <= now;
  const due = gone(row.trial_tier_id, row.trial_ends_at) || gone(row.sub_tier_id, row.sub_ends_at) || (row.grant_tier_id && row.grant_ends_at && parseSql(row.grant_ends_at) <= now);
  if (!due) return false;
  await applyPlanChange(env, profileId, { now });
  return true;
}

// ---------------------------------------------------------------------
// The free trial
// ---------------------------------------------------------------------
export async function startTrial(env, profile, { now = Date.now() } = {}) {
  const S = await getSettings(env), cat = await getCatalog(env);
  if (!S.trial_enabled) return { ok: false, error: "The free trial isn't available right now." };
  if (profile.moderation_status && profile.moderation_status !== "approved") return { ok: false, error: "Your brand needs to be live before you can start a trial." };
  const trialTier = tierOfPlan(cat, S.trial_plan_id);
  if (!trialTier) return { ok: false, error: "The free trial isn't available right now." };

  const st = await getPlanStatus(env, profile, { now });
  if (S.gift_blocks_trial && st.gift) return { ok: false, error: "Your brand already has a plan from BiziPlex, so the free trial isn't needed." };
  if (st.trial.used) return { ok: false, error: "You've already used your free trial on this brand." };
  if (st.trial.active) return { ok: false, error: "Your trial is already running." };
  const rowNow = await getRow(env, profile.id);
  if (rankOfTier(cat, paidTierOf(rowNow, profile, cat, S, now)) >= rankOfTier(cat, trialTier)) return { ok: false, error: "You're already on a plan as good as the trial." };
  if (st.trial.usedByPerson >= S.trial_per_user) return { ok: false, error: "You've already used your free trial. Pick a plan to keep going." };

  const ends = now + S.trial_days * DAY;
  await env.DB.prepare("INSERT OR IGNORE INTO profile_plan (profile_id, base_tier_id, eff_tier_id, eff_max_products) VALUES (?, ?, ?, ?)")
    .bind(profile.id, profile.tier_id || null, profile.tier_id || null, profile.max_products == null ? null : profile.max_products).run();
  const res = await env.DB.prepare(
    `UPDATE profile_plan SET trial_tier_id = ?, trial_started_at = ?, trial_ends_at = ?, trial_views_start = ?, trial_count = trial_count + 1, updated_at = datetime('now')
     WHERE profile_id = ? AND trial_count = 0`
  ).bind(trialTier, sqlTime(now), sqlTime(ends), profile.profile_views || 0, profile.id).run();
  if (!res.meta || res.meta.changes !== 1) return { ok: false, error: "You've already used your free trial on this brand." };
  await applyPlanChange(env, profile.id, { now });
  return { ok: true, days: S.trial_days, endsAt: sqlTime(ends) };
}

// ---------------------------------------------------------------------
// Everything the Studio needs to show the plan, the trial and the reminders
// ---------------------------------------------------------------------
export async function getPlanStatus(env, profile, { now = Date.now() } = {}) {
  const cat = await getCatalog(env), S = await getSettings(env);
  const row = await getRow(env, profile.id);
  const plan = (profile.tier_id && cat.byTier[profile.tier_id]) || null;
  const freeLabel = (cat.byId.free && cat.byId.free.label) || "Free";

  const trialEnds = row ? parseSql(row.trial_ends_at) : NaN;
  const trialActive = !!(row && row.trial_tier_id && trialEnds > now);
  const trialStartMs = row ? parseSql(row.trial_started_at) : NaN;
  const trialPlan = cat.byId[S.trial_plan_id] || null;
  let usedByPerson = row ? (row.trial_count || 0) : 0;
  if (profile.owner_id) {
    try {
      const { results } = await env.DB.prepare("SELECT COALESCE(SUM(pp.trial_count), 0) AS n FROM profile_plan pp JOIN profiles p ON p.id = pp.profile_id WHERE p.owner_id = ?").bind(profile.owner_id).all();
      usedByPerson = Number(results[0].n) || 0;
    } catch (e) { /* table not created yet */ }
  }
  const used = !!(row && row.trial_count > 0);
  const giftOn = !!(row && row.grant_tier_id && !row.paused_at && (!row.grant_ends_at || parseSql(row.grant_ends_at) > now) && cat.byTier[row.grant_tier_id]);
  const eligible = !!(S.trial_enabled && trialPlan && !used && !trialActive && !(S.gift_blocks_trial && giftOn) && usedByPerson < S.trial_per_user && rankOfTier(cat, paidTierOf(row, profile, cat, S, now)) < Number(trialPlan.rank));
  const daysLeft = trialActive ? Math.max(1, Math.ceil((trialEnds - now) / DAY)) : 0;

  let hidden = 0;
  if (row) { try { const { results } = await env.DB.prepare("SELECT COUNT(*) AS n FROM products WHERE profile_id = ? AND plan_hidden = 1").bind(profile.id).all(); hidden = Number(results[0].n) || 0; } catch (e) { /* column not added yet */ } }

  let sub = null;
  if (row && (row.sub_tier_id || row.sub_ends_at)) {
    try {
      const { results } = await env.DB.prepare(
        `SELECT id, plan_id, billing, status, auto_renew, current_period_end, card_last4, card_brand, fail_count
         FROM subscriptions WHERE profile_id = ? AND status IN ('active','past_due') ORDER BY created_at DESC LIMIT 1`).bind(profile.id).all();
      if (results[0]) sub = { ...results[0], auto_renew: !!results[0].auto_renew };
    } catch (e) { /* subscriptions not created yet */ }
  }

  const thresholds = S.reminder_days.map(Number).filter((n) => n > 0).sort((a, b) => b - a);
  let reminder = null;
  if (trialActive) {
    if (thresholds.length && daysLeft <= thresholds[thresholds.length - 1]) reminder = "trial_last";
    else if (thresholds.length && daysLeft <= thresholds[0]) reminder = "trial_soon";
  } else if (used && hidden > 0 && !sub) reminder = "trial_ended";
  if (!reminder && sub && sub.status === "past_due") reminder = "payment_failed";
  if (!reminder && hidden > 0 && !sub) reminder = "items_hidden";

  return {
    planId: plan ? plan.plan_id : "free", planLabel: plan ? plan.label : freeLabel, tierId: profile.tier_id || null,
    trial: {
      enabled: !!S.trial_enabled, eligible, active: trialActive, used, usedByPerson, days: S.trial_days,
      planId: trialPlan ? trialPlan.plan_id : null, planLabel: trialPlan ? trialPlan.label : null,
      daysLeft, endsAt: trialActive ? row.trial_ends_at : null,
      viewsGained: trialActive && Number.isFinite(trialStartMs) ? Math.max(0, (profile.profile_views || 0) - (row.trial_views_start || 0)) : 0
    },
    paused: !!(row && row.paused_at),
    gift: (row && row.grant_tier_id && !row.paused_at && (!row.grant_ends_at || parseSql(row.grant_ends_at) > now) && cat.byTier[row.grant_tier_id]) ? { planLabel: cat.byTier[row.grant_tier_id].label, endsAt: row.grant_ends_at || null } : null,
    paidPlanId: (() => { const t = paidTierOf(row, profile, cat, S, now); return t && cat.byTier[t] ? cat.byTier[t].plan_id : "free"; })(),
    subscription: sub, hidden, reminder, graceDays: S.sub_grace_days
  };
}

// ---------------------------------------------------------------------
// Nightly sweep. Bounded, and every step is its own try/catch.
// ---------------------------------------------------------------------
export async function runPlanMaintenance(env, { now = Date.now(), limit = 60 } = {}) {
  const out = { processed: 0, failed: 0, cleaned: 0 };
  const stamp = sqlTime(now);
  try {
    const { results } = await env.DB.prepare(
      `SELECT profile_id FROM profile_plan
       WHERE paused_at IS NULL AND ((trial_tier_id IS NOT NULL AND trial_ends_at <= ?) OR (sub_tier_id IS NOT NULL AND sub_ends_at <= ?)
          OR (grant_tier_id IS NOT NULL AND grant_ends_at IS NOT NULL AND grant_ends_at <= ?)) LIMIT ?`).bind(stamp, stamp, stamp, limit).all();
    for (const r of results) {
      try { await applyPlanChange(env, r.profile_id, { now }); out.processed++; }
      catch (e) { out.failed++; console.error("Plan maintenance failed for one brand:", e); }
    }
  } catch (e) { console.error("Plan maintenance sweep failed:", e); }
  try {
    const old = sqlTime(now - 2 * DAY), older = sqlTime(now - 14 * DAY);   // checkouts that were started but never paid (bank-transfer ones wait 14 days for you to confirm)
    await env.DB.batch([
      env.DB.prepare("DELETE FROM subscription_payments WHERE status = 'pending' AND ((method = 'card' AND created_at < ?) OR created_at < ?)").bind(old, older),
      env.DB.prepare("DELETE FROM subscriptions WHERE status = 'pending' AND created_at < ? AND id NOT IN (SELECT subscription_id FROM subscription_payments)").bind(old)
    ]);
    out.cleaned = 1;
  } catch (e) { /* tables may not exist yet */ }
  return out;
}

