/**
 * check-no-release-outputs.js — CI guard for release-output changes on PRs.
 *
 * Two complementary modes, selected by the head branch this run is entitled to
 * act on — derived below from the forwarded event inputs (effectiveHeadRef),
 * never read raw:
 *
 *   NEGATIVE (every normal feature branch) — FAIL if the branch touches a
 *   release-only output. Release outputs (the composed schemas under
 *   schemas/dist/ and the leaf delta `version` fields) are produced by the
 *   release pipeline, not by feature work; a change to them means a release-only
 *   command (auto-version-schemas.js / bump-schema.js) almost certainly leaked
 *   onto the branch. This catches that before it merges.
 *
 *   POSITIVE (the automated/version-table-update branch ONLY) — this is the
 *   branch the release pipeline itself opens to commit the regenerated outputs,
 *   so those changes are EXPECTED here. Rather than forbidding them, verify the
 *   PR is EXACTLY that and nothing more:
 *     1. every changed file is within the known release-output set (nothing
 *        unrelated rode along on the automation branch), and
 *     2. the committed schemas/dist/ is the faithful composition of the source
 *        layers (recompose + assert no drift).
 *   So the release PR's CI is green when legitimate and red when tampered.
 *
 * The workflows forward the event's head branch (PR_HEAD_REF) and head
 * repository (PR_HEAD_REPO) exactly as they arrive; which branch counts is
 * decided here, by effectiveHeadRef, so the readers of that decision — this
 * guard's own mode switch, and check-docs-disposition.js's release-automation
 * class — reach it through one implementation rather than a copy of the rule
 * in every workflow that supplies the inputs.
 *
 * Compares the current ref against a base ref (default: origin/main). Pass a
 * different base as argv[2]. Skips entirely in a release context
 * (DOCENT_RELEASE=1 / release event / tag), where these changes are expected and
 * are not mediated by a PR.
 *
 * Usage:
 *   node scripts/check-no-release-outputs.js [baseRef]
 *   PR_HEAD_REF=<branch> node scripts/check-no-release-outputs.js [baseRef]
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { execFileSync } from 'node:child_process';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isReleaseContext } from './release-context.js';
import { gitEntries } from './check-test-inventory.js';

const ROOT = resolve(import.meta.dirname, '..');

// The branch the release pipeline opens to land the regenerated release outputs.
// On this branch the guard runs in POSITIVE mode (see file header).
export const AUTOMATED_BRANCH = 'automated/version-table-update';

/**
 * The head branch a run is entitled to act on, derived from the CI inputs.
 *
 * Under CI the branch counts when the pull request's head repository is this
 * repository: PR_HEAD_REPO and GITHUB_REPOSITORY both present and equal. Every
 * other CI shape — a head repository naming somewhere else, or an input the
 * event did not carry — yields the empty string, which selects no mode and
 * admits no class, so a branch on a fork cannot reach either by name.
 *
 * With no CI context (GITHUB_ACTIONS unset), the caller is a person running the
 * check by hand and PR_HEAD_REF is their own statement of which branch to
 * simulate, so it is taken as supplied — the local recipes in
 * docs/guides/local-ci.md work exactly as written.
 *
 * @param {Record<string, string | undefined>} [env] environment to read
 * @returns {string} the head branch this run may act on ('' when none does)
 */
export function effectiveHeadRef(env = process.env) {
  const headRef = env.PR_HEAD_REF || '';
  if (!env.GITHUB_ACTIONS) return headRef;
  const headRepo = env.PR_HEAD_REPO || '';
  const repository = env.GITHUB_REPOSITORY || '';
  return headRepo !== '' && headRepo === repository ? headRef : '';
}

/**
 * Does this environment select POSITIVE mode — the positive validation of the
 * release pipeline's own regeneration PR? True exactly when the effective head
 * ref is the automation branch. Every other environment takes the
 * feature-branch guard: another branch, no head ref at all, or — under a
 * GitHub Actions run, where the head repository is what decides — that same
 * branch name arriving from a fork.
 *
 * @param {Record<string, string | undefined>} [env] environment to read
 * @returns {boolean}
 */
export function isAutomatedBranchRun(env = process.env) {
  return effectiveHeadRef(env) === AUTOMATED_BRANCH;
}

// ── The release-output surface ────────────────────────────────────────────────
//
// Single source of truth for "what the release-output mechanism may touch",
// used by BOTH modes:
//   • NEGATIVE mode forbids the subset only the pipeline may change — the
//     composed dist/ and any delta `version` bump.
//   • POSITIVE mode requires EVERY changed file to be inside the full set below,
//     so nothing unrelated can ride along on the automation branch.
// It has a second reader outside this file: check-docs-disposition.js imports
// isAllowedReleaseOutput to admit the pipeline's own version PR without the
// PR-body sections, so the enumeration decides that gate's verdict too.
//
// Entries ending in `/` are directory prefixes; the rest are exact paths. The
// leaf delta files are matched separately via DELTA_RE (their `version` is the
// thing the pipeline bumps).
//
// LOCKSTEP: this set must mirror what the pipeline actually writes onto the
// branch — extend it in the same change as any new pipeline output that falls
// outside the existing paths/prefixes. A break reds the version PR twice over:
// POSITIVE mode rejects the unenumerated file here, and the docs-disposition
// check stops admitting that PR, demanding sections the pipeline's generated
// body does not carry. The documented invariant lives in
// .github/PUBLISHING.md ("Test gating and the version PR").
const FORBIDDEN_PATHS = ['schemas/dist/'];
export const DELTA_RE = /^schemas\/.*\.delta\.json$/;

