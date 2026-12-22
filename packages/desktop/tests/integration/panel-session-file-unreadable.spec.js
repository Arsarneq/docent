/**
 * Desktop Panel — a session file the backend could not use
 *
 * The backend never hands back an unreadable or unparseable session file as
 * empty: `load_state` rejects with what it did with the file — moved it aside,
 * or left it in place and refuses every save for the rest of the run
 * (application-shell.md §DSH-3; commands.rs `LoadError`). This spec drives the
 * panel through each answer and pins what the user is told and whether the
 * panel goes on writing the session file.
 */

import { test, expect } from './coverage-fixture.js';
import {
  installTauriMockServer,
  openPanel,
  createProject,
  invokesOf,
} from './tauri-mock-fixture.js';
import { onPanelDialog } from '../../../shared/tests/support/panel-dialog-events.js';

const PATH = 'C:\\Users\\me\\AppData\\Roaming\\com.docent.desktop\\session.json';
const KEPT_AS =
  'C:\\Users\\me\\AppData\\Roaming\\com.docent.desktop\\session.unreadable-20261121T171500Z.json';

// The rejection a test arms on the page answers as the backend does: a
// set-aside answers the first load only (the path is free after the move, so
// the next load reads it as missing), while a file left in place answers every
// load of the run with the same rejection.
const server = installTauriMockServer({
  overrides: {
    load_state: `async () => {
      const rejection = window.__loadStateRejection;
      if (rejection) {
        if (rejection.kind === 'set_aside') window.__loadStateRejection = null;
        throw rejection;
      }
      return JSON.stringify({ projects: [], settings: {} });
    }`,
  },
});

/** Arm the first `load_state` of the next document to reject with `rejection`. */
async function rejectFirstLoad(page, rejection) {
  await page.addInitScript((r) => {
    window.__loadStateRejection = r;
  }, rejection);
}

/** Record every dialog the page opens, answering each. */
async function recordDialogs(page) {
  const shown = [];
  await onPanelDialog(page, async (dialog) => {
    shown.push({ type: dialog.type(), message: dialog.message() });
    await dialog.accept();
  });
  return shown;
}

test.describe('Desktop Panel — a session file the backend could not use', () => {
  test('a file moved aside: the user is told where it was kept, and saving goes on', async ({
    page,
  }) => {
    await rejectFirstLoad(page, {
      kind: 'set_aside',
      path: PATH,
      kept_as: KEPT_AS,
      reason: 'it is not valid JSON',
      state: '{}',
    });
    const dialogs = await recordDialogs(page);

    await openPanel(page, server);
    await expect.poll(() => dialogs.length).toBe(1);
    expect(dialogs[0].type).toBe('alert');
    expect(dialogs[0].message).toContain('could not read your saved projects');
    expect(dialogs[0].message).toContain(KEPT_AS);
    expect(dialogs[0].message).toContain('saved as usual');

    await createProject(page, 'After the set-aside');
    const saves = await invokesOf(page, 'save_state');
    expect(saves.length, 'the panel saves the new project').toBeGreaterThan(0);
    expect(JSON.parse(saves.at(-1).args.data).projects.map((p) => p.name)).toEqual([
      'After the set-aside',
    ]);
  });

  test('regression_1171_the_panel_starts_on_its_first_control_once_the_message_is_read', async ({
    page,
  }) => {
    await rejectFirstLoad(page, {
      kind: 'set_aside',
      path: PATH,
      kept_as: KEPT_AS,
      reason: 'it is not valid JSON',
      state: '{}',
    });
    await openPanel(page, server);
    await expect(page.locator('#panel-dialog-ok')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('#panel-dialog')).toBeHidden();
    await expect(page.locator('#btn-new-project')).toBeFocused();
  });

  test('a file left in place: the user is told nothing will be saved, and the panel writes nothing', async ({
    page,
  }) => {
    await rejectFirstLoad(page, {
      kind: 'kept_in_place',
      path: PATH,
      reason: 'it could not be read, and it could not be moved aside',
    });
    const dialogs = await recordDialogs(page);

    await openPanel(page, server);
    await expect.poll(() => dialogs.length).toBe(1);
    expect(dialogs[0].message).toContain(PATH);
    expect(dialogs[0].message).toContain('will not save anything until you restart it');

    await createProject(page, 'Not to be saved');
    expect(await invokesOf(page, 'save_state'), 'no save reaches the backend').toEqual([]);
  });

  test('a file that loads: no message, and saving goes on', async ({ page }) => {
    const dialogs = await recordDialogs(page);

    await openPanel(page, server);
    await createProject(page, 'Ordinary');

    expect(dialogs).toEqual([]);
    expect((await invokesOf(page, 'save_state')).length).toBeGreaterThan(0);
  });
});
