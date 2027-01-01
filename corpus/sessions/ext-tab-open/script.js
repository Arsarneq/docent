/**
 * Context establishment: the user clicks a target=_blank link and the browser
 * opens its destination in a new tab. The click is the session's only input;
 * why the driver makes no tab switch or close:
 * docs/verification/scripted-truth-corpus.md, Out of scripted reach.
 * b.html is a DISTINCT URL from a.html — the frame-ready probe is keyed per
 * URL and must never see two live tabs share one.
 */
export default async function run({ page, sessionUrl, frameReadySince }) {
  const before = Date.now();
  await page.click('#open-b');
  await frameReadySince(sessionUrl('b.html'), before);
}
