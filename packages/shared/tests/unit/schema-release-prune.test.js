/**
 * schema-release-prune.test.js — The exception list is emptied by the release's
 * own write paths. Each case runs the real script over a throwaway copy of the
 * tracked tree, in a release context, and reads the list it leaves:
 * auto-version-schemas.js (the pipeline) and bump-schema.js (a forced level)
 * both rebuild `schemas/dist/` and so both prune, through the one function
 * `pruneExceptionList` of scripts/check-schema-guard.js.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..', '..', '..', '..');
const LIST = 'scripts/schema-change-exceptions.json';

const entry = (over) => ({
  platform: 'extension',
  date: '2026-12-04',
  ruling: 'maintainer decision 2026-12-04',
  covers: '',
  ...over,
});
const SEEDS = [entry({ until_major: 4 }), entry({ platform: 'desktop-windows', until_major: 3 })];
const ORDINARY = entry({ covers: '/$defs/step' });

let copy;

/** A fresh copy of the tracked tree, with `entries` as its list. */
function copyTree(entries) {
  const dir = mkdtempSync(join(tmpdir(), 'docent-prune-'));
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  for (const f of files) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    cpSync(join(ROOT, f), join(dir, f));
  }
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  writeFileSync(join(dir, LIST), JSON.stringify({ about: 'x', entries }, null, 2));
  return dir;
}

function runScript(dir, args) {
  execFileSync(process.execPath, args, {
    cwd: dir,
    env: { ...process.env, DOCENT_RELEASE: '1' },
    stdio: 'pipe',
  });
}

const listAt = (dir) => JSON.parse(readFileSync(join(dir, LIST), 'utf8'));

describe('the release run empties the exception list', () => {
  before(() => {
    copy = [];
  });
  after(() => {
    for (const dir of copy) rmSync(dir, { recursive: true, force: true });
  });

  it('auto-version-schemas.js drops an ordinary entry and keeps a seed whose major is not reached', () => {
    const dir = copyTree([...SEEDS, ORDINARY]);
    copy.push(dir);
    runScript(dir, ['scripts/auto-version-schemas.js']);
    const after = listAt(dir);
    assert.deepEqual(after.entries, SEEDS);
    assert.equal(after.about, 'x');
  });

  it('bump-schema.js, which rebuilds dist for a forced level, empties the list too', () => {
    const dir = copyTree([...SEEDS, ORDINARY]);
    copy.push(dir);
    runScript(dir, ['scripts/bump-schema.js', 'extension', 'minor']);
    assert.deepEqual(listAt(dir).entries, SEEDS);
  });

  it("bump-schema.js to the major drops that platform's seed and keeps the other", () => {
    const dir = copyTree([...SEEDS, ORDINARY]);
    copy.push(dir);
    runScript(dir, ['scripts/bump-schema.js', 'extension', 'major']);
    assert.deepEqual(listAt(dir).entries, [SEEDS[1]]);
  });
});
