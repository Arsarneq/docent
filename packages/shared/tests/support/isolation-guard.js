/**
 * isolation-guard.js — a test run by Node's test runner (the packages' unit
 * suites, the reference implementations' unit and integration suites) leaves
 * its process as it found it, or fails (see docs/test/unit.md).
 *
 * The tests of one file share one process: its globals, its timers, its
 * environment and its working directory. What one test leaves behind is what
 * the next one starts on. Loaded by the runner preload beside this file, the
 * guard notes those four before each test and compares after the test and all
 * of its `afterEach` hooks have run. A difference fails that test with
 * `TEST LEAK` and a line per item:
 *
 * - `global added`, `global changed`, `global removed` — a property of
 *   `globalThis`, compared by identity;
 * - `still running` — a timer or an interval the test started and did not
 *   clear, where it keeps the process running (one released with `unref` is
 *   not seen), or an immediate still queued after the one turn of the event
 *   loop the guard waits so that it has run before the next test (one that
 *   queues itself again);
 * - `environment changed` — a name in `process.env` added, changed or removed;
 * - `working directory changed`.
 *
 * A test that needs one of these changed puts it back itself, in its body or
 * in an `afterEach`. What a file sets up once, at load or in a `before`
 * hook, is part of what each of its tests finds, and is not compared.
 *
 * Not seen: a change inside an object a global already holds (a property set
 * on `globalThis.chrome`, a method mocked on `Math`) and a listener added to
 * `process`. The tests of a file are taken to run one at a time; under a
 * `describe` with `concurrency` the comparison would name the wrong test.
 */

import { beforeEach } from 'node:test';

/**
 * Whether the runtime set this global by itself, on first use, so no test put
 * it there: the dispatcher `fetch` installs under a symbol whose number
 * differs between Node versions.
 */
const runtimeOwned = (key) =>
  typeof key === 'symbol' && (key.description ?? '').startsWith('undici.globalDispatcher.');

/** The runtime's own `setImmediate`, taken before a test can replace it. */
const queueImmediate = setImmediate;

/** The kinds of pending work a test can leave running. */
const WATCHED_RESOURCES = new Set(['Timeout', 'Immediate']);

function globalsNow() {
  const found = new Map();
  for (const key of Reflect.ownKeys(globalThis)) {
    if (runtimeOwned(key)) continue;
    const property = Object.getOwnPropertyDescriptor(globalThis, key);
    found.set(key, 'value' in property ? property.value : property.get);
  }
  return found;
}

function resourcesNow() {
  const counts = {};
  for (const kind of process.getActiveResourcesInfo()) {
    if (WATCHED_RESOURCES.has(kind)) counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return counts;
}

function stateNow() {
  return {
    globals: globalsNow(),
    resources: resourcesNow(),
    env: { ...process.env },
    cwd: process.cwd(),
  };
}

/**
 * What differs between two states, one line per item.
 * @returns {string[]}
 */
function differences(before, after) {
  const found = [];
  for (const key of after.globals.keys()) {
    if (!before.globals.has(key)) found.push(`global added: ${String(key)}`);
    else if (!Object.is(before.globals.get(key), after.globals.get(key)))
      found.push(`global changed: ${String(key)}`);
  }
  for (const key of before.globals.keys()) {
    if (!after.globals.has(key)) found.push(`global removed: ${String(key)}`);
  }
  for (const [kind, count] of Object.entries(after.resources)) {
    const more = count - (before.resources[kind] ?? 0);
    if (more > 0) found.push(`still running: ${kind} (${more})`);
  }
  for (const name of new Set([...Object.keys(before.env), ...Object.keys(after.env)])) {
    if (before.env[name] !== after.env[name]) found.push(`environment changed: ${name}`);
  }
  if (before.cwd !== after.cwd) found.push(`working directory changed: ${after.cwd}`);
  return found;
}

// A hook registered here, ahead of the test file, runs before every test of
// the file, nested ones too. The comparison is registered on the test itself,
// so it runs after the file's own `afterEach` hooks and fails that test.
beforeEach((t) => {
  const before = stateNow();
  t.after(async () => {
    // Read as the test ends: a timer the test left is counted now, whatever
    // ends while the guard waits below.
    const after = stateNow();
    // An immediate is given one turn of the loop to run, so that it has run
    // before the next test starts; only one still queued after that turn
    // (one that queues itself again) counts as still running.
    if ((after.resources.Immediate ?? 0) > (before.resources.Immediate ?? 0)) {
      await new Promise((resolve) => queueImmediate(resolve));
      after.resources.Immediate = resourcesNow().Immediate ?? 0;
    }
    const found = differences(before, after);
    if (found.length > 0) {
      throw new Error(
        `TEST LEAK: the test did not leave its process as it found it; put each item back in the test or in an afterEach (packages/shared/tests/support/isolation-guard.js):\n  ${found.join('\n  ')}`,
      );
    }
  });
});
