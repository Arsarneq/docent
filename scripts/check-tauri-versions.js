/**
 * check-tauri-versions.js — each `@tauri-apps/*` npm package and the Rust crate
 * it pairs with share a major and minor version.
 *
 * The Tauri CLI (`cargo tauri build`) refuses to build when they differ
 * ("Found version mismatched Tauri packages"). The desktop CI jobs build with
 * `cargo` directly and never run the CLI, and Dependabot moves the npm and
 * cargo sides in separate PRs, so a mismatch can land unseen (#892). This check
 * reads the two lockfiles and compares the pairs:
 *
 *   - `@tauri-apps/api` pairs with the `tauri` crate;
 *   - `@tauri-apps/plugin-<name>` pairs with `tauri-plugin-<name>`;
 *   - any other `@tauri-apps/*` package (the CLI) pairs with nothing.
 *
 * Red, one line per finding: a pair whose major.minor differ; an npm package
 * whose crate the Cargo.lock does not hold; no `@tauri-apps/api` in the npm
 * lockfile at all (so a moved dependency cannot pass by vanishing).
 *
 * Usage: node scripts/check-tauri-versions.js
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const NPM_LOCK = path.join(ROOT, 'package-lock.json');
const CARGO_LOCK = path.join(ROOT, 'packages/desktop/src-tauri/Cargo.lock');
const SCOPE = '@tauri-apps/';

/**
 * The crate an `@tauri-apps/*` npm package pairs with, or null.
 * @param {string} name
 * @returns {string | null}
 */
export function crateFor(name) {
  if (name === `${SCOPE}api`) return 'tauri';
  const plugin = name.match(/^@tauri-apps\/plugin-(.+)$/);
  return plugin ? `tauri-plugin-${plugin[1]}` : null;
}

/**
 * The top-level `@tauri-apps/*` packages of an npm v2/v3 lockfile.
 * @param {{ packages?: Record<string, { version?: string }> }} lock
 * @returns {Map<string, string>}
 */
export function readNpmVersions(lock) {
  const found = new Map();
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    const name = key.startsWith('node_modules/') ? key.slice('node_modules/'.length) : null;
    if (name && name.startsWith(SCOPE) && !name.includes('/node_modules/') && entry.version) {
      found.set(name, entry.version);
    }
  }
  return found;
}

/**
 * Every package of a Cargo.lock, name to its versions.
 * @param {string} text
 * @returns {Map<string, string[]>}
 */
export function readCargoVersions(text) {
  const found = new Map();
  for (const block of text.split(/^\[\[package\]\]$/m).slice(1)) {
    const name = block.match(/^name = "([^"]+)"$/m)?.[1];
    const version = block.match(/^version = "([^"]+)"$/m)?.[1];
    if (name && version) found.set(name, [...(found.get(name) ?? []), version]);
  }
  return found;
}

const majorMinor = (v) => v.split('.').slice(0, 2).join('.');

/**
 * The findings for a pair of lockfile readings; empty when the pairs agree.
 * @param {Map<string, string>} npm
 * @param {Map<string, string[]>} cargo
 * @returns {string[]}
 */
export function judge(npm, cargo) {
  const findings = [];
  if (!npm.has(`${SCOPE}api`)) {
    findings.push(`${SCOPE}api is not in the npm lockfile; this check expects it`);
  }
  for (const [name, version] of npm) {
    const crate = crateFor(name);
    if (!crate) continue;
    const crateVersions = cargo.get(crate);
    if (!crateVersions) {
      findings.push(`${name} ${version} has no ${crate} crate in Cargo.lock`);
      continue;
    }
    for (const cv of crateVersions) {
      if (majorMinor(cv) !== majorMinor(version)) {
        findings.push(
          `${name} ${version} and ${crate} ${cv} differ in major.minor; the Tauri CLI refuses to build`,
        );
      }
    }
  }
  return findings;
}

/**
 * Runs the check over the repository's lockfiles.
 * @param {{ log: (l: string) => void, error: (l: string) => void }} [out]
 * @returns {number} the exit code
 */
export function main(out = console) {
  const npm = readNpmVersions(JSON.parse(readFileSync(NPM_LOCK, 'utf8')));
  const cargo = readCargoVersions(readFileSync(CARGO_LOCK, 'utf8'));
  const findings = judge(npm, cargo);
  if (findings.length) {
    for (const f of findings) out.error(`✗ ${f}`);
    return 1;
  }
  const pairs = [...npm.keys()].filter(crateFor).map((n) => `${n} ${npm.get(n)}`);
  out.log(`✓ Tauri npm packages and crates agree on major.minor: ${pairs.join(', ')}`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = main();
}
