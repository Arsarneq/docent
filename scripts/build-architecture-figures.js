/**
 * build-architecture-figures.js — draws the architecture figures from their
 * model and records what they were drawn from.
 *
 * The model is the sources under docs/architecture/system/model/. Each view in
 * it becomes one PNG under docs/architecture/system/figures/, drawn by the
 * pinned tool (`TOOL` in check-architecture-figures.js) run through `npx`, so
 * the tool is in no package's dependencies. A picture whose view is gone is
 * removed. Last, the manifest beside the pictures gets the tool, the digest of
 * the model sources and the digest of each picture, which is what
 * `npm run lint:architecture-figures` holds the tree to.
 *
 * The tool draws in a headless Chromium that Playwright provides. Where that
 * browser is missing the tool stops and prints the command that installs it.
 *
 * After a build, look at each changed picture before committing it: the layout
 * is automatic, and nothing here can tell whether a person can make a
 * picture out.
 *
 * Usage:
 *   node scripts/build-architecture-figures.js   # or: npm run build:architecture-figures
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FIGURES_DIR,
  MANIFEST,
  MODEL_DIR,
  TOOL,
  readPictures,
  readSources,
  sourceDigest,
  viewIds,
} from './check-architecture-figures.js';

// A path with no space in it, so the command line needs no quoting on any
// platform; node_modules is ignored by git.
const OUT = 'node_modules/.cache/docent-architecture-figures';

/** The view the tool adds by itself when the model declares none of that name. */
const TOOL_INDEX_VIEW = 'index';

function build() {
  const sources = readSources();
  const views = viewIds(sources.map((s) => s.text).join('\n'));
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  // --seq draws a dynamic view as lanes; --flat writes every picture into one folder.
  // On macOS the tool brings fsevents, whose install script npm asks about; npx
  // reads the answer from its own flag and not from package.json.
  execFileSync(
    'npx',
    [
      '--yes',
      '--allow-scripts=fsevents',
      TOOL,
      'export',
      'png',
      '--seq',
      '--flat',
      '-o',
      OUT,
      MODEL_DIR,
    ],
    {
      stdio: 'inherit',
      shell: process.platform === 'win32',
    },
  );
  // The tool's own reading of the model decides what it draws. Where it and
  // this repository's reading of the views differ, nothing is changed.
  const drawn = readdirSync(OUT)
    .filter((f) => f.endsWith('.png'))
    .map((f) => f.slice(0, -'.png'.length))
    .filter((view) => view !== TOOL_INDEX_VIEW || views.includes(TOOL_INDEX_VIEW))
    .sort();
  if (drawn.join('\n') !== [...views].sort().join('\n')) {
    throw new Error(
      `the tool drew ${drawn.join(', ') || 'nothing'}; the model's views read here are ${views.join(', ')}. Nothing was changed.`,
    );
  }
  for (const old of readdirSync(FIGURES_DIR).filter((f) => f.endsWith('.png')))
    rmSync(join(FIGURES_DIR, old));
  for (const view of views)
    copyFileSync(join(OUT, `${view}.png`), join(FIGURES_DIR, `${view}.png`));
  writeFileSync(
    join(FIGURES_DIR, MANIFEST),
    `${JSON.stringify({ tool: TOOL, sources: sourceDigest(sources), pictures: readPictures() }, null, 2)}\n`,
  );
  console.log(
    `✓ drew ${views.length} pictures into ${FIGURES_DIR}. Look at each before committing.`,
  );
}

try {
  build();
} catch (error) {
  console.error(`✗ ${error.message}`);
  process.exitCode = 1;
} finally {
  rmSync(OUT, { recursive: true, force: true });
}
