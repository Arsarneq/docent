/**
 * check-guide-controls.test.js — Unit tests for the guide control-name lint
 * (scripts/check-guide-controls.js): every name a user guide puts in bold, and
 * every text it puts in straight or curly double quotes, is one the panel's own
 * sources contain. The suite drives the command line's verdicts through `main`
 * over injected reads — a bold name in the shared views, a shell or a panel
 * script passes, one found nowhere reds naming file:line, a name found only in
 * a file that carries messages (not controls) reds as a control, a quoted
 * message passes when whole literals and template pieces cover it, and a span
 * in a code fence or in inline code is not read. The fragment readers are held
 * on their own: HTML text and attributes with entities decoded and comments
 * dropped, JavaScript string and template literals with their escapes and with
 * comments dropped, Rust string literals. The admitted-spans list is held both
 * ways, an entry that names a span the guides no longer carry or one the panel
 * now has reds as stale, and a real-tree case holds the committed guides to
 * passing.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ADMITTED,
  fragmentsOf,
  guideSpans,
  main,
  trackedSources,
} from '../../../../scripts/check-guide-controls.js';

const ROOT = resolve(import.meta.dirname, '..', '..', '..', '..');
const GUIDE = 'docs/user/extension.md';
const VIEWS = 'packages/shared/views/views.html';
const PANEL = 'packages/extension/sidepanel/panel.js';
const MESSAGES = 'packages/shared/lib/validate-import.js';
const SEE = 'See scripts/check-guide-controls.js and docs/guides/ci.md.';

/**
 * The command line's verdict over one in-memory tree.
 * @param {object} tree
 * @param {Record<string, string | Error>} tree.files path → text, or the read's error
 * @param {string[]} tree.surfaces the control-bearing source files
 * @param {string[]} tree.messages the message-bearing source files
 * @param {Array<{ file: string, text: string, why: string }>} [tree.admitted]
 * @returns {{ code: number, out: string[], err: string[] }}
 */
function run({ files, surfaces = [VIEWS, PANEL], messages = [MESSAGES], admitted = [] }) {
  const out = [];
  const err = [];
  const code = main({
    listGuides: () => Object.keys(files).filter((f) => f.startsWith('docs/user/')),
    listSurfaces: () => surfaces,
    listMessages: () => messages,
    readFile: (path) => {
      if (files[path] instanceof Error) throw files[path];
      return files[path];
    },
    admitted,
    log: (line) => out.push(line),
    error: (line) => err.push(line),
  });
  return { code, out, err };
}

const PANEL_HTML = `<!-- <button>Hidden in a comment</button> -->
<h2>Projects</h2>
<button id="a" title="Clear recorded actions">Done this step</button>
<button id="b">Create &amp; start recording</button>
<label class="settings-label">API key (optional)</label>
<button aria-label="Close panel"></button>`;

