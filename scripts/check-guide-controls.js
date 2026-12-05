/**
 * check-guide-controls.js — hold the names the user guides give to what a
 * person sees in the panel to the panel's own sources.
 *
 * A user guide (`docs/user/*.md`) tells a person what to click and what the
 * panel answers. It marks a control or label in bold (`**Done this step**`) and
 * a message the panel shows in double quotes (`"Syncing…"`). When a button is
 * renamed in the panel and the guide is not, the guide sends a person looking
 * for a button that is gone, and nothing else in the tree notices. This check
 * reads both sides and reds on the difference.
 *
 *   1. BOLD NAMES. Each bold span must be, whole, a piece of text the panel's
 *      control-bearing sources carry: the text nodes and the `title`,
 *      `aria-label`, `placeholder`, `alt` and `value` attributes of the shared
 *      views (`packages/shared/views/views.html`) and of each platform shell
 *      (`index.shell.html`), the string and template literals of the scripts
 *      that build or fill the panel (the shared views' `render.js` and
 *      `adapter.js`, each platform's `panel.js`, `sync-conflict-ui.js`), and
 *      the desktop tray menu's literals in `lib.rs`. The match is exact in
 *      letters and case, blind to whitespace and line breaks, and a source
 *      label that ends in a parenthetical (`API key (optional)`) is also named
 *      by the words before it. A bold name that a message file alone carries is
 *      no control and reds.
 *   2. QUOTED TEXTS. Each text in straight or curly double quotes must be found
 *      in a control-bearing source or in any other shipped script of the
 *      packages, either as one piece of text or as up to three pieces joined,
 *      each at least four characters, which is how a message is built from a
 *      template and a constant (`Commit failed: ${reason}` beside `Not the
 *      active recording`).
 *   3. ADMITTED SPANS. A span that is no panel text on purpose (a Windows
 *      dialog's button, a GitHub label, a bold lead-in that names a kind of
 *      data) is admitted in {@link ADMITTED} with its file and reason. The
 *      list is held both ways: an entry whose span the guide no longer marks
 *      is stale, an entry whose span the panel now carries is needless, and an
 *      entry with no reason reds.
 *
 * What it does not see: a name the panel builds from pieces at run time that
 * no source spells whole (a bold span of that kind is admitted, with its
 * reason), the arrangement of controls (which button sits where), and a guide
 * that names a control correctly in the wrong place. Spans in code fences and
 * in inline code are not read. A span found by this check proves the name
 * exists somewhere in the panel's sources, not that it is on the view the
 * guide describes.
 *
 * The source files are read by what git tracks, outside every `tests/`
 * directory; the guides are the tracked `docs/user/*.md`. An input that cannot
 * be read, no guide, and no control-bearing source are the check's own exit
 * code (2), never a pass.
 *
 * Usage: node scripts/check-guide-controls.js   # or: npm run lint:guide-controls
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
// The tracked-file reader lives in check-test-inventory.js, whose own imports
// load the markdown parser it reads tables with, so this command line inherits
// that parser.
import { selfPath, trackedFilesUnder } from './check-test-inventory.js';

const SELF_PATH = selfPath(import.meta.filename);
const ROOT = resolve(import.meta.dirname, '..');

/** The control-bearing files each named platform contributes, besides the shared views' own. */
export const SURFACE_FILES = [
  'packages/extension/sidepanel/index.shell.html',
  'packages/desktop/src/index.shell.html',
  'packages/extension/sidepanel/panel.js',
  'packages/desktop/src/panel.js',
  'packages/shared/sync-conflict-ui.js',
  'packages/desktop/src-tauri/src/lib.rs',
];
/** The tracked directory whose `.html` and `.js` files are the shared views. */
export const VIEWS_DIR = 'packages/shared/views';
/** The trees whose other shipped scripts carry the panel's messages. */
export const MESSAGE_TREES = ['packages/shared', 'packages/extension', 'packages/desktop/src'];
/** The fewest characters, whitespace aside, a piece may have to be one of several covering a quoted text. */
export const MIN_PIECE = 4;
/** The most pieces that may cover a quoted text. */
export const MAX_PIECES = 3;

