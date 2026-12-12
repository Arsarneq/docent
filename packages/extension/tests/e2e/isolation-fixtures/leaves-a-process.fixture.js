import { spawn } from 'child_process';
import { test } from '../helpers/guarded-test.js';

test('starts a process and does not stop it', async () => {
  spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
});
