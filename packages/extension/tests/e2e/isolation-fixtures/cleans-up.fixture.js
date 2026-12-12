import { spawn } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { test } from '../helpers/guarded-test.js';

test('starts a process, a server and a temp folder and ends all three', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docent-e2e-kept-'));

  fs.rmSync(dir, { recursive: true });
  await new Promise((resolve) => server.close(resolve));
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  await gone;
});
