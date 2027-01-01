/**
 * delete-stale-branches.test.js — Unit tests for the stale-branch cleanup
 * (scripts/delete-stale-branches.js): which branches it lists, which it leaves,
 * and when it deletes nothing. The GitHub reader and the deletion are injected,
 * so no case reaches the network. The push the command line deletes with is
 * run against a repository on disk, and the workflow file is read for what it
 * may do and where.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yaml from 'js-yaml';
import {
  MAX_AGE_DAYS,
  PREFIXES,
  RefusedError,
  main,
  pushDeletion,
} from '../../../../scripts/delete-stale-branches.js';

const ROOT = path.resolve(import.meta.dirname, '../../../..');
const REPO = 'some/repo';
const NOW = Date.parse('2026-03-20T02:00:00Z');
const DAY = 24 * 3600 * 1000;
const FIFTEEN_DAYS_AGO = NOW - 15 * DAY;

/** A commit id of its own for each number. */
const sha = (n) => String(n).padStart(40, '0');

/**
 * A GitHub that holds the given branches and pull requests, and a run of the
 * script over it.
 * @param {object} world
 * @param {object[]} world.branches name, tip, pushedAt (ms), `after` where the log names another tip,
 *   and `earlier` (ms) where the log holds an older push to that tip too
 * @param {object[]} [world.pulls] the open pull requests: head, base
 * @param {(path: string, nth: number) => object | Error | undefined} [world.answer] an answer
 *   given in place of the ordinary one to the nth request of that path
 * @param {(name: string) => Error | undefined} [world.fail] what a branch's deletion fails with
 * @param {string[]} [args] the command line
 * @returns {Promise<{ code: number, deleted: string[][], log: string, error: string, asked: string[] }>}
 */
async function run(
  { branches, pulls = [], answer = () => undefined, fail = () => undefined },
  args,
) {
  const deleted = [];
  const lines = { log: [], error: [] };
  const asked = [];
  const paged = (list, url) => {
    const page = Number(url.searchParams.get('page') ?? 1);
    const size = Number(url.searchParams.get('per_page') ?? 30);
    return { status: 200, body: list.slice((page - 1) * size, page * size) };
  };
  const request = async (requestPath) => {
    asked.push(requestPath);
    const given = answer(requestPath, asked.filter((p) => p === requestPath).length);
    if (given instanceof Error) throw given;
    if (given) return given;
    const url = new URL(requestPath, 'https://api.example');
    if (url.pathname === `/repos/${REPO}/branches`)
      return paged(branches.map((b) => ({ name: b.name, commit: { sha: b.tip } })), url); // prettier-ignore
    if (url.pathname === `/repos/${REPO}/pulls` && url.searchParams.get('state') === 'open') {
      const { head, base } = Object.fromEntries(url.searchParams);
      const asked = pulls.filter(
        (p) => (!head || head === `some:${p.head}`) && (!base || base === p.base),
      );
      return paged(asked.map((p) => ({ head: { ref: p.head }, base: { ref: p.base } })), url); // prettier-ignore
    }
    if (url.pathname === `/repos/${REPO}/activity`) {
      const found = branches.filter((b) => `refs/heads/${b.name}` === url.searchParams.get('ref'));
      const pushes = found.flatMap((b) =>
        [b.pushedAt, b.earlier].filter(Boolean).map((at) => ({
          ref: `refs/heads/${b.name}`,
          after: b.after ?? b.tip,
          timestamp: new Date(at).toISOString(),
        })),
      );
      return paged(url.searchParams.get('direction') === 'asc' ? pushes.reverse() : pushes, url);
    }
    return { status: 404, body: null };
  };
  const code = await main({
    args: args ?? [],
    repo: REPO,
    now: NOW,
    request,
    deleteRef: async (name, tip) => {
      const failure = fail(name);
      if (failure) throw failure;
      deleted.push([name, tip]);
    },
    log: (line) => lines.log.push(line),
    error: (line) => lines.error.push(line),
  });
  return { code, deleted, asked, log: lines.log.join('\n'), error: lines.error.join('\n') };
}

/** One branch nothing uses, last pushed 15 days before the run. */
const STALE = { name: 'claude/old', tip: sha(1), pushedAt: FIFTEEN_DAYS_AGO };

