/**
 * dialogs.js — The panel's questions and messages, in a dialog of its own on
 * both platforms. Chrome lets a person turn its `confirm`, `alert` and
 * `prompt` off for the panel (issue #1170), after which a delete cannot be
 * confirmed and a message is never seen. The markup is in views.html.
 */

/**
 * @typedef {object} Dialogs
 * @property {(text: string, options?: { okLabel?: string, danger?: boolean }) => Promise<boolean>} confirm
 * @property {(text: string, value?: string, options?: { okLabel?: string }) => Promise<string|null>} prompt
 * @property {(text: string) => Promise<void>} alert
 * @property {(text: string) => void} notice - a message nothing waits for;
 *   one that is still up is kept above the new one
 * @property {() => boolean} isOpen - a question or message is up or waiting
 * @property {() => boolean} isAsking - a question, not only a message, is up or waiting
 */

/**
 * The panel's own dialog. Questions queue: one is up at a time, in the order
 * asked. A dialog closed any other way than by its OK button, Escape included,
 * answers as Cancel does.
 *
 * @param {{ dialog: HTMLDialogElement, message: HTMLElement, input: HTMLInputElement,
 *   ok: HTMLElement, cancel: HTMLElement, notice: HTMLElement, noticeText: HTMLElement,
 *   noticeDismiss: HTMLElement }} el
 * @param {{ onClosed?: () => void }} [hooks] - `onClosed` runs as each dialog
 *   closes, before the asker has its answer; `isOpen` is then true only while
 *   another question waits
 * @returns {Dialogs}
 */
export function createPanelDialogs(el, { onClosed } = {}) {
  const { dialog, message, input, ok, cancel } = el;
  let pending = 0;
  let asking = 0;
  let queue = Promise.resolve();
  let accepted = false;

  const accept = () => {
    accepted = true;
    dialog.close();
  };
  // The second click of a double-click that opened the dialog answers nothing.
  ok.addEventListener('click', (event) => {
    if (!(event.detail > 1)) accept();
  });
  cancel.addEventListener('click', () => dialog.close());
  // A key still held from before the dialog opened answers nothing.
  dialog.addEventListener('keydown', (event) => {
    const typing = event.key === ' ' && event.target === input;
    if (event.repeat && (event.key === 'Enter' || event.key === ' ') && !typing) {
      event.preventDefault();
    }
  });
  input.addEventListener('keydown', (event) => {
    // An Enter that ends an input method's composition is not the answer.
    if (event.key === 'Enter' && !event.isComposing && !event.repeat) {
      event.preventDefault();
      accept();
    }
  });
  el.noticeDismiss.addEventListener('click', () => el.notice.classList.add('hidden'));

  function show({ text, kind, okLabel = 'OK', danger = false, value = '' }) {
    return new Promise((resolve) => {
      accepted = false;
      const opener = dialog.ownerDocument?.activeElement;
      message.textContent = text;
      ok.textContent = okLabel;
      cancel.classList.toggle('hidden', kind === 'alert');
      input.classList.toggle('hidden', kind !== 'prompt');
      input.value = value;
      dialog.setAttribute('role', kind === 'prompt' ? 'dialog' : 'alertdialog');
      dialog.showModal();
      // The browser fires `close` in a later task, so listening from here on hears it.
      dialog.addEventListener(
        'close',
        () => {
          pending--;
          // Focus comes back to a text field without its caret, and keys then
          // enter nothing (Chromium), so the field takes focus anew.
          if (opener?.selectionStart != null && dialog.ownerDocument.activeElement === opener) {
            opener.blur();
            opener.focus();
          }
          resolve({ accepted, value: input.value });
          onClosed?.();
        },
        { once: true },
      );
      // A destructive question starts on Cancel, so a stray Enter keeps things.
      if (kind === 'prompt') {
        input.focus();
        input.select();
      } else if (danger) cancel.focus();
      else ok.focus();
    });
  }

  function ask(question) {
    const isQuestion = question.kind !== 'alert';
    pending++;
    if (isQuestion) asking++;
    const answer = queue.then(() => show(question));
    const answered = () => {
      if (isQuestion) asking--;
    };
    answer.then(answered, answered);
    // A question that could not be shown leaves the ones after it their turn.
    queue = answer.then(
      () => {},
      () => {
        pending--;
      },
    );
    return answer;
  }

  return {
    confirm: async (text, options = {}) =>
      (await ask({ ...options, text, kind: 'confirm' })).accepted,
    prompt: async (text, value = '', options = {}) => {
      const answer = await ask({ ...options, text, kind: 'prompt', value });
      return answer.accepted ? answer.value : null;
    },
    alert: async (text) => {
      await ask({ text, kind: 'alert' });
    },
    notice: (text) => {
      const unread = el.notice.classList.contains('hidden') ? '' : el.noticeText.textContent;
      if (unread !== text && !unread.endsWith(`\n\n${text}`)) {
        el.noticeText.textContent = unread ? `${unread}\n\n${text}` : text;
      }
      el.notice.classList.remove('hidden');
    },
    isOpen: () => pending > 0,
    isAsking: () => asking > 0,
  };
}

/**
 * {@link createPanelDialogs} on the elements views.html holds.
 *
 * @param {Document} doc
 * @param {{ onClosed?: () => void }} [hooks]
 * @returns {Dialogs}
 */
export function createDocumentDialogs(doc, hooks) {
  const byId = (id) => doc.getElementById(id);
  return createPanelDialogs(
    {
      dialog: byId('panel-dialog'),
      message: byId('panel-dialog-message'),
      input: byId('panel-dialog-input'),
      ok: byId('panel-dialog-ok'),
      cancel: byId('panel-dialog-cancel'),
      notice: byId('panel-notice'),
      noticeText: byId('panel-notice-text'),
      noticeDismiss: byId('panel-notice-dismiss'),
    },
    hooks,
  );
}

/** A name shown in a message stands on one line, whatever it holds. */
export const oneLine = (name) => String(name).replace(/\s+/g, ' ');

/** How the two panels label the buttons of a delete and of a rename. */
export const DELETE_ANSWER = Object.freeze({ okLabel: 'Delete', danger: true });
export const RENAME_ANSWER = Object.freeze({ okLabel: 'Rename' });

/**
 * What the person is told when what they were asked about changed while the
 * question was open, so nothing was deleted.
 *
 * @param {'project'|'recording'|'step'} kind
 * @param {string} [name]
 */
export function changedMeanwhileText(kind, name) {
  const what = name ? `${kind} "${oneLine(name)}"` : kind;
  return `The ${what} changed while you were deciding, so nothing was deleted.`;
}