/**
 * Spans a guide marks that are no text of the panel, each with the reason. An
 * entry lives only while the guide marks the span and the panel does not carry it.
 * @type {Array<{ file: string, text: string, why: string }>}
 */
export const ADMITTED = [
  {
    file: 'docs/user/desktop-windows.md',
    text: 'Source code',
    why: "GitHub's own label for the archives it generates on a release page; the guide tells a person not to download them.",
  },
  {
    file: 'docs/user/desktop-windows.md',
    text: 'More info',
    why: "Windows SmartScreen's own link on the installer warning; Docent does not draw it.",
  },
  {
    file: 'docs/user/desktop-windows.md',
    text: 'Run anyway',
    why: "Windows SmartScreen's own button on the installer warning; Docent does not draw it.",
  },
  {
    file: 'docs/user/desktop-windows.md',
    text: 'Projects, recordings, and settings',
    why: 'A bold lead-in naming a kind of stored data in the persistence list, not a control.',
  },
  {
    file: 'docs/user/desktop-windows.md',
    text: 'API keys',
    why: 'A bold lead-in naming a kind of stored data in the persistence list, not a control.',
  },
  {
    file: 'docs/user/desktop-windows.md',
    text: 'Uncommitted captured actions',
    why: 'A bold lead-in naming a kind of stored data in the persistence list, not a control.',
  },
];

/**
 * An input this check reads that answered with something other than what it
 * reads there — reported on the check's own exit code.
 */
export class InputError extends Error {}

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
};

/** Decode the named and numeric character references markup text carries. */
function decodeEntities(text) {
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (whole, dec, hex, name) => {
    if (dec) return String.fromCodePoint(Number(dec));
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** Collapse whitespace runs to one space and trim, as markup text reads. */
function collapse(text) {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Markup without its comments, cut by position so no pattern has to stand in for
 * the comment grammar; an unclosed comment runs to the end of the text.
 * @param {string} html the markup
 * @returns {string}
 */
function withoutComments(html) {
  let out = '';
  let at = 0;
  for (;;) {
    const open = html.indexOf('<!--', at);
    if (open === -1) return out + html.slice(at);
    out += html.slice(at, open);
    const close = html.indexOf('-->', open + 4);
    if (close === -1) return out;
    at = close + 3;
  }
}

/**
 * The text nodes and the naming attributes of markup, entities decoded,
 * whitespace collapsed, comments dropped.
 * @param {string} html the markup
 * @returns {string[]}
 */
function htmlFragments(html) {
  const text = withoutComments(html);
  const found = [];
  for (const m of text.matchAll(/>([^<]+)</g)) found.push(collapse(decodeEntities(m[1])));
  for (const m of text.matchAll(/\s(?:title|aria-label|placeholder|alt|value)="([^"]*)"/g)) {
    found.push(collapse(decodeEntities(m[1])));
  }
  return found.filter(Boolean);
}

/** Decode the escapes a literal carries: the one-character ones, `\xNN`, `\uNNNN` and `\u{N}`. */
function unescapeLiteral(text) {
  return text.replace(
    /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\s\S]))/g,
    (whole, braced, u, x, ch) => {
      if (braced) return String.fromCodePoint(parseInt(braced, 16));
      if (u) return String.fromCharCode(parseInt(u, 16));
      if (x) return String.fromCharCode(parseInt(x, 16));
      return { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' }[ch] ?? ch;
    },
  );
}

/**
 * The literals of a script, comments dropped. A quote that finds no closing
 * quote on its line ends there, so a regular expression holding a quote cannot
 * swallow the rest of the file. A template literal yields its text pieces, and
 * what a `${}` holds is read as code in turn.
 * @param {string} text the source
 * @param {{ singles: boolean, templates: boolean }} dialect which quote kinds start a literal
 * @returns {string[]} the literals, unescaped
 */
