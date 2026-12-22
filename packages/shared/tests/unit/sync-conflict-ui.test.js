/**
 * sync-conflict-ui.test.js — Example/unit tests for the shared sync-state
 * indicators and resolution-workflow render module (sync-conflict-ui.js).
 *
 * Render the shared workflow with seeded items and assert each
 * Review and Conflict is presented with the correct controls, that opening an
 * item with the wrong interface is redirected, and that activating an indicator
 * opens the right workflow for that Unit.
 *
 * These are standard example tests (not property tests): a SyncState is seeded
 * — using the real sync-store helpers so the shapes match production — with one
 * recording-level Review item and one recording-level Conflict item, then the
 * pure render functions are exercised against it.
 *
 * Coverage:
 *   - the workflow presents each Review and each Conflict.
 *   - a Review opens the accept/decline view (ACCEPT_REVIEW /
 *             DECLINE_REVIEW controls).
 *   - a Conflict opens the local-vs-incoming chooser (RESOLVE_KEEP_LOCAL
 *             / RESOLVE_KEEP_INCOMING controls).
 *   - opening a Unit with the wrong interface is prevented and the user
 *             is redirected to the correct one.
 *   - activating an attention indicator opens the workflow for that Unit.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  UI_ACTIONS,
  deriveIndicators,
  getProjectIndicator,
  getProjectRowIndicators,
  getRecordingIndicator,
  renderIndicatorBadge,
  renderProjectRowBadge,
  routeWorkflow,
  renderWorkflow,
  renderReviewWorkflow,
  renderConflictWorkflow,
  discardQuestionText,
  askToKeepSide,
  decisionNotice,
  syncHaltMessage,
  syncRemovedNotice,
  syncSettledNotice,
  syncSummaryText,
  leftOutText,
} from '../../sync-conflict-ui.js';
import { createEmptySyncState, upsertReview, upsertConflict } from '../../sync-store.js';
import { shownItemDigest } from '../../conflict-resolution.js';
import { advanceBaseline } from '../../sync-baseline.js';

// ─── Fixtures ───────────────────────────────────────────────────────────────

const REVIEW_PROJECT = 'proj-review';
const REVIEW_RECORDING = 'rec-review';
const REVIEW_REF = `${REVIEW_PROJECT}:${REVIEW_RECORDING}`;

const CONFLICT_PROJECT = 'proj-conflict';
const CONFLICT_RECORDING = 'rec-conflict';
const CONFLICT_REF = `${CONFLICT_PROJECT}:${CONFLICT_RECORDING}`;

/** A recoverable RecordingCopy with a resolvable Active View. */
function makeRecordingCopy(name, steps) {
  return {
    recording_id: 'rec-x',
    name,
    created_at: '2024-01-01T00:00:00.000Z',
    steps,
  };
}

/** The incoming recording version offered for review. */
function makeReviewIncoming() {
  return makeRecordingCopy('Login Flow (incoming)', [
    {
      logical_id: 'log-1',
      uuid: 'uuid-0001',
      step_number: 1,
      deleted: false,
      narration: 'Open the login page',
    },
    {
      logical_id: 'log-2',
      uuid: 'uuid-0002',
      step_number: 2,
      deleted: false,
      narration: 'Submit credentials',
    },
  ]);
}

/** The local side of the conflict. */
function makeConflictLocal() {
  return makeRecordingCopy('Search Flow (local)', [
    {
      logical_id: 'log-a',
      uuid: 'uuid-1001',
      step_number: 1,
      deleted: false,
      narration: 'Type a local query',
    },
  ]);
}

/** The incoming side of the conflict. */
function makeConflictIncoming() {
  return makeRecordingCopy('Search Flow (incoming)', [
    {
      logical_id: 'log-a',
      uuid: 'uuid-2001',
      step_number: 1,
      deleted: false,
      narration: 'Type an incoming query',
    },
    {
      logical_id: 'log-b',
      uuid: 'uuid-2002',
      step_number: 2,
      deleted: false,
      narration: 'Press search',
    },
  ]);
}

/**
 * Seed a SyncState carrying one Review item and one Conflict item, both at
 * recording granularity, built through the real store helpers so the shapes are
 * exactly what production produces.
 */
function seedState() {
  const state = createEmptySyncState();
  upsertReview(state, REVIEW_REF, makeReviewIncoming());
  upsertConflict(state, CONFLICT_REF, makeConflictLocal(), makeConflictIncoming());
  return state;
}

// ─── Review renders the accept/decline controls ───────────────────────

