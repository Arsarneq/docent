/**
 * session-format-example.test.js — holds the session-format document's whole
 * example to the corpus truth file it shows.
 *
 * The section "One recording, whole" of docs/technical/session-format.md
 * links one truth file of the scripted-truth corpus, names the actions of its
 * step in a table, and shows one of them as JSON. The JSON is a copy, so this
 * suite fails when the copy and the file differ, and when the action types the
 * table names are not the step's, in number or order. What a truth file itself
 * is held to is the corpus document's (docs/verification/scripted-truth-corpus.md).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  extractHeadingSection,
  readTableColumn,
  selectTablesByHeader,
} from '../../../../scripts/check-test-inventory.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..', '..');
const DOC = 'docs/technical/session-format.md';
const TITLE = 'One recording, whole';
const TRUTH = 'corpus/sessions/ext-type-blur/truth.docent.json';
/** The action the section shows as JSON: zero-based, in the truth file's one step. */
const SHOWN_ACTION = 1;
const TABLE_HEADER = ['The script', 'The action in the file'];

/** The section's text: from its heading to the next heading or rule. */
function section() {
  const body = extractHeadingSection(
    readFileSync(resolve(ROOT, DOC), 'utf8'),
    new RegExp(`^### ${TITLE}$`),
    /^(#{1,6} |---$)/,
  );
  assert.ok(body !== null, `${DOC} has no heading "### ${TITLE}"`);
  return body;
}

function truthStepActions() {
  const truth = JSON.parse(readFileSync(resolve(ROOT, TRUTH), 'utf8'));
  assert.equal(truth.recordings.length, 1, 'the truth file holds one recording');
  assert.equal(truth.recordings[0].steps.length, 1, 'the recording holds one step');
  return truth.recordings[0].steps[0].actions;
}

/** deepEqual whose failure says what to put right, with the difference as its cause. */
function equalOr(actual, expected, toPutRight) {
  try {
    assert.deepEqual(actual, expected);
  } catch (cause) {
    throw new Error(toPutRight, { cause });
  }
}

describe(`session-format: the section "${TITLE}"`, () => {
  it('names the truth file it shows', () => {
    assert.ok(section().includes(`](../../${TRUTH})`), `the section links ${TRUTH}`);
  });

  it('shows one action as JSON, equal to that action in the truth file', () => {
    const blocks = [...section().matchAll(/^```json\n([\s\S]*?)\n```$/gm)].map((m) => m[1]);
    assert.equal(blocks.length, 1, 'the section has exactly one json block');
    equalOr(
      JSON.parse(blocks[0]),
      truthStepActions()[SHOWN_ACTION],
      `${DOC}, "${TITLE}": the JSON block is action ${SHOWN_ACTION + 1} of the step in ${TRUTH}; copy that action into the block`,
    );
  });

  it("lists the step's actions in its table, in order", () => {
    const { tables, matches } = selectTablesByHeader(section(), { header: TABLE_HEADER });
    assert.equal(matches, 1, `the section has one table headed ${TABLE_HEADER.join(' | ')}`);
    const { names, unreadable } = readTableColumn(tables, {
      empty: '(empty cell)',
      column: TABLE_HEADER[1],
      read: (cell) => /`([a-z_]+)`/.exec(cell)?.[1] ?? null,
    });
    assert.deepEqual(unreadable, [], 'each row names an action type in backticks');
    equalOr(
      names,
      truthStepActions().map((action) => action.type),
      `${DOC}, "${TITLE}": the table's second column names, row by row, the type of each action of the step in ${TRUTH}`,
    );
  });
});
