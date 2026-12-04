/**
 * check-schema-guard.js — CI guard on a change to a published schema.
 *
 * For each platform it compares the schema composed from the source layers with
 * the last released one (`schemas/dist/<platform>.schema.json`, which only the
 * release pipeline writes) through the classifier the release versioning uses
 * (classify-schema-change.js), sets aside the differences that are an
 * annotation `description` and nothing else, and fails on every other
 * difference that no entry of the exception list covers. What is left after
 * every placed difference, every covered pointer and the annotation descriptions
 * are set aside (a changed `$schema`, `$id` or `title`, the version, a repeated
 * member of an allOf, anyOf or oneOf) fails as a difference at the whole schema.
 *
 * The exception list is `scripts/schema-change-exceptions.json`: dated entries,
 * each with the ruling it rests on and a JSON pointer prefix it covers. The
 * release run (auto-version-schemas.js, and bump-schema.js for a forced level)
 * empties it with {@link pruneExceptionList}, except an entry with `until_major`
 * whose platform has not reached that major; `until_major` must be the
 * platform's released major plus one.
 * The guard refuses a malformed entry, one with no date or ruling, one that
 * covers no current difference and an `until_major` entry once its major is
 * released. A platform with no released schema, and a released schema with no
 * platform, fail; a new platform passes only under a whole-schema entry.
 *
 * Fails closed: a released schema that cannot be read, a composed schema that
 * cannot be built and a list that cannot be read each fail with a plain message.
 *
 * Usage:
 *   node scripts/check-schema-guard.js
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PLATFORMS, composePlatform } from './build-schemas.js';
import {
  classifyChange,
  isDescriptionOnly,
  reasonPointer,
  segment,
} from './classify-schema-change.js';

const ROOT = resolve(import.meta.dirname, '..');
const DIST_DIR = join(ROOT, 'schemas', 'dist');

/** Repo-relative path of the exception list. */
export const EXCEPTIONS_PATH = 'scripts/schema-change-exceptions.json';
const DOCS = 'docs/guides/ci.md (Schema changes)';

const ENTRY_KEYS = ['platform', 'date', 'ruling', 'covers', 'until_major'];
// A ruling names an issue or pull request by number, or a dated maintainer decision.
const RULING_RE = /#\d+|maintainer decision \d{4}-\d{2}-\d{2}/;

// Where a schema keyword holds sub-schemas: a map of them, one, or a list.
const SCHEMA_MAPS = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'];
const SCHEMA_ONE = [
  'items',
  'additionalProperties',
  'contains',
  'not',
  'if',
  'then',
  'else',
  'propertyNames',
  'unevaluatedItems',
  'unevaluatedProperties',
];
const SCHEMA_LISTS = ['allOf', 'anyOf', 'oneOf', 'prefixItems'];
// Arrays the classifier reads as sets, so an order change is no change.
const SET_ARRAYS = new Set(['enum', 'required', 'type', 'allOf', 'anyOf', 'oneOf']);
const STAMP_SUFFIX = '/docent_format/properties/schema_version';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const message = (error) => (error instanceof Error ? error.message : String(error));

/**
 * Walk a schema where it holds schemas, never into data (`enum`, `const`,
 * `default`, `examples`) and never into a map's own keys. Returns a copy with
 * every annotation `description` (a string, in a schema object) removed and the
 * stamp's `const`, which follows the version by design, removed; `onAnnotation`
 * is called with the pointer of each description removed.
 */
function stripAnnotations(node, pointer, onAnnotation) {
  if (!isObject(node)) return node;
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    const at = `${pointer}/${segment(key)}`;
    if (key === 'description' && typeof value === 'string') {
      onAnnotation(at);
    } else if (key === 'const' && pointer.endsWith(STAMP_SUFFIX)) {
      // neutralised: the stamp's value is the schema version
    } else if (SCHEMA_MAPS.includes(key) && isObject(value)) {
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, sub]) => [
          name,
          stripAnnotations(sub, `${at}/${segment(name)}`, onAnnotation),
        ]),
      );
    } else if (SCHEMA_ONE.includes(key)) {
      out[key] = stripAnnotations(value, at, onAnnotation);
    } else if (SCHEMA_LISTS.includes(key) && Array.isArray(value)) {
      out[key] = value.map((sub, i) => stripAnnotations(sub, `${at}/${i}`, onAnnotation));
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** The node a pointer names in `tree`, or undefined where it is not there. */
function getAt(tree, pointer) {
  let node = tree;
  for (const raw of pointer.split('/').slice(1)) {
    const part = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (node === null || typeof node !== 'object' || !(part in node)) return undefined;
    node = node[part];
  }
  return node;
}

/** Delete the node a pointer names from `tree`, where it is there; "" names no node to delete. */
function removeAt(tree, pointer) {
  const parts = pointer
    .split('/')
    .slice(1)
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let node = tree;
  for (const part of parts.slice(0, -1)) {
    if (node === null || typeof node !== 'object' || !(part in node)) return;
    node = node[part];
  }
  if (node !== null && typeof node === 'object') delete node[parts.at(-1)];
}

/** A stable text of a stripped schema: sorted keys, and set-like arrays sorted. */
function canonical(node, key = '') {
  if (Array.isArray(node)) {
    const items = node.map((v) => canonical(v));
    return `[${(SET_ARRAYS.has(key) ? items.sort() : items).join(',')}]`;
  }
  if (isObject(node)) {
    return `{${Object.keys(node)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(node[k], k)}`)
      .join(',')}}`;
  }
  return JSON.stringify(node);
}

/** Whether `text` is a real calendar date written YYYY-MM-DD. */
function isCalendarDate(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const time = Date.parse(`${text}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === text;
}

