// The fire parser (D4 + D6 "Parsing"). Pure functions: no I/O.
// Only app_mention events and slash commands ever reach parseStart() — the
// single-parser rule is enforced by the router, and asserted here.

import type { CaoEntry, Registry } from './config.js';
import type { SlackEvent } from './contracts.js';
import { isRelayTemplate } from './templates.js';

export const MAX_TASK_CHARS = 280;
export const MAX_EVENT_BYTES = 10 * 1024;

export const REPLY_EMPTY = 'Say what the task is.';
export const REPLY_TOO_LONG = 'Too long. Keep it under 280 characters.';
export const REPLY_MULTI = 'Start one CAO at a time.';
export const REPLY_NOT_FIRE_COMMAND = 'I only take /fire commands here.';

export type ParseResult =
  | { kind: 'start'; task: string }
  | { kind: 'wake'; text: string }
  | { kind: 'reply'; text: string; reason: 'empty' | 'too-long' | 'multi-mention' | 'not-fire-command' }
  | { kind: 'ignore'; reason: string };

/** Slack escapes &, <, > in message text. */
export function unescapeSlack(text: string): string {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/**
 * Strip code blocks (fenced and single-backtick) and quote lines before
 * matching (D6). Works on Slack-escaped text: quote lines start with "&gt;".
 */
export function stripCodeAndQuotes(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .split('\n')
    .filter((line) => !/^\s*(?:&gt;|>)/.test(line))
    .join('\n');
}

const MENTION_RE = /<@([A-Z0-9]+)(?:\|[^>]*)?>/g;

function mentionedCaoIds(text: string, caos: CaoEntry[]): string[] {
  const ids = new Set(caos.map((c) => c.botUserId));
  const out: string[] = [];
  for (const m of text.matchAll(MENTION_RE)) {
    const id = m[1];
    if (id && ids.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

function validateTask(raw: string): ParseResult {
  const task = unescapeSlack(raw).replace(/\s+/g, ' ').trim();
  if (task.length === 0) return { kind: 'reply', text: REPLY_EMPTY, reason: 'empty' };
  if ([...task].length > MAX_TASK_CHARS) return { kind: 'reply', text: REPLY_TOO_LONG, reason: 'too-long' };
  return { kind: 'start', task };
}

/**
 * Parse a start request for THIS CAO's program.
 * - slash_command: must be this CAO's /fire command; any other command gets the fixed reply.
 * - app_mention: `<@this bot> fire: <task>` starts work; a plain tag wakes (kind 'wake').
 *   A bare mention never starts work — it wakes instead. Multiple CAO mentions
 *   get "Start one CAO at a time." — only from the first-mentioned CAO's program,
 *   so exactly one reply goes out and no wake is filed.
 */
export function parseStart(ev: SlackEvent, me: CaoEntry, registry: Registry): ParseResult {
  if (ev.ingress === 'message' || ev.ingress === undefined) {
    // Single-parser rule: a `message` event never feeds the fire parser.
    return { kind: 'ignore', reason: 'message-event-never-parsed' };
  }
  if (ev.edited) return { kind: 'ignore', reason: 'edit-never-refires' };
  if (Buffer.byteLength(ev.text, 'utf8') > MAX_EVENT_BYTES) return { kind: 'ignore', reason: 'too-large' };

  if (ev.ingress === 'slash_command') {
    if (ev.command !== me.command) {
      return { kind: 'reply', text: REPLY_NOT_FIRE_COMMAND, reason: 'not-fire-command' };
    }
    return validateTask(ev.text);
  }

  // app_mention
  const cleaned = stripCodeAndQuotes(ev.text);
  const mentioned = mentionedCaoIds(cleaned, registry.caos);
  // Phase 1 guard, template half: the relay must never wake itself on its own
  // posts. The close-out map, daily-open and pointer posts tag all four CAO
  // bots, so this runs before the multi-mention reply — otherwise the
  // first-mentioned CAO's program would answer its own template post. A fire
  // command starts with a mention, never with a template prefix, so this
  // cannot swallow a real start.
  if (isRelayTemplate(cleaned)) return { kind: 'ignore', reason: 'own-template' };
  if (mentioned.length > 1) {
    if (mentioned[0] === me.botUserId) return { kind: 'reply', text: REPLY_MULTI, reason: 'multi-mention' };
    return { kind: 'ignore', reason: 'multi-mention-other-replies' };
  }

  const startRe = /<@([A-Z0-9]+)(?:\|[^>]*)?>\s*fire:/i;
  if (startRe.test(cleaned)) {
    const mine = new RegExp(`<@${me.botUserId}(?:\\|[^>]*)?>\\s*fire:([\\s\\S]*)$`, 'i');
    const m = mine.exec(cleaned);
    if (!m) return { kind: 'ignore', reason: 'start-pattern-not-for-me' };
    return validateTask(m[1] ?? '');
  }

  // Phase 1 guard, self-author half: this program's own bot never wakes it.
  // Deliberately after the fire pattern — a `fire:` command is unchanged by
  // who authored it, and the wake path is the only thing the guard protects.
  if (ev.authorId === me.botUserId) return { kind: 'ignore', reason: 'own-template' };

  // Wake: a plain tag of this program's bot, no `fire:`. The whole message text
  // (this program's own mention removed, unescaped, trimmed) rides along; a wake
  // has no 280-character limit and an empty wake is valid.
  if (mentioned.includes(me.botUserId)) {
    const text = unescapeSlack(cleaned.replace(new RegExp(`<@${me.botUserId}(?:\\|[^>]*)?>`, 'g'), '')).trim();
    return { kind: 'wake', text };
  }
  return { kind: 'ignore', reason: 'mention-not-for-me' };
}

/** "abort: <fire id>" (D4). Returns the quoted id, or null. Accepts a full id or a unique prefix of ≥8 characters (`relay-…` or a hex id). */
export function parseAbort(text: string): string | null {
  const cleaned = stripCodeAndQuotes(text).trim();
  const m = /^abort:\s*((?:relay|p)-[0-9a-f-]{3,40}|[0-9a-f][0-9a-f-]{7,35})\s*$/i.exec(cleaned);
  return m?.[1]?.toLowerCase() ?? null;
}
