/**
 * Desktop Panel — the import path
 *
 * The desktop reads an imported file the way the extension does: the shared
 * reader takes a file whose text starts with a byte-order mark (session-format
 * SF-13), a file that is not JSON gets the user guide's "Could not read file"
 * text, a file without a project is answered by the shared import check, and
 * with the import validator unavailable the shared builder still refuses a file
 * with no recordings list or with no project id instead of storing it.
 */

import { test, expect } from './coverage-fixture.js';
import { installTauriMockServer, openPanel } from './tauri-mock-fixture.js';
import { composePlatform } from '../../../../scripts/build-schemas.js';
import { stampFromSchema } from '../../../../packages/shared/lib/format-stamp.js';
import { onPanelDialog } from '../../../shared/tests/support/panel-dialog-events.js';

const server = installTauriMockServer();
const DESKTOP_STAMP = stampFromSchema(composePlatform('desktop-windows'));

const PROJECT = {
  project_id: '019e0000-0000-7000-8000-0000000003a1',
  name: 'Marked file',
  created_at: '2026-01-01T00:00:00.000Z',
};

// Hand the native import dialog this text, press Import, and return the text of
// the first message the panel shows, or null when it shows none.
async function importText(page, text) {
  const shown = [];
  let listening = true;
  await onPanelDialog(page, async (dialog) => {
    if (!listening) return;
    shown.push(dialog.message());
    await dialog.accept();
  });
  await page.evaluate((t) => window.__TAURI__._setImportResult(t), text);
  await page.click('#btn-import-project');
  await page.waitForTimeout(500);
  listening = false;
  return shown[0] ?? null;
}

test.describe('Desktop Panel — the import path', () => {
  test('regression_noissue_a_file_that_starts_with_a_byte_order_mark_imports', async ({ page }) => {
    await openPanel(page, server);
    const file = JSON.stringify({ docent_format: DESKTOP_STAMP, project: PROJECT, recordings: [] });
    expect(await importText(page, `\uFEFF${file}`)).toBeNull();
    await expect(page.locator('#project-list [data-action="open"]')).toHaveCount(1);
  });

  test('regression_noissue_a_file_that_is_not_json_gets_the_guide_text', async ({ page }) => {
    await openPanel(page, server);
    expect(await importText(page, '{not json')).toBe(
      'Could not read file — make sure it is a valid .docent.json',
    );
    await expect(page.locator('#project-list [data-action="open"]')).toHaveCount(0);
  });

  test('regression_noissue_a_file_with_no_project_is_answered_by_the_import_check', async ({
    page,
  }) => {
    await openPanel(page, server);
    const message = await importText(
      page,
      JSON.stringify({ docent_format: DESKTOP_STAMP, recordings: [] }),
    );
    expect(message).toMatch(/^Import failed: file does not match the Docent format\./);
    await expect(page.locator('#project-list [data-action="open"]')).toHaveCount(0);
  });

  test('with the validator unavailable, a file with no recordings list is refused, not imported empty', async ({
    page,
  }) => {
    await page.route('**/validate-desktop-windows.js', (route) => route.abort());
    await openPanel(page, server);
    const message = await importText(
      page,
      JSON.stringify({ docent_format: DESKTOP_STAMP, project: PROJECT }),
    );
    expect(message).toBe('Import failed: Invalid export file');
    await expect(page.locator('#project-list [data-action="open"]')).toHaveCount(0);
  });

  test('with the validator unavailable, a project with no id is refused, not stored', async ({
    page,
  }) => {
    await page.route('**/validate-desktop-windows.js', (route) => route.abort());
    await openPanel(page, server);
    const { project_id: _, ...noId } = PROJECT;
    const message = await importText(
      page,
      JSON.stringify({ docent_format: DESKTOP_STAMP, project: noId, recordings: [] }),
    );
    expect(message).toBe('Import failed: Invalid export file');
    await expect(page.locator('#project-list [data-action="open"]')).toHaveCount(0);
  });
});