/** The problems one raw entry has, in plain words; none when it is well formed. */
function entryProblems(entry, platforms) {
  if (!isObject(entry)) return ['is not an object'];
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
  if (
    typeof covers !== 'string' ||
    (covers !== '' && !covers.startsWith('/')) ||
    /~(?![01])/.test(covers)
  ) {
    problems.push(
      `has "covers" that is not a JSON pointer prefix (got ${JSON.stringify(covers)}); the whole schema is ""`,
    );
  }
  if ('until_major' in entry) {
    if (!Number.isInteger(entry.until_major) || entry.until_major < 1) {
      problems.push('has an until_major that is not a whole number of 1 or more');
    } else if (covers !== '') {
      problems.push('has until_major, which only an entry covering the whole schema may carry');
    }
  }
  return problems;
}

/** Whether the pointer prefix `covers` covers `pointer`, on whole segments. */
function covered(covers, pointer) {
  return covers === '' || pointer === covers || pointer.startsWith(`${covers}/`);
}

/** The major of a schema's `version`, or null. */
function majorOf(schema) {
  const m = /^(\d+)\./.exec(schema?.version ?? '');
  return m ? Number(m[1]) : null;
}

/**
 * The entries the release run keeps: none, except an entry with `until_major`
 * whose platform's released major, after the run, is still below it.
 *
 * @param {object[]} entries
 * @param {Record<string, number>} majorsAfter released major per platform after the run
 * @returns {object[]}
 */
export function pruneEntries(entries, majorsAfter) {
  return entries.filter(
    (e) => Number.isInteger(e.until_major) && (majorsAfter[e.platform] ?? 0) < e.until_major,
  );
}

/**
 * Compare each platform's composed schema with its released one against the list.
 *
 * @param {object} input
 * @param {string[]} input.platforms the roster
 * @param {string[]} [input.distPlatforms] platforms that have a released schema file
 * @param {(platform: string) => object} input.readReleased the last released schema; may throw
 * @param {(platform: string) => object} input.compose the composed schema; may throw
 * @param {unknown[]} input.entries the exception list's entries, as read
 * @param {string} [input.today] the date a suggested entry carries
 * @returns {{ problems: string[], closing: string, summary: object[] }}
 */
