import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handlePreToolUse, handlePostToolUse } from '../src/hooks.js';
import { buildHookConfig, init } from '../src/install.js';
import { runDoctor } from '../src/doctor.js';
import { resolveRoot, saveConfig, summarize, loadHits } from '../src/ledger.js';

delete process.env.RL_DIR; // ensure root derives from cwd, isolating each project

const FIX = 'return res.status(401).json({ ok: false });';

function project() {
  const cwd = mkdtempSync(join(tmpdir(), 'rl-proj-'));
  mkdirSync(join(cwd, 'src'), { recursive: true });
  const file = join(cwd, 'src', 'auth.js');
  writeFileSync(file, `function login(req) {\n  ${FIX}\n}\n`);
  return { cwd, file };
}

function edit(cwd, file, newCode, session) {
  return {
    tool_name: 'Edit',
    cwd,
    session_id: session,
    tool_input: { file_path: file, old_string: 'return null;', new_string: newCode },
  };
}

function bash(cwd, command, text, session) {
  return {
    tool_name: 'Bash',
    cwd,
    session_id: session,
    tool_input: { command },
    tool_response: { text },
  };
}

test('blocks re-applying a fix that previously failed (across sessions)', () => {
  const { cwd, file } = project();

  // Session 1: agent applies the fix, then tests fail.
  handlePostToolUse(edit(cwd, file, FIX, 's1'));
  handlePostToolUse(bash(cwd, 'npm test', 'Tests: 1 failed, 0 passed', 's1'));
  assert.equal(summarize(resolveRoot(cwd)).fail, 1);

  // Session 2 (fresh context): agent tries the SAME fix again -> blocked.
  const res = handlePreToolUse(edit(cwd, file, FIX, 's2'));
  assert.ok(res.json, 'expected a hook response');
  assert.equal(res.json.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(res.json.hookSpecificOutput.permissionDecisionReason, /already tried/i);
});

test('allows a genuinely different fix', () => {
  const { cwd, file } = project();
  handlePostToolUse(edit(cwd, file, FIX, 's1'));
  handlePostToolUse(bash(cwd, 'npm test', '1 failed', 's1'));

  const res = handlePreToolUse(edit(cwd, file, 'return refreshToken(req).then(send);', 's2'));
  assert.equal(res.json, undefined, 'a different approach should not be blocked');
});

test('does not block a fix that ended up passing', () => {
  const { cwd, file } = project();
  handlePostToolUse(edit(cwd, file, FIX, 's1'));
  handlePostToolUse(bash(cwd, 'npm test', '5 passing\n0 failing', 's1'));

  const res = handlePreToolUse(edit(cwd, file, FIX, 's2'));
  assert.equal(res.json, undefined, 'a passing fix must never be blocked');
});

test('warn mode advises instead of denying', () => {
  const { cwd, file } = project();
  handlePostToolUse(edit(cwd, file, FIX, 's1'));
  handlePostToolUse(bash(cwd, 'npm test', '1 failed', 's1'));
  saveConfig(resolveRoot(cwd), { mode: 'warn' });

  const res = handlePreToolUse(edit(cwd, file, FIX, 's2'));
  assert.ok(res.json.hookSpecificOutput.additionalContext, 'should inject a warning');
  assert.equal(res.json.hookSpecificOutput.permissionDecision, undefined, 'warn must not deny');
});

test('non-edit / non-test tools are ignored', () => {
  const { cwd } = project();
  const pre = handlePreToolUse({ tool_name: 'Read', cwd, session_id: 's1', tool_input: {} });
  assert.equal(pre.json, undefined);
  const post = handlePostToolUse(bash(cwd, 'git status', 'nothing to commit', 's1'));
  assert.equal(post.json, undefined);
});

test('the first attempt is never blocked', () => {
  const { cwd, file } = project();
  const res = handlePreToolUse(edit(cwd, file, FIX, 's1'));
  assert.equal(res.json, undefined);
});

test('minFailures=2 requires two failures before blocking', () => {
  const { cwd, file } = project();
  saveConfig(resolveRoot(cwd), { minFailures: 2 });

  // First failure — not enough to block yet.
  handlePostToolUse(edit(cwd, file, FIX, 's1'));
  handlePostToolUse(bash(cwd, 'npm test', '1 failed', 's1'));
  let res = handlePreToolUse(edit(cwd, file, FIX, 's2'));
  assert.equal(res.json, undefined, 'one failure must not block when minFailures=2');

  // Second failure of the same fix — now it blocks.
  handlePostToolUse(edit(cwd, file, FIX, 's2'));
  handlePostToolUse(bash(cwd, 'npm test', '1 failed', 's2'));
  res = handlePreToolUse(edit(cwd, file, FIX, 's3'));
  assert.equal(res.json.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(res.json.hookSpecificOutput.permissionDecisionReason, /failed 2 times/i);
});

test('LITERAL VARIANT: changing a constant is NEVER blocked — it gets a note and a hearing', () => {
  const { cwd, file } = project();
  // Agent tries timeout 5000 and it fails.
  const v1 = 'const result = await retry(() => fetchData(url, { timeout: 5000 }), 3);';
  handlePostToolUse(edit(cwd, file, v1, 's1'));
  handlePostToolUse(bash(cwd, 'npm test', 'Tests: 1 failed\nTimeoutError: request timed out', 's1'));

  // The CORRECT next experiment: same code, timeout 30000.
  const v2 = 'const result = await retry(() => fetchData(url, { timeout: 30000 }), 3);';
  const res = handlePreToolUse(edit(cwd, file, v2, 's2'));
  const out = res.json && res.json.hookSpecificOutput;
  assert.ok(out, 'expected a response');
  assert.equal(out.permissionDecision, undefined, 'a parameter change must NEVER be denied');
  assert.match(out.additionalContext, /not a block/i);
  assert.match(out.additionalContext, /constant|string values/i);

  // But re-applying v1 VERBATIM is still hard-blocked.
  const res2 = handlePreToolUse(edit(cwd, file, v1, 's2'));
  assert.equal(res2.json.hookSpecificOutput.permissionDecision, 'deny', 'verbatim repeat still blocks');
});

test('LITERAL VARIANT: the variant earns its own verdict — if it also fails, ITS verbatim repeat blocks', () => {
  const { cwd, file } = project();
  const v1 = 'setLimit(100);';
  const v2 = 'setLimit(500);';
  handlePostToolUse(edit(cwd, file, v1, 's1'));
  handlePostToolUse(bash(cwd, 'npm test', '1 failed', 's1'));
  // v2 allowed (note only), then fails too
  handlePostToolUse(edit(cwd, file, v2, 's2'));
  handlePostToolUse(bash(cwd, 'npm test', '1 failed', 's2'));
  // Now v2 verbatim is blocked on its own record.
  const res = handlePreToolUse(edit(cwd, file, v2, 's3'));
  assert.equal(res.json.hookSpecificOutput.permissionDecision, 'deny');
});

test('paraphrased (renamed) repeat of a failed fix gets a NOTE, never a block', () => {
  const { cwd, file } = project();
  // Original fix fails. It's long enough to have a real "shape".
  const original = 'const token = makeToken(user, options); if (!token) { return rejectAuth(user, "expired"); } return token;';
  handlePostToolUse(edit(cwd, file, original, 's1'));
  handlePostToolUse(bash(cwd, 'npm test', '1 failed\nAssertionError: still 401', 's1'));

  // Same fix, every identifier renamed — semantic channel misses it.
  const renamed = 'const tkn = createTok(usr, opts); if (!tkn) { return denyAccess(usr, "stale"); } return tkn;';
  const res = handlePreToolUse(edit(cwd, file, renamed, 's2'));

  assert.ok(res.json, 'expected a hook response');
  const out = res.json.hookSpecificOutput;
  assert.equal(out.permissionDecision, undefined, 'must NOT block on the structural channel');
  assert.match(out.additionalContext, /structurally identical/i, 'should annotate the paraphrase');
  assert.match(out.additionalContext, /not a block/i);
});

test('a genuinely different fix triggers neither block nor paraphrase note', () => {
  const { cwd, file } = project();
  handlePostToolUse(edit(cwd, file, 'const token = makeToken(user, options); if (!token) { return rejectAuth(user, "expired"); } return token;', 's1'));
  handlePostToolUse(bash(cwd, 'npm test', '1 failed', 's1'));

  const different = 'await refreshSession(req); const ok = await validate(req.session); return ok ? next() : res.redirect("/login");';
  const res = handlePreToolUse(edit(cwd, file, different, 's2'));
  assert.equal(res.json, undefined, 'no block, no note for a different shape');
});

test('hits are recorded for blocks and warn-mode near-misses', () => {
  const { cwd, file } = project();
  const root = resolveRoot(cwd);

  handlePostToolUse(edit(cwd, file, FIX, 's1'));
  handlePostToolUse(bash(cwd, 'npm test', '1 failed', 's1'));

  // block-mode hit
  handlePreToolUse(edit(cwd, file, FIX, 's2'));
  // warn-mode hit
  saveConfig(root, { mode: 'warn' });
  handlePreToolUse(edit(cwd, file, FIX, 's2'));

  const hits = loadHits(root);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].mode, 'block');
  assert.equal(hits[1].mode, 'warn');
  assert.equal(hits[0].file, 'src/auth.js');
  assert.ok(hits[0].similarity >= 0.9);
});

