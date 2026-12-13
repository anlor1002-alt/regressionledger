import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handlePreToolUse, handlePostToolUse } from '../src/hooks.js';
import { resolveRoot, saveConfig, loadConfig } from '../src/ledger.js';
import { fixDelta, simulateEdit, listFixes } from '../src/guard.js';

delete process.env.RL_DIR;

const BODY = '  return items.reduce((s, i) => s + i.price, 0);\n';
const GUARD = '  if (!Array.isArray(items)) return 0;\n';
const RED = "Tests: 1 failed, 0 passed\nTypeError: Cannot read properties of null (reading 'reduce')";
const GREEN = '5 passed, 5 total';

function project() {
  const cwd = mkdtempSync(join(tmpdir(), 'rl-guard-'));
  mkdirSync(join(cwd, 'src'), { recursive: true });
  const file = join(cwd, 'src', 'cart.js');
  writeFileSync(file, `function total(items) {\n${BODY}}\n\nfunction label(x) {\n  return String(x);\n}\n`);
  return { cwd, file };
}

const input = (cwd, file, oldS, newS, session) => ({
  tool_name: 'Edit',
  cwd,
  session_id: session,
  tool_input: { file_path: file, old_string: oldS, new_string: newS },
});

const denied = (res) => res.json?.hookSpecificOutput?.permissionDecision === 'deny';
const context = (res) => res.json?.hookSpecificOutput?.additionalContext || '';

/** Drive one Edit through the real hooks, touching the file like Claude Code would. */
function edit(cwd, file, oldS, newS, session = 's1') {
  const call = input(cwd, file, oldS, newS, session);
  const pre = handlePreToolUse(call);
  if (denied(pre)) return pre;
  writeFileSync(file, readFileSync(file, 'utf8').replace(oldS, () => newS));
  handlePostToolUse(call);
  return pre;
}

function run(cwd, text, session = 's1', command = 'npm test') {
  const failed = text !== GREEN;
  return handlePostToolUse({
    hook_event_name: failed ? 'PostToolUseFailure' : 'PostToolUse',
    tool_name: 'Bash',
    cwd,
    session_id: session,
    tool_input: { command },
    ...(failed ? { error: text } : { tool_response: { text } }),
  });
}

/** Red run (no pending edit, the usual start), then the fix, then green. */
function fixedProject() {
  const p = project();
  run(p.cwd, RED);
  edit(p.cwd, p.file, BODY, GUARD + BODY);
  run(p.cwd, GREEN);
  return p;
}

test('an edit that turns a red run green becomes a guarded fix, with the error it fixed', () => {
  const { cwd } = fixedProject();
  const [fix] = listFixes(resolveRoot(cwd));
  assert.ok(fix, 'expected a proven fix');
  assert.match(fix.fixed.signature, /TypeError/);
  assert.deepEqual(fix.fixTokens.slice(0, 3), ['if', '(', '!'], 'only the added lines are guarded, not the context');
});

test('removing a guarded fix is challenged once with a receipt; the same edit again goes through', () => {
  const { cwd, file } = fixedProject();

  const first = handlePreToolUse(input(cwd, file, GUARD, '', 's2')); // a pure deletion
  assert.ok(denied(first), 'the first attempt must be challenged');
  const reason = first.json.hookSpecificOutput.permissionDecisionReason;
  assert.match(reason, /would remove a fix/);
  assert.match(reason, /TypeError/);
  assert.match(reason, /submit the same edit again/);

  const second = handlePreToolUse(input(cwd, file, GUARD, '', 's2'));
  assert.ok(!denied(second), 're-submitting is the considered answer');
  assert.match(context(second), /removes a fix/);
});

test('edits that leave the fix alone are never challenged', () => {
  const { cwd, file } = fixedProject();
  const res = edit(cwd, file, '  return String(x);\n', '  return `${x}`;\n', 's2');
  assert.ok(!denied(res));
  assert.equal(context(res), '');
});

test('a pass with no failing run before it, or from another runner, guards nothing', () => {
  const a = project();
  edit(a.cwd, a.file, BODY, GUARD + BODY);
  run(a.cwd, GREEN);
  assert.equal(listFixes(resolveRoot(a.cwd)).length, 0, 'green → green is a feature edit, not a fix');

  const b = project();
  run(b.cwd, RED); // jest is red…
  edit(b.cwd, b.file, BODY, GUARD + BODY);
  handlePostToolUse({
    tool_name: 'Bash',
    cwd: b.cwd,
    session_id: 's1',
    tool_input: { command: 'npx tsc --noEmit' },
    tool_response: { text: 'Found 0 errors.' },
  }); // …and a tsc pass says nothing about it
  assert.equal(listFixes(resolveRoot(b.cwd)).length, 0);
});

test('when the fix is removed and the same error returns, the regression is named', () => {
  const { cwd, file } = fixedProject();
  handlePreToolUse(input(cwd, file, GUARD, '', 's2'));
  edit(cwd, file, GUARD, '', 's2'); // second submit: goes through, fix is gone
  assert.ok(listFixes(resolveRoot(cwd))[0].removedTs, 'removal is stamped from the file on disk');

  const back = context(run(cwd, RED, 's2'));
  assert.match(back, /REGRESSION/);
  assert.match(back, /TypeError/);
  assert.match(back, /Restore it/);

  // Restoring it clears the stamp; removing it AGAIN is challenged afresh, and
  // the challenge now carries the history of what happened last time.
  edit(cwd, file, BODY, GUARD + BODY, 's2');
  assert.equal(listFixes(resolveRoot(cwd))[0].removedTs, undefined);
  const again = handlePreToolUse(input(cwd, file, GUARD, '', 's3'));
  assert.ok(denied(again));
  assert.match(again.json.hookSpecificOutput.permissionDecisionReason, /that error came back/);
});

test('warn mode notes instead of challenging; guardFixes=false turns the guard off', () => {
  const a = fixedProject();
  saveConfig(resolveRoot(a.cwd), { ...loadConfig(resolveRoot(a.cwd)), mode: 'warn' });
  const noted = handlePreToolUse(input(a.cwd, a.file, GUARD, '', 's2'));
  assert.ok(!denied(noted));
  assert.match(context(noted), /removes a fix/);

  const b = fixedProject();
  saveConfig(resolveRoot(b.cwd), { ...loadConfig(resolveRoot(b.cwd)), guardFixes: false });
  const off = handlePreToolUse(input(b.cwd, b.file, GUARD, '', 's2'));
  assert.ok(!denied(off));
  assert.equal(context(off), '');
});

test('fixDelta keeps only what was added; simulateEdit keeps deletions', () => {
  assert.equal(fixDelta('return a;', 'return b;', 'x.js'), null, 'a one-token change is too small to guard');
  assert.deepEqual(
    fixDelta('f();\ng();', 'f();\nif (!ready) { return wait(); }\ng();', 'x.js').join(' '),
    'if ( ! ready ) { return wait ( ) ; }'
  );
  assert.equal(simulateEdit('a\nb\nc\n', 'Edit', { old_string: 'b\n', new_string: '' }), 'a\nc\n');
  assert.equal(simulateEdit('old', 'Write', { content: 'new' }), 'new');
});
