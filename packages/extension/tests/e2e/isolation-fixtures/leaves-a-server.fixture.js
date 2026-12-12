import http from 'http';
import { test } from '../helpers/guarded-test.js';

test('opens a listening server and does not close it', async () => {
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
});
