import fs from 'fs';
import os from 'os';
import path from 'path';
import { test } from '../helpers/guarded-test.js';

test('makes a temp folder and does not remove it', async () => {
  fs.mkdtempSync(path.join(os.tmpdir(), 'docent-e2e-left-'));
});
