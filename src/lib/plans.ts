import type { AlertType } from "./alerts";

/**
 * What a customer's plan changes. Lows are never on this list: low WhatsApps,
 * low calls, critical-low escalation, fast-drop warnings, signal-lost and the
 * Twilio-failure backup work the same on every plan.
 *
 * Cost (30 days of Felipe's real readings, ~1 cent per WhatsApp): routine
 * WhatsApp updates every 5 min plus highs repeated every 5 min cost ~$92 per
 * alert phone a month; push routine updates and the "highs" policy below
 * cost ~$12.60.
 */
export type AlertPlan = "essential" | "family" | "close_watch";

export interface PlanPolicy {
  label: string;
  maxContacts: number;
  /** In-range updates: free app push, or WhatsApp to every contact (paid per message). */
  routineChannel: "push" | "whatsapp";
  /**
   * "repeat": every high reading resends WhatsApp on the 5-min cooldown.
   * "critical_only": highs up to critical_high go to app push only; critical
   * highs go to WhatsApp when they start, climb 30+ mg/dL, or every 30 min.
   */
  highs: "repeat" | "critical_only";
}

export const PLANS: Record<AlertPlan, PlanPolicy> = {
  essential: { label: "Essential", maxContacts: 2, routineChannel: "push", highs: "critical_only" },
  family: { label: "Family", maxContacts: 4, routineChannel: "push", highs: "critical_only" },
  close_watch: { label: "Close watch", maxContacts: 5, routineChannel: "whatsapp", highs: "repeat" },
};

/**
 * A row loaded without the customers join has no plan: treat it as the
 * pre-plans behaviour rather than silently downgrading someone's alerts.
 */
export function planFor(plan: string | null | undefined): PlanPolicy {
  return PLANS[(plan ?? "close_watch") as AlertPlan] ?? PLANS.close_watch;
}

export function isAlertPlan(value: unknown): value is AlertPlan {
  return typeof value === "string" && value in PLANS;
}

const HIGH_REMINDER_SECONDS = 30 * 60;
const HIGH_CLIMB_MGDL = 30;

/**
 * For "critical_only" plans: whether this high reading is worth announcing,
 * given the last high announced in the same episode (null when the episode
 * is new). Announces the start, a step up from high to critical, a climb of
 * 30+ mg/dL since the last announcement, and a reminder every 30 minutes.
 * `graceSeconds` absorbs cron jitter, like isInCooldown. Pure, for testing.
 */
export function shouldAnnounceHigh(
  alertType: AlertType,
  value: number,
  lastHigh: { type: AlertType; value_mgdl: number; sent_at: number } | null,
  now: number,
  graceSeconds: number
): boolean {
  if (!lastHigh) return true;
  if (alertType === "critical_high" && lastHigh.type === "warn_high") return true;
  if (value >= lastHigh.value_mgdl + HIGH_CLIMB_MGDL) return true;
  return now - lastHigh.sent_at >= HIGH_REMINDER_SECONDS - graceSeconds;
}