describe('delete-stale-branches — what a run does with a stale branch', () => {
  it('lists it with its last push and its commit, and deletes nothing, without --delete', async () => {
    const r = await run({ branches: [STALE] });
    assert.equal(r.code, 0);
    assert.deepEqual(r.deleted, []);
    assert.match(r.log, new RegExp(`claude/old.*2026-03-05T02:00:00.*${sha(1)}`));
  });

  it('deletes it at the commit it judged, with --delete', async () => {
    const r = await run({ branches: [STALE] }, ['--delete']);
    assert.equal(r.code, 0);
    assert.deepEqual(r.deleted, [['claude/old', sha(1)]]);
  });

  it('deletes nothing on an argument it does not know', async () => {
    for (const args of [['--delte'], ['--delete', '--force'], ['delete']]) {
      const r = await run({ branches: [STALE] }, args);
      assert.equal(r.code, 2, args.join(' '));
      assert.deepEqual(r.deleted, []);
    }
  });
});

describe('delete-stale-branches — which branches stay', () => {
  /** @param {object} branch what differs from the stale branch, beside which it stands */
  const beside = (branch) => [STALE, { ...STALE, name: 'claude/other', tip: sha(2), ...branch }];

  it('never touches a name without one of the two prefixes', async () => {
    const names = ['main', 'signatures', 'deps/x', 'claude', 'dependabot', 'Claude/x', 'x/claude/y', 'claude-x/y']; // prettier-ignore
    const branches = names.map((name, i) => ({ ...STALE, name, tip: sha(i + 2) }));
    const r = await run({ branches: [...branches, STALE] }, ['--delete']);
    assert.equal(r.code, 0);
    assert.deepEqual(r.deleted, [['claude/old', sha(1)]]);
    for (const name of names) assert.doesNotMatch(r.log, new RegExp(`(kept|stale) ${name}:`));
  });

  it('takes a dependabot/ branch as it takes a claude/ one', async () => {
    const r = await run({ branches: [{ ...STALE, name: 'dependabot/npm/x-1.2.3' }] }, ['--delete']);
    assert.deepEqual(r.deleted, [['dependabot/npm/x-1.2.3', sha(1)]]);
  });

  it('keeps the head and the base of an open pull request', async () => {
    for (const pull of [
      { head: 'claude/other', base: 'main' },
      { head: 'feature', base: 'claude/other' },
    ]) {
      const r = await run({ branches: beside({}), pulls: [pull] }, ['--delete']);
      assert.equal(r.code, 0);
      assert.deepEqual(r.deleted, [['claude/old', sha(1)]]);
      assert.match(r.log, /kept claude\/other: an open pull request uses it/);
    }
  });

  it('keeps a branch whose open pull request is past the first page', async () => {
    const pulls = Array.from({ length: 100 }, (_, i) => ({ head: `feature-${i}`, base: 'main' }));
    pulls.push({ head: 'claude/other', base: 'main' });
    const r = await run({ branches: beside({}), pulls }, ['--delete']);
    assert.equal(r.code, 0);
    assert.deepEqual(r.deleted, [['claude/old', sha(1)]]);
  });

  it('finds a stale branch past the first page of branches', async () => {
    const branches = Array.from({ length: 100 }, (_, i) => ({ ...STALE, name: `feature-${i}` }));
    const r = await run({ branches: [...branches, STALE] }, ['--delete']);
    assert.deepEqual(r.deleted, [['claude/old', sha(1)]]);
  });

  it('keeps a branch pushed to 13 days and 23 hours ago, and takes one at 14 days', async () => {
    const hour = DAY / 24;
    const young = await run({ branches: [{ ...STALE, pushedAt: NOW - 14 * DAY + hour }] }, ['--delete']); // prettier-ignore
    assert.deepEqual(young.deleted, []);
    assert.match(young.log, /kept claude\/old: its last push is less than 14 days old/);
    const due = await run({ branches: [{ ...STALE, pushedAt: NOW - 14 * DAY }] }, ['--delete']);
    assert.deepEqual(due.deleted, [['claude/old', sha(1)]]);
  });

  it('goes by the newest push to a branch, not by an older one', async () => {
    const r = await run({ branches: beside({ pushedAt: NOW - DAY, earlier: NOW - 90 * DAY }) }, ['--delete']); // prettier-ignore
    assert.deepEqual(r.deleted, [['claude/old', sha(1)]]);
  });

  it('keeps a branch pushed to after the run began', async () => {
    const r = await run({ branches: beside({ pushedAt: NOW + 1000 }) }, ['--delete']);
    assert.equal(r.code, 0);
    assert.deepEqual(r.deleted, [['claude/old', sha(1)]]);
  });

  it('keeps a branch that is not at the commit its last push left it at', async () => {
    const r = await run({ branches: beside({ after: sha(9) }) }, ['--delete']);
    assert.equal(r.code, 0);
    assert.deepEqual(r.deleted, [['claude/old', sha(1)]]);
    assert.match(r.log, new RegExp(`kept claude/other: it is at ${sha(2)}.*${sha(9)}`));
  });

  it('keeps a branch whose open pull request the first reading of them did not show', async () => {
    // The first reading goes page by page, so a pull request that closes while
    // it runs moves the ones after it a place up, and one can slip past.
    for (const pull of [
      { head: 'claude/old', base: 'main' },
      { head: 'feature', base: 'claude/old' },
    ]) {
      const answer = (p) => (p.includes('/pulls?state=open&per_page') ? { status: 200, body: [] } : undefined); // prettier-ignore
      const r = await run({ branches: beside({}), pulls: [pull], answer }, ['--delete']);
      assert.equal(r.code, 0);
      assert.deepEqual(r.deleted, [['claude/other', sha(2)]]);
      assert.match(r.log, /kept claude\/old: an open pull request uses it/);
    }
  });

  it('reads and deletes a branch under its own name, whatever its name holds', async () => {
    const branches = ['claude/a#b', 'claude/%2e%2e/main', 'claude/a&ref=x'].map((name, i) => ({ ...STALE, name, tip: sha(i + 2) })); // prettier-ignore
    const r = await run({ branches }, ['--delete']);
    assert.equal(r.code, 0);
    assert.deepEqual(r.deleted, branches.map((b) => [b.name, b.tip])); // prettier-ignore
  });
});

