/**
 * Desktop Panel — send eligibility
 *
 * Both panels decide which recordings Send offers with the one shared module
 * (`packages/shared/lib/send-gate.js`, dispatch DI-13). This spec loads a
 * project whose stored recordings include one with no steps list at all, as an
 * older or imported file can hold, beside one with an active step: Send is on,
 * and the dispatch flow offers the recording with the step and goes straight
 * to its confirmation. A stepless recording is no recording with an active
 * step, never an error.
 */

import { test, expect } from './coverage-fixture.js';
import { installTauriMockServer, openPanel } from './tauri-mock-fixture.js';

// The stored session, written out as the source text of the mock's
// `load_state`, which returns it as the JSON string the backend would read.
const LOAD_STATE_SOURCE = `async () => JSON.stringify({
  projects: [
    {
      project_id: '01900000-0000-7000-8000-000000000001',
      name: 'Send gate',
      created_at: '2026-01-01T00:00:00.000Z',
      recordings: [
        {
          recording_id: '01900000-0000-7000-8000-000000000002',
          name: 'Stepless',
          created_at: '2026-01-01T00:00:00.000Z',
        },
        {
          recording_id: '01900000-0000-7000-8000-000000000003',
          name: 'With a step',
          created_at: '2026-01-01T00:00:00.000Z',
          steps: [
            {
              uuid: '01900000-0000-7000-8000-0000000000a1',
              logical_id: '01900000-0000-7000-8000-0000000000a2',
              step_number: 1,
              narration: 'Click submit',
              actions: [],
              created_at: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
      ],
    },
  ],
  settings: { endpointUrl: 'https://api.example.com/dispatch' },
})`;

const server = installTauriMockServer({ overrides: { load_state: LOAD_STATE_SOURCE } });

test.describe('Desktop Panel — send eligibility', () => {
  test('regression_noissue_a_stepless_recording_beside_one_with_a_step_leaves_send_on_and_offers_the_one_with_a_step', async ({
    page,
  }) => {
    await openPanel(page, server);
    await page.click('#project-list [data-action="open"]');
    await page.waitForSelector('#view-project:not(.hidden)', { timeout: 5000 });

    await expect(page.locator('#btn-dispatch-project')).toBeEnabled();

    await page.click('#btn-dispatch-project');
    await page.waitForSelector('#view-dispatch-confirm:not(.hidden)', { timeout: 5000 });
    await expect(page.locator('#confirm-steps')).toHaveText('1');
    await expect(page.locator('#confirm-recordings')).toContainText('With a step');
  });
});
