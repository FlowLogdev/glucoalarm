import { MockDexcomClient } from "./lib/dexcom-client-mock";
import { DexcomShareClient, DexcomSessionError, DexcomRateLimitError } from "./lib/dexcom-client-share";
import type { DexcomClient, Reading } from "./lib/dexcom-client";
import { classifyAlert, classifyTier, isLowCallSilenced, isReadingActionable, isStale, isInCooldown, shouldWarnFastDrop, CRON_JITTER_GRACE_SECONDS, type AlertType, type Person } from "./lib/alerts";
import { sendWhatsApp, alertVariables, tickerVariables } from "./lib/whatsapp";
import { makeVoiceCall, callMessageFor, signalLostCallMessageFor } from "./lib/voice";
import { normalizeCallLanguage } from "./lib/voice-i18n";
import { isSubscriberActiveNow, type SubscriberSchedule } from "./lib/schedule";
import { decrypt } from "./lib/crypto";
import { sendPushToCustomer, updateMobileAlertEpisode } from "./mobile-alerts";
import { planFor, shouldAnnounceHigh } from "./lib/plans";
import { sendBackupLowAlert } from "./backup-alert";
import { logError, recordCronRun, runOpsChecks } from "./ops";
import type { Env } from "./types";

export interface PersonRow extends Person {
  dexcom_username: string;
  dexcom_password: string; // AES-GCM encrypted, see src/lib/crypto.ts
  dexcom_session_id: string | null;
  dexcom_session_expires_at: number | null;
  dexcom_backoff_until: number | null;
  dexcom_backoff_strikes: number;
  timezone: string | null;
  last_low_call_at: number | null;
  low_call_acknowledged: number;
  low_call_critical_escalated: number;
  last_glucose_ticker_at: number | null;
  ticker_interval_minutes: number;
  customer_id: string;
  /** customers.alert_plan, joined in by pollAll/restartService; see src/lib/plans.ts. */
  alert_plan?: string | null;
}

const HIGH_ALERT_TYPES = new Set<AlertType>(["warn_high", "critical_high"]);

/**
 * The last high announced in the current high episode, and whether that
 * episode reached critical. An episode is everything since the last alert
 * that wasn't a high (a recovery, a low, a lost signal).
 */
async function currentHighEpisode(
  env: Env,
  personId: string
): Promise<{ last: { type: AlertType; value_mgdl: number; sent_at: number } | null; hadCritical: boolean }> {
  const episodeStart = `COALESCE((SELECT MAX(sent_at) FROM alerts_log WHERE person_id = ?1 AND type NOT IN ('warn_high', 'critical_high', 'fast_drop_warning')), 0)`;
  const last = await env.DB
    .prepare(
      `SELECT type, value_mgdl, sent_at FROM alerts_log WHERE person_id = ?1 AND type IN ('warn_high', 'critical_high') AND sent_at > ${episodeStart} ORDER BY sent_at DESC LIMIT 1`
    )
    .bind(personId)
    .first<{ type: AlertType; value_mgdl: number; sent_at: number }>();
  const critical = await env.DB
    .prepare(`SELECT 1 FROM alerts_log WHERE person_id = ?1 AND type = 'critical_high' AND sent_at > ${episodeStart} LIMIT 1`)
    .bind(personId)
    .first();
  return { last: last ?? null, hadCritical: !!critical };
}

function trendWords(trend: string | null): string {
  return trend ? trend.replaceAll("_", " ") : "trend unknown";
}

// Re-authenticate a bit before Dexcom's ~24h session expiry rather than at it.
const SESSION_TTL_SECONDS = 23 * 60 * 60;

// After a Dexcom 429, pause polling -- retrying every 5-min cron tick kept
// the per-account limit from ever clearing (2026-10-28). Starts short because
// every minute here is a minute a real low can't be seen, and steps up only
// if the retry is limited too. A successful read resets it.
const DEXCOM_RATE_LIMIT_BACKOFF_STEPS_SECONDS = [10 * 60, 20 * 60, 30 * 60];

// Ends the backoff a little early so cron jitter can't push the retry a whole
// tick later (a 10-min pause turning into 15).
const DEXCOM_BACKOFF_JITTER_SECONDS = 45;

// Calls repeat every 5 min while low and unacknowledged (a person pressing
// 1 stops repeats at that severity or milder -- see isLowCallSilenced -- until
// the tier returns to safe).
const LOW_CALL_REPEAT_SECONDS = 5 * 60;