describe('Review workflow rendering', () => {
  it('renders the incoming change with Accept and Decline controls', () => {
    const state = seedState();
    const result = renderWorkflow(state, REVIEW_REF);

    assert.equal(result.kind, 'review');
    assert.equal(result.redirected, false);
    // Accept/decline controls are present and carry the stable action hooks.
    assert.ok(result.html.includes(`data-action="${UI_ACTIONS.ACCEPT_REVIEW}"`));
    assert.ok(result.html.includes(`data-action="${UI_ACTIONS.DECLINE_REVIEW}"`));
    // The incoming version is presented for review.
    assert.ok(result.html.includes('Login Flow (incoming)'));
    assert.ok(result.html.includes('sync-workflow--review'));
    // It does NOT present the conflict chooser controls.
    assert.ok(!result.html.includes(`data-action="${UI_ACTIONS.RESOLVE_KEEP_LOCAL}"`));
    assert.ok(!result.html.includes(`data-action="${UI_ACTIONS.RESOLVE_KEEP_INCOMING}"`));
  });

  it('renderReviewWorkflow ties both controls to the item unitRef', () => {
    const state = seedState();
    const html = renderReviewWorkflow(state.reviews[REVIEW_REF]);

    assert.ok(html.includes(`data-action="${UI_ACTIONS.ACCEPT_REVIEW}"`));
    assert.ok(html.includes(`data-action="${UI_ACTIONS.DECLINE_REVIEW}"`));
    assert.ok(html.includes(`data-unit-ref="${REVIEW_REF}"`));
  });

  /** A state holding a review of a project's own unit, renamed on the server. */
  function projectReviewState(pid) {
    const state = createEmptySyncState();
    upsertReview(state, pid, {
      project_id: pid,
      name: 'Renamed elsewhere',
      created_at: '2026-01-01T00:00:00.000Z',
      recordings: [{ recording_id: 'r', name: 'r', created_at: 'x', steps: [] }],
    });
    return state;
  }

  it("a review of a project's own unit for a project held here shows its name and that the recordings are not changed", () => {
    const pid = '018f0000-0000-7000-8000-000000000977';
    const held = [{ project_id: pid, name: 'p', created_at: 'x', recordings: [] }];
    const state = projectReviewState(pid);
    advanceBaseline(state, pid, held[0]);
    const { html } = renderWorkflow(state, pid, null, held);

    assert.ok(html.includes('Renamed elsewhere'));
    assert.ok(
      html.includes(
        "Accepting changes the project's name and metadata. Your recordings are not changed; each keeps its own badge.",
      ),
    );
    assert.ok(!/\d+ recordings?</.test(html), 'no recording count');
  });

  it("a review of a project's own unit for a project no longer held here shows its name and recording count", () => {
    const pid = '018f0000-0000-7000-8000-000000000977';
    const { html } = renderWorkflow(projectReviewState(pid), pid, null, []);

    assert.ok(html.includes('Renamed elsewhere'));
    assert.ok(html.includes('1 recording<'), 'the recording count');
    assert.ok(!html.includes('name and metadata'), 'no scope sentence');
  });
});

// ─── Conflict renders the local-vs-incoming chooser ───────────────────

describe('Conflict workflow rendering', () => {
  it('renders both versions with keep-local and keep-incoming controls', () => {
    const state = seedState();
    const result = renderWorkflow(state, CONFLICT_REF);

    assert.equal(result.kind, 'conflict');
    assert.equal(result.redirected, false);
    // Both choice controls are present and carry the stable action hooks.
    assert.ok(result.html.includes(`data-action="${UI_ACTIONS.RESOLVE_KEEP_LOCAL}"`));
    assert.ok(result.html.includes(`data-action="${UI_ACTIONS.RESOLVE_KEEP_INCOMING}"`));
    // Both sides are presented side by side for the choice.
    assert.ok(result.html.includes('Search Flow (local)'));
    assert.ok(result.html.includes('Search Flow (incoming)'));
    assert.ok(result.html.includes('sync-workflow--conflict'));
    // It does NOT present the review accept/decline controls.
    assert.ok(!result.html.includes(`data-action="${UI_ACTIONS.ACCEPT_REVIEW}"`));
    assert.ok(!result.html.includes(`data-action="${UI_ACTIONS.DECLINE_REVIEW}"`));
  });

  // The view says what a choice does, as the guide's Resolve a conflict does:
  // the version kept becomes the active one, and keeping a deleted side
  // removes the unit.
  it('regression_noissue_the_conflict_view_says_what_keeping_each_side_does', () => {
    const state = seedState();
    const item = state.conflicts[CONFLICT_REF];
    const desc = (conflict) =>
      /<p class="sync-workflow-desc">(.*?)<\/p>/.exec(renderConflictWorkflow(conflict))[1];
    const asked = 'Both your copy and the incoming copy changed. Choose which version to keep.';
    assert.equal(desc(item), asked);
    for (const conflict of [
      { ...item, local: null },
      { ...item, incoming: null },
    ]) {
      assert.equal(desc(conflict), `${asked} Keeping the deleted side removes the recording.`);
    }
    assert.equal(
      desc({ ...item, unitRef: CONFLICT_PROJECT, incoming: null }),
      `${asked} Keeping the deleted side removes the project.`,
    );
  });

  it('renderConflictWorkflow ties both choices to the item unitRef', () => {
    const state = seedState();
    const html = renderConflictWorkflow(state.conflicts[CONFLICT_REF]);

    assert.ok(html.includes(`data-action="${UI_ACTIONS.RESOLVE_KEEP_LOCAL}"`));
    assert.ok(html.includes(`data-action="${UI_ACTIONS.RESOLVE_KEEP_INCOMING}"`));
    assert.ok(html.includes(`data-unit-ref="${CONFLICT_REF}"`));
  });
});

