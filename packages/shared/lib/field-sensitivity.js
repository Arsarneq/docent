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
 * `autocomplete` tokens (HTML spec) that designate fields we always mask: the
 * payment fields, a password and a one-time code (a password shown with a
 * "show" switch is a text field, and its token still says what it holds).
 * The attribute's value is a list of tokens (a section, an address kind, the
 * field's own token); the field is sensitive when any of them is one of
 * these, case-insensitively. Exported because
 * the extension's recorder holds its own copy of this set and of the name
 * pattern below (a content script cannot import), and a test holds them equal.
 */
export const SENSITIVE_AUTOCOMPLETE = new Set([
  'cc-number',
  'cc-csc',
  'cc-exp',
  'cc-exp-month',
  'cc-exp-year',
  'current-password',
  'new-password',
  'one-time-code',
]);

/**
 * Whether an `autocomplete` value names a sensitive field: one of its
 * whitespace-separated tokens is in {@link SENSITIVE_AUTOCOMPLETE}.
 *
 * @param {unknown} autocomplete
 * @returns {boolean}
 */
export function isSensitiveAutocomplete(autocomplete) {
  if (typeof autocomplete !== 'string') return false;
  return autocomplete
    .toLowerCase()
    .split(/\s+/)
    .some((token) => SENSITIVE_AUTOCOMPLETE.has(token));
}

/**
 * Tight name/id pattern for clearly sensitive fields. Deliberately narrow —
 * broad terms (`account`, `id`, `code`, `name`, `email`) are EXCLUDED so we never
 * mask a legitimate workflow field. A name or id that is itself one of the
 * payment `autocomplete` tokens above matches too, alone or as the last part
 * of a longer name (`billing-cc-exp`), and not where `cc` ends another word
 * (`occ_num`): a platform that cannot read `autocomplete` has the name and
 * the id only. A card's expiry is told by {@link isExpiryName}, and the
 * other names of its number and security code by
 * {@link isCardNumberOrCodeName}. Each alternative is a strong signal that
 * the field holds a secret (core CP-12): a word that only resembles one
 * (`cardNote`, `export`, `scorecard_no`) is not matched.
 */
export const SENSITIVE_NAME_RE =
  /card.?number|cardnum|ccnum|(?:^|[^a-z])cc[-_ ]num(?:ber)?(?![a-z])|credit.?card|cvv|cvc|csc|ssn|social.?security|routing|iban|sort.?code|account.?number|api.?key|secret|passw|pwd|\botp\b|tax.?id/i;

