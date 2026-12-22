/**
 * Text an input method commits when the person clicks into another window.
 *
 * Two Notepads side by side, target All applications. In the first the
 * Japanese input method is on; the person types `n`, `i`, Space (the
 * composition shows に) and, without Enter, clicks into the second Notepad
 * and types there. The input method commits に into the first Notepad as
 * the focus leaves it. The first field ends up holding `Aに`, a value the
 * person made, so the file holds it as a `type` on that field, in that
 * field's window (DCP-9, text an input method commits), as it does when the
 * composition is confirmed with Enter. The input method commits once the
 * person has moved away, so the `type` follows the switch into the second
 * window, ahead of the typing there.
 *
 * The first test clicks within a few hundred milliseconds of the last key,
 * the second over a second after it. The value change the commit raises is
 * the same in both; only its distance from the last key differs.
 *
 * Input is real: keys by scan code and clicks through the input driver. The
 * input language and the input method state are set by helpers/ime.ps1 before
 * the recording starts. On a CI runner the test adds the Japanese input
 * method first; elsewhere it is skipped where the machine has none.
 *
 * Before any recording, one composition is made and confirmed in a Notepad
 * of its own. The first composition after the input method is added holds
 * its program for a second or two (measured on GitHub's Windows runner: 0.8
 * to 2.9 s in 150 runs), so the click these tests time against the last key
 * came before or after the commit by chance. With that first use spent, the
 * program commits as the focus leaves it, which is the course both tests
 * state. The course where the program is still held at the click is the
 * capture layer's own regression test (worker_pool_test.rs, docent#1113).
 */

import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, sendInput, waitUntilAnswering } from '../helpers/desktop.js';
import { commitAndExport } from '../helpers/recording.js';

const helpers = join(dirname(fileURLToPath(import.meta.url)), '../helpers');

function ps(script, args) {
  const r = spawnSync(
    'powershell',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(helpers, script), ...args],
    { encoding: 'utf8' },
  );
  const text = `${r.stdout}${r.stderr}`.trim();
  console.log(`[${script} ${args.join(' ')}] rc ${r.status}: ${text}`);
  return { rc: r.status, text };
}

function japaneseAvailable() {
  if (process.env.CI) ps('ime.ps1', ['-Action', 'install']);
  const probe = spawn('notepad.exe', [], { stdio: 'ignore' });
  try {
    waitUntilAnswering('notepad');
    if (ps('ime.ps1', ['-ProcessId', String(probe.pid), '-Action', 'japanese']).rc !== 0)
      return false;
    firstComposition(probe.pid);
    return true;
  } finally {
    spawnSync('taskkill', ['/PID', String(probe.pid), '/T', '/F'], { stdio: 'ignore' });
  }
}

/**
 * Makes the machine's first composition, in the Notepad `pid`, and waits
 * until its text is there: `n`, `i`, Space, Enter leaves に. Throws where it
 * does not arrive, so a test never starts on a machine whose input method has
 * not answered once.
 *
 * The program is held at the first key, and keys sent meanwhile are all taken
 * at once when it is let go: Space then comes right after the `i`, while the
 * input method still looks up its suggestions for に. If those suggestions
 * arrive while Space is converting, Space and every Enter after it only move
 * in the list of suggestions, and the text stays empty (docent#1181). So the
 * keys after the first wait until its suggestions show, which is when the
 * program is no longer held, and Enter waits until Space has closed the list.
 * Nothing outside the program tells the suggestions for に from those for the
 * `n`, so Space waits a set time for them, 3 s. In 403 first compositions
 * measured on GitHub's Windows runner they came at most 754 ms after the `i`,
 * and at most 720 ms in the 153 of these where Space waited the 3 s.
 */
function firstComposition(pid) {
  expect(ps('ime.ps1', ['-ProcessId', String(pid), '-Action', 'on']).text).toMatch(
    /open=1 conversion=9/,
  );
  const started = Date.now();
  const notepad = { window: { process: 'notepad.exe', title: 'Notepad$' } };
  const suggestions = (until, message) =>
    expect(ps('suggestions.ps1', ['-ProcessId', String(pid), '-Until', until]).rc, message).toBe(0);
  sendInput([notepad, { click: { id: '15' } }, { wait: 500 }, { key: 'n', scan: true }]);
  suggestions('shown', 'the first key of the machine is answered with suggestions');
  sendInput([notepad, { key: 'i', scan: true }, { wait: 3000 }, { key: 'space', scan: true }]);
  suggestions('gone', 'Space converts the composition, which closes the suggestions');
  sendInput([notepad, { key: 'enter', scan: true }]);
  const deadline = Date.now() + 30_000;
  let text;
  do {
    text = ps('text.ps1', ['-ProcessId', String(pid)]).text;
  } while (text !== 'text: "に"' && Date.now() < deadline);
  console.log(`[first composition] ${text} after ${Date.now() - started} ms`);
  expect(text, 'the first composition of the machine is committed').toBe('text: "に"');
}

