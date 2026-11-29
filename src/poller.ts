// The mini poller (D4/D6/D7): a 1-minute cron ON THE MINI.
// - Curls the VM health endpoints (http://<vm-lan>:9101/health …9104).
// - Offline rule: Muse CAO is offline when its cao_heartbeat row is older than
//   30 minutes (detection); the alert fires at 45 minutes (3 missed writes).
// - Failover is detected when the VM's Muse health endpoint does not answer for
//   3 consecutive 1-minute polls AND the heartbeat is older than 30 minutes.
//   On failover with Muse CAO offline, the poller itself writes the
//   alert for Claude CAO.
// - Alert transport: the local file /var/lib/cao-relay/mini/alerts.jsonl (read by Claude CAO
//   at the next morning check-in). No brain row: the old comms table is retired.
// - Dead-owner fallback (D5 §6): while the Muse relay program is down, the
//   poller runs the close-out sweep every 6 hours with the REDUCED test
//   (prongs (b)+(c) only — prong (a) skipped; R7-NEW-4).
// - Its own liveness: a cao_heartbeat row, agent MINI-POLLER, every run (R7-NEW-5).
// Secrets arrive on stdin as JSON from the mini's login keychain — never argv/env/disk.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { WebClient, LogLevel } from '@slack/web-api';
import { DirectBrain, type BrainApi } from './brain.js';
import { DOORMAN_JOB, HttpDoorman, IdentityUnavailable, brainAuth, readIdentityToken, relaySecretNames } from './doorman.js';
import { caoEntry, loadRegistry, type Registry } from './config.js';
import { withLegacyEnv } from './legacy.js';
import { assertBotTokenShape } from './slackguard.js';
import { MuseDuties, POLLER_AGENT } from './sweep.js';
import type { Poster } from './poster.js';
import { appendLineCapped, writeFileAtomicSync } from './util/durable.js';
import { createLogger } from './util/log.js';
import { HOUR, MIN } from './util/time.js';

export const OFFLINE_DETECT_MS = 30 * MIN;
export const OFFLINE_ALERT_MS = 45 * MIN;
export const FAILOVER_POLLS = 3;
const FROM = 'CAO-RELAY-MINI-POLLER';

const StateSchema = z.object({
  museFails: z.number().int().nonnegative().default(0),
  heartbeatAlerted: z.boolean().default(false),
  failoverSent: z.boolean().default(false),
  lastSweepAt: z.number().default(0),
});
type PollerState = z.infer<typeof StateSchema>;


export interface PollerDecision {
  heartbeatAgeMs: number | null; // null = brain down (treated as offline)
  museOffline: boolean;
  alertHeartbeat: boolean;
  failover: boolean;
  runSweep: boolean;
}

/** Pure decision step (unit-tested). */
export function decide(state: PollerState, museHealthy: boolean, heartbeatAgeMs: number | null, now: number): { next: PollerState; d: PollerDecision } {
  const museFails = museHealthy ? 0 : state.museFails + 1;
  const offline = heartbeatAgeMs === null || heartbeatAgeMs > OFFLINE_DETECT_MS;
  const alertDue = (heartbeatAgeMs === null || heartbeatAgeMs > OFFLINE_ALERT_MS) && !state.heartbeatAlerted;
  const failoverDue = museFails >= FAILOVER_POLLS && offline && !state.failoverSent;
  const sweepDue = museFails >= FAILOVER_POLLS && now - state.lastSweepAt >= 6 * HOUR;
  return {
    next: {
      museFails,
      heartbeatAlerted: offline ? state.heartbeatAlerted || alertDue : false,
      failoverSent: museHealthy ? false : state.failoverSent || failoverDue,
      lastSweepAt: sweepDue ? now : state.lastSweepAt,
    },
    d: { heartbeatAgeMs, museOffline: offline, alertHeartbeat: alertDue, failover: failoverDue, runSweep: sweepDue },
  };
}

async function probe(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
    return r.status === 200;
  } catch {
    return false;
  }
}

/** The Muse bot token for the read-only fallback sweep, from the doorman with identity `muse`. Null (and a log line) when unavailable. */
async function museReadToken(env: NodeJS.ProcessEnv, registry: Registry, log: ReturnType<typeof createLogger>): Promise<string | null> {
  const url = env.CAO_RELAY_DOORMAN_URL ?? env.NVG_DOORMAN_URL;
  const key = env.SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) {
    log.warn('fallback sweep skipped: doorman url or publishable key not set');
    return null;
  }
  try {
    const muse = caoEntry(registry, 'muse');
    const doorman = new HttpDoorman({ url, publishableKey: key, identityToken: readIdentityToken(muse.harnessIdentity), httpsProxy: env.CAO_RELAY_HTTPS_PROXY ?? null });
    const r = await doorman.ask({ agent: 'muse', secret: relaySecretNames('muse').bot, job: DOORMAN_JOB, run: `cao-relay-mini-poller-${Date.now()}` });
    if (r.answer === 'given') return r.value;
    log.warn('fallback sweep skipped: doorman did not give the token', { answer: r.answer, why: r.why });
  } catch {
    log.warn('fallback sweep skipped: doorman identity unavailable');
  }
  return null;
}

