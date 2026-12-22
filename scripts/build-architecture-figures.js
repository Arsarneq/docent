/**
 * build-architecture-figures.js — draws the architecture figures from their
 * model and records what they were drawn from.
 *
 * The model is the `.c4` sources under docs/architecture/system/model/. Each
 * view in it becomes one PNG under docs/architecture/system/figures/, drawn by
 * the pinned tool (`TOOL` in check-architecture-figures.js) run through `npx`,
 * so the tool is in no package's dependencies. A picture whose view is gone is
 * removed. Last, the manifest beside the pictures gets the tool, the digest of
 * the model sources and the list of views, which is what
 * `npm run lint:architecture-figures` holds the tree to.
 *
 * The tool draws in a headless Chromium that Playwright provides. Where that
 * browser is missing the tool stops and prints the command that installs it.
 *
 * After a build, look at each changed picture before committing it: the layout
 * is automatic, and nothing here can tell whether a picture reads
 * (docs/architecture/system/overview.md, "Keeping this document true").
 *
 * Usage:
 *   node scripts/build-architecture-figures.js   # or: npm run build:architecture-figures
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FIGURES_DIR,
  MANIFEST,
  MODEL_DIR,
  TOOL,
  readSources,
  sourceDigest,
  viewIds,
} from './check-architecture-figures.js';

const sources = readSources();
const views = viewIds(sources.map((s) => s.text).join('\n'));
const out = mkdtempSync(join(tmpdir(), 'docent-figures-'));
try {
  // --seq draws a dynamic view as lanes; --flat writes every picture into one folder.
  execFileSync('npx', ['--yes', TOOL, 'export', 'png', '--seq', '--flat', '-o', out, MODEL_DIR], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  const drawn = readdirSync(out);
  const missing = views.filter((view) => !drawn.includes(`${view}.png`));
  if (missing.length > 0) {
    console.error(`✗ the tool drew no picture for: ${missing.join(', ')}. Nothing was changed.`);
    process.exit(1);
  }
  for (const old of readdirSync(FIGURES_DIR).filter((f) => f.endsWith('.png'))) {
    rmSync(join(FIGURES_DIR, old));
  }
  for (const view of views)
    copyFileSync(join(out, `${view}.png`), join(FIGURES_DIR, `${view}.png`));
  writeFileSync(
    join(FIGURES_DIR, MANIFEST),
    `${JSON.stringify({ tool: TOOL, sources: sourceDigest(sources), views }, null, 2)}\n`,
  );
  console.log(
    `✓ drew ${views.length} pictures into ${FIGURES_DIR}. Look at each before committing.`,
  );
} finally {
  rmSync(out, { recursive: true, force: true });
}
