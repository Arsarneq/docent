/**
 * Desktop Panel — metadata editor saves
 *
 * Both panels draw and read their metadata lists with the one shared module
 * (`packages/shared/views/metadata-editor.js`). This spec loads a project whose
 * stored metadata is an empty map and a recording whose values a re-read by the
 * comma rule would change, and checks that a save the user changed nothing in
 * writes them as they were stored: an absent map and an empty one are not the
 * same unit (sync protocol SP-9).
 */

import { test, expect } from './coverage-fixture.js';
import { installTauriMockServer, invokesOf, openPanel } from './tauri-mock-fixture.js';

// The stored session, written out as the source text of the mock's
// `load_state`, which returns it as the JSON string the backend would read.
const LOAD_STATE_SOURCE = `async () => JSON.stringify({
  projects: [
    {
      project_id: '01900000-0000-7000-8000-000000000011',
      name: 'Metadata',
      created_at: '2026-01-01T00:00:00.000Z',
      metadata: {},
      recordings: [
        {
          recording_id: '01900000-0000-7000-8000-000000000012',
          name: 'Stored forms',
          created_at: '2026-01-01T00:00:00.000Z',
          metadata: { note: 'one, two', none: [] },
          steps: [],
        },
      ],
    },
  ],
  settings: {},
})`;

const server = installTauriMockServer({ overrides: { load_state: LOAD_STATE_SOURCE } });

/** The project as the last `save_state` wrote it. */
const savedProject = async (page) => {
  const saves = await invokesOf(page, 'save_state');
  return saves.length ? JSON.parse(saves.at(-1).args.data).projects[0] : null;
};

test.describe('Desktop Panel — metadata editor', () => {
  test('regression_noissue_a_no_change_save_keeps_a_stored_empty_metadata_map', async ({
    page,
  }) => {
    await openPanel(page, server);
    await page.click('#project-list [data-action="open"]');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });

    await page.click('#project-metadata-section summary');
    // Add a row and remove it again: the list saves on the removal, with
    // nothing in it the user kept.
    await page.click('#btn-add-project-metadata');
    await page.click('#project-metadata-list .metadata-remove');

    await expect.poll(() => savedProject(page)).toMatchObject({ metadata: {} });
  });

  test('regression_noissue_an_untouched_metadata_row_keeps_its_stored_value', async ({ page }) => {
    await openPanel(page, server);
    await page.click('#project-list [data-action="open"]');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });
    await page.click('#recording-list [data-action="open"]');
    await page.waitForSelector('#view-recording:not(.hidden)', { timeout: 5000 });
    await page.click('#recording-metadata-section summary');
    await page.waitForSelector('#recording-metadata-list .metadata-row', { timeout: 5000 });

    // A change event over the list with no input edited: what the list then
    // holds is exactly what was stored.
    await page.dispatchEvent('#recording-metadata-list .metadata-key >> nth=0', 'change', {
      bubbles: true,
    });

    await expect
      .poll(async () => (await savedProject(page))?.recordings[0].metadata ?? null)
      .toEqual({ note: 'one, two', none: [] });
  });
});
