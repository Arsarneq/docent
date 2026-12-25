/**
 * delete-stale-branches.js — List, and with `--delete` delete, the branches a
 * coding agent or Dependabot left behind.
 *
 * GitHub deletes a branch when its pull request merges. A branch whose pull
 * request closed without a merge, or that never had one, stays. This run finds
 * those: a branch is stale when its name begins with one of `PREFIXES`, no open
 * pull request has it as its head or its base, and its newest entry in GitHub's
 * activity log is at least `MAX_AGE_DAYS` old and names the commit the branch
 * is at. No other branch is ever touched.
 *
 * Everything is read and judged before the first deletion. An answer that
 * cannot be read there means that nothing is deleted. Right before each
 * deletion GitHub is asked once more for an open pull request on that branch,
 * and an answer that cannot be read there ends the run. A deletion holds only
 * while the branch is still at the commit that was judged. A refused one leaves
 * the branch, and the run goes on; one whose outcome is not known ends the run.
 *
 * Exit codes:
 *   0 — every stale branch was listed or, with `--delete`, deleted
 *   1 — a deletion was refused; the other stale branches were still deleted
 *   2 — an answer could not be read, a deletion's outcome is not known, or the
 *       command line was not understood
 *
 * Usage:
 *   GH_TOKEN=... GITHUB_REPOSITORY=owner/repo node scripts/delete-stale-branches.js [--delete]
 */

import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { githubReader } from './check-pin-history.js';

/** The names this run may delete: a closed list. */
export const PREFIXES = ['claude/', 'dependabot/'];
/** How long a branch keeps after its last push. */
export const MAX_AGE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;

const PAGE_SIZE = 100;
/**
 * Past this many pages a list counts as one that could not be read. It ends a
 * read that would never end by itself: 5,000 branches or open pull requests are
 * far beyond what a repository like this one holds.
 */
const MAX_PAGES = 50;

/** An answer this run could not read. */
class ReadError extends Error {}

/** A deletion that was not made: git or GitHub named it as refused. */
export class RefusedError extends Error {}

/** A field of an answer, refused unless it is a string that says something. */
function text(value, what) {
  if (typeof value !== 'string' || value === '') throw new ReadError(`${what} is missing`);
  return value;
}

/** The array one GitHub address answers with. */
async function readList(request, path) {
  let res;
  try {
    res = await request(path);
  } catch (e) {
    throw new ReadError(`GET ${path} failed: ${e.message}`);
  }
  if (res.status !== 200) throw new ReadError(`GET ${path} answered HTTP ${res.status}`);
  if (!Array.isArray(res.body)) throw new ReadError(`GET ${path} answered no list`);
  return res.body;
}

/** A list read page by page, up to its first page that is not full. */
async function readPages(request, path) {
  const all = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const part = await readList(request, `${path}per_page=${PAGE_SIZE}&page=${page}`);
    all.push(...part);
    if (part.length < PAGE_SIZE) return all;
  }
  throw new ReadError(`GET ${path} has more than ${MAX_PAGES} pages`);
}

/** The branch names an open pull request has as its head or its base. */
async function namesInUse(request, repo) {
  const pulls = await readPages(request, `/repos/${repo}/pulls?state=open&`);
  return new Set(
    pulls.flatMap((p) => [
      text(p?.head?.ref, "a pull request's head"),
      text(p?.base?.ref, "a pull request's base"),
    ]),
  );
}

/**
 * Whether an open pull request has this very branch as its head or its base,
 * asked of GitHub by the branch's name: a list read page by page can miss one
 * when another pull request closes meanwhile.
 */
async function isInUse(request, repo, name) {
  const branch = encodeURIComponent(name);
  const owner = encodeURIComponent(`${repo.split('/')[0]}:`);
  for (const filter of [`head=${owner}${branch}`, `base=${branch}`]) {
    const pulls = await readList(request, `/repos/${repo}/pulls?state=open&${filter}`);
    if (pulls.length > 0) return true;
  }
  return false;
}

/** When a branch was last pushed to, and the commit that push left it at. */
async function lastPush(request, repo, name) {
  const ref = `refs/heads/${name}`;
  const path = `/repos/${repo}/activity?ref=${encodeURIComponent(ref)}&direction=desc&per_page=1`;
  const [entry] = await readList(request, path);
  if (entry?.ref !== ref) throw new ReadError(`GET ${path} answered no activity for ${name}`);
  const at = Date.parse(text(entry.timestamp, `the time of the last push to ${name}`));
  if (Number.isNaN(at)) throw new ReadError(`the time of the last push to ${name} is no time`);
  return { at, tip: text(entry.after, `the commit of the last push to ${name}`) };
}

/**
 * Judge every branch with one of the prefixes.
 * @returns {Promise<{ name: string, tip: string, at: number, keep: string | null }[]>}
 *   each with why it stays, or null when it is stale
 */
