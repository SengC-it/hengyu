import { insertRow, selectRows, updateRow } from './supabase.mjs';
import nodemailer from 'nodemailer';
import { evaluateEmailSignalAdmission } from '../../src/model/email-signal-cutover.mjs';
import { SIGNAL_QUALITY_EVIDENCE, SIGNAL_QUALITY_POLICY } from '../../src/model/signal-quality.mjs';
import { overlappingSignalEvent } from '../../src/model/signal-entry-quality.mjs';
import { fetchFuturesBookQuote } from './market-data.mjs';

const DEFAULT_GMAIL_FROM_NAME = 'HengYu';

function sendEnabled() {
  return process.env.HENGYU_GMAIL_SEND_ENABLED === 'true';
}

function gmailFromName() {
  return String(process.env.HENGYU_GMAIL_FROM_NAME || DEFAULT_GMAIL_FROM_NAME).trim()
    || DEFAULT_GMAIL_FROM_NAME;
}

export function gmailFromHeader(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return raw;
  const match = raw.match(/<([^<>]+)>/);
  const address = (match ? match[1] : raw).trim();
  return `${gmailFromName()} <${address}>`;
}

function smtpConfigured() {
  return sendEnabled() && Boolean(
    process.env.HENGYU_GMAIL_FROM_ADDRESS &&
    process.env.HENGYU_GMAIL_TO_ADDRESS &&
    process.env.HENGYU_GMAIL_APP_PASSWORD
  );
}

function oauthConfigured() {
  return sendEnabled() && Boolean(
    process.env.HENGYU_GMAIL_CLIENT_ID &&
    process.env.HENGYU_GMAIL_CLIENT_SECRET &&
    process.env.HENGYU_GMAIL_REFRESH_TOKEN
  );
}

export function gmailStatus() {
  const enabled = sendEnabled();
  const smtp = smtpConfigured();
  const oauth = oauthConfigured();
  return {
    configured: smtp || oauth,
    enabled,
    mode: smtp ? 'smtp_app_password' : (oauth ? 'oauth' : null),
    fromName: gmailFromName()
  };
}

async function accessToken() {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.HENGYU_GMAIL_CLIENT_ID,
      client_secret: process.env.HENGYU_GMAIL_CLIENT_SECRET,
      refresh_token: process.env.HENGYU_GMAIL_REFRESH_TOKEN,
      grant_type: 'refresh_token'
    })
  });
  const data = await response.json();
  if (!response.ok || !data.access_token) throw new Error('gmail_token_failed');
  return data.access_token;
}