function scriptLiterals(text, { singles, templates }) {
  const found = [];
  let i = 0;

  /** Read code from `i`; with `inBraces`, stop after the brace that closes the one already open. */
  function code(inBraces) {
    let depth = inBraces ? 1 : 0;
    while (i < text.length) {
      const c = text[i];
      const next = text[i + 1];
      if (c === '/' && next === '/') {
        while (i < text.length && text[i] !== '\n') i++;
      } else if (c === '/' && next === '*') {
        const end = text.indexOf('*/', i + 2);
        i = end === -1 ? text.length : end + 2;
      } else if (c === '"' || (singles && c === "'")) {
        const start = ++i;
        while (i < text.length && text[i] !== c && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
        if (text[i] === c) found.push(unescapeLiteral(text.slice(start, i++)));
      } else if (templates && c === '`') {
        i++;
        template();
      } else if (inBraces && c === '{') {
        depth++;
        i++;
      } else if (inBraces && c === '}') {
        i++;
        if (--depth === 0) return;
      } else {
        i++;
      }
    }
  }

  /** Read a template literal from just after its opening backtick. */
  function template() {
    let start = i;
    while (i < text.length) {
      if (text[i] === '\\') {
        i += 2;
      } else if (text[i] === '`') {
        found.push(unescapeLiteral(text.slice(start, i++)));
        return;
      } else if (text[i] === '$' && text[i + 1] === '{') {
        found.push(unescapeLiteral(text.slice(start, i)));
        i += 2;
        code(true);
        start = i;
      } else {
        i++;
      }
    }
  }

  code(false);
  return found;
}

/**
 * The pieces of text one source file carries, by the file's extension: markup
 * text and naming attributes, script literals (and the text nodes of markup a
 * literal holds), or the double-quoted literals of a Rust file.
 * @param {string} file the repo-relative path
 * @param {string} text the file's text
 * @returns {string[]}
 */
export function fragmentsOf(file, text) {
  if (file.endsWith('.html')) return htmlFragments(text);
  if (file.endsWith('.rs')) {
    return scriptLiterals(text, { singles: false, templates: false })
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const found = [];
  for (const literal of scriptLiterals(text, { singles: true, templates: true })) {
    const trimmed = literal.trim();
    if (!trimmed) continue;
    found.push(trimmed);
    if (trimmed.includes('<')) found.push(...htmlFragments(trimmed));
  }
  return found;
}

/**
 * The bold and double-quoted spans of a guide, with their 1-based lines. Code
 * fences and inline code are not read.
 * @param {string} text the guide's text
 * @returns {Array<{ kind: 'bold' | 'quote', text: string, line: number }>}
 */
export function guideSpans(text) {
  const spans = [];
  let fenced = false;
  text.split(/\r?\n/).forEach((raw, index) => {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced;
      return;
    }
    if (fenced) return;
    const line = raw.replace(/`[^`]*`/g, (code) => ' '.repeat(code.length));
    const here = [];
    for (const m of line.matchAll(/\*\*([^*]+)\*\*|"([^"]+)"|“([^”]+)”/g)) {
      const bold = m[1] !== undefined;
      here.push({ kind: bold ? 'bold' : 'quote', text: m[1] ?? m[2] ?? m[3], line: index + 1 });
    }
    spans.push(...here);
  });
  return spans;
}

/** A text's comparison key: whitespace and nothing else removed, so line breaks and doubled spaces do not matter. */
function keyOf(text) {
  return text.replace(/\s+/g, '');
}

/** The keys a source piece answers to: its own, and without a trailing parenthetical. */
function keysOf(fragment) {
  const keys = [keyOf(fragment)];
  const bare = fragment.replace(/\s*\([^)]*\)\s*$/, '');
  if (bare !== fragment && bare) keys.push(keyOf(bare));
  return keys;
}

/** Whether a key is the concatenation of at most `left` pieces, each one of `pieces` and long enough. */
function covered(key, pieces, left) {
  if (key === '') return true;
  if (left === 0) return false;
  for (const piece of pieces) {
    if (
      piece.length >= MIN_PIECE &&
      key.startsWith(piece) &&
      covered(key.slice(piece.length), pieces, left - 1)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * The verdict over every guide.
 * @param {object} seams the reads this audit is taken through
 * @param {() => string[]} seams.listGuides the repo-relative guides
 * @param {() => string[]} seams.listSurfaces the repo-relative control-bearing sources
 * @param {() => string[]} seams.listMessages the repo-relative message-bearing sources
 * @param {(path: string) => string} seams.readFile repo-relative reader
 * @param {Array<{ file: string, text: string, why: string }>} seams.admitted the admitted spans
 * @returns {{ guideCount: number, bold: number, quoted: number, admittedCount: number,
 *   problems: Array<{ kind: 'span' | 'admitted', message: string }> }}
 * @throws {InputError} when an input cannot be read or a list is empty
 */
export function auditGuides({ listGuides, listSurfaces, listMessages, readFile, admitted }) {
  const read = (path) => {
    try {
      return readFile(path);
    } catch (error) {
      throw new InputError(`${path} could not be read: ${error.message}`);
    }
  };
  const surfaces = listSurfaces();
  if (surfaces.length === 0) throw new InputError('no control-bearing source is tracked');
  const guides = listGuides();
  if (guides.length === 0) throw new InputError('no user guide is tracked under docs/user/');

  const surfaceKeys = new Set();
  const otherKeys = new Set();
  for (const [files, into] of [
    [surfaces, surfaceKeys],
    [listMessages(), otherKeys],
  ]) {
    for (const file of files) {
      for (const fragment of fragmentsOf(file, read(file)))
        for (const key of keysOf(fragment)) into.add(key);
    }
  }
  const allKeys = new Set([...surfaceKeys, ...otherKeys]);
  const pieces = [...allKeys].filter((k) => k.length >= MIN_PIECE);

  const problems = [];
  let bold = 0;
  let quoted = 0;
  let admittedCount = 0;
  const marked = new Set();
  for (const guide of guides) {
    for (const span of guideSpans(read(guide))) {
      marked.add(`${guide}\0${span.text}`);
      const key = keyOf(span.text);
      const found =
        span.kind === 'bold'
          ? surfaceKeys.has(key)
          : allKeys.has(key) || covered(key, pieces, MAX_PIECES);
      const entry = admitted.find((a) => a.file === guide && a.text === span.text);
      if (entry) {
        if (found) continue;
        admittedCount++;
        continue;
      }
      if (found) {
        if (span.kind === 'bold') bold++;
        else quoted++;
        continue;
      }
      problems.push({
        kind: 'span',
        message:
          span.kind === 'bold'
            ? `✗ ${guide}:${span.line} — the bold name ${JSON.stringify(span.text)} is on no control or label the panel's sources carry`
            : `✗ ${guide}:${span.line} — the quoted text ${JSON.stringify(span.text)} is in none of the panel's sources`,
      });
    }
  }
  for (const entry of admitted) {
    const named = `${SELF_PATH} — the admitted span ${JSON.stringify(entry.text)} of ${entry.file}`;
    if (!marked.has(`${entry.file}\0${entry.text}`)) {
      problems.push({
        kind: 'admitted',
        message: `✗ ${named} is stale: the guide no longer marks it`,
      });
    } else if (!entry.why.trim()) {
      problems.push({ kind: 'admitted', message: `✗ ${named} states no reason` });
    }
  }
  // An admitted span the panel now carries is needless; read it from the spans
  // already found, so the order of the problems follows the guides first.
  for (const entry of admitted) {
    if (!marked.has(`${entry.file}\0${entry.text}`)) continue;
    const key = keyOf(entry.text);
    if (surfaceKeys.has(key) || allKeys.has(key)) {
      problems.push({
        kind: 'admitted',
        message: `✗ ${SELF_PATH} — the admitted span ${JSON.stringify(entry.text)} of ${entry.file} is needless: the panel's sources carry it`,
      });
    }
  }
  return { guideCount: guides.length, bold, quoted, admittedCount, problems };
}

