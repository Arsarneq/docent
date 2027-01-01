/**
 * E2E Tests — Cross-origin / nested / dynamic iframe capture (#93).
 *
 * The existing iframe tests in interactions.spec.js cover SAME-ORIGIN `srcdoc`
 * frames. This file covers the gaps #93 calls out:
 *   - a genuinely CROSS-ORIGIN iframe (different host → different origin),
 *   - NESTED iframes (2 levels deep),
 *   - a DYNAMICALLY created iframe (added after page load),
 *   - `frame_src` correctly distinguishes in-frame actions from top-frame ones.
 *
 * Cross-origin without a second server: one HTTP server is reached via two
 * hostnames — `127.0.0.1` and `localhost` — which the browser treats as
 * distinct origins. The parent loads on one host and embeds an iframe served
 * from the other, so the child frame is truly cross-origin to its parent.
 *
 * The service worker injects the recorder programmatically into every frame
 * while recording — on record-start (all current frames) and on each frame's
 * webNavigation.onCompleted (covering srcdoc, nested, and dynamically created
 * child frames) — so capture inside cross-origin frames is expected to work (or,
 * if a frame is inaccessible, to simply capture nothing — never to crash the
 * parent's capture).
 */

import { test as base, expect, chromium } from '../helpers/guarded-test.js';
import path from 'path';
import { fileURLToPath } from 'url';
import http from 'http';
import { waitForWorkerStart } from '../helpers/extension-started.js';
import { installReadyProbe, waitForFrameReady } from '../helpers/frame-ready.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(__dirname, '../../..');

// ─── Two-origin HTTP server ────────────────────────────────────────────────────
// One server, reached as both 127.0.0.1 (origin A) and localhost (origin B).
// Pages are supplied per-path via an in-memory route table.

const routes = new Map(); // path -> html
let server;
let port;

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://placeholder');
      // A resource that keeps its page loading: the recorder is injected at the end of the load.
      if (url.pathname === '/slow-image') {
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'image/gif' });
          res.end();
        }, 2500);
        return;
      }
      const html = routes.get(url.pathname) ?? '<!DOCTYPE html><html><body></body></html>';
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    // Bind to all interfaces so both 127.0.0.1 and localhost resolve to it.
    server.listen(0, () => {
      port = server.address().port;
      resolve();
    });
  });
}

const ORIGIN_A = () => `http://127.0.0.1:${port}`;
const ORIGIN_B = () => `http://localhost:${port}`;

const test = base.extend({
  context: async ({}, use) => {
    await startServer();
    const context = await chromium.launchPersistentContext('', {
      headless: false,
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        '--no-first-run',
        '--disable-default-apps',
      ],
    });
    await use(context);
    await context.close();
    routes.clear();
    await new Promise((r) => server.close(r));
  },

  serviceWorker: async ({ context }, use) => {
    let sw;
    if (context.serviceWorkers().length > 0) {
      sw = context.serviceWorkers()[0];
    } else {
      sw = await context.waitForEvent('serviceworker');
    }
    await installReadyProbe(sw);
    await waitForWorkerStart(sw);
    await use(sw);
  },
});

async function startRecording(serviceWorker) {
  await serviceWorker.evaluate(async () => {
    await chrome.storage.local.set({ recording: true, pendingActions: [], pendingCount: 0 });
  });
}

/**
 * Wait until the top frame's recorder is ready — observed via the SW's FRAME_READY
 * message (the recorder's isolated-world flag is invisible to the page). Child
 * frames are injected per-frame on their own onCompleted; the per-test settle()
 * below absorbs that, but the top frame being ready is the deterministic signal
 * that programmatic injection has begun.
 */
async function waitForTopFrameReady(serviceWorker, page) {
  await waitForFrameReady(serviceWorker, page.url());
}

async function getPendingActions(serviceWorker) {
  return serviceWorker.evaluate(async () => {
    const { pendingActions } = await chrome.storage.local.get('pendingActions');
    return pendingActions ?? [];
  });
}

/** Settle: wait until the action count stops growing. */
async function settle(serviceWorker, page, ms = 400) {
  let prev = -1;
  let current = 0;
  for (let i = 0; i < 10 && current !== prev; i++) {
    prev = current;
    await page.waitForTimeout(ms);
    current = (await getPendingActions(serviceWorker)).length;
  }
}

