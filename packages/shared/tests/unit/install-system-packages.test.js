/**
 * install-system-packages.test.js — the composite action that installs Ubuntu
 * packages (.github/actions/install-system-packages), over a stand-in for the
 * installing command and a mirror list of the test's own. Holds what the CI
 * guide states about a slow mirror (docs/guides/ci.md §Every job carries a
 * bound), and that the suite workflow installs packages no other way and
 * bounds each such step above the action's own time limits.
 *
 * The script runs on Linux runners alone, so its cases do too.
 */

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const ACTION = './.github/actions/install-system-packages';
const SCRIPT = join(ROOT, ACTION, 'install.sh');

const FIRST = 'http://first.example/ubuntu/\tpriority:1\n';
const SECOND = 'https://second.example/ubuntu/\tpriority:2\n';
const THIRD = 'https://third.example/ubuntu/\tpriority:3\n';

/** Records one call: whether apt was told to download only, and the first mirror listed. */
const RECORD = [
  'mode=install',
  'if [ -n "${APT_CONFIG:-}" ] && grep -q "Download-Only \\"true\\"" "$APT_CONFIG"; then mode=download; fi',
  'mirror=$(head -n 1 "$APT_MIRRORS" 2>/dev/null | cut -f 1)',
  'echo "$mode $mirror" >> "$CALLS"',
].join('\n');

describe(
  'install-system-packages: a slow mirror does not end the step',
  { skip: process.platform !== 'linux' && 'the action runs on Linux runners alone' },
  () => {
    let dir;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'install-system-packages-'));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    const mirrorsPath = () => join(dir, 'apt-mirrors.txt');
    const mirrors = () => readFileSync(mirrorsPath(), 'utf8');
    const calls = () => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');

    /** Runs the script over a command that records its call and then runs `then`. */
    function run(then, { list = FIRST + SECOND + THIRD, seconds = 60 } = {}) {
      if (list !== null) writeFileSync(mirrorsPath(), list);
      return spawnSync('bash', [SCRIPT, `${RECORD}\n${then}`], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          CALLS: join(dir, 'calls'),
          APT_MIRRORS: mirrorsPath(),
          ATTEMPT_SECONDS: String(seconds),
        },
      });
    }

    it('downloads first, then installs, and keeps the mirror list when all goes well', () => {
      const result = run('exit 0');
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(calls(), [
        'download http://first.example/ubuntu/',
        'install http://first.example/ubuntu/',
      ]);
      assert.equal(mirrors(), FIRST + SECOND + THIRD);
    });

    it('stops a slow download, with all it started, and goes on from the next mirror', () => {
      const result = run(
        `case "$mirror" in *first*) (sleep 3; touch "${join(dir, 'outlived')}") & wait ;; esac`,
        { seconds: 1 },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(calls(), [
        'download http://first.example/ubuntu/',
        'download https://second.example/ubuntu/',
        'install https://second.example/ubuntu/',
      ]);
      assert.equal(mirrors(), SECOND + THIRD);
      spawnSync('sleep', ['3']);
      assert.equal(existsSync(join(dir, 'outlived')), false, 'a child of the attempt ran on');
    });

    it('fails after three attempts, takes one mirror off, and never installs', () => {
      const result = run('exit 100');
      assert.equal(result.status, 1);
      assert.deepEqual(calls(), [
        'download http://first.example/ubuntu/',
        'download https://second.example/ubuntu/',
        'download https://second.example/ubuntu/',
      ]);
      assert.equal(mirrors(), SECOND + THIRD);
      assert.match(result.stdout, /^::error::/m);
    });

    it('keeps the only mirror of a list and tries it again', () => {
      const result = run('[ "$(wc -l < "$CALLS")" -ge 2 ]', { list: FIRST });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(calls().length, 3);
      assert.equal(mirrors(), FIRST);
    });

    it('tries again where the runner has no mirror list, and makes none', () => {
      const result = run('[ "$(wc -l < "$CALLS")" -ge 2 ]', { list: null });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(calls().length, 3);
      assert.equal(existsSync(mirrorsPath()), false);
    });

    it('ends on the exit code of an install that fails', () => {
      const result = run('[ "$mode" = download ] || exit 7');
      assert.equal(result.status, 7);
      assert.equal(calls().length, 2);
    });
  },
);

describe('test.yml installs Ubuntu packages through the action, with room for it', () => {
  const { jobs } = yaml.load(readFileSync(join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8'));
  const steps = Object.entries(jobs).flatMap(([job, { steps: list = [] }]) =>
    list.map((step) => ({ job, ...step })),
  );

  it('runs no package install in a step of its own', () => {
    const own = steps.filter((step) => /\bapt(-get)? |--with-deps|install-deps/.test(step.run));
    assert.deepEqual(
      own.map(({ job, name }) => `${job}: ${name}`),
      [],
    );
  });

  it('gives each step that uses the action a bound with room for every attempt', () => {
    const script = readFileSync(SCRIPT, 'utf8');
    const stated = (pattern) => Number(script.match(pattern)?.[1]);
    const attempts = stated(/^attempts=(\d+)$/m);
    const longest = stated(/^attempt_seconds=.*:-(\d+)\}$/m) + stated(/^kill_after=(\d+)$/m);
    const using = steps.filter((step) => step.uses === ACTION);
    assert.notEqual(using.length, 0);
    for (const { job, name, 'timeout-minutes': bound } of using) {
      assert.ok(bound * 60 > attempts * longest, `${job}: ${name} is bounded at ${bound} minutes`);
    }
  });
});
