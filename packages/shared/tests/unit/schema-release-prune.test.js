/**
 * schema-release-prune.test.js — The exception list is emptied by the release's
 * own write paths. Each case runs the real script over a throwaway copy of the
 * tracked tree, in a release context, and reads the list it leaves:
 * auto-version-schemas.js (the pipeline, on every run; it rebuilds
 * `schemas/dist/` only when a bump is needed) and bump-schema.js (a forced
 * level, which always rebuilds it) both call the one `pruneExceptionList` of
 * scripts/check-schema-guard.js. A case sets its own state in the copy — the
 * released versions and whether an unreleased difference exists — so it does
 * not depend on what the tree being tested holds.
 */

import { describe, it, after } from 'node:test';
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
const DELTAS = {
  extension: 'schemas/extension.delta.json',
  'desktop-windows': 'schemas/desktop-windows.delta.json',
};
const RELEASED = { extension: '3.0.0', 'desktop-windows': '2.0.0' };
const SHARED = 'schemas/shared.schema.json';

const entry = (platform, over = {}) => ({
  platform,
  date: '2026-12-04',
  ruling: 'maintainer decision 2026-12-04',
  covers: '',
  ...over,
});
/** The entries a list holds in the copy: a seed per platform, until its next major, and an ordinary one. */
const SEEDS = Object.entries(RELEASED).map(([platform, version]) =>
  entry(platform, { until_major: Number(version.split('.')[0]) + 1 }),
);
const ORDINARY = entry('extension', { covers: '/$defs/step' });

const made = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

const readJson = (dir, file) => JSON.parse(readFileSync(join(dir, file), 'utf8'));
const writeJson = (dir, file, value) =>
  writeFileSync(join(dir, file), JSON.stringify(value, null, 2) + '\n');

function runScript(dir, args) {
  execFileSync(process.execPath, args, {
    cwd: dir,
    env: { ...process.env, DOCENT_RELEASE: '1' },
    stdio: 'pipe',
  });
}

/**
 * A copy of the tracked tree in the state a case names: both platforms released
 * at `RELEASED` (dist composed from the sources at those versions), the list set
 * to `entries`, and, for `change`, one unreleased difference of that level.
 */
function copyTree({ entries, change = 'none' }) {
  const dir = mkdtempSync(join(tmpdir(), 'docent-prune-'));
  made.push(dir);
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  for (const f of files) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    cpSync(join(ROOT, f), join(dir, f));
  }
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  for (const [platform, file] of Object.entries(DELTAS)) {
    writeJson(dir, file, { ...readJson(dir, file), version: RELEASED[platform] });
  }
  runScript(dir, ['scripts/build-schemas.js']);
  if (change !== 'none') {
    const shared = readJson(dir, SHARED);
    const step = shared.$defs.step.properties;
    if (change === 'minor') step.prune_probe = { type: 'string' };
    else if (change === 'title') {
      const key = Object.keys(step).find((k) => step[k].type === 'string');
      step[key].title = 'Probe title';
    } else if (change === 'nested-version') {
      // released with the probe at version 1, then changed to 2
      step.version_probe = { type: 'string', default: { version: 1 } };
      writeJson(dir, SHARED, shared);
      runScript(dir, ['scripts/build-schemas.js']);
      step.version_probe.default.version = 2;
    } else if (change === 'schema') {
      shared.$schema = 'https://example.invalid/probe';
    } else if (change === 'id') {
      const delta = readJson(dir, DELTAS.extension);
      writeJson(dir, DELTAS.extension, { ...delta, $id: `${delta.$id}-probe` });
    } else {
      const key = Object.keys(step).find((k) => step[k].type === 'string');
      step[key].type = 'integer';
    }
    writeJson(dir, SHARED, shared);
  }
  writeJson(dir, LIST, { about: 'x', entries });
  return dir;
}

const listAt = (dir) => readJson(dir, LIST);
const both = [...SEEDS, ORDINARY];

describe('every release run empties the exception list', () => {
  it('auto-version-schemas.js with an unreleased change drops an ordinary entry and keeps the seeds', () => {
    const dir = copyTree({ entries: both, change: 'minor' });
    runScript(dir, ['scripts/auto-version-schemas.js']);
    assert.deepEqual(listAt(dir).entries, SEEDS);
    assert.equal(listAt(dir).about, 'x');
  });

  it('auto-version-schemas.js with no change to release still drops an ordinary entry', () => {
    const dir = copyTree({ entries: both });
    runScript(dir, ['scripts/auto-version-schemas.js']);
    assert.deepEqual(listAt(dir).entries, SEEDS);
  });

  it('auto-version-schemas.js drops both seeds when the change is a major', () => {
    const dir = copyTree({ entries: both, change: 'major' });
    runScript(dir, ['scripts/auto-version-schemas.js']);
    assert.deepEqual(listAt(dir).entries, []);
  });

  it('bump-schema.js, which rebuilds dist for a forced level, empties the list too', () => {
    const dir = copyTree({ entries: both });
    runScript(dir, ['scripts/bump-schema.js', 'extension', 'minor']);
    assert.deepEqual(listAt(dir).entries, SEEDS);
  });

  it("bump-schema.js to the major drops that platform's seed and keeps the other", () => {
    const dir = copyTree({ entries: both });
    runScript(dir, ['scripts/bump-schema.js', 'extension', 'major']);
    assert.deepEqual(listAt(dir).entries, [SEEDS[1]]);
  });

  it('leaves no state in which the list holds an entry a release run does not weigh', () => {
    // The states a run can start from: nothing to release, a minor change, a major one.
    for (const change of ['none', 'minor', 'major']) {
      const dir = copyTree({ entries: both, change });
      runScript(dir, ['scripts/auto-version-schemas.js']);
      const left = listAt(dir).entries;
      assert.ok(
        left.every((e) => e.until_major !== undefined),
        `${change}: an entry without until_major survived`,
      );
    }
  });
});

describe('a release run leaves the guard green for a change the classifier once read as none', () => {
  const guardExit = (dir) => {
    try {
      execFileSync(process.execPath, ['scripts/check-schema-guard.js'], {
        cwd: dir,
        stdio: 'pipe',
      });
      return { code: 0, out: '' };
    } catch (error) {
      return { code: error.status, out: `${error.stdout}${error.stderr}` };
    }
  };

  for (const change of ['title', 'schema', 'id', 'nested-version']) {
    it(`a changed ${change} under a plain whole-schema entry: after the release run the guard is green`, () => {
      const dir = copyTree({ entries: [entry('extension'), entry('desktop-windows')], change });
      runScript(dir, ['scripts/auto-version-schemas.js']);
      const { code, out } = guardExit(dir);
      assert.equal(code, 0, out);
    });
  }
});
