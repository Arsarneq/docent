/**
 * check-architecture-figures.js — the architecture figures are views of one
 * model, built to pictures that the documents show. Three things must agree,
 * and this check fails when they do not:
 *
 *   1. the model: the `.c4` sources under docs/architecture/system/model/;
 *   2. the pictures: one PNG per view under docs/architecture/system/figures/,
 *      with the manifest the build leaves beside them;
 *   3. the documents: every picture is shown by a document under
 *      docs/architecture/, and every picture a document shows is there.
 *
 * GitHub renders no model source, so the pictures are committed. A committed
 * picture can fall behind its source without anyone seeing it, which is what
 * the manifest is for: `npm run build:architecture-figures` writes into it a
 * digest of the model sources and the version of the tool that drew them, and
 * this check computes the digest again. A changed model line with no rebuild
 * is a red here.
 *
 * What this check cannot see: whether the pictures were really rebuilt (the
 * manifest is a text file a hand can edit), and whether a picture can be read.
 * The first is why the build is one command with no other way to write the
 * manifest; the second is the author's and the reviewer's look at the picture
 * (docs/architecture/system/overview.md, "Keeping this document true").
 *
 * The pictures are not compared byte for byte with a fresh build: a browser
 * draws them, and its output differs between machines and versions.
 *
 * The check reads text and file names only, so it needs neither the tool nor a
 * browser, and runs wherever the rest of `npm run lint` runs.
 *
 * Usage:
 *   node scripts/check-architecture-figures.js   # or: npm run lint:architecture-figures
 * Exit 0 agreement, 1 a disagreement (each named, with the fix), 2 an input the
 * check could not read as what it expects there: never a pass.
 */

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The tool that draws the pictures, pinned: the build runs exactly this. */
export const TOOL = 'likec4@1.62.0';

/** Where the three things live, repo-relative. */
export const MODEL_DIR = 'docs/architecture/system/model';
export const FIGURES_DIR = 'docs/architecture/system/figures';
export const DOCS_DIR = 'docs/architecture';
export const MANIFEST = 'manifest.json';

/** An input that answered with something other than what the check reads there. */
export class InputError extends Error {}

const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

/**
 * The views a model declares, in order. A view with no name is refused: the
 * tool would name its picture by position, and a picture whose name moves when
 * a view is added above it cannot be held to a document.
 * @param {string} text the text of one or more `.c4` sources
 * @returns {string[]} view ids
 */
export function viewIds(text) {
  const ids = [];
  for (const [, id] of stripComments(text).matchAll(
    /^\s*(?:dynamic\s+|deployment\s+)?view\b[ \t]*([A-Za-z_][\w-]*)?/gm,
  )) {
    if (!id || id === 'of') throw new InputError('a view has no name; name every view');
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
 * The pictures a document shows from the figures folder, sorted, each once.
 * Code fences are skipped: an example of an image line shows nothing.
 * @param {string} markdown
 * @returns {string[]} file names
 */
export function figureRefs(markdown) {
  const prose = markdown.replace(/^(```|~~~)[\s\S]*?^\1[^\n]*$/gm, '');
  const names = new Set();
  for (const [, name] of prose.matchAll(/!\[[^\]]*\]\((?:[^)\s]*\/)?figures\/([^)\s/]+\.png)\)/g))
    names.add(name);
  return [...names].sort();
}

/**
 * The record the build leaves beside the pictures.
 * @param {string} text
 * @returns {{tool: string, sources: string, views: string[]}}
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
    Array.isArray(m.views) &&
    m.views.every((v) => typeof v === 'string');
  if (!ok) throw new InputError(`${FIGURES_DIR}/${MANIFEST} lacks tool, sources or views`);
  return { tool: m.tool, sources: m.sources, views: m.views };
}

const REBUILD =
  'Run `npm run build:architecture-figures`, look at each picture, and commit the result.';

/**
 * Every way model, pictures and documents disagree, one message each.
 * @param {{views: string[], digest: string, manifest: {tool: string, sources: string, views: string[]},
 *   pictures: string[], refs: string[]}} state
 * @returns {string[]} problems; empty when all agree
 */
export function findProblems({ views, digest, manifest, pictures, refs }) {
  const problems = [];
  if (manifest.sources !== digest) {
    problems.push(`The model has changed since the pictures were built. ${REBUILD}`);
  }
  if (manifest.tool !== TOOL) {
    problems.push(
      `The pictures were built by ${manifest.tool}; this repository draws them with ${TOOL}. ${REBUILD}`,
    );
  }
  if ([...manifest.views].sort().join('\n') !== [...views].sort().join('\n')) {
    problems.push(`The manifest lists other views than the model declares. ${REBUILD}`);
  }
  for (const view of views) {
    if (!pictures.includes(`${view}.png`))
      problems.push(`The view "${view}" has no picture. ${REBUILD}`);
  }
  for (const picture of pictures) {
    if (!views.includes(picture.replace(/\.png$/, ''))) {
      problems.push(
        `${FIGURES_DIR}/${picture} is drawn by no view. Remove it, or restore its view.`,
      );
    } else if (!refs.includes(picture)) {
      problems.push(
        `${FIGURES_DIR}/${picture} is shown by no document under ${DOCS_DIR}. Show it where it belongs, or remove its view.`,
      );
    }
  }
  for (const ref of refs) {
    if (!pictures.includes(ref)) {
      problems.push(
        `${ref} is shown by a document and is not among the pictures in ${FIGURES_DIR}.`,
      );
    }
  }
  return problems;
}

/* c8 ignore start — the CLI wrapper reads the tree and prints; the readings and
 * the verdict it delegates to are unit-tested. */
function listFiles(dir, extension) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true, recursive: true });
  } catch {
    throw new InputError(`${dir} cannot be read`);
  }
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(extension))
    .map((e) => join(e.parentPath, e.name).replaceAll('\\', '/'))
    .sort();
}

/** The model sources as the digest reads them. Shared with the build. */
export function readSources(root = '.') {
  return listFiles(join(root, MODEL_DIR), '.c4').map((file) => ({
    path: file.slice(file.indexOf(MODEL_DIR)),
    text: readFileSync(file, 'utf8'),
  }));
}

function run() {
  let state;
  try {
    const sources = readSources();
    const figures = join(FIGURES_DIR, MANIFEST);
    let manifestText;
    try {
      manifestText = readFileSync(figures, 'utf8');
    } catch {
      throw new InputError(`${figures} cannot be read`);
    }
    state = {
      views: viewIds(sources.map((s) => s.text).join('\n')),
      digest: sourceDigest(sources),
      manifest: parseManifest(manifestText),
      pictures: listFiles(FIGURES_DIR, '.png').map((f) => f.slice(f.lastIndexOf('/') + 1)),
      refs: [
        ...new Set(listFiles(DOCS_DIR, '.md').flatMap((f) => figureRefs(readFileSync(f, 'utf8')))),
      ].sort(),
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
    `✓ architecture figures agree with their model: ${state.views.length} views, each with its picture ` +
      `built by ${TOOL} from the model as it stands, each shown by a document.`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run();
}
/* c8 ignore stop */
