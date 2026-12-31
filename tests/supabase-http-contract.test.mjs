import test from 'node:test';
import assert from 'node:assert/strict';

test('PostgREST sends the UUID contract, deduplication preference and atomic claim filters over the actual HTTP adapter', async () => {
  const names = ['HENGYU_SUPABASE_URL', 'HENGYU_SUPABASE_SECRET_KEY'];
  const previous = names.map(key => process.env[key]);
  const originalFetch = globalThis.fetch;
  const calls = [];
  process.env.HENGYU_SUPABASE_URL = 'https://fixture.example.invalid';
  process.env.HENGYU_SUPABASE_SECRET_KEY = 'local-fixture-key';
  globalThis.fetch = async (url, options) => {
    assert.equal(url.origin, 'https://fixture.example.invalid');
    calls.push({ url, options });
    return { ok: true, text: async () => '[]' };
  };
  try {
    // A distinct module instance reads only the explicit fixture configuration.
    const db = await import('../api/_lib/supabase.mjs?signal-quality-http-fixture');
    const advisory = { advisory_id: '22222222-2222-8222-8222-222222222222', status: 'ACTIVE', dedupe_key: 'event' };
    await db.insertRow('hengyu_advisories', advisory, { onConflict: 'dedupe_key' });
    const claimed = await db.updateRow('hengyu_email_outbox', { outbox_id: 'eq.fixture', status: 'eq.PENDING', attempts: 'eq.0' }, { status: 'SENDING', attempts: 1 });
    assert.deepEqual(JSON.parse(calls[0].options.body), advisory);
    assert.equal(calls[0].url.searchParams.get('on_conflict'), 'dedupe_key');
    assert.match(calls[0].options.headers.Prefer, /resolution=ignore-duplicates/);
    assert.equal(calls[1].options.method, 'PATCH');
    assert.equal(calls[1].url.searchParams.get('status'), 'eq.PENDING');
    assert.equal(calls[1].url.searchParams.get('attempts'), 'eq.0');
    assert.equal(calls[1].options.headers.Prefer, 'return=representation');
    assert.deepEqual(claimed, []);
  } finally {
    globalThis.fetch = originalFetch;
    names.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; });
  }
});
