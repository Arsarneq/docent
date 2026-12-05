/**
 * bump-schema.js — Manually bumps a platform schema version and propagates it.
 *
 * Prefer `auto-version-schemas.js`, which derives the correct bump mechanically
 * by diffing the released schema (schemas/dist/) against the current composed
 * source. Use THIS tool only to FORCE a specific level — e.g. a semantic change
 * the structural classifier cannot detect (same shape, changed meaning), which
 * the docs classify as major.
 *
 * ⚠️ RELEASE-TIME ONLY. Bumps the `version` field in the named platform's slim
 * delta (schemas/<platform>.delta.json — the version source of truth), then
 * recomposes the published schemas (build-schemas.js) so the bump lands in the
 * build output, then runs update-version-table.js — which propagates that
 * version not just to the README + session-format version tables, but also to
 * the README desktop badge/release link AND the platform app manifests
 * (manifest.json, tauri.conf.json), and finally empties the schema exception
 * list, as the pipeline's run does (pruneExceptionList in check-schema-guard.js).
 * Because it writes app/release versions, do
 * NOT run it on a content or docs branch — only when cutting a release. A
 * description- or title-only schema edit does not need a manual bump; flag it and let it
 * ride the next release bump. See update-version-table.js for the full list of
 * files written.
 *
 * Usage:
 *   node scripts/bump-schema.js <platform> <level>
 *
 *   platform: a key of the PLATFORMS roster in build-schemas.js
 *   level:    patch | minor | major
 *
 * Examples:
 *   node scripts/bump-schema.js extension minor
 *   node scripts/bump-schema.js desktop-windows major
 *
 * Or via npm:
 *   npm run bump:schema -- extension minor
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { assertReleaseContext } from './release-context.js';
import { PLATFORMS } from './build-schemas.js';
import { pruneExceptionList } from './check-schema-guard.js';

const ROOT = resolve(import.meta.dirname, '..');

// ─── Parse args ───────────────────────────────────────────────────────────────

const [platform, level] = process.argv.slice(2);

// The platforms this script accepts are derived from PLATFORMS in
// build-schemas.js, which this script already runs to recompose. Read from
// there rather than restated, so a surface added to that roster is bumpable
// here in the same change instead of being refused by a second list that has
// not heard of it. PLATFORM_SURFACES in that same module states the published
// surface list itself, under those same keys; update-version-table.js asks that
// roster for each surface by its key, so a key it stops stating is refused
// there by name. Importing build-schemas.js has no side effect; its own header
// states when its build runs.
const VALID_PLATFORMS = Object.keys(PLATFORMS);
const VALID_LEVELS = ['patch', 'minor', 'major'];

if (!VALID_PLATFORMS.includes(platform)) {
  console.error(`Error: platform must be one of: ${VALID_PLATFORMS.join(', ')}`);
  console.error(`Got: ${platform ?? '(none)'}`);
  process.exit(1);
}

if (!VALID_LEVELS.includes(level)) {
  console.error(`Error: level must be one of: ${VALID_LEVELS.join(', ')}`);
  console.error(`Got: ${level ?? '(none)'}`);
  process.exit(1);
}

// This script writes release outputs (delta version, dist, tables, manifests).
// Guard against a stray run on a feature branch.
assertReleaseContext('bump a schema version');

// ─── Bump version ─────────────────────────────────────────────────────────────

// The version source of truth is the slim platform delta. The published
// schemas/<platform>.schema.json is build output (composed from shared base +
// delta by build-schemas.js), so writing the bumped version there would be
// overwritten on the next compose. Bump the delta, then recompose below.
const deltaPath = join(ROOT, 'schemas', `${platform}.delta.json`);
const delta = JSON.parse(readFileSync(deltaPath, 'utf8'));

const oldVersion = delta.version;
if (!oldVersion) {
  console.error(`Error: schema delta ${platform}.delta.json has no "version" field`);
  process.exit(1);
}

const parts = oldVersion.split('.').map(Number);
if (parts.length !== 3 || parts.some(isNaN)) {
  console.error(`Error: version "${oldVersion}" is not valid semver`);
  process.exit(1);
}

let [major, minor, patch] = parts;

switch (level) {
  case 'major':
    major++;
    minor = 0;
    patch = 0;
    break;
  case 'minor':
    minor++;
    patch = 0;
    break;
  case 'patch':
    patch++;
    break;
}

const newVersion = `${major}.${minor}.${patch}`;
delta.version = newVersion;

writeFileSync(deltaPath, JSON.stringify(delta, null, 2) + '\n', 'utf8');
console.log(`✓ ${platform}.delta.json: ${oldVersion} → ${newVersion}`);

// ─── Recompose published schemas so the bumped version lands in build output ──

execFileSync(process.execPath, [join(ROOT, 'scripts', 'build-schemas.js')], {
  stdio: 'inherit',
});

// ─── Update documentation tables ─────────────────────────────────────────────

execFileSync(process.execPath, [join(ROOT, 'scripts', 'update-version-table.js')], {
  stdio: 'inherit',
});

// ─── Empty the schema exception list, as the pipeline's run does ─────────────

const { before, after } = pruneExceptionList();
console.log(`✓ schema-change-exceptions.json: ${before} → ${after} entr(ies)`);
