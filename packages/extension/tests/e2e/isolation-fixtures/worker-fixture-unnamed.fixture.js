import { spawn } from 'child_process';
import { test as guarded } from '../helpers/guarded-test.js';

// A process that lives as long as the worker, not named to the guard.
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
});

test('is the first to need what the worker starts', async ({ helper }) => {
  if (!helper.pid) throw new Error('the helper did not start');
});