// ─── A step record held with different content (SP-16) ──

describe('a conflict whose copies hold a step record with different content', () => {
  const U = '018f0000-0000-7000-8000-000000000001';
  const step = (uuid, narration, step_number = 1, extra = {}) => ({
    uuid,
    logical_id: `l-${uuid}`,
    step_number,
    deleted: false,
    ...(narration && { narration }),
    ...extra,
  });
  const recording = (steps, recording_id = 'r', name = 'R') => ({
    recording_id,
    name,
    created_at: 't',
    steps,
  });
  const item = {
    kind: 'conflict',
    unitRef: 'p:r',
    project_id: 'p',
    recording_id: 'r',
    local: recording([step(U, 'Open <the> form'), step('u-2', null, 2)]),
    incoming: recording([step(U, 'Something else'), step('u-2', null, 2)]),
  };

  it('the view names the step and says that keeping a side asks first', () => {
    const html = renderConflictWorkflow(item);
    assert.ok(
      html.includes('step 1 &quot;Open &lt;the&gt; form&quot;'),
      'the step, named as on this device',
    );
    assert.match(html, /can discard the other version/);
    assert.match(html, /if it does, you will be asked to confirm/);
  });

  it('the question names what each choice discards', () => {
    assert.equal(
      discardQuestionText(item, 'local'),
      'Keeping your version discards the incoming version of 1 step: step 1 "Something else". ' +
        'This cannot be undone. Keep your version?',
    );
    assert.equal(
      discardQuestionText(item, 'incoming'),
      'Keeping the incoming version discards your version of 1 step: step 1 "Open <the> form". ' +
        'This cannot be undone. Keep the incoming version?',
    );
  });

  it('a step label with line breaks stands on one line in the question', () => {
    const broken = {
      ...item,
      incoming: { ...item.incoming, steps: [{ ...item.incoming.steps[0], narration: 'A\n\nB' }] },
    };
    assert.match(discardQuestionText(broken, 'local'), /step 1 "A B"\. This cannot be undone/);
  });

  it('the names identify each step: an earlier version, a deleted step, and the steps past five counted', () => {
    const later = (uuid, logical) => ({ ...step(uuid, 'Now'), logical_id: logical });
    const mine = [
      step('a-1', 'First'),
      later('a-9', 'l-a-1'),
      step('b-1', 'Gone', 2),
      step('b-9', 'Gone', 2, { logical_id: 'l-b-1', deleted: true }),
      ...['c', 'd', 'e', 'f', 'g', 'h'].map((x, i) => step(`${x}-1`, `S${x}`, i + 3)),
    ];
    const theirs = mine.map((s) =>
      ['a-1', 'b-1', 'c-1', 'd-1', 'e-1', 'f-1', 'g-1', 'h-1'].includes(s.uuid)
        ? { ...s, narration: `${s.narration} elsewhere` }
        : s,
    );
    const differ = { ...item, local: recording(mine), incoming: recording(theirs) };
    assert.equal(
      discardQuestionText(differ, 'local'),
      'Keeping your version discards the incoming version of 8 steps: ' +
        'step 1 "Now" (an earlier version), ' +
        'a deleted step "Gone elsewhere", ' +
        'step 2 "Sc elsewhere", step 3 "Sd elsewhere", ' +
        'step 4 "Se elsewhere", ' +
        'and 3 more. This cannot be undone. Keep your version?',
    );
  });

  it('a step with no narration or type is named by its place', () => {
    const plain = {
      ...item,
      local: recording([step(U, null)]),
      incoming: recording([step(U, null, 1, { expect: 'x' })]),
    };
    assert.match(discardQuestionText(plain, 'local'), /of 1 step: step 1\. This/);
  });

  it('a conflict whose copies hold no record differently asks nothing', () => {
    const alike = { ...item, incoming: item.local };
    assert.equal(discardQuestionText(alike, 'local'), null);
    const html = renderConflictWorkflow(alike);
    assert.doesNotMatch(html, /asked to confirm/);
    assert.equal(discardQuestionText({ ...item, incoming: null }, 'local'), null);
  });

  it('a project conflict asks nothing, since keeping a project leaves its recordings as held here', () => {
    const project = (rec) => ({ project_id: 'p', name: 'P', created_at: 't', recordings: [rec] });
    const projectItem = {
      kind: 'conflict',
      unitRef: 'p',
      project_id: 'p',
      recording_id: null,
      local: project(item.local),
      incoming: project(item.incoming),
    };
    assert.equal(discardQuestionText(projectItem, 'incoming'), null);
    assert.doesNotMatch(renderConflictWorkflow(projectItem), /asked to confirm/);
  });

  it('a copy holding a record twice asks only for the keep that discards one of its versions', () => {
    const twice = recording([step(U, 'x'), step(U, 'y')]);
    const once = recording([step(U, 'x')]);
    const alikeTwice = { ...item, local: twice, incoming: structuredClone(twice) };
    assert.equal(discardQuestionText(alikeTwice, 'local'), null, 'alike on both sides');
    assert.doesNotMatch(renderConflictWorkflow(alikeTwice), /asked to confirm/);
    const differ = { ...item, local: twice, incoming: once };
    assert.equal(discardQuestionText(differ, 'local'), null, 'keeping your version keeps both');
    assert.equal(
      discardQuestionText(differ, 'incoming'),
      'Keeping the incoming version discards your version of 1 step: ' +
        'step 1 "x" (an earlier version). This cannot be undone. Keep the incoming version?',
    );
  });

  // Regression: no issue. The question named a record identity by its first
  // record, so where one copy held a uuid under two steps, it named the step
  // that survives and left the step the keep discards unnamed.
  it('regression_noissue_the_question_names_the_records_a_keep_discards', () => {
    const under = (logical_id, narration, n) => ({ ...step(U, narration, n), logical_id });
    const twoSteps = recording([under('l-a', 'Open', 1), under('l-b', 'Save', 2)]);
    const oneStep = recording([under('l-a', 'Open', 1)]);
    const mineTwice = { ...item, local: twoSteps, incoming: oneStep };
    assert.equal(
      discardQuestionText(mineTwice, 'local'),
      null,
      'keeping both records discards none',
    );
    assert.equal(
      discardQuestionText(mineTwice, 'incoming'),
      'Keeping the incoming version discards your version of 1 step: step 2 "Save". ' +
        'This cannot be undone. Keep the incoming version?',
    );
    const theirsTwice = { ...item, local: oneStep, incoming: twoSteps };
    assert.equal(discardQuestionText(theirsTwice, 'incoming'), null);
    assert.equal(
      discardQuestionText(theirsTwice, 'local'),
      'Keeping your version discards the incoming version of 1 step: step 2 "Save". ' +
        'This cannot be undone. Keep your version?',
    );
  });

  it('an earlier version is told apart from a current record under the same uuid', () => {
    const SAVE_NOW = '018f0000-0000-7000-8000-000000000009';
    const twoSteps = recording([
      { ...step(U, 'Open', 1), logical_id: 'l-a' },
      { ...step(U, 'Save then', 2), logical_id: 'l-b' },
      { ...step(SAVE_NOW, 'Save now', 2), logical_id: 'l-b' },
    ]);
    const oneStep = recording([{ ...step(U, 'Open', 1), logical_id: 'l-a' }]);
    assert.equal(
      discardQuestionText({ ...item, local: twoSteps, incoming: oneStep }, 'incoming'),
      'Keeping the incoming version discards your version of 1 step: ' +
        'step 2 "Save now" (an earlier version). This cannot be undone. Keep the incoming version?',
    );
  });

  describe('the decision both panels take before a keep', () => {
    it('asks nothing when the keep discards nothing', async () => {
      const alike = { ...item, incoming: item.local };
      const asked = [];
      const decision = await askToKeepSide(alike, 'incoming', (q) => asked.push(q));
      assert.deepEqual(asked, []);
      assert.deepEqual(decision, {
        keep: 'incoming',
        discardOtherVersions: [],
        shown: shownItemDigest(alike),
      });
    });

    it('asks the question and carries the records the person confirmed discarding', async () => {
      const asked = [];
      const decision = await askToKeepSide(item, 'local', async (q) => {
        asked.push(q);
        return true;
      });
      assert.deepEqual(asked, [discardQuestionText(item, 'local')]);
      assert.deepEqual(decision, {
        keep: 'local',
        discardOtherVersions: [U],
        shown: shownItemDigest(item),
      });
    });

    it('carries every record the question named, across steps', async () => {
      const two = {
        ...item,
        local: recording([step(U, 'One'), step('u-2', 'Two', 2)]),
        incoming: recording([step(U, 'One elsewhere'), step('u-2', 'Two elsewhere', 2)]),
      };
      const decision = await askToKeepSide(two, 'incoming', () => true);
      assert.deepEqual(decision.discardOtherVersions, [U, 'u-2']);
      assert.equal(decision.shown, shownItemDigest(two));
    });

    it('a question answered no, or closed, takes no decision', async () => {
      for (const answer of [false, undefined, null]) {
        assert.equal(await askToKeepSide(item, 'incoming', () => answer), null);
      }
    });

    it('a decision not applied says why: the item changed, or its version has nowhere to go', () => {
      for (const reason of ['stale', 'needs-confirmation', 'wrong-interface']) {
        assert.match(decisionNotice(reason), /changed while you were deciding/);
      }
      assert.match(decisionNotice('apply-failed'), /nothing was changed/);
      assert.equal(decisionNotice('not-found'), null);
    });
  });
});