export function checkSchemaGuard({
  platforms,
  distPlatforms = platforms,
  readReleased,
  compose,
  entries,
  today = new Date().toISOString().slice(0, 10),
}) {
  const problems = [];
  const summary = [];
  const valid = [];
  let first = null;

  entries.forEach((entry, index) => {
    const found = entryProblems(entry, platforms);
    for (const p of found) problems.push(`${EXCEPTIONS_PATH}: entry ${index + 1} ${p}.`);
    if (found.length === 0) valid.push(entry);
  });

  for (const name of distPlatforms.filter((d) => !platforms.includes(d))) {
    problems.push(
      `schemas/dist/${name}.schema.json has no platform ${name} in the roster (scripts/build-schemas.js).`,
    );
  }

  const used = new Set();
  const majors = {};
  const unread = new Set(); // platforms whose schemas could not be compared
  const uncovered = (platform, pointer, text) => {
    first ??= { platform, pointer };
    problems.push(`${platform}: ${pointer === '' ? '(whole schema)' : pointer} — ${text}`);
  };

  for (const platform of platforms) {
    const own = valid.filter((e) => e.platform === platform);
    if (!distPlatforms.includes(platform)) {
      const whole = own.filter((e) => e.covers === '');
      if (whole.length === 0) {
        unread.add(platform);
        first ??= { platform, pointer: '' };
        problems.push(
          `${platform}: no released schema (schemas/dist/${platform}.schema.json); a new platform is a schema change, and no whole-schema entry covers it.`,
        );
      } else {
        for (const e of whole) used.add(e);
        majors[platform] = 0;
      }
      continue;
    }
    let released;
    let composed;
    try {
      released = readReleased(platform);
      if (!isObject(released)) throw new Error('it is not a JSON object');
    } catch (error) {
      unread.add(platform);
      problems.push(
        `${platform}: the released schema (schemas/dist/${platform}.schema.json) cannot be read: ${message(error)}. The guard cannot tell what changed, so it fails.`,
      );
      continue;
    }
    majors[platform] = majorOf(released);
    try {
      composed = compose(platform);
    } catch (error) {
      unread.add(platform);
      problems.push(`${platform}: the composed schema cannot be built: ${message(error)}.`);
      continue;
    }

    const annotations = new Set();
    const strippedReleased = stripAnnotations(released, '', (p) => annotations.add(p));
    const strippedComposed = stripAnnotations(composed, '', (p) => annotations.add(p));
    const counts = { platform, descriptionOnly: 0, covered: 0 };
    const differences = [];
    for (const reason of classifyChange(released, composed).reasons) {
      const pointer = reasonPointer(reason);
      if (isDescriptionOnly(reason) && annotations.has(pointer)) counts.descriptionOnly += 1;
      else differences.push({ pointer, text: reason.message.slice(reason.path.length + 2) });
    }
    // What is left once every placed difference and every pointer an entry
    // covers is set aside, and the annotation descriptions with it, is a
    // difference the classifier gave no reason for: a changed $schema, $id or
    // title, the version, a repeated member of an allOf, anyOf or oneOf.
    const cuts = [...differences.map((d) => d.pointer), ...own.map((e) => e.covers)];
    const left = [strippedReleased, strippedComposed].map((tree) => {
      const copy = structuredClone(tree);
      for (const cut of cuts) removeAt(copy, cut);
      return canonical(copy);
    });
    if (left[0] !== left[1]) {
      differences.push({
        pointer: '',
        text: 'a difference that could not be placed to a pointer: it is in an identity key ($schema, $id, title), the version, a repeated member of an allOf, anyOf or oneOf, or another change the classifier gives no reason for',
      });
    }
    for (const { pointer, text } of differences) {
      const hits = own.filter((e) => covered(e.covers, pointer));
      if (hits.length === 0) {
        uncovered(platform, pointer, text);
      } else {
        counts.covered += 1;
        for (const hit of hits) used.add(hit);
      }
    }
    // An entry is also used when what it covers differs from the released
    // schema in anything but a description, whether or not a reason places it.
    for (const e of own) {
      if (
        canonical(getAt(strippedReleased, e.covers)) !==
        canonical(getAt(strippedComposed, e.covers))
      ) {
        used.add(e);
      }
    }
    summary.push(counts);
  }

  for (const entry of valid) {
    const major = majors[entry.platform];
    if (Number.isInteger(entry.until_major) && !unread.has(entry.platform)) {
      if (major === null || major === undefined) {
        problems.push(
          `${EXCEPTIONS_PATH}: the entry for ${entry.platform} has until_major ${entry.until_major}, and the released major of ${entry.platform} cannot be read.`,
        );
      } else if (major >= entry.until_major) {
        problems.push(
          `${EXCEPTIONS_PATH}: the entry for ${entry.platform} (${entry.date}) expired: the released schema is major ${major} and the entry ran until major ${entry.until_major}. The version PR of that release removes it; remove it.`,
        );
      } else if (entry.until_major !== major + 1) {
        problems.push(
          `${EXCEPTIONS_PATH}: the entry for ${entry.platform} has until_major ${entry.until_major}; it must be the released major plus one, ${major + 1}.`,
        );
      }
      continue; // exempt from staleness while the released major is below it
    }
    if (used.has(entry) || unread.has(entry.platform)) continue;
    problems.push(
      `${EXCEPTIONS_PATH}: the entry for ${entry.platform} covering ${JSON.stringify(entry.covers)} (${entry.date}, ${entry.ruling}) covers no current difference: nothing it covers differs from schemas/dist/ any more. Remove it.`,
    );
  }

  const closing = first === null ? '' : advice(first, today);
  return { problems, closing, summary };
}