export async function runPoller(rawEnv: NodeJS.ProcessEnv = process.env): Promise<number> {
  const env = withLegacyEnv(rawEnv);
  const log = createLogger('cao-relay-mini-poller');
  const stateDir = env.CAO_RELAY_MINI_DIR ?? '/var/lib/cao-relay/mini';
  const statePath = join(stateDir, 'poller-state.json');
  const alertsPath = join(stateDir, 'alerts.jsonl');
  const registry: Registry = loadRegistry(env.CAO_RELAY_REGISTRY);
  // Alerts go to Claude CAO's mailbox: its agent name comes from the registry, the single source ("Claude CAO").
  const ALERT_TO = caoEntry(registry, 'claude').agentName;
  const vmLan = env.CAO_RELAY_VM_LAN ?? registry.healthBind.find((h) => h !== '127.0.0.1') ?? '127.0.0.1';
  const url = env.SUPABASE_URL;
  if (!url) return 78;
  let auth: ReturnType<typeof brainAuth>;
  try {
    auth = brainAuth(caoEntry(registry, 'muse').harnessIdentity, env); // the poller runs as muse: no database key, no stdin secret
  } catch (err) {
    log.error('poller not started', { why: err instanceof IdentityUnavailable ? err.message : (err as Error).message });
    return 78;
  }
  const brain: BrainApi = new DirectBrain({
    supabaseUrl: url,
    ...auth,
    timeoutMs: 10_000,
    directory: { slackDomain: registry.workspace.domain, caoBotsChannelId: registry.caoBotsChannelId, caos: registry.caos },
  });

  const state = existsSync(statePath) ? StateSchema.parse(JSON.parse(readFileSync(statePath, 'utf8'))) : StateSchema.parse({});
  const health: Record<string, boolean> = {};
  for (const c of registry.caos) health[c.key] = await probe(`http://${vmLan}:${c.healthPort}/health`);
  let hbAge: number | null = null;
  try {
    const hb = await brain.getHeartbeat('MUSE');
    hbAge = hb ? Date.now() - Date.parse(hb.heartbeat_at) : Number.POSITIVE_INFINITY;
  } catch {
    hbAge = null;
  }
  const now = Date.now();
  const { next, d } = decide(state, health.muse === true, hbAge, now);
  // R7-NEW-5: the poller's own liveness row, watched every minute by the VM Muse program
  // and shown to Claude CAO at its 9am check-in (`cao-relay checkin-report`).
  await brain.upsertHeartbeat(POLLER_AGENT, new Date(now).toISOString()).catch(() => undefined);

  // No alert row in the brain (the old comms table is retired): the alert goes to the mini's alerts file, which Claude CAO's
  // 9am check-in report reads (`cao-relay checkin-report`).
  const send = async (subject: string, body: Record<string, unknown>): Promise<void> => {
    appendLineCapped(alertsPath, JSON.stringify({ at: new Date(now).toISOString(), to: ALERT_TO, from: FROM, subject, ...body }));
  };
  if (d.alertHeartbeat) await send('Muse CAO heartbeat is older than 45 minutes', { heartbeatAgeMs: hbAge, health });
  if (d.failover) await send('cao-relay failover: VM Muse relay down 3 polls and Muse CAO offline. Run cao-relay-mini-sync.sh (checked step) then start the mini relays.', { heartbeatAgeMs: hbAge, health });
  const sweepToken = d.runSweep ? await museReadToken(env, registry, log) : null;
  if (d.runSweep && sweepToken) {
    assertBotTokenShape(sweepToken); // bot-token-only: a user token is refused here too
    const web = new WebClient(sweepToken, { logLevel: LogLevel.ERROR, retryConfig: { retries: 0 } });
    const history = {
      history: async (channel: string, oldest: string) =>
        ((await web.conversations.history({ channel, oldest, limit: 200 })).messages ?? []).map((m) => ({ user: m.user ?? null, text: m.text ?? '', ts: m.ts ?? '' })),
    };
    const noPost = { post: async () => ({ ok: false, reason: 'empty' }) } as unknown as Poster; // the fallback sweep never posts as a bot
    const duties = new MuseDuties(brain, registry, noPost, history, () => now, log, () => undefined, async () => false);
    // R7-NEW-4: the fallback runs the REDUCED still-active test — prongs (b) + (c) only.
    // Prong (a) is skipped: the mini has no adapter to probe (and no v1 adapter has a live probe anyway).
    // (b) reads Slack history (last 24 h) of the four CAO channels from config/registry.json with the
    //     Muse CAO bot token (channels:history / groups:history), asked from the doorman with identity `muse`
    //     (the same secret the Muse relay uses; it is never read from the keychain).
    // (c) reads the pointer rows (state only) from the LIVE brain, via the cto-relay-muse brain key item in the keychain.
    const findings = await duties.sweep({ post: false });
    if (findings.length) await send('cao-relay fallback sweep findings (Muse relay down; reduced test: prongs b+c)', { findings, reducedTest: 'b+c' });
  }
  writeFileAtomicSync(statePath, JSON.stringify(next));
  log.info('poll', { health, heartbeatAgeMs: hbAge, museFails: next.museFails, failover: d.failover });
  return 0;
}