// ─── Wrong-interface guard redirects to the correct view ──────────────

describe('Wrong-interface guard', () => {
  it('redirects a Review opened with the Conflict interface to the review view', () => {
    const state = seedState();
    const result = renderWorkflow(state, REVIEW_REF, 'conflict');

    // Lands on the review interface despite requesting the conflict one.
    assert.equal(result.kind, 'review');
    assert.equal(result.redirected, true);
    assert.ok(result.html.includes(`data-action="${UI_ACTIONS.ACCEPT_REVIEW}"`));
    assert.ok(result.html.includes(`data-action="${UI_ACTIONS.DECLINE_REVIEW}"`));
    // Never renders the conflict chooser controls.
    assert.ok(!result.html.includes(`data-action="${UI_ACTIONS.RESOLVE_KEEP_LOCAL}"`));
    assert.ok(!result.html.includes(`data-action="${UI_ACTIONS.RESOLVE_KEEP_INCOMING}"`));
    // Surfaces a redirect notice to the user.
    assert.ok(result.html.includes('sync-workflow-redirect'));
  });

  it('redirects a Conflict opened with the Review interface to the conflict view', () => {
    const state = seedState();
    const result = renderWorkflow(state, CONFLICT_REF, 'review');

    // Lands on the conflict interface despite requesting the review one.
    assert.equal(result.kind, 'conflict');
    assert.equal(result.redirected, true);
    assert.ok(result.html.includes(`data-action="${UI_ACTIONS.RESOLVE_KEEP_LOCAL}"`));
    assert.ok(result.html.includes(`data-action="${UI_ACTIONS.RESOLVE_KEEP_INCOMING}"`));
    // Never renders the review accept/decline controls.
    assert.ok(!result.html.includes(`data-action="${UI_ACTIONS.ACCEPT_REVIEW}"`));
    assert.ok(!result.html.includes(`data-action="${UI_ACTIONS.DECLINE_REVIEW}"`));
    assert.ok(result.html.includes('sync-workflow-redirect'));
  });

  it('routeWorkflow reports the actual kind, never the wrongly-requested one', () => {
    const state = seedState();

    const reviewRoute = routeWorkflow(state, REVIEW_REF, 'conflict');
    assert.equal(reviewRoute.kind, 'review');
    assert.equal(reviewRoute.redirected, true);

    const conflictRoute = routeWorkflow(state, CONFLICT_REF, 'review');
    assert.equal(conflictRoute.kind, 'conflict');
    assert.equal(conflictRoute.redirected, true);

    // Opening with the matching interface is not a redirect.
    assert.equal(routeWorkflow(state, REVIEW_REF, 'review').redirected, false);
    assert.equal(routeWorkflow(state, CONFLICT_REF, 'conflict').redirected, false);
  });
});

