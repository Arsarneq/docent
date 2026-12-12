import { spawn } from 'child_process';
import { test as guarded } from '../helpers/guarded-test.js';

// A process that lives as long as the worker, named to the guard.
const test = guarded.extend({
  helper: [
    async ({}, use) => {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
      });
      await use(child);
      child.kill();
    },
    { scope: 'worker' },
  ],
  startedOncePerWorker: [
    async ({ helper }, use) => {
      void helper;
      await use();
    },
    { scope: 'worker' },
  ],
});

test('uses what the worker started', async ({ helper }) => {
  if (!helper.pid) throw new Error('the helper did not start');
});

test('uses it again', async ({ helper }) => {
  if (!helper.pid) throw new Error('the helper did not start');
});