/** The one closing paragraph of a failure: what to do, with an entry to fill in. */
function advice({ platform, pointer }, today) {
  const entry = `{ "platform": "${platform}", "date": "${today}", "ruling": "#<number>", "covers": ${JSON.stringify(pointer)}`;
  if (pointer === '') {
    return [
      `This difference is in the whole schema: a platform with no released schema, or a change no narrower pointer names (an identity key such as $schema, $id or a title, the version, a repeated member of an allOf, anyOf or oneOf). A dated whole-schema entry is the way. Add one to ${EXCEPTIONS_PATH} that names the issue or pull request where the change was agreed (open one first if there is none), without until_major:`,
      '',
      `  ${entry} }`,
      '',
      'It covers the difference until the next release, whose version PR removes it. Do not edit schemas/dist/ (the release pipeline writes it).',
      `More: ${DOCS}.`,
    ].join('\n');
  }
  return [
    `A schema may change only where the change was agreed. Add a dated entry to ${EXCEPTIONS_PATH} that names the issue or pull request where it was agreed (open one first if there is none), for example:`,
    '',
    `  ${entry} }`,
    '',
    'An entry on a parent pointer covers everything below it. Do not edit schemas/dist/ (the release pipeline writes it), and do not add a whole-schema entry ("covers": "") to get past this. The version PR of the release empties the list.',
    `More: ${DOCS}.`,
  ].join('\n');
}

/** The raw text of the list, for the checks that read its other fields. */
export function readListText(listPath = EXCEPTIONS_PATH, root = ROOT) {
  return readFileSync(join(root, listPath), 'utf8');
}

/**
 * Read the exception list.
 *
 * @param {string} [listPath] repo-relative path of the list
 * @returns {{ entries: unknown[], problems: string[] }}
 */
export function loadEntries(listPath = EXCEPTIONS_PATH, root = ROOT) {
  let parsed;
  try {
    parsed = JSON.parse(readListText(listPath, root));
  } catch (error) {
    return { entries: [], problems: [`${listPath} cannot be read as JSON: ${message(error)}.`] };
  }
  if (!isObject(parsed) || !Array.isArray(parsed.entries)) {
    return { entries: [], problems: [`${listPath} must be an object with an "entries" array.`] };
  }
  return { entries: parsed.entries, problems: [] };
}

/**
 * The one prune both release write paths call (auto-version-schemas.js on every
 * release run, bump-schema.js after it rebuilds `schemas/dist/`): read the major
 * each platform's released schema now carries, and rewrite the list with
 * {@link pruneEntries} applied, keeping its other fields.
 *
 * @param {object} [options]
 * @param {string} [options.root] the repository root
 * @param {string} [options.listPath] repo-relative path of the list
 * @returns {{ before: number, after: number }}
 */
export function pruneExceptionList({ root = ROOT, listPath = EXCEPTIONS_PATH } = {}) {
  const majorsAfter = {};
  for (const platform of Object.keys(PLATFORMS)) {
    let text;
    try {
      text = readFileSync(join(root, 'schemas', 'dist', `${platform}.schema.json`), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') continue; // no released schema yet: no major
      throw error;
    }
    majorsAfter[platform] = majorOf(JSON.parse(text)) ?? 0;
  }
  const { entries, problems } = loadEntries(listPath, root);
  if (problems.length > 0) throw new Error(problems.join(' '));
  const kept = pruneEntries(entries, majorsAfter);
  const parsed = JSON.parse(readListText(listPath, root));
  writeFileSync(
    join(root, listPath),
    JSON.stringify({ ...parsed, entries: kept }, null, 2) + '\n',
    'utf8',
  );
  return { before: entries.length, after: kept.length };
}

/**
 * The command line: the real tree, the real list, the real released schemas.
 *
 * @param {object} [options]
 * @param {string} [options.listPath]
 * @param {(line: string) => void} [options.log]
 * @param {(line: string) => void} [options.error]
 * @returns {number} the exit code
 */
export function main({
  listPath = EXCEPTIONS_PATH,
  log = console.log,
  error = console.error,
} = {}) {
  const loaded = loadEntries(listPath);
  if (loaded.problems.length > 0) {
    for (const p of loaded.problems) error(`✗ ${p}`);
    return 1;
  }
  const roster = Object.keys(PLATFORMS);
  let files;
  try {
    files = readdirSync(DIST_DIR)
      .filter((f) => f.endsWith('.schema.json'))
      .map((f) => f.slice(0, -'.schema.json'.length));
  } catch (e) {
    error(
      `✗ schemas/dist/ cannot be listed: ${message(e)}. The guard cannot find the released schemas, so it fails.`,
    );
    return 1;
  }
  const { problems, closing, summary } = checkSchemaGuard({
    platforms: roster,
    distPlatforms: files,
    readReleased: (platform) =>
      JSON.parse(readFileSync(join(DIST_DIR, `${platform}.schema.json`), 'utf8')),
    compose: composePlatform,
    entries: loaded.entries,
  });
  for (const s of summary) {
    log(`• ${s.platform}: ${s.descriptionOnly} description-only, ${s.covered} covered by an entry`);
  }
  if (problems.length > 0) {
    for (const p of problems) error(`✗ ${p}`);
    if (closing) error(`\n${closing}`);
    return 1;
  }
  log('✓ Every difference from the released schemas is a description or on the exception list.');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main());
}
