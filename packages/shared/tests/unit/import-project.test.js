/**
 * import-project.test.js — the shared import builder (lib/import-project.js).
 *
 * Import is the counterpart to export: buildImportedProject reconstructs a local
 * project from a `.docent.json` export object, and the reconstruction must
 * re-export to a file that still validates against the platform schema.
 *
 * The regression pins the round-trip for a simple-mode recording (issue #293):
 * a schema-valid file imported and re-exported must stay schema-valid, with
 * `step_type`/`expect` preserved and no `narration_source` stamped onto a step
 * that legally lacks it. Validation uses the REAL composed schemas (Ajv), and the
 * re-export is round-tripped through JSON first — the on-disk form — so an
 * `undefined`-valued key is dropped exactly as a written file would drop it.
 *
 * Closes #293
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { composePlatform } from '../../../../scripts/build-schemas.js';
import { buildExport } from '../../lib/export-project.js';
import {
  buildImportedProject,
  normalizeImportedStep,
  parseImportText,
} from '../../lib/import-project.js';

const UUIDV7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// The step-level format is defined by the shared base schema, so a step must
// re-export valid on every platform. Validate against both.
const PLATFORMS = ['desktop-windows', 'extension'];
const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
const schemas = Object.fromEntries(PLATFORMS.map((p) => [p, composePlatform(p)]));
const validators = Object.fromEntries(PLATFORMS.map((p) => [p, ajv.compile(schemas[p])]));

function formatErrors(validate) {
  return (validate.errors || []).map((e) => `${e.instancePath} ${e.message}`).join('\n');
}

/**
 * Re-export a project the way the app does: build the export object, then round
 * trip it through JSON (the on-disk form) before validating.
 */
function reexportThroughFile(project, platform) {
  return JSON.parse(JSON.stringify(buildExport(project, schemas[platform])));
}

const SIMPLE_STEP = {
  uuid: '019e0000-0000-7000-8000-000000000003',
  logical_id: '019e0000-0000-7000-8000-000000000003',
  step_number: 1,
  created_at: '2026-01-01T00:00:00.000Z',
  step_type: 'validation',
  expect: 'present',
  actions: [],
  deleted: false,
};

const NARRATION_STEP = {
  uuid: '019e0000-0000-7000-8000-00000000000a',
  logical_id: '019e0000-0000-7000-8000-00000000000a',
  step_number: 1,
  created_at: '2026-01-01T00:00:00.000Z',
  narration: 'Confirm the total is shown',
  narration_source: 'typed',
  actions: [],
  deleted: false,
};

/** A minimal, schema-shaped import file carrying one step. */
function importFileWith(step) {
  return {
    docent_format: { platform: 'desktop-windows', schema_version: '0.0.0' },
    project: {
      project_id: '019e0000-0000-7000-8000-000000000001',
      name: 'Imported',
      created_at: '2026-01-01T00:00:00.000Z',
    },
    recordings: [
      {
        recording_id: '019e0000-0000-7000-8000-000000000002',
        name: 'Rec',
        created_at: '2026-01-01T00:00:00.000Z',
        steps: [step],
      },
    ],
  };
}

// ─── Regression #293 ──────────────────────────────────────────────────────────
// https://github.com/Arsarneq/docent/issues/293

