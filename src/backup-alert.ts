import { sendPushToCustomer } from "./mobile-alerts";
import { getOpsState, setOpsState, logError } from "./ops";
import { sendEmail } from "./lib/resend";
import { escapeXml } from "./lib/voice";
import type { Env } from "./types";

// Twilio being down must not silence a low (2026-12-14: the account was
// inactive for 12.5h, a 54 mg/dL low went to nobody). When every Twilio
// call/WhatsApp for a low fails, alert through channels that don't depend on
// Twilio: the mobile app's push notifications and email.
const PUSH_REPEAT_SECONDS = 5 * 60 - 45; // every poll while it lasts
const EMAIL_REPEAT_SECONDS = 15 * 60;

export async function sendBackupLowAlert(
  env: Env,
  person: { id: string; name: string; customer_id: string | null },
  value: number,
  time: string,
  now: number
): Promise<void> {
  try {
    const pushKey = `backup_alert:push:${person.id}`;
    const emailKey = `backup_alert:email:${person.id}`;
    const title = `LOW glucose: ${person.name} ${value} mg/dL`;
    const body = `${person.name} is ${value} mg/dL (recorded ${time}). Glucoalarm phone calls and WhatsApp are failing right now, so check on ${person.name} directly.`;

    if (now - Number((await getOpsState(env, pushKey)) ?? 0) >= PUSH_REPEAT_SECONDS) {
      const sent = await sendPushToCustomer(env, person.customer_id, title, body, { type: "backup_low_alert", personId: person.id });
      await setOpsState(env, pushKey, String(now), now);
      await logError(env, "poll", person.id, `Twilio alerts failed for a low (${value}); backup push sent to ${sent} device(s)`);
    }

    if (now - Number((await getOpsState(env, emailKey)) ?? 0) >= EMAIL_REPEAT_SECONDS) {
      const admins = await env.DB
        .prepare(`SELECT DISTINCT email FROM admins WHERE customer_id = ? AND email IS NOT NULL AND email != ''`)
        .bind(person.customer_id)
        .all<{ email: string }>();
      for (const { email } of admins.results) {
        try {
          await sendEmail(env, email, title, `<p><strong>${escapeXml(body)}</strong></p><p>This is a backup alert sent because Glucoalarm could not place phone calls or send WhatsApp messages.</p>`);
        } catch (err) {
          await logError(env, "poll", person.id, err);
        }
      }
      await setOpsState(env, emailKey, String(now), now);
    }
  } catch (err) {
    console.error("sendBackupLowAlert failed:", err);
    await logError(env, "poll", person.id, err);
  }
}
