/**
 * The desktop suite's fixture: the built app, its panel as a Playwright page,
 * and real keyboard and mouse input for other windows.
 *
 * The app is the release build (`cargo build --release --features
 * tauri/custom-protocol`, the frontend from `scripts/build-desktop-dist.js`),
 * or the executable `DOCENT_DESKTOP_EXE` names. It starts with WebView2's
 * DevTools port open, so the panel is driven as a page through its own
 * handlers and the real backend, the way the extension suite drives its side
 * panel. The panel's buttons are clicked through that protocol, not with
 * operating-system input, so a click on the panel does not move the
 * foreground. Each test starts the app on a data folder of its own: `APPDATA`
 * points at a new temporary folder, where the app keeps its projects, so a
 * run never reads or removes the projects of a Docent installed on the
 * machine. The app's API keys are not kept there but in Windows Credential
 * Manager, per user, which this does not separate: run the suite as a user
 * with no Docent keys stored.
 */

import { test as base, chromium, expect } from '@playwright/test';
import { isolationFixtures } from '../../../../shared/tests/support/playwright-isolation.js';
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startValueWindow } from './value-window.js';
import { finishDriverRun, reportDriverLogs } from './driver-log.js';

const here = dirname(fileURLToPath(import.meta.url));
const DEVTOOLS_PORT = 9333;

export const APP_EXE =
  process.env.DOCENT_DESKTOP_EXE ??
  resolve(here, '../../../src-tauri/target/release/docent-desktop.exe');
/** The app's process name, as `Get-Process` and the driver's guard know it. */
export const APP_PROCESS = basename(APP_EXE, '.exe');

const POWERSHELL = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'];

async function waitForDevTools(child, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`the app exited with code ${child.exitCode}`);
    try {
      const res = await fetch(`http://127.0.0.1:${DEVTOOLS_PORT}/json/version`);
      if (res.ok) return;
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = e.message;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`the app's DevTools port did not answer within ${timeoutMs} ms (${last})`);
}

/**
 * The panel's page, once the panel has started up. The DevTools port can
 * answer before the WebView has created the page, so this waits for it, and
 * then for the panel's startup to draw the projects list (`panelStarted`),
 * before which the panel takes no input (docent#1085).
 */