describe('main — bold names are controls the panel has', () => {
  it('a bold name that is a button label in the shared views passes, stating the counts', () => {
    const { code, out, err } = run({
      files: {
        [VIEWS]: PANEL_HTML,
        [PANEL]: '',
        [MESSAGES]: '',
        [GUIDE]: 'Click **Done this step**.\n',
      },
    });
    assert.equal(code, 0);
    assert.deepEqual(err, []);
    assert.deepEqual(out, [
      "✓ 1 user guide(s): 1 bold name(s) and 0 quoted text(s) found in the panel's sources, 0 admitted.",
    ]);
  });

  it('a bold name found nowhere reds naming file:line, with the closing advice', () => {
    const { code, err } = run({
      files: {
        [VIEWS]: PANEL_HTML,
        [PANEL]: '',
        [MESSAGES]: '',
        [GUIDE]: 'Intro.\n\nClick **Frobnicate**.\n',
      },
    });
    assert.equal(code, 1);
    assert.equal(
      err[0],
      `✗ ${GUIDE}:3 — the bold name "Frobnicate" is on no control or label the panel's sources carry`,
    );
    assert.equal(
      err[1],
      `\n1 problem. Rename the span to the control's exact label, or, where it is no control, admit it in scripts/check-guide-controls.js with its reason. ${SEE}`,
    );
  });

  it('a name in a title or aria-label attribute counts', () => {
    const { code } = run({
      files: {
        [VIEWS]: PANEL_HTML,
        [PANEL]: '',
        [MESSAGES]: '',
        [GUIDE]: '**Clear recorded actions** and **Close panel**\n',
      },
    });
    assert.equal(code, 0);
  });

  it('an entity in the markup is read as the character it stands for', () => {
    const { code } = run({
      files: {
        [VIEWS]: PANEL_HTML,
        [PANEL]: '',
        [MESSAGES]: '',
        [GUIDE]: 'Click **Create & start recording**.\n',
      },
    });
    assert.equal(code, 0);
  });

  it('a label that ends in a parenthetical is named by the words before it', () => {
    const { code } = run({
      files: {
        [VIEWS]: PANEL_HTML,
        [PANEL]: '',
        [MESSAGES]: '',
        [GUIDE]: 'Enter the **API key**.\n',
      },
    });
    assert.equal(code, 0);
  });

  it('a label in a script that builds the panel counts, whitespace and line breaks aside', () => {
    const script = "button.textContent = 'Send  all';\nconst x = `Sync\n server`;";
    const { code } = run({
      files: {
        [VIEWS]: '',
        [PANEL]: script,
        [MESSAGES]: '',
        [GUIDE]: '**Send all** then **Sync server**\n',
      },
    });
    assert.equal(code, 0);
  });

  it('a name only in a comment of the markup or of a script reds', () => {
    const { code, err } = run({
      files: {
        [VIEWS]: PANEL_HTML,
        [PANEL]: "// 'Ghost button'\n/* 'Phantom' */",
        [MESSAGES]: '',
        [GUIDE]: '**Hidden in a comment**, **Ghost button**, **Phantom**\n',
      },
    });
    assert.equal(code, 1);
    assert.equal(err.length, 4);
    assert.match(err[0], /"Hidden in a comment"/);
    assert.match(err[1], /"Ghost button"/);
    assert.match(err[2], /"Phantom"/);
  });

  it('a bold name found only in a message file is no control', () => {
    const { code, err } = run({
      files: {
        [VIEWS]: '',
        [PANEL]: '',
        [MESSAGES]: "throw new Error('Save');",
        [GUIDE]: 'Click **Save**.\n',
      },
    });
    assert.equal(code, 1);
    assert.match(err[0], /^✗ docs\/user\/extension\.md:1 — the bold name "Save"/);
  });

  it('a bold name is read whole: a label that merely contains it does not satisfy it', () => {
    const { code } = run({
      files: {
        [VIEWS]: '<button>Create project</button>',
        [PANEL]: '',
        [MESSAGES]: '',
        [GUIDE]: '**Create**\n',
      },
    });
    assert.equal(code, 1);
  });

  it('a bold name differing only in letter case reds', () => {
    const { code } = run({
      files: {
        [VIEWS]: '<button>Done this step</button>',
        [PANEL]: '',
        [MESSAGES]: '',
        [GUIDE]: '**Done This Step**\n',
      },
    });
    assert.equal(code, 1);
  });
});

describe('main — quoted texts are messages the panel has', () => {
  it('a quoted text that is one literal of a message file passes, straight or curly quotes', () => {
    const { code, out } = run({
      files: {
        [VIEWS]: '',
        [PANEL]: '',
        [MESSAGES]: "const m = 'Everything up to date';",
        [GUIDE]: 'It reads "Everything up to date" or “Everything up to date”.\n',
      },
    });
    assert.equal(code, 0);
    assert.match(out[0], /0 bold name\(s\) and 2 quoted text\(s\)/);
  });

  it('a quoted text built from template pieces and a constant is covered by them', () => {
    const files = {
      [VIEWS]: '',
      [PANEL]: '',
      [MESSAGES]:
        "alert(`Commit failed: ${reason}`);\nexport const WHY = 'Not the active recording';",
      [GUIDE]: 'A message such as "Commit failed: Not the active recording".\n',
    };
    assert.equal(run({ files }).code, 0);
  });

  it('a quoted text that only a long run of tiny pieces would cover reds', () => {
    const { code, err } = run({
      files: {
        [VIEWS]: '',
        [PANEL]: "const a = 'ab', b = 'cd', c = 'ef', d = 'gh';",
        [MESSAGES]: '',
        [GUIDE]: 'It says "abcdefgh".\n',
      },
    });
    assert.equal(code, 1);
    assert.equal(
      err[0],
      `✗ ${GUIDE}:1 — the quoted text "abcdefgh" is in none of the panel's sources`,
    );
  });

  it('a quoted text no source carries reds naming file:line', () => {
    const { code, err } = run({
      files: {
        [VIEWS]: '',
        [PANEL]: '',
        [MESSAGES]: '',
        [GUIDE]: 'a\nb\nIt says "Nothing like this".\n',
      },
    });
    assert.equal(code, 1);
    assert.equal(
      err[0],
      `✗ ${GUIDE}:3 — the quoted text "Nothing like this" is in none of the panel's sources`,
    );
  });

  it('a quoted text found in a control file or a message file passes alike', () => {
    const { code } = run({
      files: {
        [VIEWS]: '<p>Auto-sync active</p>',
        [PANEL]: '',
        [MESSAGES]: '',
        [GUIDE]: 'It reads "Auto-sync active".\n',
      },
    });
    assert.equal(code, 0);
  });
});

