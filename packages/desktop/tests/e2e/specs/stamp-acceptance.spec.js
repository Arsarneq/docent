/**
 * Stamp acceptance: which files the built app imports, and which projects a
 * sync pulls, by their format stamp (session-format SF-13, sync-protocol SP-8).
 *
 * Import: a file at the app's own version (the frozen export, stamped with
 * it) imports; a file of a
 * higher version, a higher patch included, of a lower major, or of the other
 * platform is refused with the reason the stamp rule gives, and the app saves
 * nothing. Sync, against the reference sync server: a project stored at the
 * app's version is pulled and not written back while unchanged; one at a
 * higher version and one of a lower major are skipped with their reasons.
 *
 * The app is the release build, at the version the tree ships: a lower version
 * of its own major, accepted on import and pull, is checked through the
 * extension's suite on a copy at a newer version, and in the shared unit suite.
 *
 * The import types the file's path into the app's own open dialog, through the
 * input driver; the app does not record its own windows.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, importProject, savedProjectNames } from '../helpers/desktop.js';
import { startReferenceServer } from '../../../../extension/tests/e2e/helpers/reference-server.js';
import { uuidv7 } from '../../../shared/lib/uuid-v7.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = resolve(here, '../../../../shared/tests/fixtures');
const schema = JSON.parse(
  readFileSync(resolve(here, '../../../../../schemas/dist/desktop-windows.schema.json'), 'utf8'),
);

/** The frozen exports the shared backward-compatibility suite keeps. */
const FROZEN_DESKTOP = JSON.parse(
  readFileSync(join(fixtures, 'desktop-windows/v2.0.0.docent.json'), 'utf8'),
);
const FROZEN_EXTENSION = JSON.parse(
  readFileSync(join(fixtures, 'extension/v3.0.0.docent.json'), 'utf8'),
);

const OWN = schema.version;
const [MAJOR, MINOR, PATCH] = OWN.split('.').map(Number);
const HEADLINE = 'Import failed: file does not match the Docent format.\n\n';

/**
 * The frozen export at the app's own version: its content as a past release
 * wrote it, its stamp the current one, so a version bump needs no edit here.
 */
const OWN_FILE = () => ({
  ...structuredClone(FROZEN_DESKTOP),
  docent_format: { platform: 'desktop-windows', schema_version: OWN },
});

/** A frozen export under a fresh project id and name, carrying `stamp`. */
function restamped(frozen, name, stamp) {
  const copy = structuredClone(frozen);
  copy.project.project_id = uuidv7();
  copy.project.name = name;
  copy.docent_format = { ...copy.docent_format, ...stamp };
  return copy;
}

/** The panel's alerts, collected and accepted. */
function collectDialogs(page) {
  const dialogs = [];
  page.on('dialog', (d) => {
    dialogs.push(d.message());
    d.accept();
  });
  return dialogs;
}

let files;
test.beforeEach(() => {
  files = mkdtempSync(join(tmpdir(), 'docent-e2e-import-'));
});
test.afterEach(() => {
  rmSync(files, { recursive: true, force: true });
});

/** Writes `data` to a file of its own and imports it. */
async function importData(app, data) {
  const file = join(files, `${data.project.project_id}.docent.json`);
  writeFileSync(file, JSON.stringify(data));
  await importProject(app, file);
}

