/**
 * render-views.test.js — Unit tests for shared rendering view functions.
 *
 * Tests renderProjectList, renderRecordingList, renderStepList, and
 * renderStepDetail from packages/shared/views/render.js.
 * These functions have coverage gaps in the existing render.test.js.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  deleteProjectQuestionText,
  movedOrder,
  movedStatusText,
  renderProjectList,
  renderRecordingList,
  renderStepList,
  renderStepDetail,
  stepKeyAction,
} from '../../views/render.js';

// ─── deleteProjectQuestionText ────────────────────────────────────────────────

// Regression: #927 — the question that confirms deleting a project said it could not be undone, while a sync adds the project back.
describe('deleteProjectQuestionText', () => {
  it('regression_927_says_a_sync_server_that_holds_the_project_adds_back_its_copy', () => {
    assert.equal(
      deleteProjectQuestionText('Checkout'),
      'Delete project "Checkout" from this device? If a sync server holds it, a later sync ' +
        "adds back the server's copy, and changes here not yet synced are lost. Otherwise " +
        'this cannot be undone.',
    );
  });

  it('names the project as given, for a plain-text dialog', () => {
    assert.ok(deleteProjectQuestionText('A & <B>').startsWith('Delete project "A & <B>" from'));
  });
});

// ─── renderProjectList ────────────────────────────────────────────────────────

describe('renderProjectList', () => {
  it('returns empty array for empty input', () => {
    const result = renderProjectList([]);
    assert.deepEqual(result, []);
  });

  it('renders a single project with correct structure', () => {
    const projects = [{ project_id: 'p1', name: 'My Project', recording_count: 3 }];
    const result = renderProjectList(projects);

    assert.equal(result.length, 1);
    assert.ok(result[0].includes('data-project-id="p1"'));
    assert.ok(result[0].includes('My Project'));
    assert.ok(result[0].includes('3 recordings'));
    assert.ok(result[0].includes('data-action="open"'));
    assert.ok(result[0].includes('data-action="delete"'));
  });

  it('uses singular "recording" for count of 1', () => {
    const projects = [{ project_id: 'p1', name: 'Solo', recording_count: 1 }];
    const result = renderProjectList(projects);

    assert.ok(result[0].includes('1 recording'));
    assert.ok(!result[0].includes('1 recordings'));
  });

  it('uses plural "recordings" for count of 0', () => {
    const projects = [{ project_id: 'p1', name: 'Empty', recording_count: 0 }];
    const result = renderProjectList(projects);

    assert.ok(result[0].includes('0 recordings'));
  });

  it('escapes HTML in project name', () => {
    const projects = [
      { project_id: 'p1', name: '<script>alert("xss")</script>', recording_count: 0 },
    ];
    const result = renderProjectList(projects);

    assert.ok(result[0].includes('&lt;script&gt;'));
    assert.ok(!result[0].includes('<script>'));
  });

  it('renders multiple projects', () => {
    const projects = [
      { project_id: 'p1', name: 'First', recording_count: 2 },
      { project_id: 'p2', name: 'Second', recording_count: 5 },
    ];
    const result = renderProjectList(projects);

    assert.equal(result.length, 2);
    assert.ok(result[0].includes('First'));
    assert.ok(result[1].includes('Second'));
  });
});

// ─── renderRecordingList ──────────────────────────────────────────────────────

describe('renderRecordingList', () => {
  it('returns empty array for empty input', () => {
    const result = renderRecordingList([]);
    assert.deepEqual(result, []);
  });

  it('renders recording with step count from active steps', () => {
    const recordings = [
      {
        recording_id: 'r1',
        name: 'Login Flow',
        steps: [
          { logical_id: 'l1', uuid: '001', step_number: 1, deleted: false },
          { logical_id: 'l2', uuid: '002', step_number: 2, deleted: false },
        ],
      },
    ];
    const result = renderRecordingList(recordings);

    assert.equal(result.length, 1);
    assert.ok(result[0].includes('data-recording-id="r1"'));
    assert.ok(result[0].includes('Login Flow'));
    assert.ok(result[0].includes('2 steps'));
  });

  it('uses singular "step" for count of 1', () => {
    const recordings = [
      {
        recording_id: 'r1',
        name: 'R',
        steps: [{ logical_id: 'l1', uuid: '001', step_number: 1, deleted: false }],
      },
    ];
    const result = renderRecordingList(recordings);

    assert.ok(result[0].includes('1 step'));
    assert.ok(!result[0].includes('1 steps'));
  });

  it('excludes deleted steps from count', () => {
    const recordings = [
      {
        recording_id: 'r1',
        name: 'R',
        steps: [
          { logical_id: 'l1', uuid: '001', step_number: 1, deleted: false },
          { logical_id: 'l2', uuid: '002', step_number: 2, deleted: true },
        ],
      },
    ];
    const result = renderRecordingList(recordings);

    assert.ok(result[0].includes('1 step'));
  });

  it('resolves active steps — latest uuid wins per logical_id', () => {
    const recordings = [
      {
        recording_id: 'r1',
        name: 'R',
        steps: [
          { logical_id: 'l1', uuid: '001', step_number: 1, deleted: false },
          { logical_id: 'l1', uuid: '002', step_number: 1, deleted: false }, // newer version
          { logical_id: 'l2', uuid: '003', step_number: 2, deleted: false },
        ],
      },
    ];
    const result = renderRecordingList(recordings);

    // 2 unique logical_ids, both active
    assert.ok(result[0].includes('2 steps'));
  });

  it('handles recording with no steps', () => {
    const recordings = [{ recording_id: 'r1', name: 'Empty', steps: [] }];
    const result = renderRecordingList(recordings);

    assert.ok(result[0].includes('0 steps'));
  });

  it('handles recording with undefined steps', () => {
    const recordings = [{ recording_id: 'r1', name: 'No Steps' }];
    const result = renderRecordingList(recordings);

    assert.ok(result[0].includes('0 steps'));
  });
});

// ─── renderStepList ───────────────────────────────────────────────────────────

describe('renderStepList', () => {
  it('returns empty array for empty input', () => {
    const result = renderStepList([]);
    assert.deepEqual(result, []);
  });

  it('renders step with narration as label', () => {
    const steps = [{ logical_id: 'l1', narration: 'Click the login button', actions: [] }];
    const result = renderStepList(steps);

    assert.equal(result.length, 1);
    assert.ok(result[0].includes('Click the login button'));
    assert.ok(result[0].includes('data-logical="l1"'));
    assert.ok(result[0].includes('draggable="true"'));
  });

  it('renders step with step_type as label when no narration', () => {
    const steps = [{ logical_id: 'l1', step_type: 'action', actions: [] }];
    const result = renderStepList(steps);

    assert.ok(result[0].includes('action'));
  });

  it('renders step_type with expect in parentheses', () => {
    const steps = [{ logical_id: 'l1', step_type: 'validation', expect: 'present', actions: [] }];
    const result = renderStepList(steps);

    assert.ok(result[0].includes('validation (present)'));
  });

  it('falls back to "Step N" when no narration or step_type', () => {
    const steps = [
      { logical_id: 'l1', actions: [] },
      { logical_id: 'l2', actions: [] },
    ];
    const result = renderStepList(steps);

    assert.ok(result[0].includes('Step 1'));
    assert.ok(result[1].includes('Step 2'));
  });

  it('escapes HTML in narration', () => {
    const steps = [{ logical_id: 'l1', narration: '<img onerror="alert(1)">', actions: [] }];
    const result = renderStepList(steps);

    assert.ok(result[0].includes('&lt;img'));
    assert.ok(!result[0].includes('<img'));
  });

  it('includes edit, history, and delete action buttons', () => {
    const steps = [{ logical_id: 'l1', narration: 'Test', actions: [] }];
    const result = renderStepList(steps);

    assert.ok(result[0].includes('data-action="edit"'));
    assert.ok(result[0].includes('data-action="history"'));
    assert.ok(result[0].includes('data-action="delete"'));
  });

  it('shows correct step numbers (1-indexed)', () => {
    const steps = [
      { logical_id: 'l1', narration: 'First', actions: [] },
      { logical_id: 'l2', narration: 'Second', actions: [] },
      { logical_id: 'l3', narration: 'Third', actions: [] },
    ];
    const result = renderStepList(steps);

    assert.ok(result[0].includes('<span class="step-number">1</span>'));
    assert.ok(result[1].includes('<span class="step-number">2</span>'));
    assert.ok(result[2].includes('<span class="step-number">3</span>'));
  });
});

// ─── renderStepDetail ─────────────────────────────────────────────────────────

describe('renderStepDetail', () => {
  it('returns empty state for null actions', () => {
    const result = renderStepDetail(null);
    assert.equal(result.length, 1);
    assert.ok(result[0].includes('No actions recorded'));
  });

  it('returns empty state for empty actions array', () => {
    const result = renderStepDetail([]);
    assert.equal(result.length, 1);
    assert.ok(result[0].includes('No actions recorded'));
  });

  it('returns empty state for undefined actions', () => {
    const result = renderStepDetail(undefined);
    assert.equal(result.length, 1);
    assert.ok(result[0].includes('No actions recorded'));
  });

  it('renders single action with index, type, and description', () => {
    const actions = [{ type: 'click', element: { text: 'Submit', selector: '#btn' } }];
    const result = renderStepDetail(actions);

    assert.equal(result.length, 1);
    assert.ok(result[0].includes('step-detail-index'));
    assert.ok(result[0].includes('1'));
    assert.ok(result[0].includes('click'));
    assert.ok(result[0].includes('Submit'));
  });

  it('numbers the rows from the number of the first action given', () => {
    const actions = [{ type: 'click' }, { type: 'scroll' }];
    const result = renderStepDetail(actions, 4);

    assert.match(result[0], /<span class="step-detail-index">4<\/span>/);
    assert.match(result[1], /<span class="step-detail-index">5<\/span>/);
  });

  it('renders multiple actions with correct indices', () => {
    const actions = [
      { type: 'click', element: { text: 'Login' } },
      { type: 'type', element: { selector: '#email' }, value: 'test@test.com' },
      { type: 'key', key: 'Enter', element: { selector: '#form' } },
    ];
    const result = renderStepDetail(actions);

    assert.equal(result.length, 3);
    assert.ok(result[0].includes('>1<'));
    assert.ok(result[1].includes('>2<'));
    assert.ok(result[2].includes('>3<'));
  });

  it('escapes HTML in action type', () => {
    const actions = [{ type: '<b>bold</b>', element: {} }];
    const result = renderStepDetail(actions);

    assert.ok(result[0].includes('&lt;b&gt;bold&lt;/b&gt;'));
  });
});

// ─── views.html static structure ──────────────────────────────────────────────

describe('views.html structure', () => {
  // Regression: a second `class` attribute on an element is silently dropped by
  // HTML parsers (only the first is honoured), so utility spacing classes placed
  // in a duplicate `class` attribute never applied. No GitHub issue — this is a
  // confirmed defect worked from the local backlog.
  it('regression_noissue_views_no_duplicate_class_attributes', () => {
    const html = readFileSync(new URL('../../views/views.html', import.meta.url), 'utf8');
    const tags = html.match(/<[a-zA-Z][^>]*>/g) ?? [];
    const offenders = tags.filter((tag) => (tag.match(/\sclass\s*=/g) ?? []).length > 1);
    assert.deepEqual(
      offenders,
      [],
      `elements carry more than one \`class\` attribute (HTML parsers keep only the first):\n${offenders.join('\n')}`,
    );
  });
});

// ─── Keyboard paths for a step (#950) ─────────────────────────────────────────

describe('renderStepList keyboard path', () => {
  it('regression_950_the_step_text_takes_focus_and_is_a_button', () => {
    const [html] = renderStepList([{ logical_id: 'a', narration: 'Open it' }]);
    assert.match(html, /class="step-narration[^"]*"[^>]*role="button"[^>]*tabindex="0"/);
  });
});

describe('stepKeyAction', () => {
  it('maps Enter and Space to open, and Alt with an arrow to a move', () => {
    assert.equal(stepKeyAction({ key: 'Enter' }), 'open');
    assert.equal(stepKeyAction({ key: ' ' }), 'open');
    assert.equal(stepKeyAction({ key: 'ArrowUp', altKey: true }), 'up');
    assert.equal(stepKeyAction({ key: 'ArrowDown', altKey: true }), 'down');
  });

  it('ignores an arrow without Alt, Alt with another key, and other modifiers', () => {
    assert.equal(stepKeyAction({ key: 'ArrowUp' }), null);
    assert.equal(stepKeyAction({ key: 'Enter', altKey: true }), null);
    assert.equal(stepKeyAction({ key: 'ArrowUp', altKey: true, shiftKey: true }), null);
    assert.equal(stepKeyAction({ key: 'Enter', ctrlKey: true }), null);
    assert.equal(stepKeyAction({ key: 'a' }), null);
  });
});

describe('movedOrder', () => {
  it('moves a step one place up or down', () => {
    assert.deepEqual(movedOrder(['a', 'b', 'c'], 'b', 'up'), ['b', 'a', 'c']);
    assert.deepEqual(movedOrder(['a', 'b', 'c'], 'b', 'down'), ['a', 'c', 'b']);
  });

  it('answers null at either end and for a step that is not in the list', () => {
    assert.equal(movedOrder(['a', 'b'], 'a', 'up'), null);
    assert.equal(movedOrder(['a', 'b'], 'b', 'down'), null);
    assert.equal(movedOrder(['a', 'b'], 'z', 'up'), null);
  });

  it('does not change the list it is given', () => {
    const ids = ['a', 'b'];
    movedOrder(ids, 'b', 'up');
    assert.deepEqual(ids, ['a', 'b']);
  });
});

describe('movedStatusText', () => {
  it('says which step went to which place', () => {
    assert.equal(movedStatusText(2, 1, 3), 'Step 2 moved to place 1 of 3');
  });
});

describe('deleteProjectQuestionText with a name holding line breaks', () => {
  it('keeps the name on one line', () => {
    assert.match(deleteProjectQuestionText('A\r\n\nB'), /^Delete project "A B" from this device\?/);
  });
});