async function waitForPanel(browser, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let pages = [];
  while (Date.now() < deadline) {
    pages = browser.contexts().flatMap((c) => c.pages());
    const panel = pages.find((p) => !p.url().startsWith('devtools:') && p.url() !== 'about:blank');
    if (panel) {
      await panel.waitForLoadState('domcontentloaded');
      // Polled on a timer, not on animation frames: a WebView behind another
      // window paints rarely, if at all.
      await panel
        .waitForFunction(panelStarted, undefined, {
          polling: 250,
          timeout: Math.max(deadline - Date.now(), 1),
        })
        .catch((e) => {
          throw new Error(
            `the panel did not finish starting up (no projects list drawn) within ${timeoutMs} ms: ${e.message}`,
          );
        });
      return panel;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(
    `no panel page within ${timeoutMs} ms among [${pages.map((p) => p.url()).join(', ')}]`,
  );
}

/**
 * Whether the panel's startup has drawn the projects list, evaluated in the
 * page: the projects view shown with its empty-state line un-hidden or a
 * project in the list. The markup ships the projects view un-hidden but the
 * line hidden and the list empty, and the page takes no input until just
 * before that list is drawn, so a click before then is not answered.
 */
export const panelStarted = () => {
  // In the page: the helper's own module has no document.
  const { document } = globalThis;
  const view = document.querySelector('#view-projects');
  if (!view || view.classList.contains('hidden')) return false;
  const empty = document.querySelector('#projects-empty');
  const list = document.querySelector('#project-list');
  return (!!empty && !empty.classList.contains('hidden')) || (!!list && list.children.length > 0);
};

/** Ends a process and its children (the WebView2 processes). */
function killTree(pid) {
  spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
}

/**
 * Starts the built app on fresh data and returns its panel as a page. With
 * `logPath`, the app's stdout and stderr go to that file, after a first line
 * naming the build, so a test's results keep what the app wrote. The capture
 * timings are on. `scratch` is the folder for the files the test has the app
 * write (the `scratch` fixture's), returned as `app.scratch`.
 */
export async function launchApp({ logPath, scratch } = {}) {
  if (!existsSync(APP_EXE)) throw new Error(`no app build at ${APP_EXE}`);
  const appData = mkdtempSync(join(tmpdir(), 'docent-e2e-data-'));
  const log = logPath ? openSync(logPath, 'w') : null;
  if (log !== null) writeSync(log, `app: ${APP_EXE}\n`);
  const child = spawn(APP_EXE, [], {
    env: {
      ...process.env,
      APPDATA: appData,
      // The capture timings: their block goes to the log as a capture stops.
      DOCENT_CAPTURE_TIMINGS: '1',
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${DEVTOOLS_PORT}`,
    },
    stdio: log === null ? 'ignore' : ['ignore', log, log],
  });
  // The app has its own copy of the file handle now.
  if (log !== null) closeSync(log);
  try {
    await waitForDevTools(child, 60_000);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${DEVTOOLS_PORT}`);
    const panel = await waitForPanel(browser, 30_000);
    return {
      panel,
      logPath,
      appData,
      scratch,
      async close() {
        await browser.close().catch(() => {});
        killTree(child.pid);
        rmSync(appData, { recursive: true, force: true, maxRetries: 5 });
      },
    };
  } catch (e) {
    killTree(child.pid);
    rmSync(appData, { recursive: true, force: true, maxRetries: 5 });
    throw e;
  }
}

/** The capture timings lines in a log: those that start `capture-timings `. */
function timingLines(logPath) {
  if (!logPath || !existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('capture-timings '));
}

/**
 * Pauses the capture if it records, and returns the lines of the capture
 * timings block the app writes to its log as the capture stops
 * (docs/test/e2e/desktop.md, Running the suite). Throws when no new block
 * comes within `timeoutMs`. Where no recording is open, or its capture does
 * not record, nothing is clicked and no lines are given.
 */
export async function pauseCapture(app, { timeoutMs = 15_000 } = {}) {
  const toggle = app.panel.locator('#btn-toggle-recording');
  if (!(await toggle.isVisible()) || !((await toggle.textContent()) ?? '').includes('Pause'))
    return [];
  const before = timingLines(app.logPath).length;
  await toggle.click();
  await expect(toggle).toContainText('Resume');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const lines = timingLines(app.logPath);
    if (lines.length > before) return lines.slice(before);
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`no capture timings block in ${app.logPath} within ${timeoutMs} ms of Pause`);
}

/**
 * Brings a process's window to the foreground (helpers/front.ps1). With
 * `dialog`, the process's open dialog window, waited for until it opens. A
 * window already in front is left alone; otherwise the unlock key press it
 * sends (front.ps1) is input, so call it before a recording starts. With
 * `noInput` it sends nothing and waits for the window to come to the front by
 * itself, which is safe while a recording runs.
 */
export function bringToFront(
  processName,
  { dialog = false, noInput = false, timeoutMs = 15_000 } = {},
) {
  const args = [
    ...POWERSHELL,
    join(here, 'front.ps1'),
    '-Process',
    processName,
    '-TimeoutMs',
    String(timeoutMs),
  ];
  if (dialog) args.push('-Class', '#32770');
  if (noInput) args.push('-NoInput');
  const r = spawnSync('powershell', args, { encoding: 'utf8' });
  if (r.status !== 0)
    throw new Error(`front.ps1 ${processName}: rc ${r.status}: ${r.stdout}${r.stderr}`);
  return r.stdout.trim();
}

/**
 * Waits until a process's window answers (helpers/answers.ps1): its message
 * loop takes a message and UI Automation describes a control in it. Sends no
 * input. Returns the milliseconds it took; throws when it does not answer.
 */
export function waitUntilAnswering(processName, { timeoutMs = 15_000 } = {}) {
  const r = spawnSync(
    'powershell',
    [
      ...POWERSHELL,
      join(here, 'answers.ps1'),
      '-Process',
      processName,
      '-TimeoutMs',
      String(timeoutMs),
    ],
    { encoding: 'utf8' },
  );
  if (r.status !== 0)
    throw new Error(`answers.ps1 ${processName}: rc ${r.status}: ${r.stdout}${r.stderr}`);
  return Number(r.stdout.trim());
}

/**
 * Sends real keyboard and mouse input with the driver (driver/drive.ps1,
 * steps as its README describes). Throws with the driver's log when it stops
 * early. The log of every run is kept for the test, and a failed test prints
 * and attaches it (helpers/driver-log.js).
 */
export function sendInput(steps, { gapMs = 30 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'docent-input-'));
  const stepsFile = join(dir, 'steps.json');
  const log = join(dir, 'drive.log');
  writeFileSync(stepsFile, JSON.stringify(steps));
  const r = spawnSync(
    'powershell',
    [
      ...POWERSHELL,
      join(here, '../driver/drive.ps1'),
      '-Steps',
      stepsFile,
      '-Log',
      log,
      '-GapMs',
      String(gapMs),
    ],
    { encoding: 'utf8' },
  );
  const logText = existsSync(log) ? readFileSync(log, 'utf8') : '';
  rmSync(dir, { recursive: true, force: true });
  return finishDriverRun(currentTestInfo(), { ...r, logText });
}

/** The running test's info, or none when called outside a test. */
function currentTestInfo() {
  try {
    return base.info();
  } catch {
    return undefined;
  }
}

/** Waits until a file exists and returns its text. */
export async function readWhenWritten(path, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const text = readFileSync(path, 'utf8');
      if (text.length > 0) return text;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${path} was not written within ${timeoutMs} ms`);
}

/**
 * Waits until a file holds a whole JSON document and returns it parsed. The
 * app writes an export in one plain write, so an early read can see part of
 * it: a read that does not parse is retried until the deadline.
 */
export async function readJsonWhenWritten(path, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      try {
        return JSON.parse(readFileSync(path, 'utf8'));
      } catch (e) {
        last = e;
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(
    `${path} held no whole JSON document within ${timeoutMs} ms: ${last ?? 'not written'}`,
  );
}

/**
 * Exports the open project through the panel's Export button and the app's
 * own save dialog, and returns the written document. The dialog is the app's
 * window, which the app does not record.
 */
export async function exportProject(app, file) {
  await app.panel.click('#btn-export-project');
  bringToFront(APP_PROCESS, { dialog: true });
  sendInput([{ window: { process: `${APP_PROCESS}.exe` } }, { chars: file }, { key: 'enter' }]);
  return readJsonWhenWritten(file);
}

/**
 * Imports `file` through the panel's Import button: types its path into the
 * app's own open dialog, as a person picking it.
 */
export async function importProject(app, file) {
  await app.panel.click('#btn-import-project');
  bringToFront(APP_PROCESS, { dialog: true });
  sendInput([{ window: { process: `${APP_PROCESS}.exe` } }, { chars: file }, { key: 'enter' }]);
}

/** The title of the app's window, which its message boxes carry too. */
const APP_TITLE = 'Docent Desktop';

/**
 * Waits for the app's next message box (the panel's alert(), which the app
 * shows as a native box outside the page), returns its text as a person reads
 * it, and closes it with Enter, as a person would.
 */
export function answerMessageBox({ timeoutMs = 15_000 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'docent-message-box-'));
  const out = join(dir, 'text.json');
  try {
    const r = spawnSync(
      'powershell',
      [
        ...POWERSHELL,
        join(here, 'message-box.ps1'),
        '-Process',
        APP_PROCESS,
        '-Title',
        APP_TITLE,
        '-Out',
        out,
        '-TimeoutMs',
        String(timeoutMs),
      ],
      { encoding: 'utf8' },
    );
    if (r.status !== 0) throw new Error(`message-box.ps1: rc ${r.status}: ${r.stdout}${r.stderr}`);
    const text = JSON.parse(readFileSync(out, 'utf8')).join('\n').replace(/\r\n/g, '\n');
    bringToFront(APP_PROCESS, { dialog: true });
    sendInput([{ window: { process: `${APP_PROCESS}.exe` } }, { key: 'enter' }]);
    return text;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The names of the projects the app has saved in its data folder, or none
 * where it has saved nothing.
 */
export function savedProjectNames(app) {
  const file = join(app.appData, 'com.docent.desktop', 'session.json');
  if (!existsSync(file)) return [];
  return (JSON.parse(readFileSync(file, 'utf8')).projects ?? []).map((p) => p.name);
}

const reported = new WeakSet();

/**
 * What was on the screen when a test failed: the windows (printed, so the job
 * log has them) and a screenshot (attached to the test's results), after the
 * logs of the test's input driver runs (helpers/driver-log.js). The
 * fixtures call it as they end, before they end the app or Notepad, so every
 * spec that uses them gets the report; it runs once per test.
 */
function reportScreenOnFailure(testInfo) {
  if (testInfo.status === testInfo.expectedStatus || reported.has(testInfo)) return;
  reported.add(testInfo);
  reportDriverLogs(testInfo);
  const png = testInfo.outputPath('screen.png');
  const r = spawnSync('powershell', [...POWERSHELL, join(here, 'screen.ps1'), '-Png', png], {
    encoding: 'utf8',
  });
  console.log(`[screen] ${testInfo.title}\n${r.stdout}${r.stderr}`);
  if (existsSync(png))
    testInfo.attachments.push({ name: 'screen', path: png, contentType: 'image/png' });
}

/**
 * The suite's test. `app` is the built app, started fresh for the test with
 * the capture timings on; `notepad` is Notepad, started for the test;
 * `valueWindow` is the suite's value window, started for the test with the
 * delay `valueWindowDelayMs`. Each ends after the test, a failed test reports the screen first, and a capture still
 * recording is paused before the app ends. `scratch` is a folder for the
 * files a test has a program write, made for the test and removed after it
 * (`app.scratch` is the same folder); the value window's program is built
 * into it.
 */
export const test = base.extend({
  ...isolationFixtures,
  // eslint-disable-next-line no-empty-pattern
  scratch: async ({}, use) => {
    const dir = mkdtempSync(join(tmpdir(), 'docent-e2e-'));
    try {
      await use(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  },
  // eslint-disable-next-line no-empty-pattern
  notepad: async ({}, use, testInfo) => {
    const child = spawn('notepad.exe', [], { stdio: 'ignore' });
    try {
      await use(child);
    } finally {
      reportScreenOnFailure(testInfo);
      killTree(child.pid);
    }
  },
  // The value window's delay, set by a spec with test.use (helpers/value-window.js).
  valueWindowDelayMs: [1000, { option: true }],
  valueWindow: async ({ scratch, valueWindowDelayMs }, use, testInfo) => {
    const child = startValueWindow(scratch, valueWindowDelayMs);
    try {
      await use(child);
    } finally {
      reportScreenOnFailure(testInfo);
      killTree(child.pid);
    }
  },
  app: async ({ scratch }, use, testInfo) => {
    const app = await launchApp({ logPath: testInfo.outputPath('app.log'), scratch });
    try {
      await use(app);
    } finally {
      reportScreenOnFailure(testInfo);
      // A capture still recording is paused, so the log holds its timings
      // block: the app writes none when it is ended while it records.
      await pauseCapture(app, { timeoutMs: 5_000 }).catch((e) =>
        console.log(`[timings] ${testInfo.title}: ${e.message}`),
      );
      await app.close();
    }
  },
});

export { expect } from '@playwright/test';