/**
 * The command line's verdict over the given seams, as its exit code.
 * @param {object} seams the reads {@link auditGuides} takes, plus the output sinks
 * @param {(line: string) => void} seams.log the green-line sink
 * @param {(line: string) => void} seams.error the red-line sink
 * @returns {number} 0 when every span is found, 1 on a problem, 2 on an unreadable input
 */
export function main({ log, error, ...seams }) {
  let audit;
  try {
    audit = auditGuides(seams);
  } catch (e) {
    if (!(e instanceof InputError)) throw e;
    error(`✗ an input this check reads could not be read:\n    ${e.message}`);
    return 2;
  }
  if (audit.problems.length > 0) {
    for (const { message } of audit.problems) error(message);
    const kinds = new Set(audit.problems.map((p) => p.kind));
    const advice = [];
    if (kinds.has('span')) {
      advice.push(
        `Rename the span to the control's exact label, or, where it is no control, admit it in ${SELF_PATH} with its reason.`,
      );
    }
    if (kinds.has('admitted')) advice.push('Correct or delete each admitted entry named above.');
    error(
      `\n${audit.problems.length} problem${audit.problems.length === 1 ? '' : 's'}. ` +
        `${advice.join(' ')} See ${SELF_PATH} and docs/guides/ci.md.`,
    );
    return 1;
  }
  log(
    `✓ ${audit.guideCount} user guide(s): ${audit.bold} bold name(s) and ${audit.quoted} quoted text(s) ` +
      `found in the panel's sources, ${audit.admittedCount} admitted.`,
  );
  return 0;
}

