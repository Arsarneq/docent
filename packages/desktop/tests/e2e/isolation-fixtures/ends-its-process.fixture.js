import { spawn } from 'child_process';
import { test } from '../helpers/desktop.js';

test('starts a process and ends it', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  await gone;
});
