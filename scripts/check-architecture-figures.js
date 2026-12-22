/**
 * check-architecture-figures.js — the architecture figures are views of one
 * model, built to pictures that the documents show. Three things must agree,
 * and this check fails when they do not:
 *
 *   1. the model: the sources under docs/architecture/system/model/;
 *   2. the pictures: one PNG per view under docs/architecture/system/figures/,
 *      with the manifest the build leaves beside them;
 *   3. the documents: every picture is shown by a document under docs/, and
 *      every picture a document shows is there.
 *
 * GitHub renders no model source, so the pictures are committed. A committed
 * picture can fall behind its source without anyone seeing it, which is what
 * the manifest is for: `npm run build:architecture-figures` writes into it the
 * version of the tool, a digest of the model sources and a digest of each
 * picture it drew, and this check computes the digests again. A changed model
 * line with no rebuild is a red here, and so is a picture that is not the one
 * the build drew: one left out of the commit, or another file under its name.
 *
 * What this check cannot see: whether a picture can be read. That is the
 * author's and the reviewer's look at the picture
 * (docs/architecture/system/overview.md, "Keeping this document true"). The
 * manifest is a text file a hand can edit; the build is the only thing meant
 * to write it.
 *
 * The pictures are not compared with a fresh build: a browser draws them, and
 * its output differs between machines and versions.
 *
 * The check reads files only, so it needs neither the tool nor a browser, and runs wherever the rest of `npm run lint` runs.
 *
 * Usage:
 *   node scripts/check-architecture-figures.js   # or: npm run lint:architecture-figures
 * Exit 0 agreement, 1 a disagreement (each named, with the fix), 2 an input the
 * check could not read as what it expects there: never a pass.
 */

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The tool that draws the pictures, pinned: the build runs exactly this. */
export const TOOL = 'likec4@1.62.0';

/** Where the three things live, repo-relative. */
export const MODEL_DIR = 'docs/architecture/system/model';
export const FIGURES_DIR = 'docs/architecture/system/figures';
export const DOCS_DIR = 'docs';
/** The file endings the tool reads as model sources. */
export const MODEL_ENDINGS = ['.c4', '.likec4', '.like-c4'];
export const MANIFEST = 'manifest.json';

/** An input that answered with something other than what the check reads there. */
export class InputError extends Error {}

/**
 * The model text with comments removed and every quoted string emptied, so a
 * comment mark or a keyword inside a title is not read as one.
 */