function formatReadingTime(recordedAt: number, timezone: string | null): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: timezone ?? "UTC",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(recordedAt * 1000));
}

/**
 * Rings every call-enabled contact at once, and independently of the WhatsApp
 * cooldown, so a skipped message can never also skip a call. One contact's
 * failure doesn't affect the others. Returns how many calls were attempted
 * and how many Twilio accepted, so a total failure can trigger the backup.
 */
async function placeLowCalls(
  person: PersonRow,
  subscribers: { phone_number: string; call_on_low: number; call_language: string }[],
  value: number,
  recordedAt: number,
  now: number,
  env: Env
): Promise<{ attempted: number; placed: number }> {
  const callable = subscribers.filter((sub) => sub.call_on_low);
  if (callable.length === 0) return { attempted: 0, placed: 0 };

  const dueForRepeat =
    !person.last_low_call_at || now - person.last_low_call_at >= LOW_CALL_REPEAT_SECONDS - CRON_JITTER_GRACE_SECONDS;
  const dueForEscalation = classifyTier(person, value) === "critical_low" && !person.low_call_critical_escalated;
  if (!dueForRepeat && !dueForEscalation) return { attempted: 0, placed: 0 };
  let placed = 0;

  const ackLevel = classifyTier(person, value) === "critical_low" ? "critical" : "warn";
  const actionUrl = `${env.PUBLIC_WORKER_URL}/api/calls/ack?person_id=${encodeURIComponent(person.id)}&ack_level=${ackLevel}`;
  const time = formatReadingTime(recordedAt, person.timezone);
  await Promise.all(
    callable.map(async (sub) => {
      const language = normalizeCallLanguage(sub.call_language);
      const callMessage = callMessageFor(person.name, value, time, language);
      try {
        await makeVoiceCall(sub.phone_number, callMessage, actionUrl, env, language);
        placed++;
      } catch (err) {
        console.error(`makeVoiceCall failed for ${person.id} -> ${sub.phone_number}:`, err);
        await logError(env, "voice", person.id, err);
      }
    })
  );

  await env.DB
    .prepare(
      `UPDATE people SET last_low_call_at = ?, low_call_critical_escalated = MAX(low_call_critical_escalated, ?) WHERE id = ?`
    )
    .bind(now, dueForEscalation ? 1 : 0, person.id)
    .run();
  return { attempted: callable.length, placed };
}

/**
 * Once per outage, when the last reading was low: says plainly that glucose is
 * unknown, and quotes no number. Nothing to acknowledge.
 */
async function placeSignalLostCalls(
  person: PersonRow,
  subscribers: { phone_number: string; call_on_low: number; call_language: string }[],
  env: Env
): Promise<void> {
  await Promise.all(
    subscribers.filter((sub) => sub.call_on_low).map(async (sub) => {
      const language = normalizeCallLanguage(sub.call_language);
      try {
        await makeVoiceCall(sub.phone_number, signalLostCallMessageFor(person.name, language), null, env, language);
      } catch (err) {
        console.error(`makeVoiceCall (signal lost) failed for ${person.id} -> ${sub.phone_number}:`, err);
        await logError(env, "voice", person.id, err);
      }
    })
  );
}

async function cacheSession(
  person: PersonRow,
  env: Env,
  sessionId: string,
  now: number
): Promise<void> {
  const expiresAt = now + SESSION_TTL_SECONDS;
  await env.DB
    .prepare(`UPDATE people SET dexcom_session_id = ?, dexcom_session_expires_at = ? WHERE id = ?`)
    .bind(sessionId, expiresAt, person.id)
    .run();
  person.dexcom_session_id = sessionId;
  person.dexcom_session_expires_at = expiresAt;
}

async function authenticate(
  person: PersonRow,
  env: Env,
  client: DexcomShareClient,
  now: number
): Promise<string> {
  const password = await decrypt(person.dexcom_password, env.DEXCOM_ENC_KEY);
  const { sessionId } = await client.authenticate(person.dexcom_username, password);
  await cacheSession(person, env, sessionId, now);
  return sessionId;
}

async function getSession(
  person: PersonRow,
  env: Env,
  client: DexcomShareClient,
  now: number
): Promise<string> {
  if (person.dexcom_session_id && person.dexcom_session_expires_at && now < person.dexcom_session_expires_at) {
    return person.dexcom_session_id;
  }
  return authenticate(person, env, client, now);
}

