'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createOutput } = require('../output');
const { classifyResult } = require('../lib');

const SID = '0ebe83b5-612e-443f-aac2-9e951c7e9e82';
const CLAUDE = [
  { type: 'system', subtype: 'hook_started', session_id: SID },
  { type: 'system', subtype: 'init', cwd: 'C:\\x', session_id: SID, model: 'claude-haiku-5-5', tools: ['Bash'] },
  { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '', signature: 'abc' }] } },
  { type: 'assistant', message: { content: [{ type: 'text', text: 'Vou começar.' }, { type: 'tool_use', name: 'Bash', input: { command: 'git push' } }] } },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'denied' }] } },
  { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour' } },
  { type: 'assistant', message: { content: [{ type: 'text', text: 'Pronto, está feito ✓' }] } },
  { duration_ms: 5, type: 'result', subtype: 'success', is_error: false, result: 'Pronto, está feito ✓', session_id: SID, total_cost_usd: 0.0053, usage: { input_tokens: 4, cache_creation_input_tokens: 1080, cache_read_input_tokens: 99819, output_tokens: 374 } }
];
const CODEX = [
  { type: 'thread.started', thread_id: SID },
  { type: 'item.completed', item: { id: 'item_0', type: 'error', message: 'clamping hook timeout' } },
  { type: 'turn.started' },
  { type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'Vou escrever.' } },
  { type: 'item.started', item: { id: 'item_2', type: 'command_execution', command: 'npm test', exit_code: null } },
  { type: 'item.completed', item: { id: 'item_2', type: 'command_execution', command: 'npm test', exit_code: 0 } },
  { type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: 'PELICAN' } },
  { type: 'turn.completed', usage: { input_tokens: 61312, cached_input_tokens: 49629, output_tokens: 136 } }
];
const AGY = [
  { event: 'init', conversation_id: 'c1', init: { cwd: '/x', tools: [], permission_mode: 'always-proceed' } },
  { event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Git ' } },
  { event: 'step_update', step_update: { step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'rebase.' } },
  { event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command' } },
  { event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: 'Git rebase.', usage: { input_tokens: 10418, output_tokens: 589, cache_read_tokens: 8113 } } }
];
const jsonl = events => events.map(event => `${JSON.stringify(event)}\n`).join('');

function read(tool, input, chunkSize = Infinity) {
  let log = '';
  const output = createOutput(tool, text => { log += text; });
  const bytes = Buffer.from(input);
  for (let i = 0; i < bytes.length; i += chunkSize) output.push(bytes.subarray(i, i + chunkSize), 'stdout');
  return { ...output.end(), log };
}

test('claude: readable log, final answer, tokens, cost and session', () => {
  const result = read('claude', jsonl(CLAUDE));
  assert.equal(result.log, 'Vou começar.\n> Bash\nPronto, está feito ✓\n');
  assert.equal(result.tail, '');
  assert.equal(result.text, 'Pronto, está feito ✓');
  assert.equal(result.error, null);
  assert.equal(result.sessionId, SID);
  assert.equal(result.model, 'claude-haiku-5-5');
  assert.deepEqual(result.tokens, { input: 100903, output: 374 });
  assert.equal(result.costUsd, 0.0053);
});

test('codex: readable log, warnings are not failures', () => {
  const result = read('codex', jsonl(CODEX));
  assert.equal(result.log, 'Warning: clamping hook timeout\nVou escrever.\n> npm test\nPELICAN\n');
  assert.equal(result.text, 'PELICAN');
  assert.equal(result.error, null);
  assert.equal(result.sessionId, SID);
  assert.deepEqual(result.tokens, { input: 61312, output: 136 });
  assert.equal(result.costUsd, null);
});

test('codex: a failed turn is an error, a reconnection is not', () => {
  const reconnect = { type: 'error', message: 'Reconnecting... 1/5' };
  assert.equal(read('codex', jsonl([reconnect, ...CODEX])).error, null);
  assert.equal(read('codex', jsonl([reconnect, { type: 'turn.failed', error: { message: "You've hit your usage limit" } }])).error, "You've hit your usage limit");
});

test('antigravity: deltas, tools, answer and status', () => {
  const result = read('antigravity', jsonl(AGY));
  assert.equal(result.log, 'Git rebase.\n> run_command\n\n');
  assert.equal(result.text, 'Git rebase.');
  assert.equal(result.sessionId, 'c1');
  assert.deepEqual(result.tokens, { input: 10418, output: 589 });
  assert.equal(read('antigravity', jsonl([{ event: 'result', result: { status: 'ERROR', error: 'boom' } }])).error, 'boom');
  assert.match(read('antigravity', jsonl([{ event: 'result', result: { status: 'CANCELED' } }])).error, /CANCELED/);
});

test('characters and lines split between chunks survive', () => {
  assert.deepEqual(read('claude', jsonl(CLAUDE), 1), read('claude', jsonl(CLAUDE)));
  assert.deepEqual(read('claude', jsonl(CLAUDE).replaceAll('\n', '\r\n'), 7), read('claude', jsonl(CLAUDE)));
});

test('plain lines, half a line at the end and unknown or malformed events do not fail', () => {
  const result = read('claude', `plain é\n42\n{"type":"new thing"}\n{"type":"assistant","message":null}\n${jsonl(CLAUDE.slice(-1))}{"type":"result","subt`);
  assert.equal(result.log, 'plain é\n42\n{"type":"result","subt\n');
  assert.equal(result.error, null);
});

test('stderr goes to the log and to the tail', () => {
  let log = '';
  const output = createOutput('claude', text => { log += text; });
  const bytes = Buffer.from('não\n');
  output.push(bytes.subarray(0, 2), 'stderr');
  output.push(bytes.subarray(2), 'stderr');
  assert.equal(output.end().tail, 'não\n');
  assert.equal(log, 'não\n');
});

test('a tool in text mode is logged as it is and its last lines are the answer', () => {
  const result = read('gemini', `${'x'.repeat(5000)}\nall done`);
  assert.equal(result.log, `${'x'.repeat(5000)}\nall done`);
  assert.ok(result.text.endsWith('all done') && result.text.length <= 600);
});

test('a line over 10 MB is dropped with a note, and the next one is read', () => {
  const huge = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'y'.repeat(11 * 1024 * 1024) }] } });
  const result = read('claude', `${huge}\n${jsonl(CLAUDE)}`, 65536);
  assert.ok(result.log.length < 1000);
  assert.match(result.log, /too long/);
  assert.equal(result.text, 'Pronto, está feito ✓');
});

