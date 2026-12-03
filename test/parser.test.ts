import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAbort, parseStart, REPLY_EMPTY, REPLY_MULTI, REPLY_NOT_FIRE_COMMAND, REPLY_TOO_LONG } from '../src/parser.js';
import { caoEntry } from '../src/config.js';
import { normalizeTask } from '../src/util/hash.js';
import type { SlackEvent } from '../src/contracts.js';
import { testRegistry } from './helpers.js';

const reg = testRegistry();
const claude = caoEntry(reg, 'claude');
const muse = caoEntry(reg, 'muse');
const ev = (text: string, extra: Partial<SlackEvent> = {}): SlackEvent => ({
  eventId: 'Ev1',
  channelId: claude.channelId,
  authorId: muse.botUserId,
  text,
  timestamp: '1.1',
  ingress: 'app_mention',
  ...extra,
});

test('mention + fire: starts; fire: is case-insensitive', () => {
  assert.deepEqual(parseStart(ev(`<@${claude.botUserId}> fire: build the groups`), claude, reg), { kind: 'start', task: 'build the groups' });
  assert.deepEqual(parseStart(ev(`<@${claude.botUserId}> FIRE: x`), claude, reg), { kind: 'start', task: 'x' });
});

test('a bare mention wakes, it never starts work', () => {
  assert.deepEqual(parseStart(ev(`<@${claude.botUserId}> the list is ready`), claude, reg), {
    kind: 'wake',
    text: 'the list is ready',
  });
});

test('plain tag with words wakes with the whole text; no 280-character limit on a wake', () => {
  const long = 'w'.repeat(500);
  assert.deepEqual(parseStart(ev(`<@${claude.botUserId}> ${long}`), claude, reg), { kind: 'wake', text: long });
  assert.deepEqual(parseStart(ev(`heads up <@${claude.botUserId}> the mini is back`), claude, reg), {
    kind: 'wake',
    text: 'heads up  the mini is back',
  });
});

test('plain tag with no words is a valid empty wake', () => {
  assert.deepEqual(parseStart(ev(`<@${claude.botUserId}>`), claude, reg), { kind: 'wake', text: '' });
  assert.deepEqual(parseStart(ev(`<@${claude.botUserId}>   `), claude, reg), { kind: 'wake', text: '' });
});

test('a tag inside code or a quote line never wakes; an edited tag never wakes', () => {
  assert.equal(parseStart(ev('```<@' + claude.botUserId + '> heads up```'), claude, reg).kind, 'ignore');
  assert.equal(parseStart(ev('`<@' + claude.botUserId + '> heads up`'), claude, reg).kind, 'ignore');
  assert.equal(parseStart(ev(`&gt; <@${claude.botUserId}> heads up`), claude, reg).kind, 'ignore');
  assert.equal(parseStart(ev(`<@${claude.botUserId}> heads up`, { edited: true }), claude, reg).kind, 'ignore');
});

test('two CAOs tagged at once wake neither and get the single one-CAO reply (Test D.4)', () => {
  const multi = ev(`<@${claude.botUserId}> heads up <@${muse.botUserId}>`);
  assert.deepEqual(parseStart(multi, claude, reg), { kind: 'reply', text: REPLY_MULTI, reason: 'multi-mention' });
  assert.equal(parseStart({ ...multi, channelId: muse.channelId }, muse, reg).kind, 'ignore');
});

test('fetchTask read-back: a wake message read back by link parses as a wake with its text', () => {
  // relay.ts builds this synthetic event (authorId '', app_mention) from the message text behind a pointer link.
  const text = `<@${claude.botUserId}> heads up, the mini is back`;
  const parsed = parseStart({ eventId: '', channelId: claude.channelId, authorId: '', text, timestamp: '1.1', ingress: 'app_mention' }, claude, reg);
  assert.deepEqual(parsed, { kind: 'wake', text: 'heads up, the mini is back' });
});