// --- Claude Code compatibility: PostToolUseFailure + the PowerShell tool ---

function failedRun(cwd, command, error, session, extra = {}) {
  return {
    hook_event_name: 'PostToolUseFailure',
    tool_name: 'Bash',
    cwd,
    session_id: session,
    tool_input: { command },
    error,
    ...extra,
  };
}

test('a non-zero test run (PostToolUseFailure, output in `error`) records the fail', () => {
  const { cwd, file } = project();
  handlePostToolUse(edit(cwd, file, FIX, 's1'));
  const res = handlePostToolUse(failedRun(cwd, 'npm test', 'Tests: 1 failed, 0 passed', 's1'));
  assert.equal(summarize(resolveRoot(cwd)).fail, 1);
  assert.equal(res.json.hookSpecificOutput.hookEventName, 'PostToolUseFailure');

  const retry = handlePreToolUse(edit(cwd, file, FIX, 's2'));
  assert.equal(retry.json.hookSpecificOutput.permissionDecision, 'deny');
});

test('an interrupted run resolves nothing, and a non-zero exit never records a pass', () => {
  const { cwd, file } = project();
  handlePostToolUse(edit(cwd, file, FIX, 's1'));
  handlePostToolUse(failedRun(cwd, 'npm test', 'Tests: 1 failed', 's1', { is_interrupt: true }));
  handlePostToolUse(failedRun(cwd, 'npm test', 'Tests: 5 passed, 5 total', 's1'));
  const s = summarize(resolveRoot(cwd));
  assert.equal(s.fail, 0);
  assert.equal(s.pass, 0);
});

