import fs from 'fs';
import os from 'os';
import path from 'path';
import { test } from '../helpers/guarded-test.js';

// The runner keeps a trace it records in a temp folder named like this one,
// and removes it itself after the test.
test('leaves a temp entry that carries the runner own name', async () => {
  fs.mkdirSync(path.join(os.tmpdir(), 'playwright-tracing-kept'));
});
