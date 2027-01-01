/**
 * Playwright fixture that launches Chrome with the Docent extension loaded.
 *
 * Extensions require a persistent browser context (not the default incognito).
 * This fixture provides:
 *   - A browser context with the extension loaded (`context`)
 *   - The extension's service worker (`serviceWorker`), the storage-access seam
 *   - A `testPage` on a served URL with recording started (and stopped on
 *     teardown)
 *   - Helpers: setTestContent, getPendingActions, clearPendingActions,
 *     waitForActionsToSettle
 *
 * Key insight: chrome.storage.local is only accessible from extension contexts
 * (service worker, extension pages), not from regular page contexts. We access
 * it via the service worker's evaluate method.
 *
 * Recorder injection: the service worker injects content/recorder.js
 * programmatically (chrome.scripting.executeScript), and only while a recording
 * is active: a sweep of the open http/https tabs at record-start, then each
 * frame as it finishes loading (webNavigation.onCompleted). A top-level test
 * page therefore lives on a real http(s) URL — the initial page because that is
 * what the sweep's tab query matches, and a mid-recording page because reaching
 * it takes the real navigation that fires the per-frame route, while its
 * http(s) URL is what a restart's record-start sweep matches again (ECP-2) — so
 * we serve test HTML via a local HTTP server.
 *
 * Coverage: Uses CDP Profiler on the testPage to capture content script
 * (recorder.js) execution in the page's isolated world.
 */

import { test as base, chromium, expect } from './guarded-test.js';
import path from 'path';
import { fileURLToPath } from 'url';
import http from 'http';
import fs from 'fs';
import { waitForWorkerStart } from './extension-started.js';
import { installReadyProbe, waitForFrameReady } from './frame-ready.js';
import { writeRawDump } from '../../../../shared/tests/support/coverage-run.js';

// The active service worker for the current test. Set by the serviceWorker
// fixture; read by setTestContent (which is a free function with no fixture
// access). Safe because the e2e config runs with workers: 1 (tests serialise).
let currentServiceWorker = null;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(__dirname, '../../..');
const coverageDir = path.resolve(__dirname, '../coverage');
const rawDir = path.resolve(coverageDir, 'raw');

// Ensure coverage directories exist
fs.mkdirSync(rawDir, { recursive: true });

let contentCoverageCounter = 0;

// ─── Local HTTP server for serving test pages ─────────────────────────────────
// A served page is what satisfies both of the SW's injection routes (ECP-2).
// The initial testPage navigation happens before recording flips, so the
// record-start sweep's tab query — the open http/https tabs — is what reaches
// it; and setTestContent, running mid-recording, is reached by the per-frame
// route, because a real navigation produces the webNavigation.onCompleted that
// route keys on, which page.setContent never performs.

let server;
let serverPort;
let serverReady;

const serverReadyPromise = new Promise((resolve) => {
  serverReady = resolve;
});

function startServer() {
  server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(req.headers['x-test-html'] || '<html><body></body></html>');
  });
  server.listen(0, '127.0.0.1', () => {
    serverPort = server.address().port;
    serverReady();
  });
}

startServer();

/**
 * Extended Playwright test fixture with extension helpers.
 */
export const test = base.extend({
  // Override the default context to use a persistent context with the extension.
  context: async ({}, use) => {
    await serverReadyPromise;
    const context = await chromium.launchPersistentContext('', {
      headless: false, // Extensions don't work in headless mode
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        '--no-first-run',
        '--disable-default-apps',
        '--disable-popup-blocking',
      ],
    });
    await use(context);
    await context.close();
  },

  // Provide the extension's service worker for storage access.
  serviceWorker: async ({ context }, use) => {
    let sw;
    if (context.serviceWorkers().length > 0) {
      sw = context.serviceWorkers()[0];
    } else {
      sw = await context.waitForEvent('serviceworker');
    }
    // Install the FRAME_READY probe before any navigation so readiness waits can
    // observe the recorder attaching, and expose the SW to setTestContent.
    await installReadyProbe(sw);
    await waitForWorkerStart(sw);
    currentServiceWorker = sw;
    await use(sw);
    currentServiceWorker = null;
  },

  // Provide a page that's ready for testing (recording active, on an http URL).
  testPage: async ({ context, serviceWorker }, use) => {
    // Reuse the default about:blank tab instead of creating a new one.
    const page = context.pages()[0] || (await context.newPage());

    // Start CDP profiler BEFORE navigation so it captures content script load
    let cdpSession;
    try {
      cdpSession = await context.newCDPSession(page);
      await cdpSession.send('Profiler.enable');
      await cdpSession.send('Profiler.startPreciseCoverage', {
        callCount: true,
        detailed: true,
      });
    } catch {
      cdpSession = null;
    }

    // Navigate to the local server. The SW injects the recorder only while
    // recording (ECP-2), so nothing runs here until recording is turned on below.
    const pageUrl = `http://127.0.0.1:${serverPort}/`;
    await page.goto(pageUrl);

    // Start recording via the service worker. Flipping `recording` true fires
    // the SW's recording-flag watch: it runs the record-start sweep, injecting
    // the recorder into every frame the browser lets the extension reach in
    // every open http/https tab, this one included, and seeding the
    // active-frame registry from the browser's frame table (ECP-2; ECP-3).
    await serviceWorker.evaluate(async () => {
      await chrome.storage.local.set({ recording: true, pendingActions: [], pendingCount: 0 });
    });

    // Wait until the recorder reports FRAME_READY for this frame (via the SW),
    // instead of a fixed sleep — the frame is ready to capture exactly then. The
    // recorder's isolated-world window flag is invisible to this main-world page,
    // so readiness is observed through the service worker.
    await waitForFrameReady(serviceWorker, pageUrl);

    await use(page);

    // Collect content script coverage before stopping
    if (cdpSession) {
      try {
        const { result: coverage } = await cdpSession.send('Profiler.takePreciseCoverage');
        await cdpSession.send('Profiler.stopPreciseCoverage');
        await cdpSession.send('Profiler.disable');
        await cdpSession.detach();

        // Get extension ID for filtering
        const swUrl = serviceWorker.url();
        const match = swUrl.match(/chrome-extension:\/\/([^/]+)/);
        const extensionId = match ? match[1] : '';
        const prefix = `chrome-extension://${extensionId}/`;

        const extensionScripts = coverage
          .filter((entry) => entry.url.startsWith(prefix))
          .map((entry) => ({ url: entry.url, functions: entry.functions }));

        if (extensionScripts.length > 0) {
          writeRawDump(rawDir, 'content', contentCoverageCounter++, extensionScripts);
        }
      } catch {
        // Best-effort — don't break tests
      }
    }

    // Stop recording after test.
    await serviceWorker.evaluate(async () => {
      await chrome.storage.local.set({ recording: false });
    });
    await page.close();
  },
});