test('the PowerShell tool resolves outcomes like Bash', () => {
  const { cwd, file } = project();
  handlePostToolUse(edit(cwd, file, FIX, 's1'));
  handlePostToolUse({ ...bash(cwd, 'npm test', 'Tests: 1 failed, 0 passed', 's1'), tool_name: 'PowerShell' });
  assert.equal(summarize(resolveRoot(cwd)).fail, 1);
});

test('rl init registers PostToolUseFailure and matches PowerShell', () => {
  const cfg = buildHookConfig();
  assert.equal(cfg.PostToolUseFailure[0].matcher, 'Bash|PowerShell');
  assert.ok(cfg.PostToolUse.some((g) => g.matcher === 'Bash|PowerShell'));
  const plugin = JSON.parse(readFileSync(new URL('../hooks/hooks.json', import.meta.url), 'utf8'));
  assert.equal(plugin.hooks.PostToolUseFailure[0].matcher, 'Bash|PowerShell');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const manifest = JSON.parse(readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8'));
  assert.equal(manifest.version, pkg.version, 'plugin manifest must track package.json');
});

// --- Exit-code fallback + doctor's stale-install check ---

test('unparsed output + non-zero exit records a fail; a runner that never ran does not', () => {
  const a = project();
  handlePostToolUse(edit(a.cwd, a.file, FIX, 's1'));
  handlePostToolUse(failedRun(a.cwd, 'npm test', 'Exit code 1\nboom: custom reporter crashed', 's1'));
  assert.equal(summarize(resolveRoot(a.cwd)).fail, 1, 'exit code is the verdict');

  for (const never of [
    'Exit code 127\nsh: 1: jest: command not found',
    "npm error Missing script: \"test\"",
    "npm : The term 'npm' is not recognized as the name of a cmdlet",
    '',
  ]) {
    const b = project();
    handlePostToolUse(edit(b.cwd, b.file, FIX, 's1'));
    handlePostToolUse(failedRun(b.cwd, 'npm test', never, 's1'));
    assert.equal(summarize(resolveRoot(b.cwd)).fail, 0, `must stay pending: ${never}`);
  }

  // A timed-out run and a non-verification command prove nothing either.
  const c = project();
  handlePostToolUse(edit(c.cwd, c.file, FIX, 's1'));
  handlePostToolUse(failedRun(c.cwd, 'npm test', 'boom', 's1', { is_timeout: true }));
  handlePostToolUse(failedRun(c.cwd, 'ls nope', 'boom', 's1'));
  assert.equal(summarize(resolveRoot(c.cwd)).fail, 0);
});

test('rl doctor fails an install wired by an older version', () => {
  const { cwd } = project();
  init(cwd);
  const wired = (checks) => checks.find((c) => c.name.startsWith('Hooks wired'));
  assert.equal(wired(runDoctor(cwd)).status, 'pass');

  const settingsPath = join(cwd, '.claude', 'settings.json');
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  delete settings.hooks.PostToolUseFailure; // what a pre-0.11.1 `rl init` wrote
  writeFileSync(settingsPath, JSON.stringify(settings));
  const stale = wired(runDoctor(cwd));
  assert.equal(stale.status, 'fail');
  assert.match(stale.detail, /PostToolUseFailure.*rl init/);
});

// --- Project-rooted ledger + run scoping (found by running RL on a real multi-project folder) ---

test('the ledger follows the project, and a run only judges edits under the directory it ran in', () => {
  const { cwd } = project();
  for (const pkg of ['api', 'web']) {
    mkdirSync(join(cwd, pkg), { recursive: true });
    writeFileSync(join(cwd, pkg, 'x.js'), `function f() {\n  ${FIX}\n}\n`);
  }
  process.env.CLAUDE_PROJECT_DIR = cwd;
  try {
    // The shell has cd-ed into api/, but both edits belong to the one project ledger.
    handlePostToolUse(edit(join(cwd, 'api'), join(cwd, 'api', 'x.js'), FIX, 's1'));
    handlePostToolUse(edit(join(cwd, 'api'), join(cwd, 'web', 'x.js'), FIX, 's1'));
    assert.equal(summarize(resolveRoot(cwd)).pending, 2, 'one ledger at the project root');

    handlePostToolUse(bash(join(cwd, 'api'), 'npm test', 'Tests: 1 failed, 0 passed', 's1'));
    const s = summarize(resolveRoot(cwd));
    assert.equal(s.fail, 1, 'the api run judges the api edit');
    assert.equal(s.pending, 1, 'and says nothing about web');
  } finally {
    delete process.env.CLAUDE_PROJECT_DIR;
  }
});
