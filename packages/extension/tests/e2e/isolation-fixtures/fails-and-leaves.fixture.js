import fs from 'fs';
import os from 'os';
import path from 'path';
import { test, expect } from '../helpers/guarded-test.js';

test('fails its own assertion and leaves a temp folder', async () => {
  fs.mkdtempSync(path.join(os.tmpdir(), 'docent-e2e-left-'));
  expect(1, 'the test own failure').toBe(2);
});