/**
 * The tracked guides and sources the command line reads.
 * @param {string} [cwd] the repository to list (default: this one)
 * @returns {{ guides: string[], surfaces: string[], messages: string[] }}
 * @throws {InputError} when a named control-bearing file is not tracked
 */
export function trackedSources(cwd = ROOT) {
  const outsideTests = (file) => !file.includes('/tests/');
  const guides = trackedFilesUnder('docs/user', { extensions: ['.md'], cwd });
  const shared = trackedFilesUnder(VIEWS_DIR, { extensions: ['.html', '.js'], cwd }).filter(
    outsideTests,
  );
  const tracked = new Set(
    MESSAGE_TREES.flatMap((tree) => trackedFilesUnder(tree, { extensions: ['.js'], cwd })).filter(
      outsideTests,
    ),
  );
  for (const file of SURFACE_FILES) {
    if (trackedFilesUnder(file, { cwd }).length === 0)
      throw new InputError(`${file} is named a control-bearing source and is not tracked`);
  }
  const surfaces = [...new Set([...shared, ...SURFACE_FILES])];
  const messages = [...tracked].filter((f) => !surfaces.includes(f));
  return { guides, surfaces, messages };
}

/* c8 ignore start -- CLI wrapper: main() is unit-tested over injected seams;
 * this glue binds it to the tracked tree and the process. */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let sources;
  try {
    sources = trackedSources();
  } catch (e) {
    if (!(e instanceof InputError)) throw e;
    console.error(`✗ an input this check reads could not be read:\n    ${e.message}`);
    process.exitCode = 2;
  }
  if (sources) {
    process.exitCode = main({
      listGuides: () => sources.guides,
      listSurfaces: () => sources.surfaces,
      listMessages: () => sources.messages,
      readFile: (rel) => readFileSync(join(ROOT, rel), 'utf8'),
      admitted: ADMITTED,
      log: (line) => console.log(line),
      error: (line) => console.error(line),
    });
  }
}
/* c8 ignore stop */
