/**
 * The two waits for the extension's start (helpers/extension-started.js), each
 * held to the state it stands for: that state is taken away or held back, and
 * the wait may not return until it is there.
 */

import { test, expect } from '../helpers/extension-fixture.js';
import { waitForPanelStart, waitForWorkerStart } from '../helpers/extension-started.js';
import { waitForState } from '../helpers/deadline-poll.js';
import { STORAGE_QUOTA_KEY } from '../../../lib/storage-quota.js';

/** Run a wait and tell, at any time, whether it has returned. */
function watch(wait) {
  const watched = { returned: false };
  watched.done = wait.then(() => {
    watched.returned = true;
  });
  // A test that fails before it awaits `done` reports its own error alone.
  watched.done.catch(() => {});
  return watched;
}

test.describe('the wait for the worker start', () => {
  const keys = { the_project_list: 'projects', the_storage_pressure_state: STORAGE_QUOTA_KEY };

  for (const [state, key] of Object.entries(keys)) {
    // Regression: #1207. A test that writes one of the start's keys before the
    // worker's start has written it has its value overwritten.
    // https://github.com/Arsarneq/docent/issues/1207
    test(`regression_1207_the_worker_start_wait_does_not_return_while_${state}_is_not_stored`, async ({
      serviceWorker,
    }) => {
      const read = (names) => serviceWorker.evaluate((k) => chrome.storage.local.get(k), names);
      const all = Object.values(keys);
      const stored = await waitForState(
        () => read(all),
        (values) => all.every((name) => name in values),
        'the worker to have started',
      );
      await serviceWorker.evaluate((k) => chrome.storage.local.remove(k), key);

      const wait = watch(waitForWorkerStart(serviceWorker));
      // The first read here is sent after the wait's own, and the second once
      // the first is answered, so a wait that does not look at this key has
      // returned by then.
      expect(await read(key)).toEqual({});
      expect(await read(key)).toEqual({});
      expect(wait.returned).toBe(false);

      await serviceWorker.evaluate((v) => chrome.storage.local.set(v), { [key]: stored[key] });
      await wait.done;
    });
  }
});

test.describe('the wait for the panel start', () => {
  // Regression: #740. A view opened before the panel's first project list has
  // loaded is replaced by the projects view when the list comes.
  // https://github.com/Arsarneq/docent/issues/740
  test('regression_740_the_panel_start_wait_does_not_return_before_the_first_list', async ({
    context,
    serviceWorker,
  }) => {
    const page = await context.newPage();
    // Hold the answers to the panel's project list requests until released.
    await page.addInitScript(() => {
      if (!globalThis.chrome?.runtime?.sendMessage) return;
      const send = chrome.runtime.sendMessage.bind(chrome.runtime);
      const released = new Promise((resolve) => {
        window.__releaseList = resolve;
      });
      chrome.runtime.sendMessage = async (message) => {
        const answer = send(message);
        if (message?.type === 'PROJECTS_LIST') {
          window.__listRequested = true;
          await released;
        }
        return answer;
      };
    });

    const wait = watch(waitForPanelStart(page));
    await page.goto(new URL('/sidepanel/index.html', serviceWorker.url()).href);
    await page.waitForFunction(() => window.__listRequested === true);
    // The projects view shows from the page's static HTML. This wait is sent
    // after the one under test, so a wait on that view has returned by now.
    await page.waitForSelector('#view-projects:not(.hidden)');
    expect(wait.returned).toBe(false);

    await page.evaluate(() => window.__releaseList());
    await wait.done;

    await page.click('#btn-new-project');
    await page.fill('#new-project-name', 'Started');
    await page.click('#btn-new-project-create');
    await expect(page.locator('#view-project')).toBeVisible();
    await page.close();
  });
});