describe('import-project: simple-mode round-trip (#293)', () => {
  it('regression_293_simple_mode_import_reexports_schema_valid', () => {
    const project = buildImportedProject([], importFileWith(SIMPLE_STEP));

    for (const platform of PLATFORMS) {
      const reexported = reexportThroughFile(project, platform);
      const validate = validators[platform];
      assert.ok(
        validate(reexported),
        `re-export of a simple-mode import must validate against ${platform}:\n${formatErrors(validate)}`,
      );

      const step = reexported.recordings[0].steps[0];
      assert.equal(step.step_type, 'validation', 'step_type must survive import');
      assert.equal(step.expect, 'present', 'expect must survive import');
      assert.ok(
        !('narration_source' in step),
        'a simple-mode step must not gain a narration_source on import',
      );
    }
  });

  it('a narration-mode import re-exports schema-valid and keeps narration_source "typed"', () => {
    const project = buildImportedProject([], importFileWith(NARRATION_STEP));

    for (const platform of PLATFORMS) {
      const reexported = reexportThroughFile(project, platform);
      const validate = validators[platform];
      assert.ok(
        validate(reexported),
        `re-export of a narration-mode import must validate against ${platform}:\n${formatErrors(validate)}`,
      );
      const step = reexported.recordings[0].steps[0];
      assert.equal(step.narration, NARRATION_STEP.narration);
      assert.equal(step.narration_source, 'typed');
    }
  });

  it('a recording mixing narration and simple steps re-exports valid, each keeping its own fields', () => {
    const mixed = importFileWith(NARRATION_STEP);
    mixed.recordings[0].steps.push({ ...SIMPLE_STEP, step_number: 2 });
    const project = buildImportedProject([], mixed);

    for (const platform of PLATFORMS) {
      const reexported = reexportThroughFile(project, platform);
      const validate = validators[platform];
      assert.ok(
        validate(reexported),
        `re-export of a mixed recording must validate against ${platform}:\n${formatErrors(validate)}`,
      );
      const [narrationStep, simpleStep] = reexported.recordings[0].steps;
      assert.equal(narrationStep.narration_source, 'typed');
      assert.ok(!('step_type' in narrationStep), 'narration step gains no step_type');
      assert.equal(simpleStep.step_type, 'validation');
      assert.ok(!('narration_source' in simpleStep), 'simple step gains no narration_source');
    }
  });

  it('project and recording metadata survive the round-trip', () => {
    const file = importFileWith(SIMPLE_STEP);
    file.project.metadata = { jira: 'EXP-123', tags: ['smoke', 'critical'] };
    file.recordings[0].metadata = { ticket: 'EXP-456' };
    const project = buildImportedProject([], file);

    for (const platform of PLATFORMS) {
      const reexported = reexportThroughFile(project, platform);
      assert.ok(
        validators[platform](reexported),
        `metadata round-trip must validate against ${platform}`,
      );
      assert.deepEqual(reexported.project.metadata, {
        jira: 'EXP-123',
        tags: ['smoke', 'critical'],
      });
      assert.deepEqual(reexported.recordings[0].metadata, { ticket: 'EXP-456' });
    }
  });
});

// ─── normalizeImportedStep ────────────────────────────────────────────────────

describe('normalizeImportedStep', () => {
  it('carries step_type/expect and stamps no narration_source on a simple-mode step', () => {
    const out = normalizeImportedStep(SIMPLE_STEP);
    assert.equal(out.step_type, 'validation');
    assert.equal(out.expect, 'present');
    assert.ok(!('narration_source' in out), 'no narration_source key');
    assert.ok(!('narration' in out), 'no narration key');
  });

  it('keeps narration and narration_source on a narration-mode step', () => {
    const out = normalizeImportedStep(NARRATION_STEP);
    assert.equal(out.narration, NARRATION_STEP.narration);
    assert.equal(out.narration_source, 'typed');
    assert.ok(!('step_type' in out), 'no step_type key');
    assert.ok(!('expect' in out), 'no expect key');
  });

  it('mints a fresh uuid when the imported step lacks one, and defaults actions/deleted', () => {
    const out = normalizeImportedStep({
      logical_id: SIMPLE_STEP.logical_id,
      step_number: 1,
      created_at: SIMPLE_STEP.created_at,
      step_type: 'action',
    });
    assert.match(out.uuid, UUIDV7_RE);
    assert.deepEqual(out.actions, []);
    assert.equal(out.deleted, false);
  });
});

// ─── buildImportedProject ─────────────────────────────────────────────────────