// ─── Activating an indicator opens the right workflow ─────────

describe('Activating an indicator opens the workflow', () => {
  it('a badge, and the view it opens, show what the item is now, also when a change or deletion here made a review a conflict', () => {
    const agreed = {
      project_id: 'p',
      name: 'P',
      created_at: 'x',
      recordings: [{ recording_id: 'r', name: 'R', created_at: 'x', steps: [] }],
    };
    const [recording] = agreed.recordings;
    const named = (name) => ({ ...agreed, name, recordings: [{ ...recording, name }] });
    // The project's own kind, then the recording's.
    for (const [change, projects, own, child] of [
      ['unchanged', [agreed], 'review', 'review'],
      ['changed here', [named('Mine')], 'conflict', 'conflict'],
      ['changed here to the incoming version', [named('Theirs')], 'review', 'review'],
      ['the recording deleted here', [{ ...agreed, recordings: [] }], 'review', 'conflict'],
      // SP-10: the review of a project deleted here still offers it whole.
      ['the project deleted here', [], 'review', 'conflict'],
      ['projects not read', null, 'review', 'review'],
    ]) {
      const state = createEmptySyncState();
      advanceBaseline(state, 'p', agreed);
      upsertReview(state, 'p', { ...agreed, name: 'Theirs' });
      upsertReview(state, 'p:r', { ...recording, name: 'Theirs' });

      const indicators = deriveIndicators(state, projects);

      assert.equal(getProjectIndicator(indicators, 'p').kind, own, `${change}: project`);
      assert.equal(getRecordingIndicator(indicators, 'p', 'r').kind, child, `${change}: recording`);
      const rolledUp = getProjectRowIndicators(indicators, 'p').at(-1);
      assert.deepEqual([rolledUp.scope, rolledUp.kind], ['recording-rollup', child], change);
      assert.equal(renderWorkflow(state, 'p', null, projects).kind, own, change);
      assert.equal(renderWorkflow(state, 'p:r', null, projects).kind, child, change);
    }
  });

  it('derives one indicator per seeded item, labelled review vs conflict', () => {
    const state = seedState();
    const indicators = deriveIndicators(state);

    assert.equal(indicators.length, 2);

    const reviewIndicator = getRecordingIndicator(indicators, REVIEW_PROJECT, REVIEW_RECORDING);
    const conflictIndicator = getRecordingIndicator(
      indicators,
      CONFLICT_PROJECT,
      CONFLICT_RECORDING,
    );

    assert.ok(reviewIndicator);
    assert.equal(reviewIndicator.kind, 'review');
    assert.equal(reviewIndicator.level, 'recording');

    assert.ok(conflictIndicator);
    assert.equal(conflictIndicator.kind, 'conflict');
    assert.equal(conflictIndicator.level, 'recording');

    // Neither item is project-level, so no project row shows a badge.
    assert.equal(getProjectIndicator(indicators, REVIEW_PROJECT), null);
    assert.equal(getProjectIndicator(indicators, CONFLICT_PROJECT), null);
  });

  it('renders an activatable badge carrying the open-workflow hook and unitRef', () => {
    const state = seedState();
    const indicators = deriveIndicators(state);
    const reviewIndicator = getRecordingIndicator(indicators, REVIEW_PROJECT, REVIEW_RECORDING);

    const badge = renderIndicatorBadge(reviewIndicator);
    assert.ok(badge.includes(`data-action="${UI_ACTIONS.OPEN_WORKFLOW}"`));
    assert.ok(badge.includes(`data-unit-ref="${REVIEW_REF}"`));
    assert.ok(badge.includes('attention-badge--review'));
    assert.ok(badge.includes('Review'));
  });

  it('activating each indicator opens the workflow matching that indicator kind', () => {
    const state = seedState();
    const indicators = deriveIndicators(state);

    // Simulate the panel: for every attention indicator, activate it (use its
    // unitRef from the data-unit-ref hook) and confirm the right workflow opens.
    for (const indicator of indicators) {
      const opened = renderWorkflow(state, indicator.unitRef);
      assert.equal(
        opened.kind,
        indicator.kind,
        `indicator ${indicator.unitRef} should open its own ${indicator.kind} workflow`,
      );
      assert.equal(opened.redirected, false);

      if (indicator.kind === 'review') {
        assert.ok(opened.html.includes(`data-action="${UI_ACTIONS.ACCEPT_REVIEW}"`));
        assert.ok(opened.html.includes(`data-action="${UI_ACTIONS.DECLINE_REVIEW}"`));
      } else {
        assert.ok(opened.html.includes(`data-action="${UI_ACTIONS.RESOLVE_KEEP_LOCAL}"`));
        assert.ok(opened.html.includes(`data-action="${UI_ACTIONS.RESOLVE_KEEP_INCOMING}"`));
      }
    }
  });

  it('opening a Unit with no active deferral yields the empty state', () => {
    const state = seedState();
    const result = renderWorkflow(state, 'proj-unknown:rec-unknown');

    assert.equal(result.kind, null);
    assert.equal(result.redirected, false);
    assert.ok(result.html.includes('Nothing to resolve'));
  });
});

