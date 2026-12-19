/**
 * Desktop Panel — input while the panel starts up
 *
 * The panel's buttons are in the page before its startup has loaded the saved
 * projects and drawn the projects list. A person who clicks in that time is
 * not answered: the panel takes input once its startup has ended, so a click
 * can neither save over the projects it has not read yet nor open a view that
 * the startup's drawing of the projects list then takes back. This spec slows
 * the startup's first step (`load_state`) and a later one
 * (`set_self_capture_exclusion`) so each gap is wide, and clicks with the
 * mouse, as a person does, inside each.
 */

import { test, expect } from './coverage-fixture.js';
import { installTauriMockServer, invokedCommands, invokesOf } from './tauri-mock-fixture.js';

// Both slowed steps wait this long; the override sources below spell it out,
// since an override is page source text.
const SLOW_MS = 1500;

const server = installTauriMockServer({
  overrides: {
    load_state: `async () => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return JSON.stringify({
        projects: [
          {
            project_id: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
            name: 'Saved earlier',
            created_at: '2026-12-01T10:00:00.000Z',
            recordings: [],
          },
        ],
        settings: {},
      });
    }`,
    set_self_capture_exclusion: `async () => { await new Promise((resolve) => setTimeout(resolve, 1500)); }`,
  },
});

/** A left click at the middle of the element, as a person's mouse gives it. */
async function mouseClick(page, selector) {
  const box = await page.locator(selector).boundingBox();
  if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

/** A person's New project, then Create, while the panel is still starting up. */
async function createProjectByMouse(page) {
  await mouseClick(page, '#btn-new-project');
  if (await page.locator('#btn-new-project-create').isVisible()) {
    await mouseClick(page, '#btn-new-project-create');
  }
}

/** Waits for the startup's last invoke, the keep-alive, then one more turn. */
async function startupEnded(page) {
  await expect
    .poll(async () => (await invokedCommands(page)).includes('set_auto_sync_keepalive'), {
      timeout: SLOW_MS * 4,
    })
    .toBe(true);
  await page.waitForTimeout(100);
}

/** The project names of every `save_state` the panel made, one list per save. */
const savesMade = async (page) =>
  (await invokesOf(page, 'save_state')).map((call) =>
    JSON.parse(call.args.data).projects.map((p) => p.name),
  );

const shownViews = (page) =>
  page.evaluate(() =>
    [...document.querySelectorAll('section.view')]
      .filter((v) => !v.classList.contains('hidden'))
      .map((v) => v.id),
  );

test.describe('Desktop Panel — input while the panel starts up', () => {
  // docent#1141: the new project was saved in place of the saved ones.
  test('regression_1141_a_project_created_before_the_saved_projects_are_read_does_not_replace_them', async ({
    page,
  }) => {
    await page.goto(server.url());
    // load_state is the startup's first step: it is still answering here.
    expect(await invokedCommands(page)).not.toContain('list_windows');
    await createProjectByMouse(page);
    await startupEnded(page);

    // Answered, the click saved the new project alone, over "Saved earlier".
    expect(await savesMade(page), 'no project was made, so nothing was saved').toEqual([]);
    expect(await shownViews(page)).toEqual(['view-projects']);
    await expect(page.locator('#project-list')).toContainText('Saved earlier');
  });

  // docent#1141: the click was answered, and the startup's drawing of the
  // projects list then showed that list over the project it opened.
  test('regression_1141_a_click_while_the_panel_starts_up_opens_no_view_the_startup_takes_back', async ({
    page,
  }) => {
    await page.goto(server.url());
    await expect
      .poll(async () => (await invokedCommands(page)).includes('set_self_capture_exclusion'), {
        timeout: SLOW_MS * 2,
      })
      .toBe(true);
    // The saved projects are read; the startup still waits on the exclusion.
    await createProjectByMouse(page);
    await startupEnded(page);

    // The click was not answered, so no project was made and the panel shows
    // what its startup drew. Answered, the project would be saved while the
    // panel showed the projects list over it.
    expect(await savesMade(page), 'no project was made, so nothing was saved').toEqual([]);
    expect(await shownViews(page)).toEqual(['view-projects']);
  });
});
