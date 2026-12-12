/**
 * test-workflow-concurrency.test.js — holds what .github/workflows/test.yml
 * states about superseded runs (docs/guides/ci.md §Superseded PR runs are
 * cancelled).
 *
 * A new push to a pull request starts a fresh suite run; the run on the older
 * head tests a commit that can no longer merge, so the suite cancels it. A run
 * on main and a run called by a publish workflow are never cancelled: main's
 * runs are the record of main, and a release waits on its own run. The group
 * key is the PR number, so two PRs never cancel each other, and every run that
 * is not a PR run gets a group of its own.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const workflow = yaml.load(readFileSync(join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8'));

describe('test.yml cancels superseded PR runs and nothing else', () => {
  it('states a workflow-level concurrency map', () => {
    assert.equal(
      typeof workflow.concurrency,
      'object',
      'test.yml states no workflow-level concurrency map',
    );
    assert.notEqual(workflow.concurrency, null);
  });

  it('groups PR runs by PR number and gives every other run its own group', () => {
    assert.equal(
      workflow.concurrency?.group,
      "${{ github.workflow }}-${{ github.event.pull_request.number && format('pr-{0}', github.event.pull_request.number) || format('run-{0}', github.run_id) }}",
      'the group must be pr-<number> for a PR run and run-<run id> for every other run',
    );
  });

  it('cancels in progress only for pull_request events', () => {
    const cancel = String(workflow.concurrency?.['cancel-in-progress'] ?? '');
    assert.match(
      cancel,
      /^\$\{\{\s*github\.event_name\s*==\s*'pull_request'\s*\}\}$/,
      `cancel-in-progress must be the pull_request test alone, found: ${cancel || '(none)'}`,
    );
  });
});
