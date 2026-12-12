/**
 * field-sensitivity.js — detect sensitive form fields and redact tokened URLs.
 *
 * Docent captures real user actions, including values typed into fields. Some of
 * those values are sensitive (credit-card numbers, SSNs, secrets) and some URLs
 * carry auth tokens — none of which should be persisted into a `.docent.json`.
 * Passwords are already masked at capture (extension `type="password"`, desktop
 * UIA `IsPassword`); this module covers the rest with a SINGLE, shared pattern
 * set so both platforms stay in sync.
 *
 * It is imported by the JS module that each platform routes captured actions
 * through BEFORE they are stored — the extension service worker's
 * `appendSwAction` and the desktop adapter's action stream — so a sensitive value
 * is masked before it ever reaches storage. (The desktop Rust capture layer
 * cannot import modules and keeps the native, signal-based password masking.
 * The extension content script cannot import either: it holds a copy of the
 * patterns, which a test holds equal to these, so that a key pressed on a
 * sensitive element is never written under its own name.)
 *
 * Detection is intentionally CONSERVATIVE. Over-masking a legitimate field
 * (a username, an email, a search box) discards data the user really entered
 * and degrades the fidelity of the captured workflow. We mask only on strong
 * signals: the HTML
 * `autocomplete` payment tokens, and a tight name/id pattern for clearly
 * financial / secret / SSN fields.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

/** The mask substituted for a redacted value (same glyphs as the password mask). */
export const SENSITIVE_MASK = '••••••••';

/**
 * The naming rules (`name_from`) that give the extension's `role_name`
 * locator candidate text the element itself shows: its content, the `value`
 * attribute a button input shows as its face, and a `legend`, `caption` or
 * SVG `title` inside it. On a sensitive element a name from one of these is
 * masked in place; a name by any other rule stays, and none of those holds
 * the element's content. One list for the extension's
 * redaction chokepoint and for the sufficiency lint; the locator-resolution
 * document (LR-24) is its home in the docs.
 */
export const OWN_TEXT_NAME_RULES = ['content', 'value', 'legend', 'caption', 'svg-title'];

/**
 * `autocomplete` tokens (HTML spec) that designate payment fields we always mask.
 * Matched case-insensitively against the full token value. Exported because
 * the extension's recorder holds its own copy of this set and of the name
 * pattern below (a content script cannot import), and a test holds them equal.
 */
export const SENSITIVE_AUTOCOMPLETE = new Set([
  'cc-number',
  'cc-csc',
  'cc-exp',
  'cc-exp-month',
  'cc-exp-year',
]);

/**
 * Tight name/id pattern for clearly sensitive fields. Deliberately narrow —
 * broad terms (`account`, `id`, `code`, `name`, `email`) are EXCLUDED so we never
 * mask a legitimate workflow field.
 */
export const SENSITIVE_NAME_RE =
  /card.?number|cardnum|ccnum|credit.?card|cvv|cvc|csc|ssn|social.?security|routing|iban|sort.?code|account.?number|api.?key|secret|passw|pwd|\botp\b|tax.?id/i;

/**
 * Query-parameter NAMES whose VALUES {@link redactUrl} masks. Matched
 * case-insensitively against the exact param name; other params are preserved so
 * a captured workflow stays replayable. Exported because the extension schema's
 * `action_navigate.url` description enumerates this exact set — a composition
 * test pins the two together so the contract prose cannot drift from the code.
 */
export const SENSITIVE_PARAMS = new Set([
  'token',
  'access_token',
  'id_token',
  'refresh_token',
  'auth',
  'authorization',
  'api_key',
  'apikey',
  'key',
  'secret',
  'client_secret',
  'password',
  'pwd',
  'session',
  'sessionid',
  'sid',
  'otp',
  'code',
  'signature',
  'sig',
  'sso',
]);

/**
 * Report whether a captured field should have its value redacted, from the
 * element's signals. `type === 'password'` is already masked at capture but is
 * honoured here too. Total over missing fields (the desktop UIA element has no
 * `autocomplete`).
 *
 * @param {{ type?: string|null, name?: string|null, id?: string|null, autocomplete?: string|null }} [element]
 * @returns {boolean}
 */
export function isSensitiveField(element) {
  if (!element || typeof element !== 'object') return false;
  const { type, name, id, autocomplete } = element;
  if (typeof type === 'string' && type.toLowerCase() === 'password') return true;
  if (
    typeof autocomplete === 'string' &&
    SENSITIVE_AUTOCOMPLETE.has(autocomplete.trim().toLowerCase())
  ) {
    return true;
  }
  if (typeof name === 'string' && SENSITIVE_NAME_RE.test(name)) return true;
  if (typeof id === 'string' && SENSITIVE_NAME_RE.test(id)) return true;
  return false;
}

/**
 * Decode a query-parameter name for matching: `+` is a space and `%XX` escapes
 * are decoded; a malformed escape leaves the name as written.
 *
 * @param {string} name
 * @returns {string}
 */
function decodeParamName(name) {
  const spaced = name.replace(/\+/g, ' ');
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced;
  }
}

/**
 * Return `url` with the VALUES of known-sensitive query parameters replaced by
 * {@link SENSITIVE_MASK} (URL-encoded), keeping every other byte of the URL as
 * given: only the value text of a matching `name=value` pair changes. A
 * parameter name with no `=` has no value and stays as it is. A non-string or
 * unparseable URL is returned unchanged (best-effort; never throws).
 *
 * @param {string} url
 * @returns {string}
 */
export function redactUrl(url) {
  if (typeof url !== 'string' || url === '') return url;
  try {
    new URL(url);
  } catch {
    return url;
  }
  const start = url.indexOf('?');
  if (start === -1) return url;
  const hash = url.indexOf('#');
  if (hash !== -1 && hash < start) return url;
  const end = hash === -1 ? url.length : hash;
  const mask = encodeURIComponent(SENSITIVE_MASK);
  const pairs = url.slice(start + 1, end).split('&');
  let changed = false;
  const masked = pairs.map((pair) => {
    const eq = pair.indexOf('=');
    if (eq === -1) return pair;
    if (!SENSITIVE_PARAMS.has(decodeParamName(pair.slice(0, eq)).toLowerCase())) return pair;
    changed = true;
    return `${pair.slice(0, eq + 1)}${mask}`;
  });
  return changed ? `${url.slice(0, start + 1)}${masked.join('&')}${url.slice(end)}` : url;
}
