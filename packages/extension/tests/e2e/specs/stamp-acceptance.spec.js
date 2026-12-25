/**
 * stamp-acceptance.spec.js — which files the panel imports, and which projects
 * a sync pulls, by their format stamp (session-format SF-13, sync-protocol
 * SP-8, SF-7), through the built extension.
 *
 * Import: a file at the tree's version (the frozen export, stamped with it)
 * imports into the client that ships it, and into a client one minor version
 * newer; a file of a higher
 * version, a higher patch included, of a lower major, or of the other platform
 * is refused with the reason the stamp rule gives, and nothing is stored.
 *
 * Sync, against a real spawned reference sync server, by a client one minor
 * version newer than the tree's: a project stored at the tree's version is
 * pulled and not written back while unchanged; one at a higher version is
 * skipped with its reason; a local edit of the pulled project is pushed under
 * the client's own stamp.
 *
 * A client of a newer version is a copy of the extension with only the
 * version changed (helpers/extension-at-version.js), as a release that changes
 * only the version would ship.
 */

import { test as base, expect, chromium } from '../helpers/guarded-test.js';
import path from 'path';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { startReferenceServer } from '../helpers/reference-server.js';
import { extensionAtVersion, ownVersion } from '../helpers/extension-at-version.js';
import { waitForPanelStart } from '../helpers/extension-started.js';
import { uuidv7 } from '../../../shared/lib/uuid-v7.js';
import { writeRawDump } from '../../../../shared/tests/support/coverage-run.js';
import { onPanelDialog } from '../../../../shared/tests/support/panel-dialog-events.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(__dirname, '../../..');
const fixtures = path.resolve(__dirname, '../../../../shared/tests/fixtures');
const rawDir = path.resolve(__dirname, '../coverage/raw');
let coverageCounter = 0;

/** The frozen exports the shared backward-compatibility suite keeps. */
const FROZEN_EXTENSION = JSON.parse(
  readFileSync(path.join(fixtures, 'extension/v3.0.0.docent.json'), 'utf8'),
);
const FROZEN_DESKTOP = JSON.parse(
  readFileSync(path.join(fixtures, 'desktop-windows/v2.0.0.docent.json'), 'utf8'),
);

const OWN = ownVersion();
const [MAJOR, MINOR, PATCH] = OWN.split('.').map(Number);
/** One minor version above the tree's: a client for which the tree's version is lower. */
const NEWER = `${MAJOR}.${MINOR + 1}.0`;

const test = base.extend({
  // The schema version of the client the test runs; the tree's own by default.
  clientVersion: [null, { option: true }],

  context: async ({ clientVersion }, use) => {
    const copy = clientVersion ? extensionAtVersion(clientVersion) : null;
    const loaded = copy ? copy.path : extensionPath;
    const context = await chromium.launchPersistentContext('', {
      headless: false,
      args: [
        `--disable-extensions-except=${loaded}`,
        `--load-extension=${loaded}`,
        '--no-first-run',
        '--disable-default-apps',
      ],
    });
    try {
      await use(context);
    } finally {
      await context.close();
      copy?.remove();
    }
  },

  serviceWorker: async ({ context }, use) => {
    await use(context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker')));
  },

  // The panel's scripts are profiled for the suite's e2e coverage (the
  // teardown merges the `stamp-acceptance` dumps).
  panelPage: async ({ context, serviceWorker }, use) => {
    const id = serviceWorker.url().match(/chrome-extension:\/\/([^/]+)/)?.[1];
    const page = await context.newPage();
    await page.coverage.startJSCoverage({ resetOnNavigation: false });
    await page.goto(`chrome-extension://${id}/sidepanel/index.html`);
    await waitForPanelStart(page);
    await use(page);
    writeRawDump(
      rawDir,
      'stamp-acceptance',
      coverageCounter++,
      await page.coverage.stopJSCoverage(),
    );
    await page.close();
  },
});

/**
 * The frozen export at the tree's own version: its content as a past release
 * wrote it, its stamp the current one, so a version bump needs no edit here.
 */
const OWN_FILE = () => ({
  ...structuredClone(FROZEN_EXTENSION),
  docent_format: { platform: 'extension', schema_version: OWN },
});

/** A frozen export under a fresh project id and name, carrying `stamp`. */
function restamped(frozen, name, stamp) {
  const copy = structuredClone(frozen);
  copy.project.project_id = uuidv7();
  copy.project.name = name;
  copy.docent_format = { ...copy.docent_format, ...stamp };
  return copy;
}

/**
 * The panel's alerts, collected and accepted. A prompt is answered with the
 * collection's `answer`.
 */
async function collectDialogs(page) {
  const dialogs = [];
  await onPanelDialog(page, (d) => {
    if (d.type() === 'prompt') return d.accept(dialogs.answer);
    dialogs.push(d.message());
    return d.accept();
  });
  return dialogs;
}

/** Import `data` through the panel's Import button, as a person picking the file. */
async function importFile(page, data) {
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.click('#btn-import-project'),
  ]);
  await chooser.setFiles({
    name: 'project.docent.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(data)),
  });
}

