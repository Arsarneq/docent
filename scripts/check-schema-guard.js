/**
 * check-schema-guard.js — CI guard on a change to a published schema.
 *
 * For each platform it compares the schema composed from the source layers with
 * the last released one (`schemas/dist/<platform>.schema.json`, which only the
 * release pipeline writes) through the classifier the release versioning uses
 * (classify-schema-change.js), sets aside the differences that are a
 * `description` and nothing else, and fails on every other difference that no
 * entry of the exception list covers.
 *
 * The exception list is `scripts/schema-change-exceptions.json`. Each entry
 * names a platform, a date, the ruling it rests on (an issue or pull request
 * number, or "maintainer decision <date>") and the part of the composed schema
 * it covers (a JSON pointer prefix; "" or "/" covers the whole schema). The
 * guard refuses an entry that is malformed or has no date or ruling, and an
 * entry that covers no current difference, so the list cannot rot. An entry is
 * removed in the first change after the release that ships what it covers.
 *
 * Fails closed: a released schema that cannot be read, a composed schema that
 * cannot be built and a list that cannot be read each fail with a plain message.
 *
 * On the release pipeline's own pull request (`automated/version-table-update`)
 * the regenerated `dist/` equals the composed schema, so every entry has just
 * stopped covering anything; the staleness check is the one check skipped there,
 * and it applies again from the next change.
 *
 * Usage:
 *   node scripts/check-schema-guard.js
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PLATFORMS, composePlatform } from './build-schemas.js';
import { classifyChange, isDescriptionOnly, reasonPointer } from './classify-schema-change.js';
import { isAutomatedBranchRun } from './check-no-release-outputs.js';

const ROOT = resolve(import.meta.dirname, '..');

/** Repo-relative path of the exception list. */
export const EXCEPTIONS_PATH = 'scripts/schema-change-exceptions.json';

const ENTRY_KEYS = ['platform', 'date', 'ruling', 'covers'];
// A ruling names an issue or pull request by number, or a dated maintainer decision.
const RULING_RE = /#\d+|maintainer decision \d{4}-\d{2}-\d{2}/;