const ALLOWED_RELEASE_OUTPUTS = [
  'schemas/dist/', // composed published schemas (build artifacts)
  'scripts/schema-change-exceptions.json', // emptied by the release run; a feature branch may edit it too
  'README.md', // version table + desktop badge
  'docs/technical/session-format.md', // version table
  'packages/extension/manifest.json', // extension app version
  'packages/desktop/src-tauri/tauri.conf.json', // desktop app version
  'packages/desktop/src-tauri/Cargo.toml', // desktop crate version (lockstep w/ tauri.conf.json)
  'packages/desktop/src-tauri/Cargo.lock', // desktop crate version (regenerated from Cargo.toml)
  'reference-implementations/sync-server/samples/extension-sample.json', // seed-sample stamp
  'reference-implementations/sync-server/samples/desktop-windows-sample.json',
];

/** True if `f` is part of the legitimate release-output surface. */
export function isAllowedReleaseOutput(f) {
  if (DELTA_RE.test(f)) return true;
  return ALLOWED_RELEASE_OUTPUTS.some((p) => (p.endsWith('/') ? f.startsWith(p) : f === p));
}

/**
 * Pure core of NEGATIVE mode: the violations a feature branch's changed files
 * carry. `versionAt(ref, file)` supplies a delta file's `version` at a ref
 * (null when the file is absent there) — injected so the rule is testable
 * without git.
 * @param {object} opts
 * @param {string[]} opts.files changed file paths
 * @param {string} opts.baseRef the base ref name (passed through to versionAt)
 * @param {(ref: string, file: string) => (string | null)} opts.versionAt
 * @returns {string[]} violation lines (empty when clean)
 */
export function featureBranchViolations({ files, baseRef, versionAt }) {
  const violations = [];

  for (const f of files) {
    if (FORBIDDEN_PATHS.some((p) => f.startsWith(p))) {
      violations.push(`${f} (composed schema is a release artifact)`);
    }
  }

  // A changed delta is fine (that's source); a changed delta *version* is not.
  for (const f of files) {
    if (!DELTA_RE.test(f)) continue;
    const before = versionAt(baseRef, f);
    const after = versionAt('HEAD', f);
    if (before !== null && after !== null && before !== after) {
      violations.push(`${f} (version bumped ${before} → ${after} — release pipeline owns this)`);
    }
  }

  return violations;
}

/**
 * Pure core of POSITIVE mode's ride-along rule: files changed on the automation
 * branch that are not release outputs. (The dist-recomposition drift check is
 * inherently impure — it rebuilds the schemas — and stays in the CLI wrapper.)
 * @param {object} opts
 * @param {string[]} opts.files changed file paths
 * @returns {string[]} violation lines (empty when clean)
 */
export function automatedBranchViolations({ files }) {
  const violations = [];
  for (const f of files) {
    if (!isAllowedReleaseOutput(f)) {
      violations.push(`${f} (not a release output — must not change on ${AUTOMATED_BRANCH})`);
    }
  }
  return violations;
}

/**
 * The paths the records of `git status --porcelain` name: each record is two
 * status characters, a space, then the path.
 *
 * A rename or copy record names the file as it now stands, and spends the
 * entry that follows on the name it had; that trailing entry belongs to its
 * record and is taken with it, so both names are reported and neither is read
 * as a status record of its own. A rename record with no entry after it — a
 * listing cut short mid-record, since git writes the former name after every
 * rename record — is reported under the name it carries. The records arrive
 * from the reader that runs git for this check, so a record's path is the
 * path — the argument is the entry list that reader hands back, not raw text
 * to be split again.
 * @param {string[]} records the entries git wrote — one status record each,
 *   save a rename's, which spends the entry after it on the name the file had
 * @returns {string[]} the paths those records name
 */
export function parsePorcelainPaths(records) {
  const paths = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    paths.push(record.slice(3));
    const renamed =
      record[0] === 'R' || record[0] === 'C' || record[1] === 'R' || record[1] === 'C';
    if (renamed && i + 1 < records.length) {
      i += 1;
      paths.push(records[i]);
    }
  }
  return paths;
}

function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
}

/**
 * The files a branch changed since it diverged from `base` — the one
 * changed-file reading each of this guard's modes decides on. Three-dot:
 * changes on HEAD since it diverged from base (merge base). The repository is
 * a parameter so the reading can be driven over a throwaway one, the way
 * `versionAt` is injected into the rule it feeds.
 *
 * Through the reading of a list git wrote, whose docblock in
 * scripts/check-test-inventory.js cites the quotepath policy.
 * @param {string} base the base ref to diff against
 * @param {object} [where] which repository to read
 * @param {string} [where.cwd] the repository directory (default: this one)
 * @returns {string[]} the changed paths
 */
