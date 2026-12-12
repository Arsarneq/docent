/**
 * playwright-isolation.js — the guard a Playwright suite's `test` carries:
 * a test that leaves the machine changed for the next one fails.
 *
 * Spread `isolationFixtures` into a suite's base `test` (`base.extend`). The
 * guard is an automatic fixture of each test: it is set up before the test's
 * other fixtures of that kind and torn down after them, so it sees what the
 * test and its fixtures left together. It compares, before and after:
 *
 *   - the processes below this worker process (a browser, a server, a tool
 *     the test started). One still running after a short wait is stopped,
 *     and the test fails. On Windows this comparison is not made: a parent
 *     id there can name a process that has ended and whose id another took.
 *   - the listening servers this worker process holds;
 *   - the temp folder. Each test gets an empty temp folder of its own (the
 *     environment's TMPDIR, TMP and TEMP name it while the test runs, so
 *     `os.tmpdir()` and the processes the test starts use it), and it must
 *     be empty again when the test ends. Other runs on the machine write to
 *     the temp folder too; a folder per test keeps their entries out of the
 *     comparison. What a test left is removed with the folder.
 *
 * It fails the test with a message that starts with TEST LEAK and names
 * each thing left behind.
 *
 * A fixture that lives as long as the worker (the runner's own `browser`, a
 * suite's shared server) starts inside the first test that needs it and
 * stays, which the guard would read as left behind. A suite that has such
 * fixtures names them in `startedOncePerWorker`, which the guard waits for
 * before its first note:
 *
 *     base.extend({
 *       ...isolationFixtures,
 *       startedOncePerWorker: [async ({ browser }, use) => use(), { scope: 'worker' }],
 *     })
 *
 * Not seen: a process whose parent has already exited (it no longer stands
 * below the worker), a server released with `unref`, a temp path worked out
 * before the test began (a constant a module holds), and anything outside
 * these three. With retries, a test that leaks on one attempt and not on the
 * next is reported as flaky.
 *
 * This module imports nothing from Playwright, so each suite extends its own
 * copy of the runner with it.
 */

import { spawnSync } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';

/** How long a process the test started may take to end by itself. */
const PROCESS_EXIT_WAIT_MS = 3000;

/** Every process on the machine: pid, parent pid and command line. */
function listProcesses() {
  const listing = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' });
  if (listing.status !== 0) {
    throw new Error(`isolation guard: the process list could not be read: ${listing.stderr}`);
  }
  const found = [];
  for (const line of listing.stdout.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s*(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    // The listing's own process is one of ours for as long as it runs.
    if (pid === listing.pid) continue;
    found.push({ pid, parent: Number(match[2]), command: match[3] });
  }
  return found;
}

/** The processes below this one, by pid; none is read on Windows. */
function processesBelowThisOne() {
  if (process.platform === 'win32') return new Map();
  const all = listProcesses();
  const below = new Map();
  let frontier = [process.pid];
  while (frontier.length > 0) {
    const next = [];
    for (const candidate of all) {
      if (frontier.includes(candidate.parent) && !below.has(candidate.pid)) {
        below.set(candidate.pid, candidate.command);
        next.push(candidate.pid);
      }
    }
    frontier = next;
  }
  return below;
}

/** The listening servers this process holds, as `address:port`. */
function listeningServers() {
  const found = new Set();
  for (const handle of process._getActiveHandles()) {
    if (handle instanceof net.Server && handle.listening) {
      const address = handle.address();
      found.add(typeof address === 'string' ? address : `${address.address}:${address.port}`);
    }
  }
  return found;
}

/** The environment names a process reads its temp folder from. */
const TEMP_NAMES = ['TMPDIR', 'TMP', 'TEMP'];

/** Points the temp folder at a new empty one; returns it and the way back. */
function ownTempFolder() {
  const earlier = TEMP_NAMES.map((name) => [name, process.env[name]]);
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'docent-test-'));
  for (const name of TEMP_NAMES) process.env[name] = folder;
  return {
    folder,
    putBack() {
      for (const [name, value] of earlier) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    },
  };
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The processes started since `before` that are still running after the wait. */
async function processesLeftRunning(before) {
  const deadline = Date.now() + PROCESS_EXIT_WAIT_MS;
  for (;;) {
    const left = [...processesBelowThisOne()].filter(([pid]) => !before.has(pid));
    if (left.length === 0 || Date.now() >= deadline) return left;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export const isolationFixtures = {
  // What a suite starts once for the whole worker; see the header.
  // The runner reads a fixture's needs from the pattern, so an empty one stays.
  // eslint-disable-next-line no-empty-pattern
  startedOncePerWorker: [async ({}, use) => use(), { scope: 'worker' }],

  isolationGuard: [
    async ({ startedOncePerWorker }, use) => {
      void startedOncePerWorker;
      const before = {
        processes: processesBelowThisOne(),
        servers: listeningServers(),
      };
      const temp = ownTempFolder();

      const left = [];
      try {
        await use();

        for (const [pid, command] of await processesLeftRunning(before.processes)) {
          left.push(`process left running: ${pid} ${command}`);
          if (isRunning(pid)) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              // It ended between the check and the signal.
            }
          }
        }
        for (const server of listeningServers()) {
          if (!before.servers.has(server)) left.push(`listening server left open: ${server}`);
        }
      } finally {
        // Whatever failed above, the next test starts from the shared temp
        // folder again and not from inside this one.
        temp.putBack();
        for (const entry of fs.readdirSync(temp.folder)) {
          left.push(`temp entry left behind: ${entry}`);
        }
        fs.rmSync(temp.folder, { recursive: true, force: true, maxRetries: 5 });
      }
      if (left.length > 0) {
        throw new Error(
          `TEST LEAK: this test left the machine changed for the next one:\n  ${left.join('\n  ')}`,
        );
      }
    },
    { auto: true },
  ],
};
