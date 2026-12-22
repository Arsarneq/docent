/**
 * The panel's own dialog and notice as events, for the Playwright suites: what
 * `page.on('dialog')` was for the browser's boxes. Each question or message is
 * handed to `handler` once; `accept` and `dismiss` press the panel's buttons
 * with real clicks.
 */

/* global window, document, MutationObserver */

const BINDING = '__docentPanelDialog';
const handlers = new WeakMap();

function watch(binding) {
  const report = (seen) => window[binding](seen);
  const look = () => {
    const dialog = document.getElementById('panel-dialog');
    if (dialog?.open && !dialog.dataset.told) {
      dialog.dataset.told = 'yes';
      const alone = document.getElementById('panel-dialog-cancel').classList.contains('hidden');
      report({
        type: dialog.getAttribute('role') === 'dialog' ? 'prompt' : alone ? 'alert' : 'confirm',
        message: document.getElementById('panel-dialog-message').textContent,
      });
    }
    const notice = document.getElementById('panel-notice');
    if (!notice) return;
    const text = notice.classList.contains('hidden')
      ? ''
      : document.getElementById('panel-notice-text').textContent;
    if (text && notice.dataset.told !== text) report({ type: 'notice', message: text });
    notice.dataset.told = text;
  };
  const start = () => {
    // Listening from the start, so this runs before the panel's own listener
    // opens the next question.
    const panelDialog = document.getElementById('panel-dialog');
    panelDialog?.addEventListener('close', () => delete panelDialog.dataset.told);
    new MutationObserver(look).observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open', 'class'],
    });
    look();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
}

/**
 * Call `handler` for every question, message and notice the panel shows from
 * now on, a reload of the page included.
 *
 * @param {import('@playwright/test').Page} page
 * @param {(dialog: { type: () => string, message: () => string,
 *   accept: (text?: string) => Promise<void>, dismiss: () => Promise<void> }) => unknown} handler
 */
export async function onPanelDialog(page, handler) {
  const known = handlers.get(page);
  if (known) {
    known.push(handler);
    return;
  }
  const list = [handler];
  handlers.set(page, list);
  await page.exposeFunction(BINDING, ({ type, message }) => {
    const press = (id) => page.click(id).catch(() => {});
    const dialog = {
      type: () => type,
      message: () => message,
      accept: async (text) => {
        if (type === 'prompt' && text !== undefined) {
          await page.fill('#panel-dialog-input', text);
        }
        await press(type === 'notice' ? '#panel-notice-dismiss' : '#panel-dialog-ok');
      },
      dismiss: () =>
        press(
          type === 'notice'
            ? '#panel-notice-dismiss'
            : type === 'alert'
              ? '#panel-dialog-ok'
              : '#panel-dialog-cancel',
        ),
    };
    for (const each of [...list]) each(dialog);
  });
  await page.addInitScript(watch, BINDING);
  await page.evaluate(watch, BINDING);
}

/**
 * {@link onPanelDialog} for the next question or message alone.
 *
 * @param {import('@playwright/test').Page} page
 * @param {Parameters<typeof onPanelDialog>[1]} handler
 */
export async function oncePanelDialog(page, handler) {
  let taken = false;
  await onPanelDialog(page, (dialog) => {
    if (taken) return;
    taken = true;
    return handler(dialog);
  });
}
