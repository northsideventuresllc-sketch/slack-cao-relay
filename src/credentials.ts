// The read-only vault deploy key arrives through tmpfs: ExecStartPre (`cao-relay-fetch-keys <cao>`) fetches
// it fresh from the Secure Vault into /run/credentials/cao-relay-<cao>/ on every start, and the
// unit passes that directory to the process as CAO_RELAY_KEY_DIR (D7).
// There is no database key any more: the relay calls the brain wrappers with its own doorman identity token
// (`doorman-identity`, src/doorman.ts) and the publishable key (src/brain.ts). Slack tokens come from the doorman.
// Values are never logged.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export class MissingCredential extends Error {
  constructor(readonly credName: string) {
    super(`missing credential ${credName}`);
    this.name = 'MissingCredential';
  }
}

export function readCredential(dir: string | null, name: string): string {
  if (!dir) throw new MissingCredential(name);
  const p = join(dir, name);
  if (!existsSync(p)) throw new MissingCredential(name);
  const v = readFileSync(p, 'utf8').trim();
  if (!v) throw new MissingCredential(name);
  return v;
}
