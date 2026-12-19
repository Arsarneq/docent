/**
 * driver-log.js: the input driver's log of every run a test makes
 * (driver/drive.ps1), kept until the test ends, so a failed test reports what
 * the driver sent and saw, also for runs that exited 0: a key that types the
 * wrong thing, or nothing, still exits 0 (docent#1135). Pure, so it is tested
 * anywhere (packages/desktop/tests/unit/driver-log.test.js).
 */

const kept = new WeakMap();
const reported = new WeakSet();

/**
 * Ends one driver run: keeps its log for the test (`testInfo`, none outside a
 * test) and returns it, or throws with the log when the driver stopped early
 * (a non-zero exit).
 */
export function finishDriverRun(testInfo, { status, stdout, stderr, logText }) {
  if (testInfo) {
    if (!kept.has(testInfo)) kept.set(testInfo, []);
    kept.get(testInfo).push(logText);
  }
  if (status !== 0) throw new Error(`drive.ps1: rc ${status}: ${stdout}${stderr}\n${logText}`);
  return logText;
}

/**
 * Prints each kept log of the test, oldest first, and attaches it to the
 * test's results as `driver-log-<n>`. Once per test.
 */
export function reportDriverLogs(testInfo, print = console.log) {
  if (reported.has(testInfo)) return;
  reported.add(testInfo);
  const logs = kept.get(testInfo) ?? [];
  logs.forEach((text, i) => {
    print(`[driver log ${i + 1} of ${logs.length}] ${testInfo.title}\n${text}`);
    testInfo.attachments.push({
      name: `driver-log-${i + 1}`,
      contentType: 'text/plain',
      body: Buffer.from(text, 'utf8'),
    });
  });
}
