/**
 * The panel's own question and message dialog (packages/shared/views/dialogs.js),
 * held against stand-in elements. The real dialog element's focus, its Escape
 * and the timing of its close event need a browser and are outside this suite.
 */

/* global Event, EventTarget */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  changedMeanwhileText,
  createDocumentDialogs,
  createPanelDialogs,
} from '../../views/dialogs.js';

class FakeElement extends EventTarget {
  textContent = '';
  value = '';
  attributes = {};
  classes = new Set(['hidden']);
  focused = 0;
  classList = {
    toggle: (name, force) => (force ? this.classes.add(name) : this.classes.delete(name)),
    add: (name) => this.classes.add(name),
    remove: (name) => this.classes.delete(name),
    contains: (name) => this.classes.has(name),
  };
  setAttribute(name, value) {
    this.attributes[name] = value;
  }
  focus() {
    this.focused++;
    FakeElement.focused = this;
  }
  select() {}
  click() {
    this.dispatchEvent(new Event('click'));
  }
}

class FakeDialog extends FakeElement {
  open = false;
  showModal() {
    assert.equal(this.open, false, 'shown while already open');
    this.open = true;
  }
  close() {
    this.open = false;
    this.dispatchEvent(new Event('close'));
  }
}

function panel() {
  const el = {
    dialog: new FakeDialog(),
    message: new FakeElement(),
    input: new FakeElement(),
    ok: new FakeElement(),
    cancel: new FakeElement(),
    notice: new FakeElement(),
    noticeText: new FakeElement(),
    noticeDismiss: new FakeElement(),
  };
  let closed = 0;
  const dialogs = createPanelDialogs(el, { onClosed: () => closed++ });
  return { el, dialogs, closedCount: () => closed };
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

describe('panel dialogs — confirm', () => {
  it('shows the question and answers true on OK, false on Cancel', async () => {
    const { el, dialogs } = panel();
    const yes = dialogs.confirm('Delete it?', { okLabel: 'Delete', danger: true });
    await turn();
    assert.equal(el.dialog.open, true);
    assert.equal(el.message.textContent, 'Delete it?');
    assert.equal(el.ok.textContent, 'Delete');
    el.ok.click();
    assert.equal(await yes, true);
    const no = dialogs.confirm('Delete it?', { danger: true });
    await turn();
    el.cancel.click();
    assert.equal(await no, false);
    assert.equal(el.dialog.open, false);
  });

  it('puts focus on Cancel for a destructive question, on OK otherwise', async () => {
    const { el, dialogs } = panel();
    dialogs.confirm('Delete it?', { danger: true });
    await turn();
    assert.equal(FakeElement.focused, el.cancel);
    el.cancel.click();
    dialogs.confirm('Go on?');
    await turn();
    assert.equal(FakeElement.focused, el.ok);
    el.cancel.click();
  });

  it('answers false when the dialog closes by itself (Escape)', async () => {
    const { el, dialogs, closedCount } = panel();
    const answer = dialogs.confirm('Delete it?');
    await turn();
    el.dialog.close();
    assert.equal(await answer, false);
    assert.equal(closedCount(), 1);
  });

  it('asks one question at a time, in the order asked', async () => {
    const { el, dialogs } = panel();
    const first = dialogs.confirm('First?');
    const second = dialogs.confirm('Second?');
    await turn();
    assert.equal(el.message.textContent, 'First?');
    assert.equal(dialogs.isOpen(), true);
    el.ok.click();
    assert.equal(await first, true);
    await turn();
    assert.equal(el.message.textContent, 'Second?');
    el.cancel.click();
    assert.equal(await second, false);
    assert.equal(dialogs.isOpen(), false);
  });
});

describe('panel dialogs — prompt and alert', () => {
  it('returns the typed text on OK and on Enter, null on Cancel', async () => {
    const { el, dialogs } = panel();
    const typed = dialogs.prompt('Rename project:', 'old');
    await turn();
    assert.equal(el.input.value, 'old');
    assert.equal(FakeElement.focused, el.input);
    el.input.value = 'new';
    el.input.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Enter' }));
    assert.equal(await typed, 'new');
    const none = dialogs.prompt('Rename project:', 'old');
    await turn();
    el.cancel.click();
    assert.equal(await none, null);
  });

  it('a message has no Cancel button and no field', async () => {
    const { el, dialogs } = panel();
    const told = dialogs.alert('Pulled 2 projects.\n\nMore.');
    await turn();
    assert.equal(el.message.textContent, 'Pulled 2 projects.\n\nMore.');
    assert.equal(el.cancel.classes.has('hidden'), true);
    assert.equal(el.input.classes.has('hidden'), true);
    el.ok.click();
    await told;
  });
});

describe('panel dialogs — notice', () => {
  it('shows without opening the dialog or moving focus, until dismissed', () => {
    const { el, dialogs } = panel();
    FakeElement.focused = null;
    dialogs.notice('Removed by a sync.');
    assert.equal(el.dialog.open, false);
    assert.equal(FakeElement.focused, null);
    assert.equal(el.notice.classes.has('hidden'), false);
    assert.equal(el.noticeText.textContent, 'Removed by a sync.');
    el.noticeDismiss.click();
    assert.equal(el.notice.classes.has('hidden'), true);
  });

  it('keeps an unread message when another arrives', () => {
    const { el, dialogs } = panel();
    dialogs.notice('One.');
    dialogs.notice('Two.');
    dialogs.notice('Two.');
    assert.equal(el.noticeText.textContent, 'One.\n\nTwo.');
    el.noticeDismiss.click();
    dialogs.notice('Three.');
    assert.equal(el.noticeText.textContent, 'Three.');
  });
});

const keydown = (props) =>
  Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', ...props });

describe('panel dialogs — the queue and the keys', () => {
  it('goes on to the next question after one that could not be shown', async () => {
    const { el, dialogs } = panel();
    el.dialog.open = true;
    await assert.rejects(dialogs.confirm('First?'), /already open/);
    el.dialog.open = false;
    assert.equal(dialogs.isOpen(), false);
    const second = dialogs.confirm('Second?');
    await turn();
    el.ok.click();
    assert.equal(await second, true);
  });

  it('has counted the question off when onClosed runs', async () => {
    const seen = [];
    const el = panel().el;
    const dialogs = createPanelDialogs(el, { onClosed: () => seen.push(dialogs.isOpen()) });
    dialogs.confirm('First?');
    dialogs.confirm('Second?');
    await turn();
    el.ok.click();
    await turn();
    el.cancel.click();
    await turn();
    assert.deepEqual(seen, [true, false]);
  });

  it('a held Enter answers nothing', async () => {
    const { el, dialogs } = panel();
    dialogs.prompt('Rename project:', 'old');
    await turn();
    const inField = keydown({ repeat: true });
    el.input.dispatchEvent(inField);
    assert.equal(el.dialog.open, true);
    const onButton = keydown({ repeat: true });
    el.dialog.dispatchEvent(onButton);
    assert.equal(onButton.defaultPrevented, true);
    const fresh = keydown({ repeat: false });
    el.dialog.dispatchEvent(fresh);
    assert.equal(fresh.defaultPrevented, false);
    el.cancel.click();
  });

  it('a held Space still types in the field', async () => {
    const { el, dialogs } = panel();
    dialogs.prompt('Rename project:', 'old');
    await turn();
    const typing = keydown({ key: ' ', repeat: true });
    Object.defineProperty(typing, 'target', { value: el.input });
    el.dialog.dispatchEvent(typing);
    assert.equal(typing.defaultPrevented, false);
    el.cancel.click();
  });

  it('the second click of a double-click is not the answer', async () => {
    const { el, dialogs } = panel();
    const answer = dialogs.confirm('Delete it?', { danger: true });
    await turn();
    el.ok.dispatchEvent(Object.assign(new Event('click'), { detail: 2 }));
    assert.equal(el.dialog.open, true);
    el.ok.dispatchEvent(Object.assign(new Event('click'), { detail: 1 }));
    assert.equal(await answer, true);
  });

  it('is asking while a question waits, not while only a message is up', async () => {
    const { el, dialogs } = panel();
    const told = dialogs.alert('Done.');
    await turn();
    assert.equal(dialogs.isAsking(), false);
    const asked = dialogs.confirm('Delete it?');
    assert.equal(dialogs.isAsking(), true);
    el.ok.click();
    await told;
    await turn();
    el.cancel.click();
    await asked;
    assert.equal(dialogs.isAsking(), false);
  });

  it('an Enter that ends a composition is not the answer', async () => {
    const { el, dialogs } = panel();
    dialogs.prompt('Rename project:', 'old');
    await turn();
    el.input.dispatchEvent(keydown({ isComposing: true }));
    assert.equal(el.dialog.open, true);
    el.cancel.click();
  });
});

describe('panel dialogs — a field being typed in', () => {
  it('gets its caret back, so the typing goes on after a message', async () => {
    const { el, dialogs } = panel();
    const calls = [];
    const field = {
      selectionStart: 3,
      blur: () => calls.push('blur'),
      focus: () => calls.push('focus'),
    };
    el.dialog.ownerDocument = { activeElement: field };
    const told = dialogs.alert('Done.');
    await turn();
    el.ok.click();
    await told;
    assert.deepEqual(calls, ['blur', 'focus']);
  });

  it('leaves a button alone', async () => {
    const { el, dialogs } = panel();
    const button = { blur: () => assert.fail('blurred'), focus: () => {} };
    el.dialog.ownerDocument = { activeElement: button };
    const told = dialogs.alert('Done.');
    await turn();
    el.ok.click();
    await told;
  });
});

describe('panel dialogs — on a document', () => {
  it('takes its elements from the markup by id', async () => {
    const ids = {
      'panel-dialog': new FakeDialog(),
      'panel-dialog-message': new FakeElement(),
      'panel-dialog-input': new FakeElement(),
      'panel-dialog-ok': new FakeElement(),
      'panel-dialog-cancel': new FakeElement(),
      'panel-notice': new FakeElement(),
      'panel-notice-text': new FakeElement(),
      'panel-notice-dismiss': new FakeElement(),
    };
    const dialogs = createDocumentDialogs({ getElementById: (id) => ids[id] });
    dialogs.notice('Hello');
    assert.equal(ids['panel-notice-text'].textContent, 'Hello');
  });

  it('names what changed while a delete question was open', () => {
    assert.equal(
      changedMeanwhileText('project', 'A'),
      'The project "A" changed while you were deciding, so nothing was deleted.',
    );
    assert.equal(
      changedMeanwhileText('step'),
      'The step changed while you were deciding, so nothing was deleted.',
    );
    assert.match(changedMeanwhileText('recording', 'A\nB'), /^The recording "A B" changed/);
  });
});
