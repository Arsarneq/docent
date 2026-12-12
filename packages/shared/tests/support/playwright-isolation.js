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
 *     and the test fails. What a process from before the test starts is
 *     that process's own (a browser that lives as long as the worker
 *     starts helpers while a test runs). On Windows a parent id can name a process
 *     that has ended and whose id another took, so a process counts there
 *     only when it was created no earlier than the one its parent id names.
 *   - the listening servers this worker process holds;
 *   - the temp folder. Each test gets an empty temp folder of its own (the
 *     environment's TMPDIR, TMP and TEMP name it while the test runs, so
 *     `os.tmpdir()` and the processes the test starts use it), and it must
 *     be empty again when the test ends. Other runs on the machine write to
 *     the temp folder too; a folder per test keeps their entries out of the
 *     comparison. What a test left is removed with the folder.
 *     A folder named `playwright-tracing-…` is made for a traced attempt
 *     and is read after the test's fixtures have ended: it is no leak, and
 *     it is removed with the test's folder when the worker ends.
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

/**
 * Every process on the machine: pid, parent pid and command line; on Windows
 * also when it was created, which is what tells a parent id that still names
 * its process from one whose process ended and whose id another took.
 */
function listProcesses() {
  const windows = process.platform === 'win32';
  const listing = windows
    ? spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-CimInstance Win32_Process | ForEach-Object { ' +
            '$c = if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }; ' +
            '"$($_.ProcessId) $($_.ParentProcessId) $c $($_.CommandLine)" }',
        ],
        { encoding: 'utf8' },
      )
    : spawnSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' });
  if (listing.status !== 0) {
    throw new Error(`isolation guard: the process list could not be read: ${listing.stderr}`);
  }
  const line = windows ? /^(\d+)\s+(\d+)\s+(\d+)\s*(.*)$/ : /^(\d+)\s+(\d+)()\s*(.*)$/;
  const found = [];
  for (const text of listing.stdout.split('\n')) {
    const match = text.trim().match(line);
    if (!match) continue;
    const pid = Number(match[1]);
    // The listing's own process is one of ours for as long as it runs.
    if (pid === listing.pid) continue;
    const entry = { pid, parent: Number(match[2]), command: match[4] };
    if (windows) entry.created = Number(match[3]);
    found.push(entry);
  }
  return found;
}

/**
 * The processes of `all` that stand below the process `root`, by pid: its
 * children and theirs. Where the entries carry a creation time, a process
 * counts as a child only when it was created no earlier than the process its
 * parent id names.
 */
export function processesBelow(all, root) {
  const byPid = new Map(all.map((entry) => [entry.pid, entry]));
  const below = new Map();
  let frontier = [root];
  while (frontier.length > 0) {
    const next = [];
    for (const candidate of all) {
      if (below.has(candidate.pid) || candidate.pid === root) continue;
      if (!frontier.includes(candidate.parent)) continue;
      const parent = byPid.get(candidate.parent);
      const afterItsParent =
        candidate.created === undefined ||
        (parent?.created !== undefined && candidate.created >= parent.created);
      if (!afterItsParent) continue;
      below.set(candidate.pid, candidate.command);
      next.push(candidate.pid);
    }
    frontier = next;
  }
  return below;
}

/**
 * The processes of `all` below `root` that were started since `before` (a
 * set of pids) was noted, and that no process of `before` stands above. What
 * an older process starts is its own: a browser that lives as long as the
 * worker starts helpers of its own while a test runs.
 */
export function processesStartedSince(all, root, before) {
  return processesBelow(
    all.filter((entry) => !before.has(entry.pid)),
    root,
  );
}

function processesBelowThisOne() {
  return processesBelow(listProcesses(), process.pid);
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

/**
 * Temp entries made for a traced attempt. The trace is put together from
 * them after the test's fixtures have ended, so the guard may not remove
 * them as a test ends.
 */
const TRACE_FOLDER = /^playwright-tracing-/;

/** Temp folders of this worker's tests that still held a trace folder. */
const foldersKeptForTheTrace = [];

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

/** The processes the test started that are still running after the wait. */
async function processesLeftRunning(before) {
  const deadline = Date.now() + PROCESS_EXIT_WAIT_MS;
  for (;;) {
    const left = [...processesStartedSince(listProcesses(), process.pid, before)];
    if (left.length === 0 || Date.now() >= deadline) return left;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export const isolationFixtures = {
  // What a suite starts once for the whole worker; see the header.
  // The runner reads a fixture's needs from the pattern, so an empty one stays.
  // eslint-disable-next-line no-empty-pattern
  startedOncePerWorker: [async ({}, use) => use(), { scope: 'worker' }],

  // Removes, as the worker ends, the temp folders kept for their trace folders.
  tempFoldersKeptForTheTrace: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      try {
        await use();
      } finally {
        for (const folder of foldersKeptForTheTrace.splice(0)) {
          fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
        }
      }
    },
    { scope: 'worker' },
  ],

  isolationGuard: [
    async ({ startedOncePerWorker, tempFoldersKeptForTheTrace }, use) => {
      void startedOncePerWorker;
      void tempFoldersKeptForTheTrace;
      const before = {
        processes: new Set(processesBelowThisOne().keys()),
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
        const entries = fs.readdirSync(temp.folder);
        const theTests = entries.filter((entry) => !TRACE_FOLDER.test(entry));
        for (const entry of theTests) left.push(`temp entry left behind: ${entry}`);
        if (theTests.length === entries.length) {
          fs.rmSync(temp.folder, { recursive: true, force: true, maxRetries: 5 });
        } else {
          for (const entry of theTests) {
            fs.rmSync(path.join(temp.folder, entry), {
              recursive: true,
              force: true,
              maxRetries: 5,
            });
          }
          foldersKeptForTheTrace.push(temp.folder);
        }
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
