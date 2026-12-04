/**
 * The value window (helpers/value-window.ps1): a program of the suite's own
 * whose window changes its text box's value a set time after F6.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
let built = null;

/** Builds the program once per run and returns its path. */
function build() {
  if (built && existsSync(built)) return built;
  const out = join(mkdtempSync(join(tmpdir(), 'docent-e2e-value-window-')), 'value-window.exe');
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
  built = out;
  return out;
}

/**
 * Starts the value window with the box's value set `delayMs` after F6, and
 * returns its process. The `valueWindow` fixture (helpers/desktop.js) calls
 * it and ends the process.
 */
export function startValueWindow(delayMs) {
  return spawn(build(), [String(delayMs)], { stdio: 'ignore' });
}

/** The program's process name, without `.exe`, as front.ps1 takes it; a driver guard adds `.exe`. */
export const VALUE_WINDOW_PROCESS = 'value-window';