test('the relay never wakes itself: its own posts and relay templates are ignored', () => {
  // authored by this program's own bot
  assert.deepEqual(parseStart(ev(`<@${claude.botUserId}> heads up`, { authorId: claude.botUserId }), claude, reg), {
    kind: 'ignore',
    reason: 'own-template',
  });
  // a daily-open template naming this bot
  assert.equal(parseStart(ev(`Daily 9am open.\nOpen: None\n<@${claude.botUserId}>`), claude, reg).kind, 'ignore');
  // a pointer post tagging all four
  const pointer = `Close-out: done. Map is here: https://e.invalid ${reg.caos.map((c) => `<@${c.botUserId}>`).join(' ')}`;
  for (const c of reg.caos) assert.equal(parseStart(ev(pointer, { channelId: c.channelId }), c, reg).kind, 'ignore');
});

test('single-parser rule: a message event never feeds the fire parser', () => {
  assert.equal(parseStart(ev(`<@${claude.botUserId}> fire: test task`, { ingress: 'message' }), claude, reg).kind, 'ignore');
});

test('code blocks and quote lines are stripped before matching', () => {
  assert.equal(parseStart(ev('```<@' + claude.botUserId + '> fire: x```'), claude, reg).kind, 'ignore');
  assert.equal(parseStart(ev('`<@' + claude.botUserId + '> fire: x`'), claude, reg).kind, 'ignore');
  assert.equal(parseStart(ev(`&gt; <@${claude.botUserId}> fire: x`), claude, reg).kind, 'ignore');
});

test('empty, too long, multiple mentions', () => {
  assert.deepEqual(parseStart(ev(`<@${claude.botUserId}> fire:   `), claude, reg), { kind: 'reply', text: REPLY_EMPTY, reason: 'empty' });
  assert.equal((parseStart(ev(`<@${claude.botUserId}> fire: ${'a'.repeat(281)}`), claude, reg) as { text: string }).text, REPLY_TOO_LONG);
  const multi = ev(`<@${claude.botUserId}> fire: x <@${muse.botUserId}>`);
  assert.deepEqual(parseStart(multi, claude, reg), { kind: 'reply', text: REPLY_MULTI, reason: 'multi-mention' });
  // only the first-mentioned CAO's program replies
  assert.equal(parseStart({ ...multi, channelId: muse.channelId }, muse, reg).kind, 'ignore');
});

test('a close-out map tagging all four never starts work', () => {
  const map = `Done: x\nLog: <https://e.invalid|l>\nSession: s\nStill open: None\n\n${reg.caos.map((c) => `<@${c.botUserId}>`).join(' ')}`;
  for (const c of reg.caos) assert.equal(parseStart(ev(map, { channelId: c.channelId }), c, reg).kind, 'ignore');
});

test('slash commands: own /fire command starts; any other command gets the fixed reply', () => {
  assert.deepEqual(parseStart(ev('build it', { ingress: 'slash_command', command: '/fire-claude' }), claude, reg), { kind: 'start', task: 'build it' });
  assert.deepEqual(parseStart(ev('x', { ingress: 'slash_command', command: '/deploy' }), claude, reg), { kind: 'reply', text: REPLY_NOT_FIRE_COMMAND, reason: 'not-fire-command' });
});

test('edits never re-fire; events over 10KB are dropped', () => {
  assert.equal(parseStart(ev(`<@${claude.botUserId}> fire: x`, { edited: true }), claude, reg).kind, 'ignore');
  assert.equal(parseStart(ev(`<@${claude.botUserId}> fire: ${'x'.repeat(11000)}`), claude, reg).kind, 'ignore');
});

test('abort parsing', () => {
  assert.equal(parseAbort('abort: 9f2c1a2b-1111-2222-3333-444455556666'), '9f2c1a2b-1111-2222-3333-444455556666');
  assert.equal(parseAbort('ABORT: 9f2c1a2b'), '9f2c1a2b');
  assert.equal(parseAbort('please abort: 9f2c1a2b'), null);
  assert.equal(parseAbort('abort: 9f2c'), null);
});

test('normalization: "Deploy X" and "deploy X!" are the same task (NFKC, case, punctuation, whitespace)', () => {
  assert.equal(normalizeTask('Deploy X'), normalizeTask('deploy  X!'));
  assert.equal(normalizeTask('ｄｅｐｌｏｙ X'), normalizeTask('deploy x'));
});
