/**
 * check-cli-smoke.test.js — end-to-end smoke tests for the CI gate scripts'
 * command-line wrappers. Each invocation is deterministic-green against the
 * committed tree, so these prove the wrappers actually run (imports resolve,
 * exit code 0, the success line prints) — the red paths are proven by each
 * script's own unit tests on synthetic input. Under coverage runs the child
 * processes inherit instrumentation, keeping the wrappers inside the measured
 * set. The environment a smoke's child runs under has ONE route: `runScript`,
 * which takes it from `childEnv` in the shared suites' one home for it
 * (../support/child-env.js). It reaches past the variables a script reads
 * itself — a check that shells out to `git` answers to git's environment too,
 * and `GIT_INDEX_FILE` alone turns most of the cases below red — so the child
 * gets the ambient environment with every `GIT_*` variable dropped, plus
 * whatever the case pins. The harness locks at the end of this file hold that
 * home's behaviour for every suite importing it. The same path
 * then runs on a laptop, a pull-request runner, and a release tag build alike.
 * Adding a smoke here? Pin EVERY variable that can steer the target's answer,
 * not just the ones it names: its own process.env read-set (including the
 * modules it imports) goes in the case's `env` argument, git's `GIT_*`
 * environment is already dropped for you, and a target that spawns anything
 * else pins that program's environment in `runScript` too — an unpinned
 * variable is a path that changes under someone else's environment.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { childEnv, withEnv, withoutGitEnv } from '../support/child-env.js';
import { escapeForRegExp } from '../../../../scripts/check-test-inventory.js';

const ROOT = path.resolve(import.meta.dirname, '../../../..');

/** Run a check script; throws (failing the test) on a non-zero exit. */
function runScript(script, { args = [], env = {} } = {}) {
  return execFileSync(process.execPath, [path.join(ROOT, 'scripts', script), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: childEnv(env),
  });
}