function bareSyntax(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      // A string opens with one quote mark or with three, and closes the same way.
      const mark = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      let j = i + mark.length;
      while (j < text.length && !text.startsWith(mark, j)) j += text[j] === '\\' ? 2 : 1;
      out += `${ch}${ch}`;
      i = j + mark.length - 1;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
      out += ' ';
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * The views a model declares, in order. A view with no name is refused: the
 * tool would name its picture by position, and a picture whose name moves when
 * a view is added above it cannot be held to a document.
 * @param {string} text the text of one or more model sources
 * @returns {string[]} view ids
 */
export function viewIds(text) {
  const ids = [];
  for (const [, id] of bareSyntax(text).matchAll(
    /(?<![\w.-])view(?![\w-])\s*([A-Za-z_][\w-]*)?/g,
  )) {
    if (!id || id === 'of' || id === 'extends')
      throw new InputError('a view has no name; name every view');
    if (ids.includes(id)) throw new InputError(`the view "${id}" is declared twice`);
    ids.push(id);
  }
  return ids;
}

/**
 * The digest of the model sources: what the pictures were built from. Paths
 * are part of it; line endings are not, since a checkout may write either.
 * @param {{path: string, text: string}[]} sources
 * @returns {string} hex sha256
 */
export function sourceDigest(sources) {
  if (sources.length === 0) throw new InputError(`no model source found under ${MODEL_DIR}`);
  const hash = createHash('sha256');
  for (const { path, text } of [...sources].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    hash.update(`${path}\0${text.replace(/\r\n/g, '\n')}\0`);
  }
  return hash.digest('hex');
}

/**
 * The text with its HTML comments taken out. A comment that never closes hides
 * the rest, as it does on the rendered page, and the text is read again until
 * no comment opening is left, so none is pieced together from what remains.
 */
function withoutHtmlComments(text) {
  let rest = text;
  for (;;) {
    const open = rest.indexOf('<!--');
    if (open === -1) return rest;
    const close = rest.indexOf('-->', open + 4);
    rest = close === -1 ? rest.slice(0, open) : rest.slice(0, open) + rest.slice(close + 3);
  }
}

/**
 * The PNG images a document shows, as it writes their targets, sorted, each
 * once. Code fences, inline code and HTML comments are skipped: an example of
 * an image line shows nothing.
 * @param {string} markdown
 * @returns {string[]} image targets
 */
export function figureRefs(markdown) {
  const prose = withoutHtmlComments(markdown)
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^ {0,3}\1[`~]*[ \t]*$/gm, '')
    .replace(/`[^`\n]*`/g, '');
  const targets = new Set();
  for (const [, target] of prose.matchAll(
    /!\[(?:[^\][\\]|\\.|\[[^\][]*\])*\]\(\s*<?([^)\s>]+\.png)>?(?:\s+"[^"]*")?\s*\)/g,
  )) {
    targets.add(target);
  }
  for (const [, target] of prose.matchAll(/<img\b[^>]*?\bsrc\s*=\s*["']([^"']+\.png)["']/gi))
    targets.add(target);
  return [...targets].sort();
}

/**
 * The picture an image target names, where it is one directly in the figures
 * folder; null for any other image.
 * @param {string} docPath repo-relative path of the document
 * @param {string} target the image target as the document writes it
 * @returns {string | null} the picture's file name
 */
export function resolveFigure(docPath, target) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('/')) return null;
  const resolved = posix.normalize(posix.join(posix.dirname(docPath), target));
  const name = posix.basename(resolved);
  return resolved === `${FIGURES_DIR}/${name}` ? name : null;
}

/**
 * The digest of one picture's bytes.
 * @param {Uint8Array} bytes
 * @returns {string} hex sha256
 */
export function pictureDigest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * The record the build leaves beside the pictures.
 * @param {string} text
 * @returns {{tool: string, sources: string, pictures: Record<string, string>}}
 */
export function parseManifest(text) {
  let m;
  try {
    m = JSON.parse(text);
  } catch {
    throw new InputError(`${FIGURES_DIR}/${MANIFEST} is not JSON`);
  }
  const ok =
    m &&
    typeof m.tool === 'string' &&
    typeof m.sources === 'string' &&
    m.pictures &&
    typeof m.pictures === 'object' &&
    !Array.isArray(m.pictures) &&
    Object.values(m.pictures).every((v) => typeof v === 'string');
  if (!ok) throw new InputError(`${FIGURES_DIR}/${MANIFEST} lacks tool, sources or pictures`);
  return { tool: m.tool, sources: m.sources, pictures: m.pictures };
}

const REBUILD =
  'Run `npm run build:architecture-figures`, look at each picture, and commit the result.';

/**
 * Every way model, pictures and documents disagree, one message each.
 * @param {{views: string[], digest: string,
 *   manifest: {tool: string, sources: string, pictures: Record<string, string>},
 *   pictures: Record<string, string>, refs: string[]}} state `pictures` maps each
 *   PNG in the figures folder to its digest; `refs` are the pictures documents show
 * @returns {string[]} problems; empty when all agree
 */
