import { verifyTwilioSignature } from "./lib/twilio-verify";
import { updateMessageStatus } from "./lib/message-log";
import { sendWhatsApp } from "./lib/whatsapp";
import { logError } from "./ops";
import type { Env } from "./types";

const FAILED_STATUSES = new Set(["failed", "undelivered", "busy", "no-answer", "canceled"]);
const UNREACHED_CALL_STATUSES = new Set(["failed", "busy", "no-answer", "canceled"]);

// A "completed" call this short ended before the message could be heard --
// the 2026-12-13 low calls "completed" in ~13s counting ringing, picked up by
// call screening rather than a person.
const MIN_HEARD_CALL_SECONDS = 8;

// One WhatsApp per contact per this window while their low calls keep missing
// them; calls themselves still repeat every 5 minutes.
const UNREACHED_NOTICE_THROTTLE_SECONDS = 15 * 60;

export const TEST_CALL_KIND = "test call";
// {{1}} of the approved glucose_alert_v2 template; also message_log.kind,
// which the throttle matches on.
const UNREACHED_LABEL = "📞 LOW ALERT CALL DID NOT REACH YOU";
const TEST_UNREACHED_LABEL = "📞 TEST CALL DID NOT REACH YOU";

/**
 * Whether a finished call never reached a person: unanswered, busy, failed,
 * a fax, or hung up before the message could play. Twilio's machine
 * detection alone is not trusted -- it labelled a person who answered and
 * heard the whole test message as "machine_start" (2026-12-15), so a machine
 * verdict on a call long enough to hear the message doesn't count as a miss.
 * Pure, for testing.
 */
export function callNotReached(status: string, answeredBy: string | null, duration: number | null): boolean {
  if (UNREACHED_CALL_STATUSES.has(status)) return true;
  if (status !== "completed") return false;
  if (answeredBy === "fax") return true;
  return duration !== null && duration < MIN_HEARD_CALL_SECONDS;
}

/**
 * Twilio StatusCallback for every outbound message/call (set in
 * src/lib/whatsapp.ts and src/lib/voice.ts). Public by necessity, verified
 * by Twilio's request signature like /api/calls/ack. A failed delivery is
 * also written to error_log so the /admin diagnosis sees its error code
 * (e.g. 63016 outside the WhatsApp 24h window). A low-glucose call that never
 * reached a person is logged and followed by a WhatsApp to that contact.
 */
export async function handleTwilioStatus(request: Request, env: Env): Promise<Response> {
  const params = Object.fromEntries(new URLSearchParams(await request.text()));
  const valid = await verifyTwilioSignature(env.TWILIO_AUTH, request.url, params, request.headers.get("X-Twilio-Signature"));
  if (!valid) {
    console.error("handleTwilioStatus: invalid Twilio signature");
    return new Response("forbidden", { status: 403 });
  }

  const sid = params.MessageSid ?? params.CallSid;
  const status = params.MessageStatus ?? params.CallStatus;
  if (!sid || !status) return new Response("ok");

  const errorCode = params.ErrorCode || null;
  const errorMessage = params.ErrorMessage || null;
  const isCall = !params.MessageSid && !!params.CallSid;
  const duration = isCall && params.CallDuration ? Number(params.CallDuration) : null;
  const answeredBy = isCall ? params.AnsweredBy || null : null;
  await updateMessageStatus(env, sid, status, errorCode, errorMessage, { duration, answeredBy });

  const row = await env.DB
    .prepare(`SELECT channel, kind FROM message_log WHERE twilio_sid = ?`)
    .bind(sid)
    .first<{ channel: string; kind: string | null }>();

  if (FAILED_STATUSES.has(status)) {
    // message_log knows whether a Message was WhatsApp or SMS.
    const channel = isCall ? "voice" : row?.channel === "sms" ? "sms" : "whatsapp";
    const source = isCall ? "voice" : "whatsapp";
    await logError(env, source, null, `Twilio ${channel} ${status} to ${params.To ?? "unknown"} (sid ${sid})${errorCode ? `, error ${errorCode}` : ""}${errorMessage ? `: ${errorMessage}` : ""}`);
  }

  if (isCall && params.To) {
    await handleUnreachedLowCall(env, sid, params.To, row?.kind ?? null, status, answeredBy, duration);
  }
  return new Response("ok");
}

async function handleUnreachedLowCall(
  env: Env,
  sid: string,
  to: string,
  kind: string | null,
  status: string,
  answeredBy: string | null,
  duration: number | null
): Promise<void> {
  if (!callNotReached(status, answeredBy, duration)) return;
  const isTest = kind === TEST_CALL_KIND;
  if (kind !== "low glucose call" && !isTest) return;
  try {
    // no-answer etc. is already in error_log via FAILED_STATUSES above.
    if (status === "completed") {
      await logError(env, "voice", null, `${isTest ? "Test" : "Low"} call to ${to} not reached by a person (answered_by ${answeredBy ?? "unknown"}, ${duration ?? "?"}s, sid ${sid})`);
    }

    const label = isTest ? TEST_UNREACHED_LABEL : UNREACHED_LABEL;
    const now = Math.floor(Date.now() / 1000);
    const recent = await env.DB
      .prepare(`SELECT 1 FROM message_log WHERE channel = 'whatsapp' AND to_number = ? AND kind = ? AND created_at > ? LIMIT 1`)
      .bind(to, label, now - UNREACHED_NOTICE_THROTTLE_SECONDS)
      .first();
    if (recent) return;

    // The template quotes a person and reading; use the latest for whoever
    // this number is an alert contact of.
    const latest = await env.DB
      .prepare(
        `SELECT p.name, p.timezone, r.value_mgdl, r.trend, r.recorded_at
         FROM phone_subscribers s JOIN people p ON p.id = s.person_id
         LEFT JOIN readings r ON r.id = (SELECT id FROM readings WHERE person_id = p.id ORDER BY recorded_at DESC LIMIT 1)
         WHERE s.phone_number = ? AND s.call_on_low = 1 LIMIT 1`
      )
      .bind(to)
      .first<{ name: string; timezone: string | null; value_mgdl: number | null; trend: string | null; recorded_at: number | null }>();

    const time = latest?.recorded_at
      ? new Intl.DateTimeFormat("en-US", { timeZone: latest.timezone ?? "UTC", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(latest.recorded_at * 1000))
      : "n/a";
    await sendWhatsApp(
      to,
      {
        "1": label,
        "2": latest?.name ?? "your patient",
        "3": latest?.value_mgdl != null ? String(latest.value_mgdl) : "n/a",
        "4": latest?.trend ?? "n/a",
        "5": time,
      },
      env
    );
  } catch (err) {
    console.error("handleUnreachedLowCall failed:", err);
    await logError(env, "voice", null, err);
  }
}