// ─── Project-row roll-up badges ─────────────────────────────────

describe('Project-row roll-up badges', () => {
  it('rolls up a child conflict to a single open-project badge when the project itself is clean', () => {
    // Seeded state has a recording-level Review under REVIEW_PROJECT and a
    // recording-level Conflict under CONFLICT_PROJECT; neither project Unit
    // itself has an item.
    const state = seedState();
    const indicators = deriveIndicators(state);

    // The project Unit itself is clean, so no project-own badge…
    assert.equal(getProjectIndicator(indicators, CONFLICT_PROJECT), null);
    // …but the row still shows a rolled-up conflict badge for its child.
    const rowBadges = getProjectRowIndicators(indicators, CONFLICT_PROJECT);
    assert.equal(rowBadges.length, 1);
    assert.equal(rowBadges[0].scope, 'recording-rollup');
    assert.equal(rowBadges[0].kind, 'conflict');
    assert.equal(rowBadges[0].unitRef, null);

    // The rendered roll-up badge opens the PROJECT, not a workflow.
    const html = renderProjectRowBadge(rowBadges[0]);
    assert.ok(html.includes(`data-action="${UI_ACTIONS.OPEN_PROJECT}"`));
    assert.ok(html.includes(`data-project-id="${CONFLICT_PROJECT}"`));
    assert.ok(html.includes('attention-badge--conflict'));
    assert.ok(html.includes('attention-badge--rollup'));
    assert.ok(html.includes('Conflict'));
    // A roll-up is not a single resolvable Unit, so it carries no unitRef.
    assert.ok(!html.includes('data-unit-ref'));
    assert.ok(!html.includes(`data-action="${UI_ACTIONS.OPEN_WORKFLOW}"`));
  });

  it("a project's OWN badge opens its workflow", () => {
    const state = createEmptySyncState();
    upsertReview(state, 'proj-own', makeReviewIncoming()); // project-level Review
    const indicators = deriveIndicators(state);

    const rowBadges = getProjectRowIndicators(indicators, 'proj-own');
    assert.equal(rowBadges.length, 1);
    assert.equal(rowBadges[0].scope, 'project-own');
    assert.equal(rowBadges[0].unitRef, 'proj-own');

    const html = renderProjectRowBadge(rowBadges[0]);
    assert.ok(html.includes(`data-action="${UI_ACTIONS.OPEN_WORKFLOW}"`));
    assert.ok(html.includes('data-unit-ref="proj-own"'));
    assert.ok(html.includes('attention-badge--review'));
    // The project-own badge is NOT a roll-up.
    assert.ok(!html.includes('attention-badge--rollup'));
    assert.ok(!html.includes(`data-action="${UI_ACTIONS.OPEN_PROJECT}"`));
  });

  it('shows up to three badges (own + conflict roll-up + review roll-up) on one project row', () => {
    const state = createEmptySyncState();
    upsertReview(state, 'p', makeReviewIncoming()); // the project Unit's own Review
    upsertConflict(state, 'p:rC', makeConflictLocal(), makeConflictIncoming()); // child Conflict
    upsertReview(state, 'p:rR', makeReviewIncoming()); // child Review
    const indicators = deriveIndicators(state);

    const rowBadges = getProjectRowIndicators(indicators, 'p');
    assert.deepEqual(
      rowBadges.map((b) => `${b.scope}:${b.kind}`),
      ['project-own:review', 'recording-rollup:conflict', 'recording-rollup:review'],
    );
  });

  it('renderProjectRowBadge returns empty string for no badge', () => {
    assert.equal(renderProjectRowBadge(null), '');
    assert.equal(renderProjectRowBadge(undefined), '');
  });
});

