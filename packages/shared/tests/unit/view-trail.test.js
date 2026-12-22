/**
 * view-trail.test.js — The way back through the panel's views.
 *
 * The trail in `packages/shared/views/view-trail.js` answers, for each view
 * the panel shows, whether the person went on or came back, and from which
 * control the view was left. What the panels do with the answer, in a page with
 * real focus, is tested in both `panel-focus.spec.js` files (docent#1171).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createViewTrail } from '../../views/view-trail.js';

const button = (id) => ({ id });

function trailAt(...steps) {
  const trail = createViewTrail();
  for (const [view, item = null, left = null] of steps) trail.show(view, item, left);
  return trail;
}

describe('the trail of views', () => {
  it('goes on to a view the person did not come through', () => {
    const trail = trailAt(['projects']);
    assert.deepEqual(trail.show('newProject', null, button('new')), { kind: 'forward' });
  });

  it('answers a redraw of the view shown as no switch', () => {
    const trail = trailAt(['projects'], ['project', 'p1']);
    assert.deepEqual(trail.show('project', 'p1', button('any')), { kind: 'same' });
  });

  it('comes back to the control the view was left from', () => {
    const trail = trailAt(['projects'], ['settings', null, button('gear')]);
    assert.deepEqual(trail.show('projects', null, button('back')), {
      kind: 'back',
      left: button('gear'),
      item: null,
    });
  });

  it('names the project that was opened from the list, past the views without one', () => {
    const trail = trailAt(
      ['projects'],
      ['newProject', null, button('new')],
      ['project', 'p1', button('create')],
      ['newRecording', null, button('new-recording')],
      ['recording', 'r1', button('create-recording')],
    );
    assert.deepEqual(trail.show('projects', null, button('crumb')), {
      kind: 'back',
      left: button('new'),
      item: 'p1',
    });
  });

  it('forgets the views come back from', () => {
    const trail = trailAt(
      ['projects'],
      ['project', 'p1', button('open-1')],
      ['projects', null, button('crumb')],
    );
    assert.deepEqual(trail.show('project', 'p1', button('open-1')), { kind: 'forward' });
    assert.equal(trail.show('projects', null, button('crumb')).item, 'p1');
  });

  it('takes the same view of another project as going on, and the way back stays', () => {
    const trail = trailAt(
      ['projects'],
      ['project', 'p1', button('open-1')],
      ['recording', 'r1', button('open-r1')],
    );
    assert.deepEqual(trail.show('project', 'p2', null), { kind: 'forward' });
    assert.deepEqual(trail.show('projects', null, button('crumb')), {
      kind: 'back',
      left: button('open-1'),
      item: 'p2',
    });
  });
});