test.describe('Cross-origin iframe capture (#93)', () => {
  test('click inside a cross-origin iframe is captured with its own frame_src', async ({
    context,
    serviceWorker,
  }) => {
    // Child served from origin B with a button.
    routes.set(
      '/child',
      `<!DOCTYPE html><html><body><button id="inner" style="padding:1rem">Inner</button></body></html>`,
    );
    // Parent served from origin A, embedding the origin-B child (cross-origin).
    routes.set(
      '/parent',
      `<!DOCTYPE html><html><body>
        <button id="outer">Outer</button>
        <iframe id="x" src="${ORIGIN_B()}/child" width="400" height="120"></iframe>
      </body></html>`,
    );

    await startRecording(serviceWorker);
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(`${ORIGIN_A()}/parent`);
    await waitForTopFrameReady(serviceWorker, page);
    await page.waitForTimeout(300); // let the SW inject into the child frame too

    // Click the outer (top-frame) button, then the inner (cross-origin) one.
    await page.locator('#outer').click();
    await page.frameLocator('#x').locator('#inner').click();
    await settle(serviceWorker, page);

    const actions = await getPendingActions(serviceWorker);
    const clicks = actions.filter((a) => a.type === 'click');

    // Both clicks captured.
    expect(clicks.length).toBeGreaterThanOrEqual(2);

    // Top-frame click has null frame_src; the cross-origin child's click
    // carries its own (origin-B) frame_src.
    const topClick = clicks.find((c) => c.frame_src == null);
    const frameClick = clicks.find((c) => c.frame_src != null);
    expect(topClick, 'a top-frame click with null frame_src').toBeTruthy();
    expect(frameClick, 'a child-frame click with a frame_src').toBeTruthy();
    expect(frameClick.frame_src).toContain('/child');
    expect(frameClick.frame_src).toContain('localhost'); // origin B
  });

  // Regression: #779 — a key held in one document of a tab was not named in
  // `held_keys` of an action in another document of the same tab. Here the
  // two documents are of different sites, so each has its own process.
  // https://github.com/Arsarneq/docent/issues/779
  test('regression_779_a_key_held_across_a_cross_origin_frame_is_named_both_ways', async ({
    context,
    serviceWorker,
  }) => {
    routes.set(
      '/child',
      `<!DOCTYPE html><html><body><button id="inner" style="padding:1rem">Inner</button></body></html>`,
    );
    routes.set(
      '/parent',
      `<!DOCTYPE html><html><body>
        <button id="outer">Outer</button>
        <iframe id="x" src="${ORIGIN_B()}/child" width="400" height="120"></iframe>
      </body></html>`,
    );

    await startRecording(serviceWorker);
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(`${ORIGIN_A()}/parent`);
    await waitForTopFrameReady(serviceWorker, page);
    await page.waitForTimeout(300); // let the SW inject into the child frame too
    const inner = page.frameLocator('#x').locator('#inner');

    // Held outside, clicked inside, released inside.
    await page.locator('#outer').focus();
    await page.keyboard.down('Escape');
    await inner.click();
    await page.keyboard.up('Escape');
    await inner.click();
    // Held inside, clicked outside, released outside.
    await page.keyboard.down('F2');
    await page.locator('#outer').click();
    await page.keyboard.up('F2');
    await page.locator('#outer').click();
    await settle(serviceWorker, page);

    const actions = await getPendingActions(serviceWorker);
    expect(
      actions
        .filter((a) => a.type === 'click' || a.type === 'key')
        .map((a) => [a.type, a.key ?? null, a.held_keys, a.element.selector]),
    ).toEqual([
      ['key', 'Escape', [], '#outer'],
      ['click', null, ['Escape'], '#inner'],
      ['click', null, [], '#inner'],
      ['key', 'F2', [], '#inner'],
      ['click', null, ['F2'], '#outer'],
      ['click', null, [], '#outer'],
    ]);
  });

  test('regression_779_a_key_whose_release_a_busy_frame_reports_late_is_not_held', async ({
    context,
    serviceWorker,
  }) => {
    // The key is released in the parent, whose page is busy at that release,
    // and the other site's frame is clicked meanwhile: the click's report
    // reaches the worker ahead of the release's.
    routes.set(
      '/child',
      `<!DOCTYPE html><html><body><button id="inner" style="padding:1rem">Inner</button></body></html>`,
    );
    routes.set(
      '/parent',
      `<!DOCTYPE html><html><body>
        <button id="outer">Outer</button>
        <iframe id="x" src="${ORIGIN_B()}/child" width="400" height="120"></iframe>
        <script>
          const busy = (ms) => { const end = performance.now() + ms; while (performance.now() < end); };
          window.addEventListener('keyup', () => busy(300), true);
        </script>
      </body></html>`,
    );

    await startRecording(serviceWorker);
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(`${ORIGIN_A()}/parent`);
    await waitForTopFrameReady(serviceWorker, page);
    await page.waitForTimeout(300);
    const inner = page.frameLocator('#x').locator('#inner');
    await inner.waitFor();
    const box = await inner.boundingBox();

    await page.locator('#outer').focus();
    await page.keyboard.down('Escape');
    await page.waitForTimeout(100);
    const released = page.keyboard.up('Escape');
    await page.waitForTimeout(50);
    // A raw click: one through the locator would wait for the busy parent.
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await released;
    await settle(serviceWorker, page);

    const actions = await getPendingActions(serviceWorker);
    expect(
      actions
        .filter((a) => a.type === 'click' || a.type === 'key')
        .map((a) => [a.type, a.held_keys, a.element.selector]),
    ).toEqual([
      ['key', [], '#outer'],
      ['click', [], '#inner'],
    ]);
  });

  test('regression_779_a_key_whose_press_a_busy_frame_reports_late_is_not_held', async ({
    context,
    serviceWorker,
  }) => {
    // The key goes down in the parent while its page is busy, the other
    // site's frame is clicked, and the key is released there. The parent
    // handles the old keydown afterwards and reports the key as held.
    routes.set(
      '/child',
      `<!DOCTYPE html><html><body><button id="inner" style="padding:1rem">Inner</button></body></html>`,
    );
    routes.set(
      '/parent',
      `<!DOCTYPE html><html><body>
        <button id="outer">Outer</button>
        <iframe id="x" src="${ORIGIN_B()}/child" width="400" height="120"></iframe>
        <script>
          window.busy = (ms) => { const end = performance.now() + ms; while (performance.now() < end); };
          window.addEventListener('keydown', () => busy(400), false);
        </script>
      </body></html>`,
    );

    await startRecording(serviceWorker);
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(`${ORIGIN_A()}/parent`);
    await waitForTopFrameReady(serviceWorker, page);
    await page.waitForTimeout(300);
    const inner = page.frameLocator('#x').locator('#inner');
    await inner.waitFor();
    const box = await inner.boundingBox();

    await page.locator('#outer').focus();
    const start = Date.now();
    await page.evaluate(() => setTimeout(() => window.busy(800), 30));
    await page.waitForTimeout(80);
    const down = page.keyboard.down('Escape');
    await page.waitForTimeout(40);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    const up = page.keyboard.up('Escape');
    // Once the parent has handled the keydown, and while its listener still runs.
    await page.waitForTimeout(Math.max(0, 920 - (Date.now() - start)));
    const f2 = page.keyboard.press('F2');
    await Promise.all([down, up, f2]);
    await page.waitForTimeout(1200);
    await settle(serviceWorker, page);

    const actions = await getPendingActions(serviceWorker);
    const f2Key = actions.find((a) => a.type === 'key' && a.key === 'F2');
    expect([f2Key.element.selector, f2Key.held_keys]).toEqual(['#inner', []]);
  });

  test('regression_779_a_key_the_page_before_reported_while_it_was_left_is_not_held', async ({
    context,
    serviceWorker,
  }) => {
    // The key's press sends the page to the next one, and the page being left
    // writes the key and reports it held once the navigation is under way.
    // The key is released in the next page before its recorder runs.
    routes.set(
      '/leaving',
      `<!DOCTYPE html><html><body><input id="q">
        <script>
          document.getElementById('q').addEventListener('keydown', (e) => {
            e.preventDefault();
            location.href = '/next';
          });
        </script>
      </body></html>`,
    );
    routes.set(
      '/next',
      `<!DOCTYPE html><html><body><p>Next</p>
        <iframe id="x" srcdoc="<button id='inner'>Inner</button>"></iframe>
        <img src="/slow-image">
      </body></html>`,
    );

    await startRecording(serviceWorker);
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(`${ORIGIN_A()}/leaving`);
    await waitForTopFrameReady(serviceWorker, page);
    await page.waitForTimeout(300);
    await page.locator('#q').focus();
    const committed = page.waitForURL('**/next', { waitUntil: 'commit' });
    await page.keyboard.down('g');
    await committed;
    await page.waitForTimeout(100);
    await page.keyboard.up('g');
    await page.waitForLoadState('load');
    await waitForTopFrameReady(serviceWorker, page);
    await page.waitForTimeout(500);
    await page.frameLocator('#x').locator('#inner').click();
    await settle(serviceWorker, page);

    const actions = await getPendingActions(serviceWorker);
    const seen = actions
      .filter((a) => a.type === 'click' || a.type === 'key')
      .map((a) => [a.type, a.key ?? null, a.held_keys, a.element.selector]);
    expect(seen).toEqual([
      ['key', 'g', [], '#q'],
      ['click', null, [], '#inner'],
    ]);
  });

  test('parent-page capture keeps working alongside a cross-origin iframe', async ({
    context,
    serviceWorker,
  }) => {
    routes.set('/c2', `<!DOCTYPE html><html><body><input id="f" /></body></html>`);
    routes.set(
      '/p2',
      `<!DOCTYPE html><html><body>
        <button id="top">Top</button>
        <iframe id="x" src="${ORIGIN_B()}/c2" width="400" height="100"></iframe>
      </body></html>`,
    );

    await startRecording(serviceWorker);
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(`${ORIGIN_A()}/p2`);
    await waitForTopFrameReady(serviceWorker, page);
    await page.waitForTimeout(300);

    // Interacting with the parent after a cross-origin frame is present must
    // still capture normally (the frame doesn't break the top frame's hooks).
    await page.locator('#top').click();
    await settle(serviceWorker, page);

    const types = (await getPendingActions(serviceWorker)).map((a) => a.type);
    expect(types).toContain('click');
  });
});