export function findProblems({ views, digest, manifest, pictures, refs }) {
  const problems = [];
  const names = Object.keys(pictures).sort();
  if (manifest.sources !== digest) {
    problems.push(`The model has changed since the pictures were built. ${REBUILD}`);
  }
  if (manifest.tool !== TOOL) {
    problems.push(
      `The pictures were built by ${manifest.tool}; this repository draws them with ${TOOL}. ${REBUILD}`,
    );
  }
  const recorded = Object.keys(manifest.pictures).sort().join('\n');
  if (
    recorded !==
    views
      .map((view) => `${view}.png`)
      .sort()
      .join('\n')
  ) {
    problems.push(`The manifest records other pictures than the model has views. ${REBUILD}`);
  }
  for (const view of views) {
    if (!names.includes(`${view}.png`))
      problems.push(`The view "${view}" has no picture. ${REBUILD}`);
  }
  for (const picture of names) {
    if (!views.includes(picture.replace(/\.png$/, ''))) {
      problems.push(
        `${FIGURES_DIR}/${picture} is drawn by no view. Remove it, or restore its view.`,
      );
      continue;
    }
    if (picture in manifest.pictures && manifest.pictures[picture] !== pictures[picture]) {
      problems.push(`${FIGURES_DIR}/${picture} is not the picture the build drew. ${REBUILD}`);
    }
    if (!refs.includes(picture)) {
      problems.push(
        `${FIGURES_DIR}/${picture} is shown by no document under ${DOCS_DIR}. Show it where it belongs, or remove its view.`,
      );
    }
  }
  for (const ref of refs) {
    if (!names.includes(ref)) {
      problems.push(
        `${ref} is shown by a document and is not among the pictures in ${FIGURES_DIR}.`,
      );
    }
  }
  return problems;
}

/* c8 ignore start — the CLI wrapper reads the tree and prints; the readings and
 * the verdict it delegates to are unit-tested. */
function listFiles(dir, endings, recursive) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true, recursive });
  } catch {
    throw new InputError(`${dir} cannot be read`);
  }
  return entries
    .filter((e) => e.isFile() && endings.some((ending) => e.name.endsWith(ending)))
    .map((e) => join(e.parentPath, e.name).replaceAll('\\', '/'))
    .sort();
}

/** The model sources as the digest reads them. Shared with the build. */
export function readSources() {
  return listFiles(MODEL_DIR, MODEL_ENDINGS, true).map((path) => ({
    path,
    text: readFileSync(path, 'utf8'),
  }));
}

/** Each PNG directly in the figures folder with its digest. Shared with the build. */
export function readPictures() {
  return Object.fromEntries(
    listFiles(FIGURES_DIR, ['.png'], false).map((path) => [
      path.slice(path.lastIndexOf('/') + 1),
      pictureDigest(readFileSync(path)),
    ]),
  );
}

function run() {
  let state;
  try {
    const sources = readSources();
    const manifestPath = join(FIGURES_DIR, MANIFEST);
    let manifestText;
    try {
      manifestText = readFileSync(manifestPath, 'utf8');
    } catch {
      throw new InputError(`${manifestPath} cannot be read`);
    }
    const refs = new Set();
    for (const doc of listFiles(DOCS_DIR, ['.md'], true)) {
      for (const target of figureRefs(readFileSync(doc, 'utf8'))) {
        const name = resolveFigure(doc, target);
        if (name) refs.add(name);
      }
    }
    state = {
      views: viewIds(sources.map((s) => s.text).join('\n')),
      digest: sourceDigest(sources),
      manifest: parseManifest(manifestText),
      pictures: readPictures(),
      refs: [...refs].sort(),
    };
    if (state.views.length === 0)
      throw new InputError(`the model under ${MODEL_DIR} declares no view`);
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    console.error(`✗ the architecture-figure check could not read its input: ${error.message}`);
    process.exit(2);
  }
  const problems = findProblems(state);
  if (problems.length > 0) {
    console.error(
      `✗ the architecture figures do not agree with their model:\n${problems.map((p) => `  - ${p}`).join('\n')}`,
    );
    process.exit(1);
  }
  console.log(
    `✓ architecture figures agree with their model: ${state.views.length} views, each with the picture ` +
      `${TOOL} drew from the model as it stands, each shown by a document.`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run();
}
/* c8 ignore stop */