describe('the notices a panel shows when a sync that ends changed what it shows', () => {
  const projects = [
    { project_id: 'p1', name: 'Synced', recordings: [{ recording_id: 'r1', name: 'Flow' }] },
  ];

  it('names the project or recording the sync removed', () => {
    assert.equal(
      syncRemovedNotice('project', 'Synced'),
      'Project "Synced" was removed by the sync.',
    );
    assert.equal(
      syncRemovedNotice('recording', 'Flow'),
      'Recording "Flow" was removed by the sync.',
    );
  });

  it('names the recording or project whose open item the sync settled', () => {
    assert.equal(
      syncSettledNotice('p1:r1', projects),
      'The sync left nothing to resolve for "Flow".',
    );
    assert.equal(
      syncSettledNotice('p1', projects),
      'The sync left nothing to resolve for "Synced".',
    );
  });

  it('says "the item you had open" for a unit the projects no longer hold', () => {
    assert.equal(
      syncSettledNotice('p2:r9', projects),
      'The sync left nothing to resolve for the item you had open.',
    );
  });
});

// Both panels show a halted sync through one mapping. A reason the mapping
// does not name gets a message that names no cause, never the authentication
// one.
describe('syncHaltMessage', () => {
  it('names each halt reason a cycle gives', () => {
    assert.equal(
      syncHaltMessage('capture-active'),
      "Sync paused while you're recording. Stop capture, then sync again.",
    );
    assert.equal(
      syncHaltMessage('internal-error'),
      'Sync stopped to protect your data and made no changes. Your work and any pending items are preserved.',
    );
    assert.equal(
      syncHaltMessage('auth'),
      'Sync halted: authentication failed. Check your API key in Settings.',
    );
  });

  it('gives a reason it does not name a message naming no cause', () => {
    for (const reason of ['pending-actions-unprotected', 'something-new', undefined, null]) {
      assert.equal(syncHaltMessage(reason), 'Sync halted. Please try again.', String(reason));
    }
  });
});