describe('check-script CLI smoke (deterministic green paths)', () => {
  it('check-version-sync: the committed version tables are in sync', () => {
    const out = runScript('check-version-sync.js');
    assert.match(out, /All version tables in sync/);
  });

  it('check-no-release-outputs: an empty diff (HEAD base) is clean', () => {
    // Env pinned across this script's whole read-set, so the same path runs
    // everywhere. Its release-context import reads DOCENT_RELEASE,
    // GITHUB_EVENT_NAME and GITHUB_REF — a release tag build would switch the
    // script onto its skip path — and its head-ref derivation reads
    // PR_HEAD_REF, PR_HEAD_REPO, GITHUB_ACTIONS and GITHUB_REPOSITORY, which
    // together choose between the guard's modes. Pinned to the shape of an
    // ordinary feature-branch pull request run by hand.
    const out = runScript('check-no-release-outputs.js', {
      args: ['HEAD'],
      env: {
        PR_HEAD_REF: '',
        PR_HEAD_REPO: '',
        GITHUB_ACTIONS: '',
        GITHUB_REPOSITORY: '',
        DOCENT_RELEASE: '',
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REF: 'refs/heads/smoke',
      },
    });
    assert.match(out, /No release-only outputs modified/);
  });

  it('check-doc-reachability: every committed doc is reachable', () => {
    const out = runScript('check-doc-reachability.js');
    assert.match(out, /documentation reachable/);
  });

  it('check-pr-title: accepts a Conventional Commit title', () => {
    const out = runScript('check-pr-title.js', { args: ['ci: smoke-test the title check'] });
    assert.match(out, /valid Conventional Commit/);
  });

  it('check-release-tag: accepts a consistent final tag', () => {
    const out = runScript('check-release-tag.js', {
      env: {
        RELEASE_TAG: 'extension-v9.9.9',
        IS_PRERELEASE: 'false',
        TAG_PREFIX: 'extension-v',
      },
    });
    assert.match(out, /tag\/pre-release consistent/);
  });

  it('check-action-pins: every committed workflow action is SHA-pinned', () => {
    const out = runScript('check-action-pins.js');
    assert.match(out, /pinned/i);
  });

  it('check-test-inventory: the committed suite documents and coverage lists hold', () => {
    const out = runScript('check-test-inventory.js');
    assert.match(out, /test inventories current/);
  });

  it('check-command-surface: the committed desktop command surface satisfies its contract', () => {
    const out = runScript('check-command-surface.js');
    assert.match(out, /desktop command surface consistent/);
  });

  it('check-extension-surface: the committed extension surface satisfies its contracts', () => {
    const out = runScript('check-extension-surface.js');
    assert.match(out, /extension surface consistent/);
  });

  it('check-adapter-surface: the committed adapters satisfy the seam typedef', () => {
    const out = runScript('check-adapter-surface.js');
    assert.match(out, /adapter surface consistent/);
  });

  it('check-capture-surface: the committed capture surfaces satisfy their enumerations', () => {
    const out = runScript('check-capture-surface.js');
    assert.match(out, /capture surfaces consistent/);
  });

  it('check-clause-registry: the committed markers, rows, and citations agree', () => {
    // No env pinned: this check and its import closure (the area map's pattern
    // helpers, the command-surface Rust views, and the test-inventory
    // tokenizer) read no process.env, so no var can switch the path this runs.
    const out = runScript('check-clause-registry.js');
    assert.match(out, /clause registry consistent/);
  });

  it('check-clause-governance: every committed clause citation owes the clause’s doc', () => {
    // Same closure through the citation gate it shares its token reader with,
    // and the same absence of any process.env read in it.
    const out = runScript('check-clause-governance.js');
    assert.match(out, /clause citations governed/);
  });

  it('check-clause-preamble: the committed clause-bearing docs satisfy both legs', () => {
    const out = runScript('check-clause-preamble.js');
    assert.match(out, /clause preambles canonical/);
  });

  it('check-clause-form: the committed clauses hold one home per rule', () => {
    const out = runScript('check-clause-form.js');
    assert.match(out, /no issue linked from two clauses/);
  });

  it('check-doc-closure: the committed guides satisfy every closure claim', () => {
    const out = runScript('check-doc-closure.js');
    assert.match(out, /doc closure holds/);
  });

  it('check-ci-filter: the committed path-filter split satisfies its contract', () => {
    // No env pinned: the script reads no process.env — its inputs are
    // repository files (the workflow, the root manifest, the clause registry,
    // and the scripts the build closure walks) and git's tracked-file listing,
    // which the harness pins. It is measured with the rest of the family, and
    // this is what exercises its wrapper.
    const out = runScript('check-ci-filter.js');
    assert.match(out, /path-filter contract holds/);
  });

  it('check-clippy-invocation: the committed guides state the invocation CI runs', () => {
    // No env pinned: this check and its import closure (the doc-closure gate's
    // table and step readers, the path-filter's job reader, and the
    // test-inventory tokenizer) read no process.env.
    const out = runScript('check-clippy-invocation.js');
    assert.match(out, /clippy invocation single-sourced/);
  });

  it('check-schema-echo: the committed session-format document matches the composed schemas', () => {
    const out = runScript('check-schema-echo.js');
    assert.match(out, /schema echoes consistent/);
  });

  it('check-verification-inventory: the committed verification documents satisfy every pin', () => {
    // No env pinned: neither the script's import closure inside this repository
    // (this check plus check-test-inventory, check-doc-closure, check-ci-filter,
    // check-workflow-bounds — whose jobs reader this check takes the workflow's
    // `jobs` map from — corpus-compare, sufficiency-lint, build-schemas,
    // sync-digest, field-sensitivity) nor the YAML parser this check loads to
    // read the workflow root's own defaults and its own `env` reads `process.env`, so nothing in
    // that closure reads a var whose value could switch the path this smoke runs.
    // It reads its subjects as files rather than through git, so the harness's
    // `GIT_*` scrub is not what makes it deterministic.
    const out = runScript('check-verification-inventory.js');
    assert.match(out, /verification inventories current/);
  });

  it('check-tracked-ignored: no tracked file is ignored, and none is a symbolic link', () => {
    // Also the one place the two git flag combinations are exercised — the
    // whole check is those invocations, and a flag git rejects would otherwise
    // surface only in CI.
    const out = runScript('check-tracked-ignored.js');
    assert.match(out, /tracked files and ignore rules agree/);
    assert.match(out, /no tracked entry is a symbolic link/);
  });

  it('check-guide-controls: every name a user guide marks is one the panel carries', () => {
    const out = runScript('check-guide-controls.js');
    assert.match(
      out,
      /user guide\(s\): \d+ bold name\(s\) and \d+ quoted text\(s\) found in the panel's sources/,
    );
  });

  it('check-workflow-bounds: every job states a bound it stands above, and every cache step takes a guide row', () => {
    // No env pinned: this check and its import closure (the doc-closure
    // boundary it reads the workflow set through, the path-filter's job reader
    // that boundary imports, the test-inventory population reader, and the YAML
    // parser) read no process.env.
    // Both verdicts are asserted because the wrapper prints both: with only the
    // bounds sentence matched, the cache sentence could drop out of the success
    // line and leave this smoke green over half the check.
    const out = runScript('check-workflow-bounds.js');
    assert.match(out, /workflow bounds hold across/);
    assert.match(out, /cache claims hold with them/);
  });
});

