import { makeVoiceCall } from "./lib/voice";
import { normalizeCallLanguage, type CallLanguage } from "./lib/voice-i18n";
import { TEST_CALL_KIND } from "./twilio-status";
import type { Env } from "./types";

const TEST_MESSAGES: Record<CallLanguage, (name: string) => string> = {
  en: (name) => `This is a test call from Glucoalarm. Low glucose alert calls for ${name} will come from this number. No action is needed.`,
  es: (name) => `Esta es una llamada de prueba de Glucoalarm. Las llamadas de alerta de glucosa baja de ${name} vendrán de este número. No se necesita ninguna acción.`,
  pt: (name) => `Esta é uma ligação de teste do Glucoalarm. As ligações de alerta de glicose baixa de ${name} virão deste número. Nenhuma ação é necessária.`,
};

function keysMatch(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * POST /api/ops/test-call {"subscriber_id": N}, authenticated by the
 * OPS_TEST_CALL_KEY secret. Rings one alert contact through the same path as
 * a real low call (ring timeout, machine detection, status callback, and the
 * not-reached SMS) but with a test message and nothing to acknowledge, so it
 * can never silence or alter a real alert.
 */
export async function handleTestCall(request: Request, env: Env): Promise<Response> {
  const key = request.headers.get("X-Ops-Key") ?? "";
  if (!env.OPS_TEST_CALL_KEY || !keysMatch(key, env.OPS_TEST_CALL_KEY)) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const body = await request.json<{ subscriber_id?: number }>().catch(() => ({} as { subscriber_id?: number }));
  if (!body.subscriber_id) return Response.json({ error: "subscriber_id required" }, { status: 400 });

  const sub = await env.DB
    .prepare(
      `SELECT s.phone_number, s.call_language, p.name FROM phone_subscribers s JOIN people p ON p.id = s.person_id WHERE s.id = ?`
    )
    .bind(body.subscriber_id)
    .first<{ phone_number: string; call_language: string; name: string }>();
  if (!sub) return Response.json({ error: "not found" }, { status: 404 });

  const language = normalizeCallLanguage(sub.call_language);
  const sid = await makeVoiceCall(sub.phone_number, TEST_MESSAGES[language](sub.name), null, env, language, TEST_CALL_KIND);
  return Response.json({ ok: true, sid });
}