async function fetchDexcomReadings(
  person: PersonRow,
  env: Env,
  lastRecordedAt: number | null,
  now: number
): Promise<Reading[]> {
  const client = new DexcomShareClient(env.DEXCOM_BASE_URL, env.DEXCOM_APPLICATION_ID);
  const minutes = lastRecordedAt ? Math.ceil((now - lastRecordedAt) / 60) + 2 : 1440;

  if (person.dexcom_backoff_until && now < person.dexcom_backoff_until) {
    return [];
  }

  try {
    let readings: Reading[];
    let sessionId = await getSession(person, env, client, now);
    try {
      readings = await client.getLatestReadings(sessionId, minutes);
    } catch (err) {
      if (!(err instanceof DexcomSessionError)) throw err;
      // Cached session was rejected — re-authenticate once and retry.
      sessionId = await authenticate(person, env, client, now);
      readings = await client.getLatestReadings(sessionId, minutes);
    }
    if (person.dexcom_backoff_strikes || person.dexcom_backoff_until) {
      await env.DB
        .prepare(`UPDATE people SET dexcom_backoff_until = NULL, dexcom_backoff_strikes = 0 WHERE id = ?`)
        .bind(person.id)
        .run();
    }
    return readings;
  } catch (err) {
    if (!(err instanceof DexcomRateLimitError)) throw err;
    const steps = DEXCOM_RATE_LIMIT_BACKOFF_STEPS_SECONDS;
    const backoff = steps[Math.min(person.dexcom_backoff_strikes, steps.length - 1)];
    console.error(`Dexcom rate-limited ${person.id}, backing off ${backoff}s:`, err);
    await logError(env, "dexcom", person.id, err);
    // The session stays cached: a 429 doesn't invalidate it, and logging in
    // again would only add requests while we're being limited.
    await env.DB
      .prepare(`UPDATE people SET dexcom_backoff_until = ?, dexcom_backoff_strikes = dexcom_backoff_strikes + 1 WHERE id = ?`)
      .bind(now + backoff - DEXCOM_BACKOFF_JITTER_SECONDS, person.id)
      .run();
    return [];
  }
}

async function fetchNewReadings(
  person: PersonRow,
  env: Env,
  lastRecordedAt: number | null,
  now: number
): Promise<Reading[]> {
  let readings: Reading[];

  if (env.DEXCOM_MODE === "dexcom") {
    readings = await fetchDexcomReadings(person, env, lastRecordedAt, now);
  } else {
    const client: DexcomClient = new MockDexcomClient();
    const lastValue = await env.DB
      .prepare(`SELECT value_mgdl FROM readings WHERE person_id = ? ORDER BY recorded_at DESC LIMIT 1`)
      .bind(person.id)
      .first<{ value_mgdl: number }>();
    readings = [(client as MockDexcomClient).nextReading(lastValue?.value_mgdl ?? null)];
  }

  return readings.filter((r) => r.timestamp > (lastRecordedAt ?? 0));
}

