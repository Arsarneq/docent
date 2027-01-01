/**
 * corpus-port-reserved.test.js — holds the suite workflow to reserving the
 * corpus page server's port, for the reason the corpus page gives
 * (docs/verification/scripted-truth-corpus.md, Run surface). That the
 * reservation took is the step's own to check, where it runs.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const workflow = yaml.load(readFileSync(join(ROOT, '.github', 'workflows', 'test.yml'), 'utf8'));

/** The steps of every job that starts the corpus page server on Linux. */
const corpusJobs = Object.entries(workflow.jobs)
  .map(([name, job]) => ({ name, steps: job.steps ?? [] }))
  .filter(({ steps }) => steps.some(({ run }) => startsTheServer(run)));

/** Whether a step's command runs a Playwright config that starts the corpus page server. */
function startsTheServer(run = '') {
  return /playwright\.(corpus|vectors)\.config\.js|(corpus|vectors):produce:extension|vectors:check(?!:)/.test(
    run,
  );
}

describe('test.yml and the corpus page server’s port', () => {
  // Regression: #1233 — the corpus step failed with EADDRINUSE on its fixed port
  // https://github.com/Arsarneq/docent/issues/1233
  it('regression_1233_the_port_is_reserved_before_the_tests_open_connections', () => {
    assert.ok(corpusJobs.length > 0, 'no job of test.yml starts the corpus page server');
    for (const { name, steps } of corpusJobs) {
      const reserve = steps.findIndex(({ run = '' }) =>
        run.includes('net.ipv4.ip_local_reserved_ports='),
      );
      assert.notEqual(reserve, -1, `${name} does not reserve the port`);
      assert.match(steps[reserve].run, /import \{ CORPUS_PORT \} from '\.\/corpus\/serve\.js'/);
      const first = steps.findIndex(({ run = '' }) => /\b(npm|npx)\b/.test(run));
      assert.ok(reserve < first, `${name} installs or tests before it reserves the port`);
      const server = steps.find(({ run }) => startsTheServer(run));
      assert.equal(steps[reserve].if, server.if, `${name} reserves the port in other shards`);
    }
  });
});
