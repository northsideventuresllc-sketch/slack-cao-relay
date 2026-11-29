// cao-heartbeat (D4): Muse CAO's liveness row, written every 15 minutes by the
// cron `cao-heartbeat` on the VM (systemd timer), with the cao-relay-muse
// brain key. Table cao_heartbeat (agent, heartbeat_at).

import { DirectBrain } from './brain.js';
import { IdentityUnavailable, brainAuth } from './doorman.js';
import { withLegacyEnv } from './legacy.js';

export async function writeHeartbeat(rawEnv: NodeJS.ProcessEnv = process.env): Promise<number> {
  const env = withLegacyEnv(rawEnv);
  const url = env.SUPABASE_URL;
  if (!url) {
    process.stderr.write('SUPABASE_URL not set\n');
    return 78;
  }
  let brain: DirectBrain;
  try {
    brain = new DirectBrain({ supabaseUrl: url, ...brainAuth('muse', env, { identityDir: env.CREDENTIALS_DIRECTORY ?? null }), httpsProxy: env.CAO_RELAY_HTTPS_PROXY ?? null, timeoutMs: 10_000 });
  } catch (err) {
    process.stderr.write(JSON.stringify({ msg: 'heartbeat not started', err: err instanceof IdentityUnavailable ? err.message : (err as Error).message }) + '\n');
    return 78;
  }
  try {
    await brain.upsertHeartbeat('MUSE', new Date().toISOString());
    process.stdout.write(JSON.stringify({ msg: 'heartbeat written', agent: 'MUSE' }) + '\n');
    return 0;
  } catch (err) {
    process.stderr.write(JSON.stringify({ msg: 'heartbeat failed', err: (err as { code?: string }).code ?? 'error' }) + '\n');
    return 1;
  }
}