export function changedFiles(base, { cwd = ROOT } = {}) {
  return gitEntries('diff', ['--name-only', `${base}...HEAD`], { cwd });
}

/**
 * The composed-schema paths git reports as changed — the drift reading the
 * automation branch's check decides on, once the source layers have been
 * recomposed over the committed tree. `status --porcelain` rather than `diff`,
 * so a NEVER-COMMITTED composed schema — a new platform's that the PR forgot to
 * stage — surfaces as untracked (`??`) and is still caught rather than silently
 * passing. The repository is a parameter so the reading can be driven over a
 * throwaway one, the way `changedFiles` is.
 *
 * Through the reading of a list git wrote, whose docblock in
 * scripts/check-test-inventory.js cites the quotepath policy.
 * @param {object} [where] which repository to read
 * @param {string} [where.cwd] the repository directory (default: this one)
 * @returns {string[]} the paths the status records name
 */
export function driftedDistPaths({ cwd = ROOT } = {}) {
  return parsePorcelainPaths(gitEntries('status', ['--porcelain', '--', 'schemas/dist/'], { cwd }));
}

function versionAt(ref, file) {
  try {
    return JSON.parse(git(['show', `${ref}:${file}`])).version ?? null;
  } catch {
    return null; // file absent at this ref
  }
}

/** Base-ref availability — both modes need a base to diff against. */
function baseAvailable(baseRef) {
  try {
    git(['rev-parse', '--verify', baseRef]);
    return true;
  } catch {
    return false;
  }
}

// ── NEGATIVE mode: feature branches must not touch release-only outputs ────────
function guardFeatureBranch(baseRef) {
  const violations = featureBranchViolations({ files: changedFiles(baseRef), baseRef, versionAt });

  if (violations.length > 0) {
    console.error('✗ This branch modifies release-only outputs:\n');
    for (const v of violations) console.error(`  - ${v}`);
    console.error(
      '\nThese are produced by the release pipeline, not feature branches. A\n' +
        'release-only command (auto-version-schemas.js / bump-schema.js) likely ran\n' +
        'locally. Revert these files to their base-ref state. Edit the SOURCE layers\n' +
        '(schemas/*.delta.json, shared/family schemas) instead — the release pipeline\n' +
        'regenerates dist/ and the version tables.',
    );
    process.exit(1);
  }

  console.log('✓ No release-only outputs modified on this branch.');
}

// ── POSITIVE mode: the automated/version-table-update PR must be EXACTLY the ───
//    mechanical regeneration — only release outputs, and a dist/ that faithfully
//    composes from the source layers.
/* c8 ignore start — this wrapper rebuilds the schemas over the working tree it
 * is checking, so it cannot run deterministically in a unit test; the readings
 * and rules it decides on — changedFiles, automatedBranchViolations,
 * driftedDistPaths — are each held by
 * packages/shared/tests/unit/check-no-release-outputs.test.js, and the wrapper
 * itself runs for real on every release automation PR. */
function validateAutomatedBranch(baseRef) {
  // 1. Nothing unrelated may ride along on the automation branch.
  const violations = automatedBranchViolations({ files: changedFiles(baseRef) });

  // 2. Committed dist/ must be the faithful composition of the source layers:
  //    recompose, then read the drift against what the PR committed.
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'build-schemas.js')], {
    stdio: 'inherit',
  });
  const drifted = driftedDistPaths();
  for (const f of drifted) {
    violations.push(`${f} (committed dist/ does not match the composed source layers)`);
  }

  if (violations.length > 0) {
    console.error(`✗ The ${AUTOMATED_BRANCH} PR is not a clean release-output regeneration:\n`);
    for (const v of violations) console.error(`  - ${v}`);
    console.error(
      '\nThis branch is opened by the release pipeline to land ONLY the regenerated\n' +
        'release outputs (schemas/dist/, leaf delta versions, version tables, app\n' +
        'manifests, seed-sample stamps). A change outside that set, or a dist/ that no\n' +
        'longer composes from the source layers, means something other than the\n' +
        'mechanical regeneration reached this branch.',
    );
    process.exit(1);
  }

  console.log(`✓ ${AUTOMATED_BRANCH} PR is a clean release-output regeneration.`);
}
/* c8 ignore stop */

function run() {
  const baseRef = process.argv[2] || 'origin/main';

  if (isReleaseContext()) {
    console.log('✓ Release context — release-output changes are expected, skipping guard.');
    return;
  }

  if (!baseAvailable(baseRef)) {
    console.log(`⚠ Base ref "${baseRef}" not available — skipping release-output guard.`);
    return;
  }

  if (isAutomatedBranchRun()) {
    validateAutomatedBranch(baseRef);
  } else {
    guardFeatureBranch(baseRef);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run();
}