describe('guideSpans — what a guide marks as a name', () => {
  it('reads bold and quoted spans with their 1-based lines and skips code', () => {
    const text = [
      'Line one **Bold** and "Quoted".',
      '',
      '```',
      '**In a fence** "also"',
      '```',
      'Inline `**code** "x"` is skipped, **Later** counts.',
    ].join('\n');
    assert.deepEqual(guideSpans(text), [
      { kind: 'bold', text: 'Bold', line: 1 },
      { kind: 'quote', text: 'Quoted', line: 1 },
      { kind: 'bold', text: 'Later', line: 6 },
    ]);
  });

  it('reads several spans on one table row and a span with an ampersand or plus sign', () => {
    const spans = guideSpans('| **+ New** | **Pause**, then **Resume** |\n');
    assert.deepEqual(
      spans.map((s) => s.text),
      ['+ New', 'Pause', 'Resume'],
    );
  });
});

describe('fragmentsOf — the pieces a source file carries', () => {
  it('reads HTML text nodes and the title, aria-label and placeholder attributes, entities decoded, comments dropped', () => {
    const html =
      '<!-- c --><button title="T &amp; U" aria-label="A">  Hello\n  world &hellip; </button><input placeholder="P">';
    assert.deepEqual(fragmentsOf('x.html', html).sort(), ['A', 'Hello world …', 'P', 'T & U']);
  });

  it('an unclosed comment in markup hides the rest of the file, and text before it stays', () => {
    assert.deepEqual(fragmentsOf('x.html', '<b>Kept</b><!-- <b>Hidden</b>'), ['Kept']);
  });

  it('reads JavaScript literals of all three kinds, escapes decoded, comments dropped', () => {
    const js = [
      "const a = 'it\\'s';",
      'const b = "tab\\there \\u2026";',
      'const c = `top ${x} and ${`inner ${y}`} tail`;',
      "// 'line comment'",
      "/* 'block comment' */",
      "const url = 'https://example.test/x'; // 'after code'",
    ].join('\n');
    const got = fragmentsOf('x.js', js);
    for (const want of [
      "it's",
      'tab\there …',
      'top',
      'and',
      'inner',
      'tail',
      'https://example.test/x',
    ]) {
      assert.ok(got.includes(want), `missing ${JSON.stringify(want)} in ${JSON.stringify(got)}`);
    }
    for (const nope of ['line comment', 'block comment', 'after code']) {
      assert.ok(!got.includes(nope), `unexpected ${JSON.stringify(nope)}`);
    }
  });

  it('reads the text nodes of markup a script builds', () => {
    const got = fragmentsOf(
      'x.js',
      'el.innerHTML = \'<span class="b">Review</span> <b>Conflict</b>\';',
    );
    assert.ok(got.includes('Review'));
    assert.ok(got.includes('Conflict'));
  });

  it('a quote that never closes on its line ends there rather than swallowing the file', () => {
    const got = fragmentsOf('x.js', "const re = /'/;\nconst keep = 'Kept';");
    assert.ok(got.includes('Kept'));
  });

  it('reads only double-quoted literals of a Rust file, so a lifetime or char literal is no quote', () => {
    const rs = 'fn f<\'a>(x: &\'a str) { let c = \'q\'; menu("Show Docent"); } // "commented"';
    assert.deepEqual(fragmentsOf('lib.rs', rs), ['Show Docent']);
  });
});