describe('the harness locks — the shared environment helpers, held for every suite importing them', () => {
  // Hook-style git names beside one generated per run, so a scrub or a restore
  // narrowed to any fixed list of names reds here.
  const POISON = {
    GIT_INDEX_FILE: '/nowhere/index',
    GIT_DIR: '/nowhere/gitdir',
    GIT_WORK_TREE: '/nowhere/worktree',
    [`GIT_PROBE_${process.pid}`]: 'probe',
  };

  it('a poisoned git environment does not reach the child', () => {
    // GIT_INDEX_FILE pointed at a file that does not exist reads as an empty
    // index, so every `git ls-files` listing comes back empty and the checks
    // that read the tracked tree red. The scrub in childEnv is what keeps this
    // green; delete it and this case fails on the first smoke it protects.
    const poison = path.join(tmpdir(), `docent-no-such-index-${process.pid}`);
    withEnv({ GIT_INDEX_FILE: poison }, () => {
      assert.match(runScript('check-ci-filter.js'), /path-filter contract holds/);
    });
  });

  it('childEnv drops every GIT_ variable the ambient environment carries', () => {
    withEnv(POISON, () => {
      const env = childEnv();
      for (const name of Object.keys(POISON)) assert.equal(name in env, false, name);
    });
  });

  it('withEnv puts back what it pinned, whether or not the name carried a value', () => {
    // The `a poisoned git environment does not reach the child` and
    // `childEnv drops every GIT_ variable the ambient environment carries` cases
    // poison the environment this process hands its children; a pin left behind
    // would follow every case that runs after them, so the restore is held on a
    // name that had a value, on one that did not, and on the path where the
    // body throws.
    const unset = 'DOCENT_SMOKE_UNSET';
    const held = 'DOCENT_SMOKE_HELD';
    withEnv({ [held]: 'kept' }, () => {
      withEnv({ [unset]: 'x', [held]: 'y' }, () => {
        assert.equal(process.env[unset], 'x');
        assert.equal(process.env[held], 'y');
      });
      assert.equal(unset in process.env, false);
      assert.equal(process.env[held], 'kept');
      assert.throws(() => withEnv({ [held]: 'y' }, () => { throw new Error('boom'); }), /boom/); // prettier-ignore
      assert.equal(process.env[held], 'kept');
    });
    assert.equal(held in process.env, false);
    // The body's result comes back to the caller.
    assert.equal(
      withEnv({}, () => 42),
      42,
    );
  });

  it('withoutGitEnv runs in-process work clear of GIT_ variables and puts each one back', () => {
    // The in-process counterpart of the scrub: a tree read in this process
    // runs with no GIT_ name set, and every one returns with its value —
    // after the body returns, and on the path where the body throws.
    withEnv(POISON, () => {
      const seen = withoutGitEnv(() =>
        Object.keys(process.env).filter((n) => n.startsWith('GIT_')),
      );
      assert.deepEqual(seen, []);
      for (const [name, value] of Object.entries(POISON)) assert.equal(process.env[name], value, name); // prettier-ignore
      assert.throws(() => withoutGitEnv(() => { throw new Error('boom'); }), /boom/); // prettier-ignore
      for (const [name, value] of Object.entries(POISON)) assert.equal(process.env[name], value, name); // prettier-ignore
    });
  });

  it("a case's own pin survives the scrub", () => {
    // Scrub first, pin second: a case that deliberately sets a GIT_ variable
    // still wins, and a case's ordinary pin is untouched by the scrub.
    assert.equal(childEnv({ GIT_INDEX_FILE: '/pinned/index' }).GIT_INDEX_FILE, '/pinned/index');
    assert.equal(childEnv({ DOCENT_RELEASE: '1' }).DOCENT_RELEASE, '1');
  });

  // The runner-level route beside the per-case ones: the preload every runner
  // script carries through `--import`, held on both halves — that the wiring
  // states it on every surface it is meant to, and that it does its work in a
  // test process the runner spawns.
  const PRELOAD = 'packages/shared/tests/support/git-env-preload.js';
  // A runner invocation: `node`, its own flags if any, `--test` — the shape the
  // inventory reader admits, so a runtime flag before `--test` hides no run.
  const RUNNER = /\bnode(?:\s+-\S*)*\s+--test(?=\s|$)/;
  const runnerScripts = (manifest) => {
    const { scripts } = JSON.parse(readFileSync(path.join(ROOT, manifest), 'utf8'));
    return Object.entries(scripts).filter(([, cmd]) => RUNNER.test(cmd));
  };
  // Every runner invocation in the text is followed by `--import` of the
  // preload: counted, not just found, so a chained second run without it reds
  // too.
  const count = (text, re) => (text.match(new RegExp(re.source, 'g')) ?? []).length;
  const wired = (text, specifier) => {
    const wiredRun = new RegExp(
      `${RUNNER.source}\\s+--import\\s+${escapeForRegExp(specifier)}(?=\\s|$)`,
    );
    return count(text, wiredRun) === count(text, RUNNER);
  };

  it('every runner script in the root manifest carries the git-environment preload', () => {
    // The preload reaches a suite only through the flag on its runner line, so
    // the wiring is pinned where it is written: every runner invocation a
    // script's command runs carries `--import` of the preload right after
    // `--test`. A script added without it, a run chained on without it, or a
    // flag edited away, reds here.
    const runners = runnerScripts('package.json');
    assert.ok(
      runners.length > 0,
      'no root script states a runner invocation — the scan cannot hit',
    );
    for (const [name, cmd] of runners) {
      assert.ok(wired(cmd, `./${PRELOAD}`), `${name}: ${cmd}`);
    }
  });

  it('every runner script in the extension manifest carries it', () => {
    // The extension package runs its tree from its own directory, so its
    // scripts spell the preload from there.
    const runners = runnerScripts('packages/extension/package.json');
    assert.ok(
      runners.length > 0,
      'no extension script states a runner invocation — the scan cannot hit',
    );
    for (const [name, cmd] of runners) {
      assert.ok(wired(cmd, '../shared/tests/support/git-env-preload.js'), `${name}: ${cmd}`);
    }
  });

  it("every runner script in a reference implementation's manifest carries it", () => {
    // Each reference implementation runs its tests from its own directory,
    // two levels below the root. The directories are read, not listed here,
    // so one added later is held too.
    const base = 'reference-implementations';
    const manifests = readdirSync(path.join(ROOT, base), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => `${base}/${entry.name}/package.json`)
      .filter((manifest) => existsSync(path.join(ROOT, manifest)));
    assert.ok(manifests.length >= 3, `found only ${manifests.join(', ')}`);
    for (const manifest of manifests) {
      const runners = runnerScripts(manifest);
      assert.ok(runners.length > 0, `${manifest}: no script states a runner invocation`);
      for (const [script, cmd] of runners) {
        assert.ok(wired(cmd, `../../${PRELOAD}`), `${manifest} ${script}: ${cmd}`);
      }
    }
  });

  it('every direct runner step in the test workflow carries it', () => {
    // A runner invocation spelled outside a manifest: a workflow step's `run:`
    // line. Read as text, line by line, the way the step states it.
    const lines = readFileSync(path.join(ROOT, '.github/workflows/test.yml'), 'utf8')
      .split('\n')
      .filter((line) => RUNNER.test(line));
    assert.ok(
      lines.length > 0,
      'no workflow step states a runner invocation — the scan cannot hit',
    );
    for (const line of lines) {
      assert.ok(wired(line, `./${PRELOAD}`), line.trim());
    }
  });

  it('the preload strips a poisoned git environment from a test process the runner spawns', () => {
    // The runner forwards `--import` into each test file's own process, so the
    // preload's drop precedes the file's load: a fixture that asserts no GIT_
    // name is in its environment passes under the preload with the poison on
    // the runner, and reds without it (the control, which is what shows the
    // fixture can hit). The child's environment is built here rather than
    // inherited: the runner marks its children `NODE_TEST_CONTEXT`, and a nested
    // runner that inherits the mark skips its files and exits 0 either way.
    const dir = mkdtempSync(path.join(tmpdir(), 'docent-git-env-preload-'));
    const fixture = path.join(dir, 'env-probe.test.mjs');
    writeFileSync(
      fixture,
      [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        "test('no GIT_ name reaches a test process under the preload', () => {",
        "  assert.deepEqual(Object.keys(process.env).filter((n) => n.startsWith('GIT_')), []);",
        '});',
        '',
      ].join('\n'),
    );
    const env = { ...process.env, ...POISON };
    for (const name of Object.keys(env)) if (name.startsWith('NODE_TEST_')) delete env[name];
    const run = (args) =>
      spawnSync(process.execPath, ['--test', ...args, fixture], {
        cwd: ROOT,
        encoding: 'utf8',
        env,
      });
    try {
      const withPreload = run(['--import', pathToFileURL(path.join(ROOT, PRELOAD)).href]);
      assert.equal(withPreload.status, 0, withPreload.stdout + withPreload.stderr);
      const control = run([]);
      assert.notEqual(control.status, 0, 'the fixture passed without the preload — the poison never reached it'); // prettier-ignore
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