async function startAllApplications(panel) {
  await panel.click('#btn-new-project');
  await panel.fill('#new-project-name', 'Input method');
  await panel.click('#btn-new-project-create');
  await expect(panel.locator('#view-project')).toBeVisible();
  await panel.click('#btn-refresh-apps');
  await panel.selectOption('#target-app-select', '');
  await panel.click('#btn-new-recording');
  await panel.click('#btn-new-recording-create');
  await expect(panel.locator('#btn-toggle-recording')).toContainText('Pause');
}

let japanese;
test.beforeAll(() => {
  japanese = japaneseAvailable();
});

for (const { label, waitMs } of [
  { label: 'within a few hundred milliseconds of the last key', waitMs: 200 },
  { label: 'over a second after the last key', waitMs: 1300 },
]) {
  test(`a composition left open is written when the person clicks into another window ${label}`, async ({
    app,
    scratch,
  }, testInfo) => {
    test.skip(!japanese, 'no Japanese input method on this machine');
    const first = join(scratch, 'imea.txt');
    const second = join(scratch, 'imeb.txt');
    writeFileSync(first, 'A');
    writeFileSync(second, 'B');
    const a = spawn('notepad.exe', [first], { stdio: 'ignore' });
    const b = spawn('notepad.exe', [second], { stdio: 'ignore' });
    try {
      waitUntilAnswering('notepad');
      expect(ps('place.ps1', ['-ProcessId', String(b.pid), '-Where', 'bottom']).rc).toBe(0);
      expect(ps('place.ps1', ['-ProcessId', String(a.pid), '-Where', 'top']).rc).toBe(0);
      expect(ps('ime.ps1', ['-ProcessId', String(a.pid), '-Action', 'japanese']).text).toMatch(
        /layout=0x[0-9a-f]{4}0411/,
      );
      expect(ps('ime.ps1', ['-ProcessId', String(a.pid), '-Action', 'on']).text).toMatch(
        /open=1 conversion=9/,
      );
      if (/open=1 /.test(ps('ime.ps1', ['-ProcessId', String(b.pid), '-Action', 'state']).text))
        ps('ime.ps1', ['-ProcessId', String(b.pid), '-Action', 'off']);

      await startAllApplications(app.panel);
      sendInput(
        [
          { window: { process: 'notepad.exe', title: '^imea' } },
          { click: { id: '15' } },
          { wait: 500 },
          { key: 'end', scan: true },
          { key: 'n', scan: true },
          { key: 'i', scan: true },
          { wait: 700 },
          { key: 'space', scan: true },
          { wait: waitMs },
          { window: { process: 'notepad.exe', title: '^imeb' } },
          { click: { id: '15' } },
          { chars: 'second', scan: true },
          { wait: 2000 },
        ],
        { gapMs: 30 },
      );
      // What the first field holds: the input method committed に as the
      // focus left it.
      expect(ps('text.ps1', ['-ProcessId', String(a.pid)]).text).toBe('text: "Aに"');

      const { actions } = await commitAndExport(
        app,
        'Compose in one Notepad, then type in the other',
        testInfo,
      );
      const ctxA = actions[0].context_id;
      const toB = actions.findIndex((x) => x.type === 'context_switch' && x.context_id !== ctxA);
      expect(toB, 'a switch into the second Notepad').toBeGreaterThan(0);
      const typedInB = actions.findIndex((x) => x.type === 'type' && x.context_id !== ctxA);
      expect(typedInB, 'the typing in the second Notepad').toBeGreaterThan(toB);
      const typed = actions
        .slice(0, typedInB)
        .filter((x) => x.type === 'type' && x.context_id === ctxA);
      expect(
        typed.map((x) => x.value),
        "the first field ends with the committed text, in its own window, ahead of the second window's typing",
      ).toEqual(['Aに']);
      expect(
        actions
          .slice(toB + 1, typedInB)
          .filter((x) => x.type === 'context_switch' && x.context_id === ctxA),
        'no switch back into the first Notepad is written for the commit',
      ).toEqual([]);
    } finally {
      spawnSync('taskkill', ['/PID', String(a.pid), '/T', '/F'], { stdio: 'ignore' });
      spawnSync('taskkill', ['/PID', String(b.pid), '/T', '/F'], { stdio: 'ignore' });
    }
  });
}