/** Whether `text` is a real calendar date written YYYY-MM-DD. */
function isCalendarDate(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const time = Date.parse(`${text}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === text;
}

/** The problems one raw entry has, in plain words; none when it is well formed. */
function entryProblems(entry, platforms) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    return ['is not an object'];
  }
  const problems = [];
  for (const key of Object.keys(entry)) {
    if (!ENTRY_KEYS.includes(key)) problems.push(`has an unknown key "${key}"`);
  }
  if (!platforms.includes(entry.platform)) {
    problems.push(
      `names platform ${JSON.stringify(entry.platform)}, not one of ${platforms.join(', ')}`,
    );
  }
  if (!isCalendarDate(entry.date)) {
    problems.push(`has no date written YYYY-MM-DD (got ${JSON.stringify(entry.date)})`);
  }
  if (typeof entry.ruling !== 'string' || !RULING_RE.test(entry.ruling)) {
    problems.push(
      'has no ruling: it must name an issue or pull request (#123) or "maintainer decision YYYY-MM-DD"',
    );
  }
  const { covers } = entry;
  if (typeof covers !== 'string' || (covers !== '' && !covers.startsWith('/'))) {
    problems.push(`has "covers" that is not a JSON pointer prefix (got ${JSON.stringify(covers)})`);
  }
  return problems;
}

/** Whether the pointer prefix `covers` covers `pointer`, on whole segments. */
function covered(covers, pointer) {
  const prefix = covers === '/' ? '' : covers;
  return pointer === prefix || pointer.startsWith(`${prefix}/`);
}

const message = (error) => (error instanceof Error ? error.message : String(error));

/**
 * Compare each platform's composed schema with its released one against the list.
 *
 * @param {object} input
 * @param {string[]} input.platforms platform keys to check
 * @param {(platform: string) => object} input.readReleased the last released schema; may throw
 * @param {(platform: string) => object} input.compose the composed schema; may throw
 * @param {unknown[]} input.entries the exception list's entries, as read
 * @param {boolean} [input.skipStale] skip the check that an entry covers a difference
 * @returns {{ problems: string[], summary: Array<{platform: string, descriptionOnly: number, covered: number}> }}
 */
export function checkSchemaGuard({ platforms, readReleased, compose, entries, skipStale = false }) {
  const problems = [];
  const summary = [];
  const valid = [];

  entries.forEach((entry, index) => {
    const found = entryProblems(entry, platforms);
    for (const p of found) problems.push(`${EXCEPTIONS_PATH}: entry ${index + 1} ${p}.`);
    if (found.length === 0) valid.push(entry);
  });

  const used = new Set();
  const unread = new Set(); // platforms whose schemas could not be compared
  for (const platform of platforms) {
    let released;
    let composed;
    try {
      released = readReleased(platform);
      if (released === null || typeof released !== 'object' || Array.isArray(released)) {
        throw new Error('it is not a JSON object');
      }
    } catch (error) {
      unread.add(platform);
      problems.push(
        `${platform}: the released schema (schemas/dist/${platform}.schema.json) cannot be read: ${message(error)}. ` +
          'The guard cannot tell what changed, so it fails.',
      );
      continue;
    }
    try {
      composed = compose(platform);
    } catch (error) {
      unread.add(platform);
      problems.push(`${platform}: the composed schema cannot be built: ${message(error)}.`);
      continue;
    }

    const { reasons } = classifyChange(released, composed);
    const counts = { platform, descriptionOnly: 0, covered: 0 };
    for (const reason of reasons) {
      if (isDescriptionOnly(reason)) {
        counts.descriptionOnly += 1;
        continue;
      }
      const pointer = reasonPointer(reason);
      const hits = valid.filter((e) => e.platform === platform && covered(e.covers, pointer));
      if (hits.length === 0) {
        problems.push(
          `${platform}: ${pointer === '' ? '(whole schema)' : pointer} differs from the released schema ` +
            `(${reason.message.slice(reason.message.indexOf(': ') + 2)}) and no entry of ${EXCEPTIONS_PATH} covers it. ` +
            'A release that changes a schema is the exception: if this change is needed, add a dated entry that names its ruling.',
        );
      } else {
        counts.covered += 1;
        for (const hit of hits) used.add(hit);
      }
    }
    summary.push(counts);
  }

  if (!skipStale) {
    // An entry of a platform whose schemas could not be compared is judged once they can.
    for (const entry of valid) {
      if (used.has(entry) || unread.has(entry.platform)) continue;
      problems.push(
        `${EXCEPTIONS_PATH}: the entry for ${entry.platform} covering ${JSON.stringify(entry.covers)} ` +
          `(${entry.date}, ${entry.ruling}) covers no current difference. Remove it.`,
      );
    }
  }

  return { problems, summary };
}

/**
 * Read the exception list.
 *
 * @param {string} [listPath] repo-relative path of the list
 * @returns {{ entries: unknown[], problems: string[] }}
 */
export function loadEntries(listPath = EXCEPTIONS_PATH) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(ROOT, listPath), 'utf8'));
  } catch (error) {
    return { entries: [], problems: [`${listPath} cannot be read as JSON: ${message(error)}.`] };
  }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
    return { entries: [], problems: [`${listPath} must be an object with an "entries" array.`] };
  }
  return { entries: parsed.entries, problems: [] };
}

/**
 * The command line: the real tree, the real list, the real released schemas.
 *
 * @param {object} [options]
 * @param {Record<string, string | undefined>} [options.env]
 * @param {string} [options.listPath]
 * @param {(line: string) => void} [options.log]
 * @param {(line: string) => void} [options.error]
 * @returns {number} the exit code
 */
export function main({
  env = process.env,
  listPath = EXCEPTIONS_PATH,
  log = console.log,
  error = console.error,
} = {}) {
  const loaded = loadEntries(listPath);
  if (loaded.problems.length > 0) {
    for (const p of loaded.problems) error(`✗ ${p}`);
    return 1;
  }
  const { problems, summary } = checkSchemaGuard({
    platforms: Object.keys(PLATFORMS),
    readReleased: (platform) =>
      JSON.parse(readFileSync(join(ROOT, 'schemas', 'dist', `${platform}.schema.json`), 'utf8')),
    compose: composePlatform,
    entries: loaded.entries,
    skipStale: isAutomatedBranchRun(env),
  });
  for (const s of summary) {
    log(`• ${s.platform}: ${s.descriptionOnly} description-only, ${s.covered} covered by an entry`);
  }
  if (problems.length > 0) {
    for (const p of problems) error(`✗ ${p}`);
    return 1;
  }
  log('✓ Every difference from the released schemas is a description or on the exception list.');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