export async function pollPerson(person: PersonRow, env: Env, now: number): Promise<void> {
  const lastReading = await env.DB
    .prepare(
      `SELECT value_mgdl, trend, recorded_at, received_at FROM readings WHERE person_id = ? ORDER BY recorded_at DESC LIMIT 1`
    )
    .bind(person.id)
    .first<{ value_mgdl: number; trend: string; recorded_at: number; received_at: number }>();

  // A Dexcom failure must not abort the poll -- treating it as "no new
  // readings" lets the stale check below fire signal_lost, so caregivers
  // hear that monitoring is down instead of getting silence.
  let newReadings: Reading[];
  try {
    newReadings = await fetchNewReadings(person, env, lastReading?.recorded_at ?? null, now);
  } catch (err) {
    console.error(`fetchNewReadings failed for ${person.id}:`, err);
    await logError(env, "dexcom", person.id, err);
    newReadings = [];
  }

  // OR IGNORE + the unique (person_id, recorded_at) index (migration 0033):
  // a manual restart racing the cron would otherwise store the backlog twice.
  for (const r of newReadings) {
    await env.DB
      .prepare(
        `INSERT OR IGNORE INTO readings (person_id, value_mgdl, trend, recorded_at, received_at) VALUES (?, ?, ?, ?, ?)`
      )
      .bind(person.id, r.value, r.trend, r.timestamp, now)
      .run();
  }

  if (newReadings.length === 0 && !lastReading) return; // no data at all yet

  const latest = newReadings[newReadings.length - 1] ?? null;
  const value = latest?.value ?? lastReading!.value_mgdl;
  const trend = latest?.trend ?? lastReading?.trend ?? null;
  const recordedAt = latest?.timestamp ?? lastReading!.recorded_at;
  const lastReceivedAt = latest ? now : lastReading!.received_at;

  const lastAlert = await env.DB
    .prepare(
      `SELECT type, sent_at FROM alerts_log WHERE person_id = ? ORDER BY sent_at DESC LIMIT 1`
    )
    .bind(person.id)
    .first<{ type: AlertType; sent_at: number }>();

  // Everything below that speaks about glucose as current checks this.
  // `value` falls back to the last stored reading, however old, when Dexcom
  // returns nothing.
  const readingActionable = isReadingActionable(now, recordedAt);

  // An outage ends the episode: a press-1 from before it says nothing about
  // whatever new data shows, so calls start over on the first real reading.
  if (!readingActionable && (person.low_call_acknowledged || person.low_call_critical_escalated || person.last_low_call_at)) {
    await env.DB
      .prepare(`UPDATE people SET low_call_acknowledged = 0, low_call_critical_escalated = 0, last_low_call_at = NULL WHERE id = ?`)
      .bind(person.id)
      .run();
    person.low_call_acknowledged = 0;
    person.low_call_critical_escalated = 0;
    person.last_low_call_at = null;
  }

  let alertType: AlertType | null = null;

  if (isStale(now, lastReceivedAt, person.stale_minutes)) {
    // One "no signal" message per outage, then quiet until Dexcom has data
    // again (signal_restored below). Repeating it every 15 min spent Twilio
    // credit telling caregivers what they already knew. Every alert during
    // an outage is signal_lost, so the latest alert being one means this
    // outage was already announced.
    alertType = lastAlert?.type === "signal_lost" ? null : "signal_lost";
  } else if (readingActionable) {
    alertType = classifyAlert(person, value, lastAlert?.type ?? null);
    if (!alertType && lastAlert?.type === "signal_lost") {
      alertType = "signal_restored";
    }
  }

  const tier = classifyTier(person, value);
  const plan = planFor(person.alert_plan);
  const isLowTier = tier === "warn_low" || tier === "critical_low";

  // Native notifications are a separate acknowledgement workflow from
  // WhatsApp/SMS/voice. This must run even when the normal message cooldown
  // says there is no new alert, so an unacknowledged mobile episode repeats.
  await updateMobileAlertEpisode(env, person, value, trend, recordedAt, now);

  const lowCallAcknowledged = person.low_call_acknowledged;

  // Reset low-call escalation state as soon as we're back in a safe tier,
  // regardless of whether a "recovered" message also happens to fire this
  // poll -- otherwise a future low episode could inherit a stale
  // acknowledgment and silently skip calling.
  if (!isLowTier && (person.low_call_acknowledged || person.low_call_critical_escalated)) {
    await env.DB
      .prepare(`UPDATE people SET low_call_acknowledged = 0, low_call_critical_escalated = 0 WHERE id = ?`)
      .bind(person.id)
      .run();
    person.low_call_acknowledged = 0;
    person.low_call_critical_escalated = 0;
  }

  const allSubscribers = await env.DB
    .prepare(
      `SELECT phone_number, call_on_low, call_language, whatsapp_enabled, active_start_minute, active_end_minute, active_days FROM phone_subscribers WHERE person_id = ? ORDER BY call_priority ASC`
    )
    .bind(person.id)
    .all<{ phone_number: string; call_on_low: number; call_language: string; whatsapp_enabled: number } & SubscriberSchedule>();

  // Schedule only gates outbound pushes (alerts/ticker/calls) -- it never
  // affects the WhatsApp/voice bots, a caregiver can always ask on demand.
  const timezone = person.timezone ?? "UTC";
  const subscribers = {
    results: allSubscribers.results.filter((sub) => isSubscriberActiveNow(sub, timezone, now)),
  };

  // The reading's actual time, not "now" -- otherwise a repeated alert on a
  // stale value looks like fresh data is still arriving every cooldown tick.
  const time = formatReadingTime(recordedAt, person.timezone);

  // A critical reading inside a batch outranks a milder latest value, so a
  // drop to 49 that's already rising to 80 still breaks through a warn ack.
  const recentLows = newReadings.filter((r) => r.value < person.safe_low && isReadingActionable(now, r.timestamp));
  const current = isLowTier && readingActionable ? { value, timestamp: recordedAt } : undefined;
  const callReading =
    (tier === "critical_low" ? current : undefined) ??
    recentLows.filter((r) => classifyTier(person, r.value) === "critical_low").pop() ??
    current ??
    recentLows.pop();
  if (callReading && !isLowCallSilenced(lowCallAcknowledged, classifyTier(person, callReading.value))) {
    const calls = await placeLowCalls(person, subscribers.results, callReading.value, callReading.timestamp, now, env);
    if (calls.attempted > 0 && calls.placed === 0) {
      await sendBackupLowAlert(env, person, callReading.value, formatReadingTime(callReading.timestamp, person.timezone), now);
    }
  }

  if (alertType === "signal_lost" && lastAlert?.type !== "signal_lost" && isLowTier) {
    await placeSignalLostCalls(person, subscribers.results, env);
  }

  if (!alertType) {
    // Out-of-range tiers already resend via messageFor() every poll through
    // the cooldown below -- only the safe tier needs an explicit ticker so
    // recipients see a live number instead of silence between tier changes.
    if (tier === "safe" && readingActionable) {
      // Early heads-up for a brisk decline while still technically safe --
      // fires independently of the ticker's schedule/cooldown, since this
      // is time-sensitive in a way a routine check-in isn't.
      if (trend && shouldWarnFastDrop(person, value, trend)) {
        const lastFastDropAlert = await env.DB
          .prepare(`SELECT sent_at FROM alerts_log WHERE person_id = ? AND type = 'fast_drop_warning' ORDER BY sent_at DESC LIMIT 1`)
          .bind(person.id)
          .first<{ sent_at: number }>();
        if (!isInCooldown(now, "fast_drop_warning", lastFastDropAlert?.sent_at ?? null)) {
          const fastDropVariables = alertVariables("fast_drop_warning", person.name, value, trend, person.stale_minutes, time);
          for (const sub of subscribers.results) {
            if (!sub.whatsapp_enabled) continue;
            try {
              await sendWhatsApp(sub.phone_number, fastDropVariables, env);
            } catch (err) {
              console.error(`sendWhatsApp (fast_drop_warning) failed for ${person.id} -> ${sub.phone_number}:`, err);
              await logError(env, "whatsapp", person.id, err);
            }
          }
          await env.DB
            .prepare(`INSERT INTO alerts_log (person_id, type, value_mgdl, sent_at) VALUES (?, 'fast_drop_warning', ?, ?)`)
            .bind(person.id, value, now)
            .run();
        }
      }

      const tickerIntervalSeconds = person.ticker_interval_minutes * 60;
      const dueForTicker =
        !person.last_glucose_ticker_at ||
        now - person.last_glucose_ticker_at >= tickerIntervalSeconds - CRON_JITTER_GRACE_SECONDS;
      if (dueForTicker && plan.routineChannel === "push") {
        // Free app push instead of a paid WhatsApp per contact per update.
        await sendPushToCustomer(
          env,
          person.customer_id,
          `📊 ${person.name}: ${value} mg/dL`,
          `In range, ${trendWords(trend)}. Recorded ${time}.`,
          { type: "glucose_update", personId: person.id },
          { includeSuperAdmins: false }
        );
        await env.DB
          .prepare(`UPDATE people SET last_glucose_ticker_at = ? WHERE id = ?`)
          .bind(now, person.id)
          .run();
      } else if (dueForTicker) {
        const variables = tickerVariables(person.name, value, trend, time);
        let sentAnyone = false;
        for (const sub of subscribers.results) {
          if (!sub.whatsapp_enabled) continue;
          try {
            await sendWhatsApp(sub.phone_number, variables, env);
            sentAnyone = true;
          } catch (err) {
            console.error(`sendWhatsApp (ticker) failed for ${person.id} -> ${sub.phone_number}:`, err);
            await logError(env, "whatsapp", person.id, err);
          }
        }
        // Only advance the cooldown on at least one real success -- a total
        // failure (e.g. Twilio outage) should retry next poll (5 min), not
        // silently wait out the full 20-min window with nothing delivered.
        if (sentAnyone) {
          await env.DB
            .prepare(`UPDATE people SET last_glucose_ticker_at = ? WHERE id = ?`)
            .bind(now, person.id)
            .run();
        }
      }
    }
    return;
  }

  const lastSameTypeAlert = await env.DB
    .prepare(
      `SELECT sent_at FROM alerts_log WHERE person_id = ? AND type = ? ORDER BY sent_at DESC LIMIT 1`
    )
    .bind(person.id, alertType)
    .first<{ sent_at: number }>();

  if (isInCooldown(now, alertType, lastSameTypeAlert?.sent_at ?? null)) return;

  // Plans that don't repeat highs over WhatsApp (src/lib/plans.ts): a high
  // up to critical_high goes to app push; a critical high goes to WhatsApp
  // only when it starts, climbs 30+, or every 30 min. Lows never come here.
  if (plan.highs === "critical_only") {
    const logAlert = () =>
      env.DB
        .prepare(`INSERT INTO alerts_log (person_id, type, value_mgdl, sent_at) VALUES (?, ?, ?, ?)`)
        .bind(person.id, alertType, value, now)
        .run();

    if (HIGH_ALERT_TYPES.has(alertType)) {
      const episode = await currentHighEpisode(env, person.id);
      if (!shouldAnnounceHigh(alertType, value, episode.last, now, CRON_JITTER_GRACE_SECONDS)) return;
      const critical = alertType === "critical_high";
      await sendPushToCustomer(
        env,
        person.customer_id,
        `${critical ? "🚨 HIGH" : "⚠️ High"}: ${person.name} ${value} mg/dL`,
        `${trendWords(trend)}. Recorded ${time}.`,
        { type: "high_glucose", personId: person.id },
        { includeSuperAdmins: false }
      );
      if (!critical) {
        await logAlert();
        return;
      }
      // Critical: also WhatsApp below.
    } else if (alertType === "recovered" && lastAlert && HIGH_ALERT_TYPES.has(lastAlert.type)) {
      const episode = await currentHighEpisode(env, person.id);
      await sendPushToCustomer(
        env,
        person.customer_id,
        `✅ ${person.name} back in range: ${value} mg/dL`,
        `Recorded ${time}.`,
        { type: "glucose_update", personId: person.id },
        { includeSuperAdmins: false }
      );
      // Close the loop on WhatsApp only if this episode was announced there.
      if (!episode.hadCritical) {
        await logAlert();
        return;
      }
    }
  }

  // The WhatsApp template reads "Current glucose reading is {{3}}", which a
  // lost signal can't honestly fill in. {{5}} still shows when data stopped.
  const variables = alertType === "signal_lost"
    ? alertVariables(alertType, person.name, null, null, person.stale_minutes, time)
    : alertVariables(alertType, person.name, value, trend, person.stale_minutes, time);

  let alertsAttempted = 0;
  let alertsSent = 0;
  for (const sub of subscribers.results) {
    if (!sub.whatsapp_enabled) continue;
    alertsAttempted++;
    try {
      await sendWhatsApp(sub.phone_number, variables, env);
      alertsSent++;
    } catch (err) {
      // Don't let one bad number block the rest, or skip alerts_log below
      // and cause a resend storm next cron run.
      console.error(`sendWhatsApp failed for ${person.id} -> ${sub.phone_number}:`, err);
      await logError(env, "whatsapp", person.id, err);
    }
  }

  if ((alertType === "warn_low" || alertType === "critical_low") && alertsAttempted > 0 && alertsSent === 0) {
    await sendBackupLowAlert(env, person, value, time, now);
  }

  await env.DB
    .prepare(`INSERT INTO alerts_log (person_id, type, value_mgdl, sent_at) VALUES (?, ?, ?, ?)`)
    .bind(person.id, alertType, value, now)
    .run();
}

export async function pollAll(env: Env): Promise<void> {
  const now = Math.floor(Date.now() / 1000);
  const startedMs = Date.now();
  let errors = 0;
  // Only poll/message/call for customers whose subscription is active --
  // a canceled or past-due subscription stops costing Twilio money without
  // deleting the customer's data (they keep it if they resubscribe).
  const people = await env.DB
    .prepare(
      `SELECT people.*, customers.alert_plan AS alert_plan FROM people JOIN customers ON customers.id = people.customer_id WHERE customers.subscription_status = 'active' AND customers.is_app_review_demo = 0`
    )
    .all<PersonRow>();
  for (const person of people.results) {
    try {
      await pollPerson(person, env, now);
    } catch (err) {
      // One person's Dexcom/DB failure (bad session, network blip) shouldn't
      // stop the other person from being polled this cycle.
      console.error(`pollPerson failed for ${person.id}:`, err);
      await logError(env, "poll", person.id, err);
      errors++;
    }
  }

  try {
    await runOpsChecks(env, now);
  } catch (err) {
    console.error("runOpsChecks failed:", err);
  }
  await recordCronRun(env, now, Date.now() - startedMs, people.results.length, errors);
}