/** The worker's stored projects, by name. */
const storedProjectNames = (serviceWorker) =>
  serviceWorker.evaluate(async () =>
    ((await chrome.storage.local.get('projects')).projects ?? []).map((p) => p.name),
  );

test.describe('stamp acceptance: import', () => {
  test("a file at the extension's own version imports", async ({ panelPage, serviceWorker }) => {
    const dialogs = await collectDialogs(panelPage);
    await importFile(panelPage, OWN_FILE());

    await expect(
      panelPage.locator('#view-projects li', { hasText: FROZEN_EXTENSION.project.name }),
    ).toHaveCount(1);
    await expect
      .poll(() => storedProjectNames(serviceWorker))
      .toEqual([FROZEN_EXTENSION.project.name]);
    expect(dialogs).toEqual([]);
  });

  /** Each file the stamp rule refuses, with the reason its message must carry. */
  const REFUSED = [
    {
      what: 'a higher minor version',
      stamp: { schema_version: `${MAJOR}.${MINOR + 1}.0` },
      reason: `It uses schema version ${MAJOR}.${MINOR + 1}.0, newer than this Docent's ${OWN}; update Docent.`,
    },
    {
      what: 'a higher patch',
      stamp: { schema_version: `${MAJOR}.${MINOR}.${PATCH + 1}` },
      reason: `It uses schema version ${MAJOR}.${MINOR}.${PATCH + 1}, newer than this Docent's ${OWN}; update Docent.`,
    },
    {
      what: 'a lower major version',
      stamp: { schema_version: `${MAJOR - 1}.9.0` },
      reason: `It uses schema version ${MAJOR - 1}.9.0, an older major version than this Docent's ${OWN}; open it in a Docent release whose schema version is ${MAJOR - 1}.x.`,
    },
  ];

  for (const { what, stamp, reason } of REFUSED) {
    test(`a file of ${what} is refused with its reason and nothing is stored`, async ({
      panelPage,
      serviceWorker,
    }) => {
      const dialogs = await collectDialogs(panelPage);
      await importFile(panelPage, restamped(FROZEN_EXTENSION, 'Refused', stamp));

      await expect.poll(() => dialogs.length).toBe(1);
      expect(dialogs[0]).toBe(`Import failed: file does not match the Docent format.\n\n${reason}`);
      expect(await storedProjectNames(serviceWorker)).toEqual([]);
      await expect(panelPage.locator('#view-projects li', { hasText: 'Refused' })).toHaveCount(0);
    });
  }

  test("the desktop app's frozen export is refused as the other platform's and nothing is stored", async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    await importFile(panelPage, FROZEN_DESKTOP);

    await expect.poll(() => dialogs.length).toBe(1);
    expect(dialogs[0]).toBe(
      'Import failed: file does not match the Docent format.\n\nIt was made by the Docent desktop app for Windows, not the Docent Chrome extension; open it there.',
    );
    expect(await storedProjectNames(serviceWorker)).toEqual([]);
  });
});

