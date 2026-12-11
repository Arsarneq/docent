/**
 * Desktop Panel — the warning that the capture hooks went silent (DCP-22)
 *
 * The backend sends a `hook_silent` notice on the capture:action stream when
 * Windows saw input by the person that the low-level hooks were not handed.
 * The panel shows it as a warning on the recording view for as long as the
 * recording runs, and the notice is no action: it is not in the live action
 * list. Pausing the recording ends the warning.
 */

// see docs/architecture/application/desktop/windows/capture-principles.md

import { test, expect } from './coverage-fixture.js';
import {
  fireCaptureActions,
  installTauriMockServer,
  openPanel,
  seedRecordedStep,
} from './tauri-mock-fixture.js';

const server = installTauriMockServer({});

test.describe('Desktop Panel — silent hooks warning', () => {
  test('a hook_silent notice shows a warning until the recording stops, and is no action', async ({
    page,
  }) => {
    await openPanel(page, server);
    await seedRecordedStep(page, {
      project: 'Silent',
      recording: 'Rec',
      actions: null,
      narration: null,
    });

    const warning = page.locator('#capture-warning');
    await expect(warning).toBeHidden();

    await fireCaptureActions(page, [{ type: 'hook_silent', silent_ms: 3000, timestamp: 1 }]);

    await expect(warning).toBeVisible();
    await expect(warning).toHaveAttribute('role', 'alert');
    await expect(warning).toContainText('did not receive');
    await expect(page.locator('#pending-action-list li')).toHaveCount(0);

    // Pausing ends the recording, and the warning with it.
    await page.click('#btn-toggle-recording');
    await expect(warning).toBeHidden();
  });
});