// The same course with the composing program answering nothing for a while
// (a program can be held by its input method for over a second, docent#1113):
// the person has clicked into the second Notepad and typed there before the
// first commits.
test('a composition is written when its program commits it after the person has typed in another program', async ({
  app,
  scratch,
}, testInfo) => {
  test.skip(!japanese, 'no Japanese input method on this machine');
  const first = join(scratch, 'imea.txt');
  const second = join(scratch, 'imeb.txt');
  writeFileSync(first, 'A');
  writeFileSync(second, 'B');
  const a = spawn('notepad.exe', [first], { stdio: 'ignore' });
  const b = spawn('notepad.exe', [second], { stdio: 'ignore' });
  let held = false;
  try {
    waitUntilAnswering('notepad');
    const placed = ps('place.ps1', ['-ProcessId', String(b.pid), '-Where', 'bottom']);
    expect(placed.rc).toBe(0);
    // The middle of the second Notepad, which is in its text field.
    const [, left, top, width, height] = placed.text
      .match(/ at (-?\d+),(-?\d+) (\d+)x(\d+) /)
      .map(Number);
    const inSecond = { x: Math.round(left + width / 2), y: Math.round(top + height / 2) };
    expect(ps('place.ps1', ['-ProcessId', String(a.pid), '-Where', 'top']).rc).toBe(0);
    expect(ps('ime.ps1', ['-ProcessId', String(a.pid), '-Action', 'japanese']).text).toMatch(
      /layout=0x[0-9a-f]{4}0411/,
    );
    expect(ps('ime.ps1', ['-ProcessId', String(a.pid), '-Action', 'on']).text).toMatch(
      /open=1 conversion=9/,
    );
    if (/open=1 /.test(ps('ime.ps1', ['-ProcessId', String(b.pid), '-Action', 'state']).text))
      ps('ime.ps1', ['-ProcessId', String(b.pid), '-Action', 'off']);

    await startAllApplications(app.panel);
    sendInput(
      [
        { window: { process: 'notepad.exe', title: '^imea' } },
        { click: { id: '15' } },
        { wait: 500 },
        { key: 'end', scan: true },
        { key: 'n', scan: true },
        { key: 'i', scan: true },
        { wait: 700 },
        { key: 'space', scan: true },
        { wait: 500 },
      ],
      { gapMs: 30 },
    );
    // The first Notepad answers nothing from here until it is let go: the
    // click and the typing in the second come while its composition is open.
    expect(ps('hold.ps1', ['-ProcessId', String(a.pid), '-Action', 'hold']).rc).toBe(0);
    held = true;
    sendInput(
      [
        { window: { process: 'notepad.exe', title: '^imeb' } },
        // By its place on the screen: a search for the control would ask
        // the held program too.
        { click: inSecond },
        { chars: 'second', scan: true },
        { wait: 500 },
      ],
      { gapMs: 30 },
    );
    expect(ps('hold.ps1', ['-ProcessId', String(a.pid), '-Action', 'release']).rc).toBe(0);
    held = false;
    await new Promise((r) => setTimeout(r, 2500));
    expect(ps('text.ps1', ['-ProcessId', String(a.pid)]).text).toBe('text: "Aに"');
    expect(ps('text.ps1', ['-ProcessId', String(b.pid)]).text).toBe('text: "Bsecond"');

    const { actions } = await commitAndExport(
      app,
      'Compose in one Notepad, type in the other, then the first commits',
      testInfo,
    );
    const ctxA = actions[0].context_id;
    const toB = actions.findIndex((x) => x.type === 'context_switch' && x.context_id !== ctxA);
    expect(toB, 'a switch into the second Notepad').toBeGreaterThan(0);
    expect(
      actions.filter((x) => x.type === 'type' && x.context_id !== ctxA).map((x) => x.value),
      'the typing in the second Notepad',
    ).toEqual(['Bsecond']);
    expect(
      actions.filter((x) => x.type === 'type' && x.context_id === ctxA).map((x) => x.value),
      'the first field ends with the committed text, in its own window',
    ).toEqual(['Aに']);
    expect(
      actions.slice(toB + 1).filter((x) => x.type === 'context_switch' && x.context_id === ctxA),
      'no switch back into the first Notepad is written for the commit',
    ).toEqual([]);
  } finally {
    if (held) ps('hold.ps1', ['-ProcessId', String(a.pid), '-Action', 'release']);
    spawnSync('taskkill', ['/PID', String(a.pid), '/T', '/F'], { stdio: 'ignore' });
    spawnSync('taskkill', ['/PID', String(b.pid), '/T', '/F'], { stdio: 'ignore' });
  }
});