/**
 * The words of a name, id or shown label: split at every character that is
 * not a letter or a digit, at each camelCase hump (`ccExpYY` is `cc exp yy`)
 * and after a run of capitals or digits that a capitalised word follows
 * (`2FACode` is `2fa code`, `OTPCode` is `otp code`), lowercased, each with
 * the digits it ends in left off (`exp_month1` is `exp month`). With
 * `splitAcronyms` false a run of capitals stays joined to the word after
 * it (`CCexp` is `ccexp`, `OTPcode` is `otpcode`); each rule reads a name
 * both ways and holds where either reading holds.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function nameWords(text, splitAcronyms = true) {
  const humps = splitAcronyms
    ? text.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z0-9]+)([A-Z][a-z])/g, '$1 $2')
    : text.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  return humps
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .map((word) => word.replace(/\d+$/, ''))
    .filter(Boolean);
}

/**
 * Whether a name, id or shown label names a card's expiry, read by its
 * words ({@link nameWords}). An expiry word (`exp`, `expiry`, `expiration`,
 * `expire`, `expires`) may be joined to a payment word before it (`ccexp`,
 * `cardexpiry`) and to a date part after it (`expdate`). It names a card's
 * expiry when a payment word (`cc`, `card`, `billing`, `payment`) is joined
 * to it or is the word right before it (`shipping_cc_exp_month`), or when it
 * is the first word and a date part (`date`, `month`, `year`, `mm`, `yy`,
 * `yyyy`, `mmyy`, `yymm`, `yr`, `mo`, `dt`) is joined to it or comes right
 * after it (`exp_month`, `Expiration date`), or when `expiry` or
 * `expiration` is the whole name. Any other word before it says the expiry
 * is of something else (`passport_expiry_date`, `billing_cycle_expiry`), and
 * `exp` alone is not one.
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isExpiryName(text) {
  if (typeof text !== 'string') return false;
  return [true, false].some((split) => {
    const words = nameWords(text, split);
    const payment = /^(?:cc|card|billing|payment)$/;
    const datePart = /^(?:date|month|year|mm|yy|yyyy|mmyy|yymm|yr|mo|dt)$/;
    return words.some((word, i) => {
      const m =
        /^(cc|card|billing|payment)?(exp|expiry|expiration|expire|expires)(date|month|year|mm|yy|yyyy|mmyy|yymm|yr|mo|dt)?$/.exec(
          word,
        );
      if (!m) return false;
      if (m[1] || (i > 0 && payment.test(words[i - 1]))) return true;
      if (i > 0) return false;
      if (m[3] || (words.length > 1 && datePart.test(words[1]))) return true;
      return words.length === 1 && (m[2] === 'expiry' || m[2] === 'expiration');
    });
  });
}

/**
 * Whether a name, id or shown label names a one-time code, read by its words
 * ({@link nameWords}, both ways; a joined `otpcode` or `onetime` taken apart
 * first). The code is `otp`, `totp`, `hotp` or `passcode`; `verification`,
 * `sms`, `mfa`, `2fa` or `authenticator` with `code` or `token` after it;
 * `two` or `multi` with `factor`, an optional `auth` or `authentication`, and
 * then `code` or `token`; or `one` with `time` and then `code`, `password`,
 * `pin` or `passcode`. The words around it judge it both ways: before it no
 * word may name an action on the code or a setting of it (`resend_otp`,
 * `enable_totp`, `Didn't get a verification code?`), while its channel, its
 * length or the field's owner may stand there (`email_verification_code`,
 * `Enter the 6-digit verification code`, `user[otp_attempt]`); after it only
 * what names its part or its control (`otp_token`, `otp_digit_1`,
 * `OtpTextBox`). So a code of something else (`promo_code`, `Time code`,
 * `risk_factor_code`), a setting (`mfa_enabled`) and a button that verifies
 * one (`Verify code`) are not one.
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isOneTimeCodeName(text) {
  if (typeof text !== 'string') return false;
  const actions = [
    'send',
    'resend',
    'sent',
    'enable',
    'enabled',
    'disable',
    'disabled',
    'require',
    'required',
    'use',
    'get',
    'request',
    'generate',
    'didn',
    'verify',
    'reset',
    'new',
  ];
  const after = [
    'code',
    'token',
    'input',
    'field',
    'value',
    'box',
    'text',
    'textbox',
    'edit',
    'line',
    'digit',
    'digits',
    'attempt',
    'entry',
    'verification',
  ];
  const codeOrToken = (w) => w === 'code' || w === 'token';
  return [true, false].some((split) => {
    const words = nameWords(text, split).flatMap((word) => {
      if (word === 'onetime') return ['one', 'time'];
      const joined = /^(otp|totp|hotp|onetime|verification|sms|mfa|2fa)(code|token)$/.exec(word);
      if (!joined) return [word];
      return joined[1] === 'onetime' ? ['one', 'time', joined[2]] : [joined[1], joined[2]];
    });
    const spanAt = (i) => {
      const [w, n1, n2, n3] = [words[i], words[i + 1], words[i + 2], words[i + 3]];
      if (['otp', 'totp', 'hotp', 'passcode'].includes(w)) return 1;
      if (['verification', 'sms', 'mfa', '2fa', 'authenticator'].includes(w) && codeOrToken(n1))
        return 2;
      if ((w === 'two' || w === 'multi') && n1 === 'factor') {
        if (codeOrToken(n2)) return 3;
        if ((n2 === 'auth' || n2 === 'authentication') && codeOrToken(n3)) return 4;
      }
      if (w === 'one' && n1 === 'time' && ['code', 'password', 'pin', 'passcode'].includes(n2))
        return 3;
      return 0;
    };
    return words.some((_, i) => {
      const span = spanAt(i);
      if (!span) return false;
      return (
        !words.slice(0, i).some((w) => actions.includes(w)) &&
        words.slice(i + span).every((w) => after.includes(w))
      );
    });
  });
}

/**
 * Whether a name, id or shown label names a card's number or its security
 * code, read by its words ({@link nameWords}): `card` or `cc` with `no` right
 * after it (`cardNo`, `cc_no`, `Card no.`), `card` with `code` right after it
 * (`cardCode`), `security` with `code` as the last word (`Security code`,
 * `card_security_code`), or `cvn`. A word that only ends in one of them
 * (`scorecard_no`) or a code of something else (`security_code_review`) is
 * not one.
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isCardNumberOrCodeName(text) {
  if (typeof text !== 'string') return false;
  return [true, false].some((split) => {
    const words = nameWords(text, split);
    return words.some((word, i) => {
      const next = words[i + 1];
      if (['cvn', 'cardno', 'ccno', 'cardcode'].includes(word)) return true;
      if ((word === 'card' || word === 'cc') && next === 'no') return true;
      if (word === 'card' && next === 'code') return true;
      if (word === 'securitycode' && i === words.length - 1) return true;
      return word === 'security' && next === 'code' && i + 2 === words.length;
    });
  });
}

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
  if (isSensitiveAutocomplete(autocomplete)) return true;
  if (
    typeof name === 'string' &&
    (SENSITIVE_NAME_RE.test(name) ||
      isExpiryName(name) ||
      isCardNumberOrCodeName(name) ||
      isOneTimeCodeName(name))
  )
    return true;
  if (
    typeof id === 'string' &&
    (SENSITIVE_NAME_RE.test(id) ||
      isExpiryName(id) ||
      isCardNumberOrCodeName(id) ||
      isOneTimeCodeName(id))
  )
    return true;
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
 * The locator strategy whose value is derived from what the element shows,
 * one of the two the schema annotates `x-value-derived` (locator-resolution
 * LR-24); the other is `role_name`, value-derived in its `name` only where
 * its `name_from` is one of {@link OWN_TEXT_NAME_RULES}. Only the extension
 * writes either; no desktop strategy is value-derived.
 */