describe('delete-stale-branches — an answer it cannot read', () => {
  const ok = (body) => ({ status: 200, body });
  const LOG_ENTRY = { ref: 'refs/heads/claude/other', after: sha(2), timestamp: '2026-03-01T00:00:00Z' }; // prettier-ignore
  const branches = [STALE, { ...STALE, name: 'claude/other', tip: sha(2) }];
  const pull = { head: { ref: 'x' }, base: { ref: 'main' } };

  for (const [what, address, given] of [
    ['a status other than 200', '/branches?', { status: 502, body: null }],
    ['a list answered with another status', '/pulls?', { status: 403, body: [] }],
    ['no network', '/activity?', new Error('fetch failed')],
    ['something that is not a list', '/pulls?', ok({ message: 'x' })],
    ['a branch without a name', '/branches?', ok([{ commit: { sha: sha(1) } }])],
    ['a branch without a commit', '/branches?', ok([{ name: 'claude/old' }])],
    ['a pull request without a head', '/pulls?', ok([{ ...pull, head: null }])],
    ['a pull request without a base', '/pulls?', ok([{ ...pull, base: {} }])],
    ['a pull request list that never ends', '/pulls?', ok(Array(100).fill(pull))],
    ['a branch with no activity', 'claude%2Fother', ok([])],
    ['the activity of another branch', 'claude%2Fother', ok([{ ...LOG_ENTRY, ref: 'refs/heads/claude/old' }])], // prettier-ignore
    ['activity without a time', 'claude%2Fother', ok([{ ...LOG_ENTRY, timestamp: undefined }])],
    ['activity at no real time', 'claude%2Fother', ok([{ ...LOG_ENTRY, timestamp: 'soon' }])],
    ['activity without a commit', 'claude%2Fother', ok([{ ...LOG_ENTRY, after: '' }])],
  ])
    it(`deletes nothing when it first reads ${what}, though another branch is stale`, async () => {
      const answer = (p) => (p.includes(address) ? given : undefined);
      const r = await run({ branches, answer }, ['--delete']);
      assert.equal(r.code, 2);
      assert.deepEqual(r.deleted, []);
      assert.match(r.error, /Nothing was deleted/);
    });

  it('stops between two deletions, and says what it deleted before', async () => {
    const answer = (p) => (/pulls.*claude%2Fother/.test(p) ? { status: 500 } : undefined);
    const r = await run({ branches, answer }, ['--delete']);
    assert.equal(r.code, 2);
    assert.match(r.error, /No further branch is deleted/);
    assert.deepEqual(r.deleted, [['claude/old', sha(1)]]);
    assert.match(r.log, /^deleted claude\/old/m);
    assert.doesNotMatch(r.log, /^deleted claude\/other/m);
  });
});

