/**
 * What the recording specs share: starting a recording with one program as
 * the target, committing and exporting it, and the checks of single actions
 * against what the specs fix for them.
 */

import { copyFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lintFile } from '../../../../../scripts/sufficiency-lint.js';
import { expect, bringToFront, exportProject, pauseCapture } from './desktop.js';

/** The modifiers object with exactly `on` set and every other key false. */
export function expectModifiers(action, ...on) {
  for (const [name, value] of Object.entries(action.modifiers)) {
    expect(value, `${action.key} modifier ${name}`).toBe(on.includes(name));
  }
  for (const name of on) expect(action.modifiers).toHaveProperty(name, true);
}

/** A key action as DCP-9 writes one for a single press and release. */
export function expectKey(action, { key, code, on = [], context }) {
  expect(action.type).toBe('key');
  if (key !== undefined) expect(action.key).toBe(key);
  else expect(typeof action.key === 'string' && action.key.length > 0).toBe(true);
  expect(action.code).toBe(code);
  expectModifiers(action, ...on);
  expect(action.repeat).toBe(false);
  expect(action.held_keys).toEqual([]);
  expect(action.context_id).toBe(context);
}

/** A `type` action with exactly this value, in this context. */
export function expectType(action, value, context) {
  expect(action.type).toBe('type');
  expect(action.value).toBe(value);
  expect(action.context_id).toBe(context);
}

/** A left click on the element named `name` with exactly the modifiers `on` (DCP-6, DCP-10). */
export function expectClick(action, { name, tag, on = [], context }) {
  expect(action.type).toBe('click');
  expect(action.element.name).toBe(name);
  if (tag !== undefined) expect(action.element.tag).toBe(tag);
  expectModifiers(action, ...on);
  expect(action.held_keys).toEqual([]);
  if (context !== undefined) expect(action.context_id).toBe(context);
}

/**
 * A project with the program as the target application, so a window of
 * another process is not recorded, and a recording started with the program
 * in front: capture follows the foreground process it starts with (DCP-14).
 * `child` is the program's process, `processName` its name without `.exe`.
 */
export async function startRecording(panel, child, projectName, processName = 'notepad') {
  await panel.click('#btn-new-project');
  await panel.fill('#new-project-name', projectName);
  await panel.click('#btn-new-project-create');
  await expect(panel.locator('#view-project')).toBeVisible();
  await panel.click('#btn-refresh-apps');
  await expect(panel.locator(`#target-app-select option[value="${child.pid}"]`)).toHaveCount(1);
  await panel.selectOption('#target-app-select', String(child.pid));
  bringToFront(processName);
  await panel.click('#btn-new-recording');
  await panel.click('#btn-new-recording-create');
  await expect(panel.locator('#btn-toggle-recording')).toContainText('Pause');
}

/**
 * Pauses (which drains every held action into the step, DCP-12, and writes
 * the capture timings block, which must show the keys measured), commits the
 * step, exports the project and returns the export and the step's actions.
 * The export goes with the test's results, so a red run carries the file.
 */
export async function commitAndExport(app, narration, testInfo) {
  const { panel } = app;
  const file = join(mkdtempSync(join(tmpdir(), 'docent-e2e-')), 'smoke.docent.json');
  // The fixture turns the capture timings on: the stop writes their block,
  // and the keys typed were measured.
  const timings = await pauseCapture(app);
  expect(timings).toContainEqual(expect.stringMatching(/^capture-timings key total \d/));
  await panel.fill('#narration-input', narration);
  await expect(panel.locator('#btn-commit-step')).toBeEnabled();
  await panel.click('#btn-commit-step');
  // The commit empties the pending list, which disables the button again;
  // Export sits in the project view, one breadcrumb up.
  await expect(panel.locator('#btn-commit-step')).toBeDisabled();
  await panel.click('#bc-project');
  await expect(panel.locator('#view-project')).toBeVisible();
  const doc = await exportProject(app, file);
  copyFileSync(file, testInfo.outputPath('export.docent.json'));

  // The envelope (session-format).
  expect(doc.docent_format.platform).toBe('desktop-windows');
  expect(Object.keys(doc).sort()).toEqual(['docent_format', 'project', 'recordings']);
  expect(doc.recordings).toHaveLength(1);
  const steps = doc.recordings[0].steps;
  expect(steps).toHaveLength(1);
  expect(steps[0].step_number).toBe(1);
  expect(steps[0].deleted).toBe(false);
  expect(steps[0].narration_source).toBe('typed');

  const actions = steps[0].actions;
  const summary = actions.map(
    (a) => `${a.type}:${a.value ?? a.key ?? a.title ?? a.element?.name ?? ''}@${a.context_id}`,
  );
  console.log(`[actions] ${JSON.stringify(summary)}`);
  // The whole list, without the locator arrays, for a red run's log.
  console.log(
    `[actions:full] ${JSON.stringify(actions.map(({ element, ...rest }) => ({ ...rest, element: element && { ...element, locators: undefined } })))}`,
  );
  return { doc, file, actions };
}

/**
 * The schema and the sufficiency lint (SL-1) on an export of one recording
 * started in a window already in front: the start point is its stated gap,
 * and no check fails, save an element-locators failure on an action whose
 * pointer (`rec[0].step[0].action[n]:<type>`) is in `allowed`.
 */
export function expectLintClean(file, allowed = new Set()) {
  const { platform, findings } = lintFile(file);
  expect(platform).toBe('desktop-windows');
  console.log(`[lint] ${JSON.stringify(findings)}`);
  expect(findings.some((f) => f.id === 'start-point' && f.class === 'gap')).toBe(true);
  const fails = findings.filter(
    (f) => f.class === 'fail' && !(f.id === 'element-locators' && allowed.has(f.pointer)),
  );
  expect(fails).toEqual([]);
}