test.describe('Nested iframe capture (#93)', () => {
  test('click inside a 2-level-deep iframe is captured', async ({ context, serviceWorker }) => {
    // Grandchild (origin A), middle frame embeds it, parent embeds the middle.
    routes.set(
      '/grandchild',
      `<!DOCTYPE html><html><body><button id="deep" style="padding:1rem">Deep</button></body></html>`,
    );
    routes.set(
      '/middle',
      `<!DOCTYPE html><html><body><iframe id="inner" src="${ORIGIN_A()}/grandchild" width="300" height="80"></iframe></body></html>`,
    );
    routes.set(
      '/top',
      `<!DOCTYPE html><html><body><iframe id="outer" src="${ORIGIN_A()}/middle" width="350" height="120"></iframe></body></html>`,
    );

    await startRecording(serviceWorker);
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(`${ORIGIN_A()}/top`);
    await waitForTopFrameReady(serviceWorker, page);
    await page.waitForTimeout(400); // inject into the two nested frames too

    await page.frameLocator('#outer').frameLocator('#inner').locator('#deep').click();
    await settle(serviceWorker, page);

    const actions = await getPendingActions(serviceWorker);
    const deepClick = actions.find((a) => a.type === 'click' && a.frame_src != null);
    expect(deepClick, 'click captured from the 2-level-deep frame').toBeTruthy();
    expect(deepClick.frame_src).toContain('/grandchild');
  });
});

