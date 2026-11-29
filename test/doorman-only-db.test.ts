// No database key: the relay reaches the brain wrappers with its own harness identity token (p_token) and the
// publishable key, never a service_role or other database key (Agent OS Rules 20.4 and 20.7).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from '../src/config.js';
import { DirectBrain, HttpAosRelay } from '../src/brain.js';
import { IdentityUnavailable, brainAuth } from '../src/doorman.js';
import { writeHeartbeat } from '../src/heartbeat.js';

const PUB = 'public-key-test-not-real';
const TOKEN = 'identity-token-test-not-real';

async function withServer<T>(reply: (url: string) => string, fn: (base: string, seen: Array<{ url: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }>) => Promise<T>): Promise<T> {
  const seen: Array<{ url: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }> = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({ url: req.url ?? '', headers: req.headers, body: JSON.parse(raw) as Record<string, unknown> });
      res.setHeader('content-type', 'application/json');
      res.end(reply(req.url ?? ''));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    return await fn(`http://127.0.0.1:${(server.address() as { port: number }).port}`, seen);
  } finally {
    server.close();
  }
}

test('HttpAosRelay sends the publishable key in both headers and the identity token as p_token in the body, and nothing else secret', async () => {
  await withServer(
    (u) => (u.endsWith('aos_relay_update') ? '1' : '[]'),
    async (base, seen) => {
      const http = new HttpAosRelay({ supabaseUrl: base, publishableKey: PUB, identityToken: TOKEN });
      await http.select('cao_heartbeat', { agent: 'MUSE' }, 1);
      await http.upsert('cao_relay_lease', { name: 'claude', epoch: 1 }, 'name', 'nothing');
      await http.update('relay_pointers', { row_id: 'r' }, { state: 'delivered' });
      assert.equal(seen.length, 3);
      for (const s of seen) {
        assert.equal(s.headers.apikey, PUB);
        assert.equal(s.headers.authorization, `Bearer ${PUB}`);
        assert.equal(s.body.p_token, TOKEN);
        assert.ok(!s.url.includes(TOKEN), 'the token is never in the URL');
        for (const [k, v] of Object.entries(s.headers)) if (k !== 'authorization' && k !== 'apikey') assert.ok(!String(v).includes(TOKEN), `the token is not in header ${k}`);
      }
    },
  );
});

test('a brain error never echoes the token: BrainError carries a code and a status only', async () => {
  const server = createServer((_q, res) => {
    res.statusCode = 400;
    res.end(JSON.stringify({ message: `identity not recognised ${TOKEN}` }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const http = new HttpAosRelay({ supabaseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, publishableKey: PUB, identityToken: TOKEN });
    await assert.rejects(http.select('cao_relay_lease', {}), (e: Error) => !e.message.includes(TOKEN) && /brain http 400/.test(e.message));
  } finally {
    server.close();
  }
});

test('DirectBrain without a stub needs the url, the publishable key and the identity token (a database key is not accepted)', () => {
  assert.throws(() => new DirectBrain({ supabaseUrl: 'http://x' }), /publishableKey and identityToken/);
  assert.throws(() => new DirectBrain({ supabaseUrl: 'http://x', publishableKey: PUB }), /identityToken/);
  assert.throws(() => new DirectBrain({ supabaseUrl: 'http://x', identityToken: TOKEN }), /publishableKey/);
  assert.ok(new DirectBrain({ supabaseUrl: 'http://x', publishableKey: PUB, identityToken: TOKEN }));
});

test('brainAuth reads the identity from the keychain item nvg-doorman-identity and the public key from the environment', () => {
  const calls: string[][] = [];
  const exec = (_f: string, a: string[]): string => {
    calls.push(a);
    return `${TOKEN}\n`;
  };
  const got = brainAuth('muse', { SUPABASE_PUBLISHABLE_KEY: PUB }, { platform: 'darwin', exec });
  assert.deepEqual(got, { publishableKey: PUB, identityToken: TOKEN });
  assert.deepEqual(calls, [['find-generic-password', '-s', 'nvg-doorman-identity', '-a', 'muse', '-w']]);
  assert.throws(() => brainAuth('muse', {}, { platform: 'darwin', exec }), /SUPABASE_PUBLISHABLE_KEY not set/);
  assert.throws(() => brainAuth('claude_code', { SUPABASE_PUBLISHABLE_KEY: PUB }, { platform: 'darwin', exec: () => { throw new Error('exit 44'); } }), IdentityUnavailable);
});

test('heartbeat uses the muse identity and exits 78 (stay down) when it is not there; it never asks for a brain key', async () => {
  const write = process.stderr.write.bind(process.stderr);
  let err = '';
  process.stderr.write = ((c: string | Uint8Array) => ((err += String(c)), true)) as typeof process.stderr.write;
  try {
    const rc = await writeHeartbeat({ SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_PUBLISHABLE_KEY: PUB, CREDENTIALS_DIRECTORY: '/nonexistent' } as NodeJS.ProcessEnv);
    if (process.platform !== 'darwin') {
      assert.equal(rc, 78);
      assert.match(err, /doorman identity token unavailable \(credential, identity muse\)/);
    }
  } finally {
    process.stderr.write = write;
  }
  assert.ok(!err.includes('brain-key'));
});

test('no source or deploy file reads a database key: no brain-key credential, no cto-relay-muse keychain read, no service_role key in code', () => {
  const files: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'dist' || e.name === '.git') continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else files.push(p);
    }
  };
  for (const d of ['src', 'deploy']) walk(join(REPO_ROOT, d));
  assert.ok(files.length > 20);
  for (const f of files) {
    const text = readFileSync(f, 'utf8').split('\n').filter((l) => !/^\s*#|^\s*\/\//.test(l)).join('\n'); // code and config lines only; comments may explain the change
    assert.doesNotMatch(text, /brain-key|CRED_BRAIN|brainKey|find-generic-password -s "cto-relay-muse"|find-generic-password -s "cao-relay-muse"|LABEL_\w*_BRAIN_KEY/, f);
    assert.doesNotMatch(text, /SERVICE_ROLE|SUPABASE_SERVICE_KEY|service_role key/i, f);
  }
});

test('0004: select, upsert and update take p_token first and are open to anon; delete is service_role only; helpers are closed', () => {
  const sql = readFileSync(join(REPO_ROOT, 'supabase/migrations/0004_relay_to_aos.sql'), 'utf8');
  for (const fn of ['aos_relay_select', 'aos_relay_upsert', 'aos_relay_update']) assert.match(sql, new RegExp(`create or replace function public\\.${fn}\\(p_token text, p_table text`));
  assert.match(sql, /grant execute on function public\.aos_relay_delete\(text, jsonb\) to service_role;/);
  assert.match(sql, /public\.aos_relay_update\(text, text, jsonb, jsonb\) to anon, authenticated, service_role;/);
  assert.match(sql, /revoke all on function aos\._relay_check\(text, text\[\]\), aos\._relay_where\(text, jsonb\), aos\._relay_caller\(text\), aos\._relay_scope\(text, text, jsonb, boolean\) from public, anon, authenticated;/);
  assert.match(sql, /^begin;$/m);
  assert.match(sql, /^commit;$/m);
  assert.match(sql, /VERIFY: a token wrapper did not refuse an unknown token/);
  // hermes is AXON CAO; every identity maps to exactly one relay
  assert.match(sql, /when 'muse' then 'muse' when 'claude_code' then 'claude' when 'gemini_antigravity' then 'gemini' when 'hermes' then 'axon'/);
});