describe('delete-stale-branches — a deletion that fails', () => {
  const branches = [STALE, { ...STALE, name: 'claude/other', tip: sha(2) }];

  it('reports a refused one, deletes the others, and is red', async () => {
    const fail = (name) => (name === 'claude/old' ? new RefusedError('stale info') : undefined);
    const r = await run({ branches, fail }, ['--delete']);
    assert.equal(r.code, 1);
    assert.deepEqual(r.deleted, [['claude/other', sha(2)]]);
    assert.match(r.error, /claude\/old was not deleted: stale info/);
    assert.doesNotMatch(r.log, /^deleted claude\/old/m);
  });

  it('stops at one whose outcome is not known, and says so', async () => {
    const fail = () => new Error('the remote end hung up');
    const r = await run({ branches, fail }, ['--delete']);
    assert.equal(r.code, 2);
    assert.match(r.error, /whether claude\/old was deleted is not known: the remote end hung up/);
    assert.match(r.error, /No further branch is deleted/);
    assert.doesNotMatch(r.error, /claude\/other/);
  });
});

describe('delete-stale-branches — the push that deletes', () => {
  /** A repository on disk with a commit on each named branch, and a checkout of another one. */
  function repositories(t, names) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'stale-branches-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const git = (cwd, ...args) => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
        cwd,
        encoding: 'utf8',
      });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    const url = path.join(dir, 'named.git');
    const other = path.join(dir, 'other.git');
    const checkout = path.join(dir, 'checkout');
    git(dir, 'init', '--quiet', '--bare', url);
    git(dir, 'init', '--quiet', '--bare', other);
    git(dir, 'init', '--quiet', checkout);
    git(checkout, 'commit', '--quiet', '--allow-empty', '-m', 'first');
    const tip = git(checkout, 'rev-parse', 'HEAD');
    git(checkout, 'remote', 'add', 'origin', other);
    for (const at of [url, other])
      git(checkout, 'push', '--quiet', at, ...names.map((n) => `HEAD:refs/heads/${n}`));
    const heads = (at) => git(at, 'for-each-ref', '--format=%(refname:short)').split('\n').sort();
    const move = (name) => {
      git(checkout, 'commit', '--quiet', '--allow-empty', '-m', 'second');
      git(checkout, 'push', '--quiet', url, `HEAD:refs/heads/${name}`);
    };
    /** The push, run in that checkout, since git runs the hooks of the one it stands in. */
    const pushFromCheckout = (branch) => {
      const before = process.cwd();
      process.chdir(checkout);
      try {
        pushDeletion({ url, ...branch });
      } finally {
        process.chdir(before);
      }
    };
    const hook = (name, script) =>
      writeFileSync(path.join(url, 'hooks', name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return { url, other, tip, heads, move, hook, pushFromCheckout };
  }

  it('deletes that branch and no other', (t) => {
    const names = ['claude/a#b', 'claude/a', 'main'];
    const { url, tip, heads, pushFromCheckout } = repositories(t, names);
    pushFromCheckout({ name: 'claude/a#b', tip });
    assert.deepEqual(heads(url), ['claude/a', 'main']);
  });

  it('is refused, with what git says, when the branch has moved', (t) => {
    const { url, tip, heads, move, pushFromCheckout } = repositories(t, ['claude/a', 'main']);
    move('claude/a');
    assert.throws(() => pushFromCheckout({ name: 'claude/a', tip }), {
      constructor: RefusedError,
      message: /stale info/,
    });
    assert.deepEqual(heads(url), ['claude/a', 'main']);
  });

  it('is refused when the repository declines it', (t) => {
    const { url, tip, heads, hook, pushFromCheckout } = repositories(t, ['claude/a', 'main']);
    hook('pre-receive', 'exit 1');
    assert.throws(() => pushFromCheckout({ name: 'claude/a', tip }), RefusedError);
    assert.deepEqual(heads(url), ['claude/a', 'main']);
  });

  it('is not called refused when the other side goes away before it answers', (t) => {
    const { url, tip, heads, hook, pushFromCheckout } = repositories(t, ['claude/a', 'main']);
    hook('reference-transaction', '[ "$1" = committed ] && kill -9 $PPID; exit 0');
    assert.throws(
      () => pushFromCheckout({ name: 'claude/a', tip }),
      (e) => !(e instanceof RefusedError),
    );
    assert.deepEqual(heads(url), ['main'], 'the branch is gone, so a refusal would be untrue');
  });

  it('goes to the address it is given, not to the origin of the checkout it runs in', (t) => {
    const { url, other, tip, heads, pushFromCheckout } = repositories(t, ['claude/a', 'main']);
    pushFromCheckout({ name: 'claude/a', tip });
    assert.deepEqual(heads(url), ['main']);
    assert.deepEqual(heads(other), ['claude/a', 'main']);
  });
});

