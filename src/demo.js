// `rl demo` / `npx regressionledger demo`: a self-contained, no-Claude-needed
// simulation of the doom loop RegressionLedger breaks. Everything runs inside a
// throwaway temp directory through the real hook code paths — your settings,
// ledger, and repo are never touched.
//
// It plays out the exact scenario from the research: an agent re-applying a fix
// that already failed in an earlier session, and shows the hard block firing.

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handlePreToolUse, handlePostToolUse } from './hooks.js';
import { color } from './util.js';

const FIX = 'return res.status(401).json({ ok: false });';
// Act 2: the fix that actually works — and that a later session tries to delete.
const REAL_FIX = 'if (isExpired(req.token)) return refresh(req).then(next);';

function setup() {
  const cwd = mkdtempSync(join(tmpdir(), 'rl-demo-'));
  mkdirSync(join(cwd, 'src'), { recursive: true });
  const file = join(cwd, 'src', 'auth.js');
  writeFileSync(file, `function login(req) {\n  ${FIX}\n}\n`);
  return { cwd, file };
}

const edit = (cwd, file, code, session) => ({
  tool_name: 'Edit',
  cwd,
  session_id: session,
  tool_input: { file_path: file, old_string: 'return next();', new_string: code },
});
const bash = (cwd, text, session) => ({
  tool_name: 'Bash',
  cwd,
  session_id: session,
  tool_input: { command: 'npm test' },
  tool_response: { text },
});

const line = () => console.log(color.gray('─'.repeat(64)));
const step = (n, t) => console.log(`\n${color.bold(color.cyan(`▶ ${n}`))} ${t}`);

/** Run the narrated doom-loop demo. Returns a CLI exit code. */
export function runDemo() {
  const { cwd, file } = setup();
  try {
    console.log(color.bold('\n  RegressionLedger — doom-loop simulation\n'));
    console.log(color.dim('  Scenario: the auth test is red. An agent keeps trying the same patch.'));
    console.log(color.dim(`  Sandbox: everything below happens in ${cwd} — your setup is untouched.`));
    line();

    step('Session 1', 'Agent applies a fix to login()…');
    handlePostToolUse(edit(cwd, file, FIX, 'session-1'));
    console.log(`  ${color.dim('edit:')} ${FIX}`);

    step('Session 1', 'Runs the tests…');
    handlePostToolUse(bash(cwd, 'Tests: 1 failed, 0 passed\nAssertionError: expected 200, got 401', 'session-1'));
    console.log(`  ${color.red('✗ FAIL')} ${color.dim('AssertionError: expected 200, got 401')}`);
    console.log(color.dim('  → RegressionLedger silently records this fix as FAILED.'));

    console.log(color.dim('\n  …context window fills up. New session. The agent has forgotten everything.'));

    step('Session 2', 'Agent confidently proposes a fix — the SAME one as before:');
    console.log(`  ${color.dim('edit:')} ${FIX}`);

    const guarded = handlePreToolUse(edit(cwd, file, FIX, 'session-2'));
    line();
    const denied = guarded.json?.hookSpecificOutput?.permissionDecision === 'deny';
    if (denied) {
      console.log(`${color.red(color.bold('  ⛔ BLOCKED'))} before it could waste another test cycle:\n`);
      const reason = guarded.json.hookSpecificOutput.permissionDecisionReason;
      console.log(
        reason
          .split('. ')
          .map((s) => '   ' + s.trim())
          .join('.\n')
      );
    } else {
      console.log(color.yellow('  (no block — unexpected in this demo)'));
    }
    line();
    console.log(
      color.green('\n  Without RegressionLedger:') +
        color.dim(' the agent re-applies it, tests fail again, credits burn.')
    );
    console.log(
      color.green('  With RegressionLedger:   ') +
        color.dim(' the loop is cut on the first repeat, with the reason attached.\n')
    );

    // ---- Act 2: the mirror-image loop — undoing a fix that worked ----
    console.log(color.bold('  The other loop: fixing bug B by deleting the fix for bug A\n'));

    step('Session 2', 'Blocked, the agent tries a different fix — and the tests go green:');
    const head = 'function login(req) {';
    const fixIt = {
      tool_name: 'Edit',
      cwd,
      session_id: 'session-2',
      tool_input: { file_path: file, old_string: head, new_string: `${head}\n  ${REAL_FIX}` },
    };
    writeFileSync(file, readFileSync(file, 'utf8').replace(head, `${head}\n  ${REAL_FIX}`));
    handlePostToolUse(fixIt);
    console.log(`  ${color.dim('edit:')} ${REAL_FIX}`);
    handlePostToolUse(bash(cwd, 'Tests: 5 passed, 5 total', 'session-2'));
    console.log(`  ${color.green('✓ PASS')}`);
    console.log(color.dim('  → RegressionLedger records it as the fix for that error, and guards it.'));

    console.log(color.dim('\n  …days later. A new session is chasing an unrelated bug in login().'));

    step('Session 3', 'Agent "simplifies" login() — deleting the line that fixed the auth test:');
    console.log(`  ${color.dim('delete:')} ${REAL_FIX}`);
    const undo = handlePreToolUse({
      tool_name: 'Edit',
      cwd,
      session_id: 'session-3',
      tool_input: { file_path: file, old_string: `  ${REAL_FIX}\n`, new_string: '' },
    });
    line();
    const guardedFix = undo.json?.hookSpecificOutput?.permissionDecision === 'deny';
    if (guardedFix) {
      console.log(`${color.red(color.bold('  ⛔ CHALLENGED'))} before the old bug could come back:\n`);
      console.log(
        undo.json.hookSpecificOutput.permissionDecisionReason
          .split('. ')
          .map((s) => '   ' + s.trim())
          .join('.\n')
      );
    } else {
      console.log(color.yellow('  (no challenge — unexpected in this demo)'));
    }
    line();
    console.log(
      color.green('\n  Without RegressionLedger:') +
        color.dim(' bug A is back, fixing A breaks B again, and round it goes.')
    );
    console.log(
      color.green('  With RegressionLedger:   ') +
        color.dim(' the agent is told what that line fixed before it deletes it.\n')
    );
    console.log(
      color.dim('  Everything above ran through the real hook entry points') +
        color.dim(' (PreToolUse/PostToolUse) — no mocks.')
    );
    console.log(
      `  ${color.bold('Install for real:')} npx regressionledger init` +
        color.dim('   (and `rl uninstall` removes every trace)') +
        '\n'
    );
    return denied && guardedFix ? 0 : 1;
  } finally {
    try {
      rmSync(cwd, { recursive: true, force: true });
    } catch {}
  }
}
