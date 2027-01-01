/**
 * governance-data.js — the data access the governance checks share: the clause
 * registry's path, the refusal a bad read raises, the loader that turns the
 * committed file into rows, and the tree reader whose answer says which of the
 * things a read can find it found.
 *
 * This module is deliberately lean, on the principle it is the home of: a
 * command line's import closure must not inherit parsers or heavy modules it
 * does not use. This module imports node builtins and nothing else, so a check
 * that wants only the registry's data takes it from here and inherits exactly
 * that, rather than the markdown parser the registry check needs for its own
 * legs. A module that is itself builtins-only is WITHIN the principle: importing
 * one adds no closure to inherit, so the principle is about what a closure
 * carries, never about how many modules it names.
 *
 * It is data access, not a check — it has no CLI and holds nothing on its own.
 * What each consumer does with what it reads stays that check's own subject.
 *
 * One path here belongs to no governance file: the Rust version file's, which
 * the CI checks that read it take from this module because each of them loads
 * it already.
 *
 * Two neighbours a reader arriving here will want. The AREA MAP's loader is
 * deliberately not here: it lives with its own check
 * ([`check-area-map.js`](./check-area-map.js)), whose own imports are node
 * builtins plus the shared tracked-file reader — itself builtins-only — so a
 * command line loading the map through it still inherits no parser or heavy
 * module it does not use, and moving the loader would buy nothing and cost a
 * redirection. And this module has no suite of its own — its pins sit beside
 * the consumers that exercise it, in
 * `packages/shared/tests/unit/check-clause-registry.test.js` (the loader family
 * and the discriminated reader's contract).
 */

import { readFileSync } from 'node:fs';

/**
 * Repo-relative path of the clause registry. Every check that reads the
 * registry takes this constant rather than restating the literal, so the path
 * a check names in its output is the path it read.
 */
export const REGISTRY_PATH = 'docs/clause-registry.json';

/**
 * Repo-relative path of the file that names the Rust version. rustup sets the
 * name; every check that reads the file, or holds another file to it, takes
 * this constant rather than restating the literal.
 */
export const RUST_VERSION_FILE = 'rust-toolchain.toml';

/** `name` of the refusal {@link loadRegistry} raises on a file that is not the registry. */
export const REGISTRY_INPUT_ERROR_NAME = 'ClauseRegistryInputError';

/** What the registry is read for, stated on every refusal its read can raise. */
const REGISTRY_READ_FOR =
  `every clause row a consumer reads there (the doc that states the clause, how it is ` +
  `verified, and what it cites) is read from this file, so restore it before any clause ` +
  `can be held`;

/**
 * The refusal {@link loadRegistry} raises when the committed registry cannot be
 * turned into rows — whether the file could not be read at all or its text is
 * not JSON. Its message is the complete verdict — the file, which of the two it
 * was, the underlying reason, and what every consumer reads there — so a caller
 * prints the message as its own red without re-deriving anything, and `name`
 * identifies the refusal without depending on a shared class instance.
 */
export class ClauseRegistryInputError extends Error {
  /** @param {string} problem what the file turned out to be, with its underlying reason */
  constructor(problem) {
    super(`✗ ${REGISTRY_PATH} ${problem} — ${REGISTRY_READ_FOR}`);
    this.name = REGISTRY_INPUT_ERROR_NAME;
    this.problem = problem;
  }
}

/**
 * Read the registry from disk and parse it — the step that turns the committed
 * file into the rows the command lines that load it through here read. The read
 * is inside the guarded region with the parse: a file that cannot be read at all
 * and a file whose text is not JSON are both refused with a named verdict about
 * the check's own input, each saying which of the two it was. Holding both in
 * one home is what keeps the command lines that load the registry through this
 * loader from answering a broken file differently. The read seam is a parameter
 * so the decision can be exercised without touching the tree.
 * @param {(path: string) => string} [read] how the file's text is read
 * @throws {ClauseRegistryInputError} when the file cannot be read, or its text is not JSON
 * @returns {any} the parsed registry
 */
export function loadRegistry(read = (p) => readFileSync(p, 'utf8')) {
  let text;
  try {
    text = read(REGISTRY_PATH);
  } catch (err) {
    throw new ClauseRegistryInputError(`could not be read — ${err.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new ClauseRegistryInputError(`does not read as JSON — ${err.message}`);
  }
}

/**
 * The refusal posture every command line that loads the registry through this
 * home shares, in one home so they cannot answer differently: a file that does
 * not read as the registry is breakage on the check's own input, so the caller
 * prints the refusal's own message and ends on the caller's own exit code
 * (exit 2), which is what keeps machinery breakage apart from a doctrine that
 * drifted (exit 1); anything else it caught is rethrown untouched. The printing
 * and exiting seams are parameters so the decision can be exercised without
 * ending the process.
 * @param {unknown} err the error a caller caught around the registry read
 * @param {object} [io] the print and exit seams
 * @param {(message: string) => void} [io.error] where the refusal is printed
 * @param {(code: number) => void} [io.exit] how the run ends
 * @throws {unknown} whatever it was handed, when that is not the refusal
 * @returns {void}
 */
export function refuseOnRegistryError(
  err,
  { error = (m) => console.error(m), exit = (c) => process.exit(c) } = {},
) {
  if (err?.name !== REGISTRY_INPUT_ERROR_NAME) throw err;
  error(err.message);
  exit(2);
}

/**
 * Read a file for a check that reads many of them, discriminating the three
 * answers a read has: the file's text, `''` for a file that is there and empty,
 * and `null` for one that could not be read at all. The three are distinct at
 * the boundary because a consumer's diagnosis differs — an empty surface is a
 * document that lost its content, an unreadable one is a file the tree cannot
 * hand over, and a reader that answers `''` to both makes the second
 * indistinguishable from the first for every guard downstream.
 *
 * A check whose whole run depends on one file refuses loudly instead (the
 * registry's loader above is the model); this reader is for the checks that
 * read a surface at a time and report per surface.
 * @param {string} path the path to read, as the caller resolves it
 * @returns {string | null} the text, or `null` when the file could not be read
 */
export function readTextOrNull(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * The reader of files as the commit a change branched from holds them: the
 * merge base of a ref and HEAD.
 * @param {(args: string[]) => string} git runs git with the arguments and returns its output; throws when git fails
 * @param {string} baseRef the ref the change is compared with
 * @returns {(path: string) => string | null} a repo-relative path's text at the base, or null when the base lacks it
 * @throws {Error} naming the ref, when git finds no merge base of it and HEAD
 */
export function baseFileReader(git, baseRef) {
  let base;
  try {
    base = git(['merge-base', baseRef, 'HEAD']).trim();
  } catch (e) {
    throw new Error(`no merge base of ${baseRef} and HEAD`, { cause: e });
  }
  return (rel) => {
    try {
      return git(['show', `${base}:${rel}`]);
    } catch {
      return null;
    }
  };
}

/**
 * What a list of grown passages is headed with, on the log and in the job
 * summary: the list does not fail, what to do with it, and where the rules stand.
 */
export const GROWTH_HEADING =
  'This does not fail. Hold each to the rules for writing docs (docs/guides/docs-governance.md, Writing docs).';

/**
 * A value as the text of a markdown table cell in a job summary.
 * @param {unknown} value the value to show
 * @returns {string} its text, a backslash and a pipe escaped
 */
export function summaryCell(value) {
  // The backslash first, so one that stands before a pipe cannot undo the pipe's escape.
  return String(value).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}
