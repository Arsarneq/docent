import fs from 'fs';
import os from 'os';
import path from 'path';
import { test } from '../helpers/guarded-test.js';

// Only a trace folder is let through; this one a test's own browser would make.
test('leaves a temp folder with the runner name in front', async () => {
  fs.mkdirSync(path.join(os.tmpdir(), 'playwright-artifacts-left'));
});
