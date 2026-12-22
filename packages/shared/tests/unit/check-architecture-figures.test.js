/**
 * check-architecture-figures.test.js — Unit tests for the architecture-figure
 * lint (scripts/check-architecture-figures.js). The check holds three things
 * that must agree: the model the figures are views of, the built pictures
 * beside it, and the documents that show them. Every reading is pinned here on
 * synthetic text: which views a model declares, comments aside; the digest of
 * the model sources, which a changed line moves and a changed line ending does
 * not; which pictures a document shows; and the verdict over the three, one
 * message per way they can disagree. The shipped tree's own verdict comes from
 * running the check for real, which `npm run lint` does.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  InputError,
  TOOL,
  figureRefs,
  findProblems,
  parseManifest,
  sourceDigest,
  viewIds,
} from '../../../../scripts/check-architecture-figures.js';

const MODEL = `
model {
  ext = application 'Chrome extension'
}
views {
  view extension of ext {
    include ext.*
  }
  // view commentedOut { }
  /* view blockedOut {
     } */
  dynamic view flowExtension {
    title 'a view named in a title is not a view'
  }
}
`;

describe('viewIds — the views a model declares', () => {
  it('reads plain and dynamic views, in order', () => {
    assert.deepEqual(viewIds(MODEL), ['extension', 'flowExtension']);
  });

  it('reads no view out of a line or block comment', () => {
    assert.ok(!viewIds(MODEL).includes('commentedOut'));
    assert.ok(!viewIds(MODEL).includes('blockedOut'));
  });

  it('refuses a model that declares the same view twice', () => {
    assert.throws(() => viewIds('views {\n view a {}\n view a {}\n}'), InputError);
  });

  it('refuses a view with no name, which the tool names by position', () => {
    assert.throws(() => viewIds('views {\n view {\n }\n}'), InputError);
  });
});

describe('sourceDigest — what the pictures were built from', () => {
  const one = [{ path: 'model/a.c4', text: 'model {}\n' }];

  it('is the same for the same sources in any order', () => {
    const a = { path: 'model/a.c4', text: 'x\n' };
    const b = { path: 'model/b.c4', text: 'y\n' };
    assert.equal(sourceDigest([a, b]), sourceDigest([b, a]));
  });

  it('moves when a line of the model changes', () => {
    assert.notEqual(sourceDigest(one), sourceDigest([{ path: 'model/a.c4', text: 'model { }\n' }]));
  });

  it('moves when a source is renamed, since a view can name its file', () => {
    assert.notEqual(sourceDigest(one), sourceDigest([{ path: 'model/b.c4', text: 'model {}\n' }]));
  });

  it('does not move with the line ending a checkout wrote', () => {
    assert.equal(sourceDigest(one), sourceDigest([{ path: 'model/a.c4', text: 'model {}\r\n' }]));
  });

  it('refuses an empty source list, which is a read that found nothing', () => {
    assert.throws(() => sourceDigest([]), InputError);
  });
});

describe('figureRefs — the pictures a document shows', () => {
  it('reads each picture under the figures folder, once', () => {
    const md =
      '![Parts](figures/extension.png)\n\ntext ![x](figures/desktop.png) and ![again](figures/extension.png)';
    assert.deepEqual(figureRefs(md), ['desktop.png', 'extension.png']);
  });

  it('reads no picture from elsewhere, and none out of a code fence', () => {
    const md = '![a](other/x.png)\n\n```md\n![b](figures/fenced.png)\n```\n';
    assert.deepEqual(figureRefs(md), []);
  });
});

describe('parseManifest — the record the build leaves beside the pictures', () => {
  it('reads tool, digest and views', () => {
    const m = parseManifest(JSON.stringify({ tool: TOOL, sources: 'abc', views: ['a'] }));
    assert.deepEqual(m, { tool: TOOL, sources: 'abc', views: ['a'] });
  });

  it('refuses text that is not JSON, and a record with a field missing', () => {
    assert.throws(() => parseManifest('{'), InputError);
    assert.throws(() => parseManifest(JSON.stringify({ tool: TOOL, sources: 'abc' })), InputError);
    assert.throws(
      () => parseManifest(JSON.stringify({ tool: TOOL, sources: 1, views: [] })),
      InputError,
    );
  });
});

describe('findProblems — model, pictures and documents agree', () => {
  const good = {
    views: ['extension', 'desktop'],
    digest: 'd1',
    manifest: { tool: TOOL, sources: 'd1', views: ['desktop', 'extension'] },
    pictures: ['desktop.png', 'extension.png'],
    refs: ['desktop.png', 'extension.png'],
  };

  it('finds nothing when all three agree', () => {
    assert.deepEqual(findProblems(good), []);
  });

  it('names a model changed since the pictures were built, and the fix', () => {
    const [p, ...rest] = findProblems({ ...good, digest: 'd2' });
    assert.deepEqual(rest, []);
    assert.match(p, /model has changed since the pictures were built/);
    assert.match(p, /npm run build:architecture-figures/);
  });

  it('names pictures built by another version of the tool', () => {
    const [p] = findProblems({ ...good, manifest: { ...good.manifest, tool: 'likec4@0.0.1' } });
    assert.match(p, /likec4@0\.0\.1/);
    assert.ok(p.includes(TOOL));
  });

  it('names a view with no picture', () => {
    const ps = findProblems({ ...good, pictures: ['desktop.png'] });
    assert.ok(ps.some((p) => /view "extension" has no picture/.test(p)));
  });

  it('names a picture no view draws', () => {
    const ps = findProblems({ ...good, pictures: [...good.pictures, 'old.png'] });
    assert.ok(ps.some((p) => /old\.png is drawn by no view/.test(p)));
  });

  it('names a document that shows a picture that is not there', () => {
    const ps = findProblems({ ...good, refs: [...good.refs, 'gone.png'] });
    assert.ok(
      ps.some((p) => /gone\.png is shown by a document and is not among the pictures/.test(p)),
    );
  });

  it('names a picture no document shows', () => {
    const ps = findProblems({ ...good, refs: ['desktop.png'] });
    assert.ok(ps.some((p) => /extension\.png is shown by no document/.test(p)));
  });

  it('names a manifest whose view list is not the model’s', () => {
    const ps = findProblems({ ...good, manifest: { ...good.manifest, views: ['desktop'] } });
    assert.ok(ps.some((p) => /manifest lists other views than the model declares/.test(p)));
  });
});