test.describe('Dynamic iframe capture (#93)', () => {
  test('click inside a dynamically created iframe is captured', async ({
    context,
    serviceWorker,
  }) => {
    routes.set(
      '/dynchild',
      `<!DOCTYPE html><html><body><button id="dyn" style="padding:1rem">Dynamic</button></body></html>`,
    );
    routes.set(
      '/dynparent',
      `<!DOCTYPE html><html><body><button id="add">Add frame</button></body></html>`,
    );

    await startRecording(serviceWorker);
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(`${ORIGIN_A()}/dynparent`);
    await waitForTopFrameReady(serviceWorker, page);

    // Create the iframe AFTER load — exercises the SW's frame re-injection.
    await page.evaluate((src) => {
      const f = document.createElement('iframe');
      f.id = 'dyn';
      f.src = src;
      f.width = '400';
      f.height = '100';
      document.body.appendChild(f);
    }, `${ORIGIN_A()}/dynchild`);
    await page.waitForTimeout(600); // let the SW inject into the new frame

    await page.frameLocator('#dyn').locator('#dyn').click();
    await settle(serviceWorker, page);

    const actions = await getPendingActions(serviceWorker);
    const dynClick = actions.find((a) => a.type === 'click' && a.frame_src != null);
    expect(dynClick, 'click captured from the dynamically created frame').toBeTruthy();
    expect(dynClick.frame_src).toContain('/dynchild');
  });
});
