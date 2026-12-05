/**
 * reference-server.js — the real Reference Sync Server for a desktop spec:
 * spawned as a child process on an ephemeral port over a fresh per-run storage
 * directory (through the desktop suite's reference-server-launcher.js, under
 * tests/integration), torn down with that directory.
 *
 * Twin of `packages/extension/tests/e2e/helpers/reference-server.js` — edit
 * both together. Each suite keeps its own copy, as with the launchers, so the
 * file stays governed by its own suite's docs.
 */

import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { mkdtemp, rm } from 'fs/promises';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// The desktop suite's spawnable entry for reference-implementations/sync-server: it
// runs the real server over the storage directory passed to it (see the
// launcher's header for the seam it exposes).
const SERVER_LAUNCHER = path.resolve(__dirname, '../../integration/reference-server-launcher.js');

/**
 * Spawn the real Reference Sync Server on an ephemeral port, storing under a
 * fresh per-run temp directory (passed through the launcher to the server's
 * own documented storage-provider override); resolve with its base URL once it
 * logs the bound address. The returned async `stop` kills the child and
 * removes the run's storage directory.
 *
 * @returns {Promise<{ baseUrl: string, stop: () => Promise<void> }>}
 */
export async function startReferenceServer() {
  // Fresh storage per run: simultaneous runs never share server state, and the
  // machine-wide default storage directory is never touched.
  const storageDir = await mkdtemp(path.join(os.tmpdir(), 'docent-desktop-sync-e2e-'));
  // `maxRetries` absorbs the transient EBUSY/EPERM a just-killed child's open
  // handles can cause on Windows.
  const removeStorageDir = () =>
    rm(storageDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  let child;
  try {
    return await new Promise((resolve, reject) => {
      child = spawn(
        process.execPath,
        [SERVER_LAUNCHER, '--storage-dir', storageDir, '--port', '0'],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let out = '';
      const onData = (chunk) => {
        out += chunk.toString();
        // startServer logs: "Reference Sync Server listening on http://localhost:<port>"
        const match = out.match(/listening on (http:\/\/\S+)/);
        if (match) {
          child.stdout.off('data', onData);
          resolve({
            baseUrl: match[1].trim(),
            stop: async () => {
              await new Promise((exited) => {
                if (child.exitCode !== null || child.signalCode !== null) {
                  exited();
                  return;
                }
                child.once('exit', exited);
                child.kill();
              });
              await removeStorageDir();
            },
          });
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', (c) => {
        out += c.toString();
      });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code !== null && code !== 0 && !out.includes('listening on')) {
          reject(new Error(`Reference server exited early (code ${code}):\n${out}`));
        }
      });
      setTimeout(() => reject(new Error(`Reference server did not start in time:\n${out}`)), 10000);
    });
  } catch (err) {
    // Kill the child BEFORE removing the directory — a server still starting
    // constructs its storage provider late enough to recreate a directory
    // removed under it. The wait is capped: this is already the failure path.
    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise((exited) => {
        const cap = setTimeout(exited, 5000);
        child.once('exit', () => {
          clearTimeout(cap);
          exited();
        });
        child.kill();
      });
    }
    await removeStorageDir().catch(() => {});
    throw err;
  }
}