export { expect } from '@playwright/test';
import { expect as expectFor } from '@playwright/test';

/**
 * A pinned known defect: green while `assertion` fails with a message holding
 * `expectedFailure`, red when it passes (the defect is fixed: make it a plain
 * assertion in the fix) or fails otherwise. Playwright's whole-test fail mark pins no
 * assertion, so the suite does not use it.
 *
 * @param {string} issue — the open issue, e.g. `docent#238`
 * @param {string} expectedFailure — text the assertion's failure message holds
 * @param {() => unknown | Promise<unknown>} assertion
 */
export async function knownDefect(issue, expectedFailure, assertion) {
  let err;
  try {
    await assertion();
  } catch (e) {
    err = e;
  }
  expectFor(err, `${issue} no longer reproduces: make this a plain assertion`).toBeDefined();
  // eslint-disable-next-line no-control-regex
  expectFor(err.message.replace(/\u001b\[[0-9;]*m/g, '')).toContain(expectedFailure);
}

/**
 * Set page content via navigation to the local server with the HTML as response.
 * The navigation is what keeps a recorder live in the new document: it produces
 * the webNavigation.onCompleted the per-frame injection route keys on (ECP-2),
 * which page.setContent never performs.
 */
export async function setTestContent(page, html) {
  await page.route(`http://127.0.0.1:${serverPort}/**`, (route) => {
    route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: html,
    });
  });
  const url = `http://127.0.0.1:${serverPort}/test-${Date.now()}`;
  await page.goto(url);
  // After navigation the new document has no recorder until the SW re-injects it
  // (on webNavigation.onCompleted while recording). Wait until the recorder
  // reports FRAME_READY (via the SW) rather than a fixed sleep, so capture is
  // guaranteed live before the test acts. The SW is stashed by the serviceWorker
  // fixture since this free function has no fixture access.
  await waitForFrameReady(currentServiceWorker, url);
}

/**
 * Open an extension page in the background, start a recording from it, and
 * bring the test page back to the front. Returns a sender of worker messages
 * that name the active recording.
 */
export async function startRecordingFromAPage(context, serviceWorker, testPage) {
  const extensionId = new URL(serviceWorker.url()).host;
  const extensionPage = await context.newPage();
  await extensionPage.goto(`chrome-extension://${extensionId}/sidepanel/index.html`);
  const send = (message) =>
    extensionPage.evaluate(async (m) => {
      const ids = await chrome.storage.local.get(['activeProjectId', 'activeRecordingId']);
      return chrome.runtime.sendMessage({
        project_id: ids.activeProjectId ?? null,
        recording_id: ids.activeRecordingId ?? null,
        ...m,
      });
    }, message);
  expect((await send({ type: 'PROJECT_CREATE', name: 'P' })).ok).toBe(true);
  expect((await send({ type: 'RECORDING_CREATE', name: 'R' })).ok).toBe(true);
  await testPage.bringToFront();
  return send;
}

/**
 * Read pendingActions from chrome.storage.local via the service worker.
 */
export async function getPendingActions(serviceWorker) {
  return await serviceWorker.evaluate(async () => {
    const { pendingActions } = await chrome.storage.local.get('pendingActions');
    return pendingActions ?? [];
  });
}

/**
 * Clear pendingActions in chrome.storage.local via the service worker.
 *
 * The worker stores an action a few turns after the input that made it (a
 * click waits for the tab's other frames to end their typing), and this
 * clear writes past the worker's queue. So it first waits until the list has
 * stopped growing: an action still on its way would otherwise land in the
 * list after the clear and be taken for one the test made next.
 */
export async function clearPendingActions(serviceWorker) {
  await serviceWorker.evaluate(async () => {
    const count = async () =>
      (await chrome.storage.local.get('pendingActions')).pendingActions?.length ?? 0;
    let before = -1;
    let now = await count();
    while (now !== before) {
      before = now;
      await new Promise((resolve) => setTimeout(resolve, 100));
      now = await count();
    }
    await chrome.storage.local.set({ pendingActions: [], pendingCount: 0 });
  });
}

/**
 * Wait for pending actions to stabilize (no new actions for `ms` milliseconds).
 * Useful after triggering an action that may produce delayed side-effects.
 */
export async function waitForActionsToSettle(serviceWorker, page, ms = 400) {
  let prev = -1;
  let current = 0;
  while (current !== prev) {
    prev = current;
    await page.waitForTimeout(ms);
    const actions = await getPendingActions(serviceWorker);
    current = actions.length;
  }
}