// Regression: https://github.com/Arsarneq/docent/issues/1168
describe('the text of a sync that ends', () => {
  const result = (over = {}) => ({
    pushed: [],
    pulled: [],
    errors: [],
    mismatched: [],
    review: [],
    conflicts: [],
    autoAppliedUpdates: [],
    autoAppliedDeletions: [],
    leftOut: [],
    halted: false,
    haltReason: null,
    ...over,
  });
  const flow = (over = {}) => ({
    project_id: 'p1',
    recording_id: 'r1',
    projectName: 'Synced',
    recordingName: 'Flow',
    reason: 'open',
    wholeProject: false,
    ...over,
  });
  const OPEN_LINE = '• "Flow" in "Synced" was open: leave it in every window that shows it.';
  const PENDING_LINE =
    '• "Flow" in "Synced" had captured actions that were in no step: open it, commit or clear them, and leave it.';

  it('regression_1168_names_an_open_recording_the_sync_left_out', () => {
    assert.equal(
      syncSummaryText(result({ pulled: ['p1'], leftOut: [flow()] })),
      `Pulled 1 project. Left out 1 recording.\n\nLeft out of sync. The next sync takes each of these once you have done this:\n${OPEN_LINE}`,
    );
  });

  it('regression_1168_a_sync_that_only_left_something_out_is_not_up_to_date', () => {
    const text = syncSummaryText(result({ leftOut: [flow({ reason: 'pending-actions' })] }));
    assert.equal(
      text,
      `Left out 1 recording.\n\nLeft out of sync. The next sync takes each of these once you have done this:\n${PENDING_LINE}`,
    );
  });

  it('says of a project deleted on the server that it waits for the recording', () => {
    assert.equal(
      leftOutText([flow({ wholeProject: true })]),
      'Left out of sync. The next sync takes each of these once you have done this:\n' +
        '• "Flow" in "Synced", a project deleted on the server, was open: leave it in every window that shows it.',
    );
  });

  it('keeps each recording on one line, whatever its name holds', () => {
    const text = leftOutText([flow({ recordingName: 'Fl\n\now', projectName: 'Syn\r\n ced' })]);
    assert.equal(text.split('\n').length, 2);
    assert.match(text, /"Fl ow" in "Syn ced"/);
  });

  it('names every recording left out, and is empty when there is none', () => {
    const text = leftOutText([flow(), flow({ recording_id: 'r2', recordingName: 'Second' })]);
    assert.match(text, /"Flow"/);
    assert.match(text, /"Second"/);
    assert.equal(leftOutText([]), '');
    assert.equal(leftOutText(undefined), '');
  });

  it('says everything is up to date only when nothing happened', () => {
    assert.equal(syncSummaryText(result()), 'Everything up to date.');
  });

  it('counts what the sync did, and points at the marked rows', () => {
    assert.equal(
      syncSummaryText(
        result({
          pushed: ['a', 'b'],
          pulled: ['a'],
          mismatched: [{ message: 'Skipped "X": too new' }],
          autoAppliedUpdates: ['a:1'],
          autoAppliedDeletions: ['a:2', 'a:3'],
          review: ['a:4'],
          conflicts: ['a:5', 'a:6'],
          errors: [{ message: 'no' }],
        }),
      ),
      'Pushed 2 projects. Pulled 1 project. Skipped 1 incompatible project. Auto-applied 1 update. ' +
        'Auto-applied 2 deletions. 1 change to review. 2 conflicts. 1 error.' +
        '\n\nProjects and recordings needing your attention are marked in the list — ' +
        'select a marker to review or resolve them.' +
        '\n\nSkipped (incompatible format):\n• Skipped "X": too new',
    );
  });

  it('gives the halt message for a sync that halted', () => {
    assert.equal(
      syncSummaryText(result({ halted: true, haltReason: 'auth' })),
      syncHaltMessage('auth'),
    );
  });
});

describe('a name with line breaks in a message', () => {
  const name = 'A\n\nB';

  it('stand on one line in the removed and settled notices', () => {
    assert.equal(syncRemovedNotice('project', name), 'Project "A B" was removed by the sync.');
    assert.equal(
      syncSettledNotice('p', [{ project_id: 'p', name }]),
      'The sync left nothing to resolve for "A B".',
    );
  });

  it('stand on one line in the list of skipped projects', () => {
    const text = syncSummaryText({
      halted: false,
      pushed: [],
      pulled: [],
      mismatched: [{ message: `Skipped "${name}": older format` }],
      autoAppliedUpdates: [],
      autoAppliedDeletions: [],
      review: [],
      conflicts: [],
      errors: [],
      leftOut: [],
    });
    assert.ok(text.endsWith('\n• Skipped "A B": older format'), text);
  });
});
