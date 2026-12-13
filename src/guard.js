// Fix Guard — the other half of the ledger.
//
// Blocking a repeat of a FAILED fix stops one doom loop. The mirror-image loop
// is just as common: while fixing bug B, the agent deletes or rewrites the
// lines that fixed bug A; A comes back; fixing A breaks B again.
//
// The ledger already knows which edits turned a failing run green, and which
// error they made disappear. This module remembers WHAT each of those edits
// added (its token delta), notices when a proposed edit would remove it, and
// recognizes the old error when it returns.

import { extname } from 'node:path';
import { tokenize } from './fingerprint.js';
import { loadLedger, saveLedger } from './ledger.js';
import { withLock } from './util.js';

const SEP = '\u0001';
// Shorter deltas are everyday idioms (`return null;`) that occur all over a
// file — guarding them would fire on unrelated edits.
const MIN_FIX_TOKENS = 6;
// Longer deltas are rewrites, not fixes; any later touch would trip the guard.
const MAX_FIX_TOKENS = 400;

const str = (v) => (typeof v === 'string' ? v : v == null ? '' : String(v));
function pick(obj, ...keys) {
  for (const k of keys) if (obj && obj[k] != null) return obj[k];
  return undefined;
}

const rawTokens = (code, file) =>
  tokenize(code || '', extname(file || '').replace('.', '').toLowerCase(), true);

/**
 * What an edit ADDED: new_string's raw tokens minus the prefix and suffix it
 * shares with old_string. The unchanged context an Edit carries is not part of
 * the fix and must not be guarded.
 * @returns {string[]|null} null when there is nothing guardable
 */
export function fixDelta(oldCode, newCode, file) {
  const a = rawTokens(oldCode, file);
  const b = rawTokens(newCode, file);
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  const delta = b.slice(p, b.length - s);
  return delta.length >= MIN_FIX_TOKENS && delta.length <= MAX_FIX_TOKENS ? delta : null;
}

/** The text an edit added (same prefix/suffix rule as fixDelta) — for receipts. */
export function addedText(oldCode, newCode) {
  let p = 0;
  while (p < oldCode.length && p < newCode.length && oldCode[p] === newCode[p]) p++;
  let s = 0;
  while (s < oldCode.length - p && s < newCode.length - p && oldCode[oldCode.length - 1 - s] === newCode[newCode.length - 1 - s]) s++;
  return newCode.slice(p, newCode.length - s).trim();
}

const haystack = (code, file) => SEP + rawTokens(code, file).join(SEP) + SEP;
const contains = (hay, tokens) => hay.includes(SEP + tokens.join(SEP) + SEP);

/**
 * The file content an edit tool call WOULD produce, without applying it.
 * Unlike extractEdits(), this keeps pure deletions (empty new_string) — the
 * most direct way to remove a fix.
 */
export function simulateEdit(content, toolName, toolInput = {}) {
  if (toolName === 'Write') return str(pick(toolInput, 'content', 'file_text', 'contents', 'text'));
  const edits = toolName === 'MultiEdit' && Array.isArray(toolInput.edits) ? toolInput.edits : [toolInput];
  let out = content;
  for (const e of edits) {
    const oldCode = str(pick(e, 'old_string', 'old_text', 'oldText'));
    const newCode = str(pick(e, 'new_string', 'new_text', 'newText'));
    if (!oldCode) continue;
    out = e.replace_all ? out.split(oldCode).join(newCode) : out.replace(oldCode, () => newCode);
  }
  return out;
}

/** A guarded fix: a passing edit that turned a failing run green. */
const isProvenFix = (a, file) =>
  a.file === file && a.outcome === 'pass' && a.fixed && Array.isArray(a.fixTokens) && a.fixTokens.length > 0;

/**
 * The most recent proven fix that is in `pre` and would be gone from `post`.
 * @returns {object|null} the ledger attempt
 */
export function findEndangeredFix(root, file, pre, post) {
  const candidates = loadLedger(root).attempts.filter((a) => isProvenFix(a, file) && !a.removedTs);
  if (!candidates.length) return null;
  const hayPre = haystack(pre, file);
  const hayPost = haystack(post, file);
  for (let i = candidates.length - 1; i >= 0; i--) {
    const a = candidates[i];
    if (contains(hayPre, a.fixTokens) && !contains(hayPost, a.fixTokens)) return a;
  }
  return null;
}

/**
 * After an edit landed: stamp proven fixes that are no longer in the file as
 * removed, and clear the stamp on ones that are back. The file on disk is the
 * source of truth, so this holds no matter how the fix disappeared.
 */
export function syncFixPresence(root, file, content, session) {
  if (!loadLedger(root).attempts.some((a) => isProvenFix(a, file))) return;
  const hay = haystack(content, file);
  withLock(root, () => {
    const ledger = loadLedger(root);
    let changed = false;
    for (const a of ledger.attempts) {
      if (!isProvenFix(a, file)) continue;
      const present = contains(hay, a.fixTokens);
      if (!present && !a.removedTs) {
        a.removedTs = Date.now();
        a.removedBy = session;
        changed = true;
      } else if (present && a.removedTs) {
        delete a.removedTs;
        delete a.removedBy;
        changed = true;
      }
    }
    if (changed) saveLedger(root, ledger);
  });
}

/**
 * A run just failed with `signature`. If a proven fix for exactly that error
 * was removed, the regression is back — return that fix, counting the
 * regression once per removal.
 * @returns {object|null} the ledger attempt
 */
export function findResurrected(root, signature) {
  if (!signature) return null;
  return withLock(root, () => {
    const ledger = loadLedger(root);
    let hit = null;
    for (const a of ledger.attempts) {
      if (a.outcome === 'pass' && a.fixed && a.removedTs && a.fixed.signature === signature) hit = a;
    }
    if (hit && hit.regressedAt !== hit.removedTs) {
      hit.regressedAt = hit.removedTs;
      hit.regressions = (hit.regressions || 0) + 1;
      saveLedger(root, ledger);
    }
    return hit;
  });
}

/** Every proven fix in the ledger, optionally for one file. */
export function listFixes(root, file = null) {
  return loadLedger(root).attempts.filter(
    (a) => a.outcome === 'pass' && a.fixed && Array.isArray(a.fixTokens) && (!file || a.file === file)
  );
}
