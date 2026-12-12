import fs from 'fs';
import os from 'os';
import path from 'path';
import { test, expect } from '../helpers/guarded-test.js';

// A traced attempt leaves folders named like this one in the test's temp
// folder, and the runner still reads them after the test's fixtures end.
let entry;

test('leaves a folder named as a trace folder', async () => {
  entry = path.join(os.tmpdir(), 'playwright-tracing-kept');
  fs.mkdirSync(entry);
});

test('the folder is still there while the worker runs', async () => {
  expect(fs.existsSync(entry)).toBe(true);
});
