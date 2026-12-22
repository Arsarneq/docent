/**
 * check-architecture-figures.test.js — Unit tests for the architecture-figure
 * lint (scripts/check-architecture-figures.js). The check holds three things
 * that must agree: the model the figures are views of, the built pictures
 * beside it, and the documents that show them. Every reading is pinned here on
 * synthetic text: which views a model declares, comments aside; the digest of
 * the model sources, which a changed line moves and a changed line ending does
 * not; which pictures a document shows and whether a target is one of them; the
 * digest of a picture; and the verdict over the three, one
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
  pictureDigest,
  resolveFigure,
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

  it('reads views that share a line with other text', () => {
    assert.deepEqual(viewIds('views { view a { include * } view b of x { include * } }'), [
      'a',
      'b',
    ]);
  });

  it('is not misled by comment marks or the word view inside a string', () => {
    const text =
      'views {\n view a {\n title \'packages/** and /* more\'\n }\n view b {\n title "a view c { of it */"\n }\n}';
    assert.deepEqual(viewIds(text), ['a', 'b']);
  });

  it('reads past a triple-quoted string with a quote mark inside it', () => {
    assert.deepEqual(
      viewIds("views { view one { title '''it's a view x''' } view two { include * } }"),
      ['one', 'two'],
    );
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
  it('reads each PNG image target, once, sorted', () => {
    const md =
      '![Parts](figures/extension.png)\n\ntext ![x](figures/desktop.png) and ![again](figures/extension.png)';
    assert.deepEqual(figureRefs(md), ['figures/desktop.png', 'figures/extension.png']);
  });

  it('reads an image with a title, with brackets in its alt text, and an img tag', () => {
    const md = '![a [b] c](figures/a.png "A title")\n\n<img alt="x" src="figures/b.png">\n';
    assert.deepEqual(figureRefs(md), ['figures/a.png', 'figures/b.png']);
  });

  it('reads none after an HTML comment that never closes, nor from one pieced together around another', () => {
    assert.deepEqual(figureRefs('![a](figures/a.png)\n<!-- open\n![b](figures/b.png)\n'), [
      'figures/a.png',
    ]);
    assert.deepEqual(figureRefs('<!<!-- x -->-- ![c](figures/c.png) -->\n'), []);
  });

  it('reads no picture out of a link that follows bracketed text', () => {
    assert.deepEqual(figureRefs('see ![x] and [y](figures/desktopSave.png)'), []);
  });

  it('reads none out of a code fence, inline code or an HTML comment', () => {
    const md =
      '```md\n![b](figures/fenced.png)\n```\n\n````md\n```\n![c](figures/deep.png)\n```\n````\n\n' +
      'like `![d](figures/inline.png)` and <!-- ![e](figures/hidden.png) -->\n';
    assert.deepEqual(figureRefs(md), []);
  });
});

describe('resolveFigure — whether a target is one of the pictures', () => {
  it('names a picture reached from a document beside the figures folder', () => {
    assert.equal(
      resolveFigure('docs/architecture/system/overview.md', 'figures/extension.png'),
      'extension.png',
    );
  });

  it('names a picture reached from another folder', () => {
    assert.equal(
      resolveFigure('docs/api/sync-protocol.md', '../architecture/system/figures/syncCycle.png'),
      'syncCycle.png',
    );
  });

  it('names nothing for another figures folder, a subfolder, or a web address', () => {
    assert.equal(resolveFigure('docs/api/x.md', 'figures/extension.png'), null);
    assert.equal(
      resolveFigure('docs/architecture/system/overview.md', 'figures/sub/extension.png'),
      null,
    );
    assert.equal(
      resolveFigure('docs/architecture/system/overview.md', 'https://example.org/figures/a.png'),
      null,
    );
  });
});

describe('pictureDigest — what a picture is', () => {
  it('is the same for the same bytes and moves with one byte', () => {
    assert.equal(pictureDigest(Buffer.from([1, 2, 3])), pictureDigest(Buffer.from([1, 2, 3])));
    assert.notEqual(pictureDigest(Buffer.from([1, 2, 3])), pictureDigest(Buffer.from([1, 2, 4])));
  });
});

describe('parseManifest — the record the build leaves beside the pictures', () => {
  const record = { tool: TOOL, sources: 'abc', pictures: { 'a.png': 'd' } };

  it('reads tool, source digest and the digest of each picture', () => {
    assert.deepEqual(parseManifest(JSON.stringify(record)), record);
  });

  it('refuses text that is not JSON, and a record with a field missing or of another shape', () => {
    assert.throws(() => parseManifest('{'), InputError);
    assert.throws(() => parseManifest(JSON.stringify({ tool: TOOL, sources: 'abc' })), InputError);
    assert.throws(() => parseManifest(JSON.stringify({ ...record, sources: 1 })), InputError);
    assert.throws(
      () => parseManifest(JSON.stringify({ ...record, pictures: { 'a.png': 1 } })),
      InputError,
    );
    assert.throws(
      () => parseManifest(JSON.stringify({ ...record, pictures: ['a.png'] })),
      InputError,
    );
  });
});

describe('findProblems — model, pictures and documents agree', () => {
  const good = {
    views: ['extension', 'desktop'],
    digest: 'd1',
    manifest: {
      tool: TOOL,
      sources: 'd1',
      pictures: { 'desktop.png': 'pd', 'extension.png': 'pe' },
    },
    pictures: { 'desktop.png': 'pd', 'extension.png': 'pe' },
    refs: ['desktop.png', 'extension.png'],
  };
  const without = (obj, key) => Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));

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

  it('names a picture that is not the one the build drew: another file under its name, or an old one', () => {
    const ps = findProblems({ ...good, pictures: { ...good.pictures, 'desktop.png': 'pe' } });
    assert.equal(ps.length, 1);
    assert.match(ps[0], /desktop\.png is not the picture the build drew/);
  });

  it('names a view with no picture', () => {
    const ps = findProblems({ ...good, pictures: without(good.pictures, 'extension.png') });
    assert.ok(ps.some((p) => /view "extension" has no picture/.test(p)));
  });

  it('names a picture no view draws', () => {
    const ps = findProblems({ ...good, pictures: { ...good.pictures, 'old.png': 'x' } });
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

  it('names a manifest that records other pictures than the model has views', () => {
    const ps = findProblems({
      ...good,
      manifest: { ...good.manifest, pictures: without(good.pictures, 'extension.png') },
    });
    assert.ok(ps.some((p) => /manifest records other pictures than the model has views/.test(p)));
  });
});