const VALUE_DERIVED_STRATEGY = 'text';

/**
 * Mask one element description that {@link isSensitiveField} flags, in place:
 * its text nulled, the `redacted` flag set and its value-derived locator
 * entries (a `text` entry's value, a `role_name` entry's name where it is the
 * element's own text) masked with `masked: true`, kept with their match
 * statistics. An
 * element already flagged `redacted` is left as it is.
 *
 * @param {unknown} el
 * @returns {boolean} whether this call masked it
 */
function maskSensitiveElement(el) {
  if (!el || typeof el !== 'object' || el.redacted || !isSensitiveField(el)) return false;
  // The length of a masked text is no part of the file.
  delete el.text_truncated;
  delete el.text_original_length;
  el.text = null;
  el.redacted = true;
  if (Array.isArray(el.locators)) {
    for (const loc of el.locators) {
      if (loc && loc.strategy === VALUE_DERIVED_STRATEGY && typeof loc.value === 'string') {
        loc.value = SENSITIVE_MASK;
        loc.masked = true;
      }
      if (loc && loc.strategy === 'role_name' && OWN_TEXT_NAME_RULES.includes(loc.name_from)) {
        loc.name = SENSITIVE_MASK;
        loc.masked = true;
      }
    }
  }
  return true;
}

/**
 * The masking the extension's storage chokepoint applies to an action, in
 * place (core CP-11; the desktop's applies its own, which also withholds
 * names): each of its element descriptions is judged on its own,
 * the action's `element` and a `drop`'s dragged element (`source_element`).
 * Where the action's element is masked, a `value` the action carries is
 * masked with it.
 *
 * @param {object} action - the action about to be stored; mutated in place
 * @returns {object} the same action
 */
export function maskSensitiveElements(action) {
  if (!action || typeof action !== 'object') return action;
  if (maskSensitiveElement(action.element) && typeof action.value === 'string') {
    action.value = SENSITIVE_MASK;
  }
  maskSensitiveElement(action.source_element);
  return action;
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

/**
 * Return `url` with the VALUE of a known-sensitive name masked where
 * {@link redactUrl} does not look: in the fragment (`#access_token=…`, or a
 * route's own query, `#/route?token=…`), after a `;` or a second `?` in the
 * query, behind a percent-encoded `=`, and as the password of userinfo
 * (`user:secret@host`), and after an encoded separator (`%26`, `%3B`, `%3F`) as in a nested redirect url. Only the value is replaced, with the same mask
 * {@link redactUrl} writes; every other byte is kept. Names are matched
 * case-insensitively after decoding, against {@link SENSITIVE_PARAMS}.
 * A user name with no password is kept. A non-string or unparseable URL is
 * returned unchanged (never throws), and a second run changes nothing.
 *
 * @param {string} url
 * @returns {string}
 */
export function redactUrlSecrets(url) {
  const decodeUrlName = (name) => {
    try {
      return decodeURIComponent(name);
    } catch {
      return name;
    }
  };
  if (typeof url !== 'string' || url === '') return url;
  try {
    new URL(url);
  } catch {
    return url;
  }
  const mask = encodeURIComponent(SENSITIVE_MASK);
  const maskPairs = (text) =>
    text
      .split(/(&|;|\?|%26|%3b|%3f)/i)
      .map((part, i) => {
        if (i % 2 === 1) return part;
        const literal = part.indexOf('=');
        const encoded = part.search(/%3d/i);
        const at = literal !== -1 && (encoded === -1 || literal < encoded) ? literal : encoded;
        if (at === -1) return part;
        if (
          !SENSITIVE_PARAMS.has(
            decodeUrlName(part.slice(0, at))
              .replace(/^[/!#]+/, '')
              .toLowerCase(),
          )
        )
          return part;
        const eqLength = at === literal ? 1 : 3;
        return `${part.slice(0, at + eqLength)}${mask}`;
      })
      .join('');
  const authority = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#\\]*)@/i.exec(url);
  let head = '';
  let rest = url;
  if (authority) {
    const colon = authority[2].indexOf(':');
    const userinfo = colon === -1 ? authority[2] : `${authority[2].slice(0, colon + 1)}${mask}`;
    head = `${authority[1]}${userinfo}@`;
    rest = url.slice(authority[0].length);
  }
  const hash = rest.indexOf('#');
  const beforeHash = hash === -1 ? rest : rest.slice(0, hash);
  const query = beforeHash.indexOf('?');
  const path = query === -1 ? beforeHash : beforeHash.slice(0, query);
  const queryText = query === -1 ? '' : `?${maskPairs(beforeHash.slice(query + 1))}`;
  const fragment = hash === -1 ? '' : `#${maskPairs(rest.slice(hash + 1))}`;
  return `${head}${path}${queryText}${fragment}`;
}
