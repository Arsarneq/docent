/**
 * The value window (helpers/value-window.ps1): a program of the suite's own
 * whose window changes its text box's value a set time after F6.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** Builds the program into the folder `dir` and returns its path. */
function build(dir) {
  const out = join(dir, 'value-window.exe');
  const r = spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      join(here, 'value-window.ps1'),
      '-Out',
      out,
    ],
    { encoding: 'utf8' },
  );
  if (r.status !== 0 || !existsSync(out))
    throw new Error(`value-window.ps1: rc ${r.status}: ${r.stdout}${r.stderr}`);
  return out;
}

/**
 * Builds the value window into the folder `dir`, starts it with the box's
 * value set `delayMs` after F6, and returns its process. The `valueWindow`
 * fixture (helpers/desktop.js) calls it with the test's `scratch` folder and
 * ends the process.
 */
export function startValueWindow(dir, delayMs) {
  return spawn(build(dir), [String(delayMs)], { stdio: 'ignore' });
}

/** The program's process name, without `.exe`, as front.ps1 takes it; a driver guard adds `.exe`. */
export const VALUE_WINDOW_PROCESS = 'value-window';