describe('delete-stale-branches — the workflow that runs it', () => {
  const source = readFileSync(path.join(ROOT, '.github/workflows/stale-branches.yml'), 'utf8');
  const workflow = yaml.load(source);
  const [job, ...otherJobs] = Object.values(workflow.jobs);
  const step = job.steps.find((s) => s.run?.includes('delete-stale-branches'));

  it('runs on its schedule and by hand, and on nothing else', () => {
    assert.deepEqual(Object.keys(workflow.on).sort(), ['schedule', 'workflow_dispatch']);
  });

  it('is red when the script is', () => {
    assert.doesNotMatch(source, /continue-on-error/);
  });

  it('has one job, in this repository alone, with write access to its contents only', () => {
    assert.deepEqual(otherJobs, []);
    assert.equal(job.if, "github.repository == 'Arsarneq/docent'");
    assert.deepEqual(workflow.permissions, { contents: 'read' });
    assert.deepEqual(job.permissions, { contents: 'write', 'pull-requests': 'read' });
  });

  it('gives the token to the one step that needs it', () => {
    const checkout = job.steps.find((s) => s.uses?.startsWith('actions/checkout@'));
    assert.equal(checkout.with['persist-credentials'], false);
    assert.equal(step.env.GH_TOKEN, '${{ github.token }}');
    assert.equal(source.match(/github\.token|secrets\b/g).length, 1, 'the token is named once');
  });

  it('deletes on its schedule, and on a manual run only when its input is ticked', () => {
    const { workflow_dispatch: manual } = workflow.on;
    assert.equal(manual.inputs.delete.type, 'boolean');
    assert.equal(manual.inputs.delete.default, false);
    assert.equal(
      step.env.DELETE,
      "${{ (github.event_name == 'schedule' || inputs.delete == true) && '--delete' || '' }}",
    );
    assert.equal(step.run.trim(), 'node scripts/delete-stale-branches.js ${DELETE:+"$DELETE"}');
    assert.equal(source.split('--delete').length, 2, '--delete stands in one place');
  });
});

describe('delete-stale-branches — the CI guide', () => {
  it('names the prefixes and the age the script goes by', () => {
    const guide = readFileSync(path.join(ROOT, 'docs/guides/ci.md'), 'utf8');
    const section = guide.split('### Daily stale-branch cleanup\n')[1].split('\n### ')[0];
    const prefixes = PREFIXES.map((prefix) => `\`${prefix}\``).join(' or ');
    assert.ok(section.includes(`its name begins with ${prefixes},`), prefixes);
    assert.ok(section.includes(`for ${MAX_AGE_DAYS} days`), `${MAX_AGE_DAYS} days`);
  });
});