describe('the admitted spans — held both ways', () => {
  const files = { [VIEWS]: '<button>Real</button>', [PANEL]: '', [MESSAGES]: '' };

  it('an admitted span the guides carry, found in no source, passes and is counted', () => {
    const { code, out } = run({
      files: { ...files, [GUIDE]: 'Choose **Run anyway**.\n' },
      admitted: [{ file: GUIDE, text: 'Run anyway', why: "Windows' own button" }],
    });
    assert.equal(code, 0);
    assert.match(out[0], /1 admitted\.$/);
  });

  it('an admitted span the guides no longer carry reds as stale', () => {
    const { code, err } = run({
      files: { ...files, [GUIDE]: 'Nothing marked.\n' },
      admitted: [{ file: GUIDE, text: 'Run anyway', why: 'x' }],
    });
    assert.equal(code, 1);
    assert.equal(
      err[0],
      `✗ scripts/check-guide-controls.js — the admitted span "Run anyway" of ${GUIDE} is stale: the guide no longer marks it`,
    );
  });

  it('an admitted span the panel now carries reds as needless', () => {
    const { code, err } = run({
      files: { ...files, [GUIDE]: 'Click **Real**.\n' },
      admitted: [{ file: GUIDE, text: 'Real', why: 'x' }],
    });
    assert.equal(code, 1);
    assert.equal(
      err[0],
      `✗ scripts/check-guide-controls.js — the admitted span "Real" of ${GUIDE} is needless: the panel's sources carry it`,
    );
  });

  it('an admitted span with no reason reds', () => {
    const { code, err } = run({
      files: { ...files, [GUIDE]: 'Choose **Run anyway**.\n' },
      admitted: [{ file: GUIDE, text: 'Run anyway', why: '' }],
    });
    assert.equal(code, 1);
    assert.match(
      err[0],
      /the admitted span "Run anyway" of docs\/user\/extension\.md states no reason/,
    );
  });

  it('every committed admission names its reason', () => {
    for (const entry of ADMITTED) assert.ok(entry.why.trim().length > 20, JSON.stringify(entry));
  });
});

describe('main — unreadable input', () => {
  it('a file that cannot be read is the machinery verdict, exit 2', () => {
    const { code, err } = run({
      files: { [VIEWS]: new Error('EACCES'), [PANEL]: '', [MESSAGES]: '', [GUIDE]: '**x**\n' },
    });
    assert.equal(code, 2);
    assert.match(err[0], /could not be read/);
    assert.match(err[0], /EACCES/);
  });

  it('no guide at all is the machinery verdict, not a vacuous pass', () => {
    const { code, err } = run({ files: { [VIEWS]: '', [PANEL]: '', [MESSAGES]: '' } });
    assert.equal(code, 2);
    assert.match(err[0], /no user guide/);
  });

  it('no control-bearing source at all is the machinery verdict', () => {
    const { code, err } = run({ files: { [GUIDE]: '**x**\n' }, surfaces: [] });
    assert.equal(code, 2);
    assert.match(err[0], /no control-bearing source/);
  });
});

describe('the committed tree', () => {
  it('the source lists cover the shared views, both shells, both panel scripts and the tray menu', () => {
    const { surfaces, messages } = trackedSources(ROOT);
    for (const want of [
      'packages/shared/views/views.html',
      'packages/shared/views/render.js',
      'packages/extension/sidepanel/index.shell.html',
      'packages/desktop/src/index.shell.html',
      'packages/extension/sidepanel/panel.js',
      'packages/desktop/src/panel.js',
      'packages/desktop/src-tauri/src/lib.rs',
    ]) {
      assert.ok(surfaces.includes(want), `${want} is not a control-bearing source`);
    }
    assert.ok(messages.includes('packages/shared/lib/validate-import.js'));
    assert.ok(!surfaces.some((f) => f.includes('/tests/')));
    assert.ok(!messages.some((f) => f.includes('/tests/')));
  });

  it("holds the committed user guides to the panel's sources", () => {
    const { surfaces, messages, guides } = trackedSources(ROOT);
    const out = [];
    const err = [];
    const code = main({
      listGuides: () => guides,
      listSurfaces: () => surfaces,
      listMessages: () => messages,
      readFile: (rel) => readFileSync(resolve(ROOT, rel), 'utf8'),
      admitted: ADMITTED,
      log: (l) => out.push(l),
      error: (l) => err.push(l),
    });
    assert.deepEqual(err, []);
    assert.equal(code, 0);
  });
});