describe('buildImportedProject', () => {
  it('preserves project_id and name when no duplicate exists', () => {
    const file = importFileWith(SIMPLE_STEP);
    const project = buildImportedProject([], file);
    assert.equal(project.project_id, file.project.project_id);
    assert.equal(project.name, file.project.name);
    assert.equal(project.recordings.length, 1);
  });

  it('imports as a "(copy)" with a fresh id when the project_id already exists', () => {
    const file = importFileWith(SIMPLE_STEP);
    const project = buildImportedProject([{ project_id: file.project.project_id }], file);
    assert.notEqual(project.project_id, file.project.project_id);
    assert.equal(project.name, `${file.project.name} (copy)`);
    assert.match(project.project_id, UUIDV7_RE);
    // A copy keeps the file's creation time, as the original does.
    assert.equal(project.created_at, file.project.created_at);
  });

  it('keeps no key the format does not define, on the project, a recording or a step', () => {
    const file = importFileWith({ ...SIMPLE_STEP, extra: 'not a step field' });
    file.project.extra = 'not a project field';
    file.recordings[0].extra = 'not a recording field';
    const project = buildImportedProject([], file);
    assert.equal('extra' in project, false, 'project');
    assert.equal('extra' in project.recordings[0], false, 'recording');
    assert.equal('extra' in project.recordings[0].steps[0], false, 'step');
  });

  it('regression_noissue_a_copy_gets_new_recording_ids_so_no_two_stored_recordings_share_one', () => {
    const file = importFileWith(SIMPLE_STEP);
    const original = buildImportedProject([], file);
    const copy = buildImportedProject([original], file);
    const originalIds = new Set(original.recordings.map((r) => r.recording_id));
    assert.equal(copy.recordings.length, original.recordings.length);
    for (const r of copy.recordings) {
      assert.match(r.recording_id, UUIDV7_RE);
      assert.ok(!originalIds.has(r.recording_id), 'the copy shares no recording id');
    }
  });

  it('keeps the recording ids of a project it does not already hold', () => {
    const file = importFileWith(SIMPLE_STEP);
    const project = buildImportedProject([], file);
    assert.deepEqual(
      project.recordings.map((r) => r.recording_id),
      file.recordings.map((r) => r.recording_id),
    );
  });
});

describe('buildImportedProject — what it refuses', () => {
  it('regression_noissue_refuses_an_export_with_no_recordings_list_instead_of_importing_it_empty', () => {
    const file = importFileWith(SIMPLE_STEP);
    delete file.recordings;
    assert.throws(() => buildImportedProject([], file), { message: 'Invalid export file' });
  });

  it('regression_noissue_refuses_a_project_or_recording_with_no_id_the_store_keys_on', () => {
    const noProjectId = importFileWith(SIMPLE_STEP);
    delete noProjectId.project.project_id;
    assert.throws(() => buildImportedProject([], noProjectId), { message: 'Invalid export file' });
    const noRecordingId = importFileWith(SIMPLE_STEP);
    delete noRecordingId.recordings[0].recording_id;
    assert.throws(() => buildImportedProject([], noRecordingId), {
      message: 'Invalid export file',
    });
    const nullRecording = importFileWith(SIMPLE_STEP);
    nullRecording.recordings.push(null);
    assert.throws(() => buildImportedProject([], nullRecording), {
      message: 'Invalid export file',
    });
  });

  it('refuses an export with no project object', () => {
    assert.throws(() => buildImportedProject([], { recordings: [] }), {
      message: 'Invalid export file',
    });
    assert.throws(() => buildImportedProject([], null), { message: 'Invalid export file' });
  });
});

describe('parseImportText', () => {
  it('regression_noissue_reads_a_file_that_starts_with_a_byte_order_mark', () => {
    assert.deepEqual(parseImportText('\uFEFF{"a":1}'), { a: 1 });
  });

  it('reads a file without one unchanged, and throws on text that is not JSON', () => {
    assert.deepEqual(parseImportText('{"a":[1,2]}'), { a: [1, 2] });
    assert.throws(() => parseImportText('not json'), SyntaxError);
    assert.throws(() => parseImportText('\uFEFF\uFEFF{}'), SyntaxError);
  });
});