function base64Url(value) {
  return Buffer.from(value, 'utf8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function sendGmailViaOAuth({ from, to, subject, text }) {
  const token = await accessToken();
  const raw = [
    `From: ${gmailFromHeader(from || process.env.HENGYU_GMAIL_FROM_ADDRESS)}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'MIME-Version: 1.0',
    '',
    text
  ].join('\r\n');
  const response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ raw: base64Url(raw) })
  });
  const data = await response.json();
  if (!response.ok || !data.id) throw new Error('gmail_send_failed');
  return data.id;
}

async function sendGmailViaSmtp({ from, to, subject, text }) {
  const transporter = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 465,
    secure: true,
    auth: {
      user: process.env.HENGYU_GMAIL_FROM_ADDRESS,
      pass: process.env.HENGYU_GMAIL_APP_PASSWORD
    }
  });
  const result = await transporter.sendMail({
    from: gmailFromHeader(from || process.env.HENGYU_GMAIL_FROM_ADDRESS),
    to: to || process.env.HENGYU_GMAIL_TO_ADDRESS,
    subject,
    text
  });
  return result.messageId || result.response || 'smtp_sent';
}

export async function sendGmail({ from, to, subject, text }) {
  if (!sendEnabled()) throw new Error('gmail_not_enabled');
  if (smtpConfigured()) return sendGmailViaSmtp({ from, to, subject, text });
  if (oauthConfigured()) return sendGmailViaOAuth({ from, to, subject, text });
  throw new Error('gmail_not_enabled');
}

export function buildDispatchAdmissionAdvisory(row) {
  if (!row || typeof row !== 'object') return null;
  return {
    advisory_id: row.advisory_id,
    dedupe_key: row.dedupe_key,
    experiment_id: row.experiment_id,
    symbol: row.symbol,
    advisory_type: row.advisory_type,
    status: row.status,
    authorization_mode: row.authorization_mode,
    live_orders_enabled: row.live_orders_enabled,
    signal_at: row.signal_at,
    expires_at: row.expires_at,
    entry_reference: row.entry_reference,
    stop_reference: row.stop_reference,
    metadata: row.metadata
  };
}

export async function dispatchPendingEmails(limit = 10, {
  qualityEvidence = SIGNAL_QUALITY_EVIDENCE,
  quoteFetcher = fetchFuturesBookQuote,
  sendImpl = sendGmail,
  selectRowsImpl = selectRows,
  updateRowImpl = updateRow,
  insertRowImpl = insertRow,
  clock = Date.now
} = {}) {
  if (!sendEnabled() || (!smtpConfigured() && !oauthConfigured())) {
    throw new Error('gmail_not_enabled');
  }
  const rows = await selectRowsImpl('hengyu_email_outbox', {
    select: 'outbox_id,advisory_id,alert_level,from_address,to_address,subject,body_plain,attempts',
    filters: { status: 'eq.PENDING' },
    order: 'created_at.asc',
    limit
  });
  const results = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const attempt = Number(row.attempts || 0) + 1;
    const advisoryRows = row.advisory_id
      ? await selectRowsImpl('hengyu_advisories', {
        select: 'advisory_id,dedupe_key,experiment_id,symbol,advisory_type,status,authorization_mode,live_orders_enabled,signal_at,expires_at,entry_reference,stop_reference,metadata',
        filters: { advisory_id: `eq.${row.advisory_id}` },
        limit: 1
      })
      : [];
    const advisory = buildDispatchAdmissionAdvisory(advisoryRows?.[0] ?? null);
    let admission = evaluateEmailSignalAdmission({
      advisory, qualityEvidence, quote: null, now: clock()
    });
    // Check identity and qualification before doing any market-data or mail I/O.
    if (admission.reason === 'ENTRY_QUOTE_UNAVAILABLE') {
      const previous = await selectRowsImpl('hengyu_advisories', {
        select: 'advisory_id,dedupe_key,symbol,advisory_type,experiment_id,signal_at',
        filters: {
          experiment_id: `eq.${advisory.experiment_id}`, symbol: `eq.${advisory.symbol}`,
          advisory_type: `eq.${advisory.advisory_type}`,
          signal_at: `gte.${new Date(Date.parse(advisory.signal_at) - SIGNAL_QUALITY_POLICY.execution.modelEventLifetimeMs).toISOString()}`
        }, order: 'signal_at.asc', limit: 100
      });
      if (!Array.isArray(previous) || previous.length >= 100) admission = { allowed: false, reason: 'SIGNAL_EVENT_HISTORY_INCOMPLETE' };
      else if (overlappingSignalEvent(advisory, previous)) admission = { allowed: false, reason: 'OVERLAPPING_SIGNAL_EVENT' };
    }
    if (admission.reason !== 'ENTRY_QUOTE_UNAVAILABLE') {
      await updateRowImpl('hengyu_email_outbox', { outbox_id: `eq.${row.outbox_id}`, status: 'eq.PENDING' }, {
        status: 'SKIPPED', last_error: admission.reason
      });
      results.push({ outboxId: row.outbox_id, status: 'SKIPPED', reason: admission.reason });
      continue;
    }
    // A conditional database update gives only one dispatcher ownership of this attempt.
    const claimed = await updateRowImpl('hengyu_email_outbox', {
      outbox_id: `eq.${row.outbox_id}`, status: 'eq.PENDING', attempts: `eq.${attempt - 1}`
    }, { status: 'SENDING', attempts: attempt, last_error: null });
    if (!Array.isArray(claimed) || claimed.length !== 1) {
      results.push({ outboxId: row.outbox_id, status: 'SKIPPED', reason: 'DELIVERY_ALREADY_CLAIMED' });
      continue;
    }
    let sendingStarted = false;
    try {
      let quote = null;
      try { quote = await quoteFetcher(advisory.symbol, { clock }); } catch { /* Missing public quotes block sending. */ }
      admission = evaluateEmailSignalAdmission({ advisory, qualityEvidence, quote, now: clock() });
      if (!admission.allowed) {
        await updateRowImpl('hengyu_email_outbox', { outbox_id: `eq.${row.outbox_id}`, status: 'eq.SENDING' }, {
          status: 'SKIPPED', last_error: admission.reason
        });
        results.push({ outboxId: row.outbox_id, status: 'SKIPPED', reason: admission.reason });
        continue;
      }
      sendingStarted = true;
      const messageId = await sendImpl({
        from: row.from_address || process.env.HENGYU_GMAIL_FROM_ADDRESS,
        to: row.to_address || process.env.HENGYU_GMAIL_TO_ADDRESS,
        subject: row.subject,
        text: row.body_plain
      });
      const sentAt = new Date(clock()).toISOString();
      await insertRowImpl('hengyu_email_deliveries', {
        outbox_id: row.outbox_id,
        attempt_number: attempt,
        status: 'SENT',
        provider_message_id: messageId,
        sent_at: sentAt
      });
      const saved = await updateRowImpl('hengyu_email_outbox', { outbox_id: `eq.${row.outbox_id}`, status: 'eq.SENDING' }, {
        status: 'SENT', sent_at: sentAt, last_error: null
      });
      if (!Array.isArray(saved) || saved.length !== 1) throw new Error('delivery_state_not_saved');
      results.push({ outboxId: row.outbox_id, status: 'SENT' });
    } catch (error) {
      // SMTP/Gmail and Postgres cannot commit atomically. Never retry an uncertain send automatically.
      const reason = sendingStarted ? 'DELIVERY_OUTCOME_REQUIRES_RECONCILIATION' : 'DELIVERY_PRECHECK_FAILED';
      try {
        await updateRowImpl('hengyu_email_outbox', { outbox_id: `eq.${row.outbox_id}`, status: 'eq.SENDING' }, {
          last_error: reason, ...(sendingStarted ? {} : { status: 'SKIPPED' })
        });
      } catch { /* Keep the claimed SENDING row ineligible for another dispatch. */ }
      results.push({ outboxId: row.outbox_id, status: sendingStarted ? 'SENDING' : 'SKIPPED', reason });
    }
  }
  return results;
}