test.describe('stamp acceptance: import', () => {
  test('a file of its own version imports', async ({ app }) => {
    const dialogs = collectDialogs(app.panel);
    await importData(app, OWN_FILE());

    await expect(
      app.panel.locator('#view-projects li', { hasText: FROZEN_DESKTOP.project.name }),
    ).toHaveCount(1);
    await expect.poll(() => savedProjectNames(app)).toEqual([FROZEN_DESKTOP.project.name]);
    expect(dialogs).toEqual([]);
  });

  /** Each file the stamp rule refuses, with the reason its message must carry. */
  const REFUSED = [
    {
      what: 'a higher minor version',
      data: () =>
        restamped(FROZEN_DESKTOP, 'Refused', { schema_version: `${MAJOR}.${MINOR + 1}.0` }),
      reason: `It uses schema version ${MAJOR}.${MINOR + 1}.0, newer than this Docent's ${OWN}; update Docent.`,
    },
    {
      what: 'a higher patch',
      data: () =>
        restamped(FROZEN_DESKTOP, 'Refused', { schema_version: `${MAJOR}.${MINOR}.${PATCH + 1}` }),
      reason: `It uses schema version ${MAJOR}.${MINOR}.${PATCH + 1}, newer than this Docent's ${OWN}; update Docent.`,
    },
    {
      what: 'a lower major version',
      data: () => restamped(FROZEN_DESKTOP, 'Refused', { schema_version: `${MAJOR - 1}.9.0` }),
      reason: `It uses schema version ${MAJOR - 1}.9.0, an older major version than this Docent's ${OWN}; open it in a Docent release whose schema version is ${MAJOR - 1}.x.`,
    },
  ];

  for (const { what, data, reason } of REFUSED) {
    test(`a file of ${what} is refused with its reason and nothing is saved`, async ({ app }) => {
      const dialogs = collectDialogs(app.panel);
      await importData(app, data());

      await expect.poll(() => dialogs.length, { timeout: 15_000 }).toBe(1);
      expect(dialogs[0]).toBe(`${HEADLINE}${reason}`);
      await expect(app.panel.locator('#view-projects li', { hasText: 'Refused' })).toHaveCount(0);
      expect(savedProjectNames(app)).toEqual([]);
    });
  }

  test("the extension's frozen export is refused as the other platform's and nothing is saved", async ({
    app,
  }) => {
    const dialogs = collectDialogs(app.panel);
    await importData(app, FROZEN_EXTENSION);

    await expect.poll(() => dialogs.length, { timeout: 15_000 }).toBe(1);
    expect(dialogs[0]).toBe(
      `${HEADLINE}It was made by the Docent Chrome extension, not the Docent desktop app for Windows; open it there.`,
    );
    expect(savedProjectNames(app)).toEqual([]);
  });
});

test.describe('stamp acceptance: the sync pull', () => {
  let server;
  test.beforeEach(async () => {
    server = await startReferenceServer();
  });
  test.afterEach(async () => {
    await server?.stop();
  });

  /** The server's stored stamp of the project named `name`. */
  async function stampOnServer(name) {
    const manifest = await (await fetch(`${server.baseUrl}/projects`)).json();
    const entry = manifest.find((p) => p.name === name);
    const payload = await (
      await fetch(`${server.baseUrl}/projects/${encodeURIComponent(entry.project_id)}`)
    ).json();
    return payload.docent_format.schema_version;
  }

  test('its own version is pulled and kept; a higher one and a lower major skipped with their reasons', async ({
    app,
  }) => {
    const { panel } = app;
    const dialogs = collectDialogs(panel);
    const HIGHER = `${MAJOR}.${MINOR + 1}.0`;
    const LOWER_MAJOR = `${MAJOR - 1}.9.0`;
    const seed = await fetch(`${server.baseUrl}/__debug/seed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([
        restamped(FROZEN_DESKTOP, 'Own', { schema_version: OWN }),
        restamped(FROZEN_DESKTOP, 'Higher', { schema_version: HIGHER }),
        restamped(FROZEN_DESKTOP, 'Lower major', { schema_version: LOWER_MAJOR }),
      ]),
    });
    expect(seed.ok).toBe(true);

    await panel.click('#btn-settings');
    await panel.waitForSelector('#view-settings:not(.hidden)');
    await panel.fill('#settings-sync-url', server.baseUrl);
    await panel.click('#btn-settings-sync-save');
    await expect(panel.locator('#btn-sync')).toBeEnabled();
    await panel.click('#btn-settings-back');
    await panel.waitForSelector('#view-projects:not(.hidden)');

    await panel.click('#btn-sync');
    await expect(panel.locator('#btn-sync')).toHaveText('Sync', { timeout: 30_000 });
    await expect.poll(() => dialogs.length).toBeGreaterThan(0);

    await expect(panel.locator('#view-projects li', { hasText: 'Own' })).toHaveCount(1);
    await expect.poll(() => savedProjectNames(app)).toEqual(['Own']);
    const summary = dialogs.at(-1);
    expect(summary).toMatch(/Pulled 1 project/);
    expect(summary).toMatch(/Skipped 2 incompatible projects/);
    expect(summary).toContain(
      `It uses schema version ${HIGHER}, newer than this Docent's ${OWN}; update Docent.`,
    );
    expect(summary).toContain(
      `It uses schema version ${LOWER_MAJOR}, an older major version than this Docent's ${OWN};`,
    );
    // Unchanged, the pulled one is not written back; the skipped ones are left as they were.
    expect(await stampOnServer('Own')).toBe(OWN);
    expect(await stampOnServer('Higher')).toBe(HIGHER);
    expect(await stampOnServer('Lower major')).toBe(LOWER_MAJOR);
  });
});
