/**
 * playwright-isolation.test.js — which processes the Playwright isolation
 * guard counts as standing below a worker
 * (packages/shared/tests/support/playwright-isolation.js).
 *
 * The guard stops what it finds, so the walk must reach only what the worker
 * started. Windows keeps a process's parent id after the parent has ended
 * and gives the id to a later process; there a child counts only when it was
 * created no earlier than the process its parent id names.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { processesBelow, processesStartedSince } from '../support/playwright-isolation.js';

describe('the processes below a worker', () => {
  it('are its children and theirs, at any depth, and no other process', () => {
    const all = [
      { pid: 1, parent: 0, command: 'init' },
      { pid: 10, parent: 1, command: 'worker' },
      { pid: 11, parent: 10, command: 'browser' },
      { pid: 12, parent: 11, command: 'renderer' },
      { pid: 13, parent: 12, command: 'helper' },
      { pid: 20, parent: 1, command: 'another program' },
      { pid: 21, parent: 20, command: 'its child' },
    ];
    assert.deepEqual(
      [...processesBelow(all, 10)],
      [
        [11, 'browser'],
        [12, 'renderer'],
        [13, 'helper'],
      ],
    );
  });

  it('leave out a process created before the one its parent id names', () => {
    // The browser took id 300 after the process that started the shell
    // ended; the shell still names 300 as its parent.
    const all = [
      { pid: 10, parent: 1, created: 1000, command: 'worker' },
      { pid: 300, parent: 10, created: 2000, command: 'browser' },
      { pid: 301, parent: 300, created: 2001, command: 'renderer' },
      { pid: 40, parent: 300, created: 5, command: 'shell' },
      { pid: 41, parent: 40, created: 6, command: 'a program the shell started' },
    ];
    assert.deepEqual(
      [...processesBelow(all, 10)],
      [
        [300, 'browser'],
        [301, 'renderer'],
      ],
    );
  });

  it('leave out a process created before the worker that names the worker id as parent', () => {
    const all = [
      { pid: 10, parent: 1, created: 1000, command: 'worker' },
      { pid: 50, parent: 10, created: 900, command: 'older than the worker' },
      { pid: 51, parent: 10, created: 1000, command: 'started as the worker did' },
    ];
    assert.deepEqual([...processesBelow(all, 10)], [[51, 'started as the worker did']]);
  });

  it('are none when the worker itself is not listed with a creation time others carry', () => {
    const all = [{ pid: 60, parent: 10, created: 900, command: 'names a parent not listed' }];
    assert.deepEqual([...processesBelow(all, 10)], []);
  });
});

describe('the processes a test started', () => {
  it('are the new ones below the worker that no older process stands above', () => {
    // The browser ran before the test. During it the browser started a
    // helper of its own, and the test started a server that started a child.
    const before = new Set([11]);
    const all = [
      { pid: 10, parent: 1, command: 'worker' },
      { pid: 11, parent: 10, command: 'browser' },
      { pid: 12, parent: 11, command: 'the browser own helper' },
      { pid: 13, parent: 10, command: 'server' },
      { pid: 14, parent: 13, command: 'the server child' },
    ];
    assert.deepEqual(
      [...processesStartedSince(all, 10, before)],
      [
        [13, 'server'],
        [14, 'the server child'],
      ],
    );
  });
});