test.describe('stamp acceptance: import into a newer client', () => {
  test.use({ clientVersion: NEWER });

  test('a file of a lower version of the same major imports', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    // The copy reads its own stamp off its schema.
    expect(
      await panelPage.evaluate(
        async () => (await (await fetch('/shared/session.schema.json')).json()).version,
      ),
    ).toBe(NEWER);

    await importFile(panelPage, OWN_FILE());

    await expect(
      panelPage.locator('#view-projects li', { hasText: FROZEN_EXTENSION.project.name }),
    ).toHaveCount(1);
    await expect
      .poll(() => storedProjectNames(serviceWorker))
      .toEqual([FROZEN_EXTENSION.project.name]);
    expect(dialogs).toEqual([]);
  });
});

test.describe('stamp acceptance: the sync pull of a newer client', () => {
  test.use({ clientVersion: NEWER });

  let server;
  test.beforeEach(async () => {
    server = await startReferenceServer();
  });
  test.afterEach(async () => {
    await server?.stop();
  });

  /** The server's stored payload of the project named `name`. */
  async function onServer(name) {
    const manifest = await (await fetch(`${server.baseUrl}/projects`)).json();
    const entry = manifest.find((p) => p.name === name);
    return (
      await fetch(`${server.baseUrl}/projects/${encodeURIComponent(entry.project_id)}`)
    ).json();
  }

  async function syncNow(page) {
    await expect(page.locator('#btn-sync')).toBeEnabled();
    await page.click('#btn-sync');
    await expect(page.locator('#btn-sync')).toHaveText('Sync', { timeout: 15000 });
  }

  test('a lower version is pulled and kept, a higher one skipped with its reason, and an edit pushed under the own stamp', async ({
    panelPage,
    serviceWorker,
  }) => {
    const dialogs = await collectDialogs(panelPage);
    const HIGHER = `${MAJOR}.${MINOR + 2}.0`;
    const seed = await fetch(`${server.baseUrl}/__debug/seed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([
        restamped(FROZEN_EXTENSION, 'Lower', { schema_version: OWN }),
        restamped(FROZEN_EXTENSION, 'Higher', { schema_version: HIGHER }),
      ]),
    });
    expect(seed.ok).toBe(true);

    await panelPage.click('#btn-settings');
    await panelPage.waitForSelector('#view-settings:not(.hidden)');
    await panelPage.fill('#settings-sync-url', server.baseUrl);
    await panelPage.click('#btn-settings-sync-save');
    await expect(panelPage.locator('#btn-sync')).toBeEnabled();
    await panelPage.click('#btn-settings-back');
    await panelPage.waitForSelector('#view-projects:not(.hidden)');

    await syncNow(panelPage);

    // Pulled: the lower one; skipped and named with its reason: the higher one.
    expect(await storedProjectNames(serviceWorker)).toEqual(['Lower']);
    const summary = dialogs.at(-1);
    expect(summary).toMatch(/Pulled 1 project/);
    expect(summary).toMatch(/Skipped 1 incompatible project/);
    expect(summary).toContain(
      `It uses schema version ${HIGHER}, newer than this Docent's ${NEWER}; update Docent.`,
    );
    // Unchanged, the lower one is not written back, so it keeps its stamp.
    expect((await onServer('Lower')).docent_format.schema_version).toBe(OWN);
    // The skipped one is left as it was.
    expect((await onServer('Higher')).docent_format.schema_version).toBe(HIGHER);

    // A local edit: the project's name.
    await panelPage
      .locator('#view-projects li', { hasText: 'Lower' })
      .locator('[data-action="open"]')
      .click();
    await panelPage.waitForSelector('#view-project:not(.hidden)');
    dialogs.answer = 'Lower, edited';
    await panelPage.click('#project-title');
    await expect(panelPage.locator('#project-title')).toHaveText('Lower, edited');
    await panelPage.click('#bc-projects');
    await panelPage.waitForSelector('#view-projects:not(.hidden)');

    await syncNow(panelPage);

    // Pushed under the client's own stamp.
    const pushed = await onServer('Lower, edited');
    expect(pushed.docent_format).toEqual({ platform: 'extension', schema_version: NEWER });
  });
});