test('the tail has only what the CLI itself said, and at most 8000 characters', () => {
  const { tail } = read('claude', `${jsonl(CLAUDE)}${'z'.repeat(9000)}\nAPI Error: boom\n{"type":"rate_limit_ev`);
  assert.equal(tail.length, 8000);
  assert.ok(tail.endsWith('z\nAPI Error: boom\n'));
  // What the agent wrote about logins says nothing about the login of the CLI.
  const report = { ...CLAUDE[6], message: { content: [{ type: 'text', text: 'It now returns 401 Unauthorized when not logged in.' }] } };
  assert.equal(classifyResult({ tool: 'claude', code: 1, output: read('claude', jsonl([report, CLAUDE.at(-1)])).tail }).kind, 'error');
});

test('events without a final result mean that the CLI did not finish', () => {
  assert.match(read('claude', jsonl(CLAUDE.slice(0, 7))).error, /before it finished/);
  assert.match(read('codex', jsonl(CODEX.slice(0, 1))).error, /before it finished/);
  assert.equal(read('claude', 'plain text\n').error, null);
});

test('nothing printed, or only plain lines from a tool with events, is not an answer', () => {
  for (const tool of ['claude', 'codex', 'antigravity', 'copilot', 'gemini']) assert.equal(read(tool, '').answered, false, tool);
  assert.equal(read('claude', 'A new version is available\n').answered, false);
  assert.equal(read('gemini', 'done').answered, true);
  assert.equal(read('claude', jsonl(CLAUDE)).answered, true);
  assert.equal(read('codex', jsonl(CODEX)).answered, true);
});

test('rate_limit_event is not a quota failure', () => {
  const { tail, error } = read('claude', jsonl(CLAUDE.slice(0, 6)));
  assert.equal(classifyResult({ tool: 'claude', code: 1, output: tail, error }).kind, 'error');
});

test('a result with is_error is a failure even with exit code 0', () => {
  const failed = { type: 'result', subtype: 'success', is_error: true, result: "You've hit your session limit · resets 3pm" };
  const { tail, error } = read('claude', jsonl([failed]));
  assert.deepEqual(classifyResult({ tool: 'claude', code: 0, output: tail, error }), { ok: false, kind: 'quota', retry: true });
  assert.equal(read('claude', jsonl([{ type: 'result', subtype: 'error_max_turns', is_error: false, errors: ['Reached maximum number of turns (60)'] }])).error, 'Reached maximum number of turns (60)');
  assert.equal(read('claude', jsonl([{ type: 'result', subtype: 'error_during_execution' }])).error, 'error_during_execution');
});
