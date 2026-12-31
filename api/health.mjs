import { sendJson, methodAllowed } from './_lib/http.mjs';
import { hasSupabaseConfig, supabaseConfigStatus } from './_lib/supabase.mjs';
import { safetyEnvelope } from './_lib/safety.mjs';
import { gmailStatus } from './_lib/gmail.mjs';
import { EMAIL_SIGNAL_CUTOVER_CONFIG } from '../src/model/email-signal-cutover-config.mjs';
import { evaluateSignalQuality } from '../src/model/signal-quality.mjs';

export default function handler(request, response) {
  if (request.method !== 'GET') return methodAllowed(response, ['GET']);
  const gmail = gmailStatus();
  sendJson(response, 200, {
    status: hasSupabaseConfig() ? 'ok' : 'degraded',
    emailCandidateStrategy: EMAIL_SIGNAL_CUTOVER_CONFIG.strategyId,
    emailSignalQuality: evaluateSignalQuality(),
    ...safetyEnvelope(),
    supabase: supabaseConfigStatus(),
    gmailConfigured: gmail.configured,
    gmail,
    ingestConfigured: Boolean(process.env.HENGYU_INGEST_SECRET)
  });
}
