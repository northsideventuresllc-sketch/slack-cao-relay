// insertFireRow handles a brain error cleanly (gate try 2, D1): the run is kept in the ledger, no raw error leaves, a refusal alerts once with ids only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BrainError, DirectBrain, type AosRelayApi } from '../src/brain.js';
import { FireLedger } from '../src/ledger.js';
import { FakeClock, testRegistry } from './helpers.js';

function insertRig(err: Error | null) {
  const reg = testRegistry();
  const claude = reg.caos.find((c) => c.key === 'claude')!;
  const alerts: Array<{ fireId: string; reason: string }> = [];
  let fail = err;
  const upserts: unknown[] = [];
  const relay: AosRelayApi = {
    async select() {
      return [];
    },
    async upsert(_t, row) {
      if (fail) throw fail;
      upserts.push(row);
      return [row];
    },
    async update() {
      return 0; // the pointer is not there yet, so the sync writes it whole
    },
  };
  const brain = new DirectBrain({
    relay,
    ledger: new FireLedger(null),
    clock: new FakeClock().now,
    randomHex: () => 'ab12',
    directory: { slackDomain: reg.workspace.domain, caoBotsChannelId: reg.caoBotsChannelId, caos: reg.caos },
    onNoPointer: (i) => alerts.push(i),
  });
  const row = () =>
    brain.insertFireRow({
      toAgent: claude.agentName,
      fromAgent: 'MUSE',
      toHarness: 'claude',
      firedAt: new Date().toISOString(),
      evidence: { v: 0, cao: 'claude', task_hash: 'h', norm_hash: 'n', idem_key: 'k', epoch: 1, slack: { channel_id: claude.channelId, ts: '1762400000.000100', permalink: null } },
    });
  return { brain, row, alerts, upserts, heal: () => { fail = null; } };
}

test('insertFireRow: a down or slow brain keeps the run, the pointer is pushed later, no raw error and no alert', async () => {
  for (const e of [new BrainError('timeout', null), new BrainError('unreachable', null), new BrainError('http', 503), new BrainError('http', 429)]) {
    const r = insertRig(e);
    const row = await r.row();
    assert.match(row.id, /^relay-/);
    assert.equal(r.alerts.length, 0);
    r.heal();
    assert.equal(await r.brain.syncPointers!(), 1);
    assert.equal(r.upserts.length, 1);
  }
});

test('insertFireRow: a refusal (4xx) keeps the run and raises one alert with ids and a reason only', async () => {
  const r = insertRig(new BrainError('http', 400));
  const row = await r.row();
  assert.deepEqual(r.alerts, [{ fireId: row.id, reason: 'pointer-refused-400' }]);
});