async function judge({ repo, now, request }) {
  const branches = (await readPages(request, `/repos/${repo}/branches?`)).map((b) => ({
    name: text(b?.name, "a branch's name"),
    tip: text(b?.commit?.sha, "a branch's commit"),
  }));
  const inUse = await namesInUse(request, repo);
  const judged = [];
  for (const { name, tip } of branches) {
    if (!PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    const push = await lastPush(request, repo, name);
    let keep = null;
    if (inUse.has(name)) keep = 'an open pull request uses it';
    else if (push.tip !== tip) keep = `it is at ${tip}, and its last push left it at ${push.tip}`;
    else if (now - push.at < MAX_AGE_DAYS * DAY_MS)
      keep = `its last push is less than ${MAX_AGE_DAYS} days old`;
    judged.push({ name, tip, at: push.at, keep });
  }
  return judged;
}

/**
 * The command line's run, as its exit code.
 * @param {object} seams
 * @param {string[]} seams.args the arguments: none, or `--delete`
 * @param {string} seams.repo the repository, as `owner/name`
 * @param {number} seams.now the time of the run, in ms
 * @param {(path: string) => Promise<{ status: number, body: any }>} seams.request
 *   GitHub's REST reader
 * @param {(name: string, tip: string) => Promise<void>} seams.deleteRef deletes the
 *   branch if it is still at that commit; throws a `RefusedError` when it was not
 *   deleted, and any other error when that is not known
 * @param {(line: string) => void} seams.log
 * @param {(line: string) => void} seams.error
 * @returns {Promise<number>}
 */
export async function main({ args, repo, now, request, deleteRef, log, error }) {
  const deleting = args.includes('--delete');
  const unknown = args.filter((arg) => arg !== '--delete');
  if (unknown.length > 0) {
    error(`✗ unknown argument ${unknown.join(' ')}: this run takes --delete or nothing`);
    return 2;
  }
  let refused = 0;
  let outcome = 'Nothing was deleted.';
  try {
    const judged = await judge({ repo, now, request });
    for (const b of judged.filter((x) => x.keep !== null)) log(`kept ${b.name}: ${b.keep}`);
    const stale = judged.filter((x) => x.keep === null);
    for (const b of stale)
      log(`stale ${b.name}: last push ${new Date(b.at).toISOString()}, at ${b.tip}`);
    log(`${stale.length} stale of ${judged.length} branches named ${PREFIXES.join('… or ')}…`);
    if (!deleting) return 0;
    outcome = 'No further branch is deleted.';
    for (const { name, tip } of stale) {
      if (await isInUse(request, repo, name)) {
        log(`kept ${name}: an open pull request uses it`);
        continue;
      }
      try {
        await deleteRef(name, tip);
        log(`deleted ${name}, which was at ${tip}`);
      } catch (e) {
        if (!(e instanceof RefusedError))
          throw new ReadError(`whether ${name} was deleted is not known: ${e.message}`);
        refused++;
        error(`✗ ${name} was not deleted: ${e.message}`);
      }
    }
  } catch (e) {
    if (!(e instanceof ReadError)) throw e;
    error(`✗ ${e.message}. ${outcome}`);
    return 2;
  }
  return refused > 0 ? 1 : 0;
}

/**
 * Delete a branch by a push that holds only while the branch is at the commit
 * given.
 * @param {object} branch
 * @param {string} branch.url the repository's address
 * @param {string} branch.name
 * @param {string} branch.tip the commit the branch must still be at
 * @param {NodeJS.ProcessEnv} [branch.env] the environment git runs in
 * @throws {RefusedError} when git's report names the push as refused, with why;
 *   any other failure is another error, since the branch may be gone
 */
export function pushDeletion({ url, name, tip, env }) {
  const ref = `refs/heads/${name}`;
  try {
    execFileSync(
      'git',
      ['push', '--porcelain', `--force-with-lease=${ref}:${tip}`, url, `:${ref}`],
      {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch (e) {
    // The report has one line per branch: a `!`, the branch, and why it stands.
    const refusal = /^!\t.*\t(\[(?:remote )?rejected\].*)$/m.exec(e.stdout ?? '');
    if (refusal) throw new RefusedError(refusal[1], { cause: e });
    throw new Error(String(e.stderr || e.message).trim(), { cause: e });
  }
}

/* c8 ignore start -- CLI wrapper: main() and pushDeletion() are unit-tested;
 * this glue binds them to the network, the token and the process. */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { GH_TOKEN: token = '', GITHUB_REPOSITORY: repo = '' } = process.env;
  // The token reaches git through the environment, so no argument, address or
  // log line holds it.
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  };
  process.exitCode = await main({
    args: process.argv.slice(2),
    repo,
    now: Date.now(),
    request: githubReader({ token }),
    deleteRef: async (name, tip) =>
      pushDeletion({ url: `https://github.com/${repo}.git`, name, tip, env }),
    log: (line) => console.log(line),
    error: (line) => console.error(line),
  });
}
/* c8 ignore stop */
