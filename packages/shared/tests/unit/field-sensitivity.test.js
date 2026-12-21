/**
 * field-sensitivity.test.js — unit tests for the shared sensitive-field /
 * URL-redaction utility. Pins both the masking behaviour and — just as
 * importantly for capture fidelity — the NON-masking of legitimate fields.
 *
 * This file is part of Docent.
 * Licensed under the GNU General Public License v3.0
 * See LICENSE in the project root for license information.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  isSensitiveField,
  maskSensitiveElements,
  redactUrl,
  redactUrlSecrets,
  SENSITIVE_MASK,
} from '../../lib/field-sensitivity.js';

describe('isSensitiveField — masks on strong signals', () => {
  it('password type is sensitive', () => {
    assert.equal(isSensitiveField({ type: 'password' }), true);
    assert.equal(isSensitiveField({ type: 'PASSWORD' }), true);
  });

  it('payment autocomplete tokens are sensitive', () => {
    for (const ac of ['cc-number', 'cc-csc', 'cc-exp', 'cc-exp-month', 'cc-exp-year']) {
      assert.equal(isSensitiveField({ autocomplete: ac }), true, ac);
      assert.equal(isSensitiveField({ autocomplete: ac.toUpperCase() }), true, ac);
    }
  });

  it('clearly-financial / secret / SSN name or id patterns are sensitive', () => {
    for (const v of [
      'credit_card_number',
      'cardNumber',
      'card-number',
      'ccnum',
      'cvv',
      'cvc',
      'csc',
      'ssn',
      'user_ssn',
      'social_security',
      'routingNumber',
      'iban',
      'api_key',
      'client_secret',
      'otp',
      'tax_id',
    ]) {
      assert.equal(isSensitiveField({ name: v }), true, `name=${v}`);
      assert.equal(isSensitiveField({ id: v }), true, `id=${v}`);
    }
  });
});

describe('isSensitiveField — a field named by a payment token', () => {
  // A platform that cannot read `autocomplete` has the field's name and id
  // only, and a page often gives a payment field the token as both.
  it('regression_noissue_a_name_or_id_that_is_a_payment_token_is_sensitive', () => {
    for (const v of [
      'cc-number',
      'cc_number',
      'CC-Number',
      'cc number',
      'billing-cc-num',
      'cc-csc',
      'cc-exp',
      'cc_exp',
      'cc-exp-month',
      'cc_exp_year',
      'billing-cc-exp',
      'shipping_cc_exp_month',
      'ccExp',
    ]) {
      assert.equal(isSensitiveField({ name: v }), true, `name=${v}`);
      assert.equal(isSensitiveField({ id: v }), true, `id=${v}`);
    }
  });

  it('a name that only begins like a payment token is not masked', () => {
    for (const v of [
      'cc',
      'cc-email',
      'cc-expand',
      'ccexplain',
      'cc-list',
      'cc-numbering',
      'cc-numeric',
    ]) {
      assert.equal(isSensitiveField({ name: v, id: v }), false, v);
    }
  });

  it('a name in which cc ends a longer word is not masked', () => {
    for (const v of ['occ_num', 'succ_num', 'bcc-num', 'Bcc number', 'tcc-numeric', 'succexp']) {
      assert.equal(isSensitiveField({ name: v, id: v }), false, v);
    }
  });
});

describe('isSensitiveField — the autocomplete value is a list of tokens', () => {
  it('regression_noissue_a_payment_token_among_the_autocomplete_tokens_is_sensitive', () => {
    for (const ac of [
      'billing cc-number',
      'section-card billing cc-exp',
      'shipping  cc-csc',
      'SECTION-A Billing CC-Exp-Month',
      'cc-number webauthn',
      'billing\tcc-exp-year',
    ]) {
      assert.equal(isSensitiveField({ autocomplete: ac }), true, ac);
    }
  });

  it('regression_noissue_a_password_or_one_time_code_token_is_sensitive', () => {
    // A password shown with a "show" switch is a text field; its token still says what it holds.
    for (const ac of [
      'current-password',
      'new-password',
      'one-time-code',
      'section-a new-password',
    ]) {
      assert.equal(isSensitiveField({ type: 'text', autocomplete: ac }), true, ac);
    }
  });

  it('other tokens beside a section or an address kind are not masked', () => {
    for (const ac of [
      'billing street-address',
      'section-cc-number email',
      'shipping postal-code',
      'cc-name',
      'billing cc-type',
      'off',
      'on',
    ]) {
      assert.equal(isSensitiveField({ autocomplete: ac }), false, ac);
    }
  });
});

describe('isSensitiveField — more names of a payment field', () => {
  it('regression_noissue_expiry_security_code_and_card_no_names_are_sensitive', () => {
    for (const v of [
      'cardExpiry',
      'card-expiry',
      'card_exp',
      'expiry',
      'expiryDate',
      'expiration',
      'expiration-month',
      'exp-date',
      'exp_month',
      'cc-exp-mm',
      'cc_exp_yy',
      'securityCode',
      'security-code',
      'cardNo',
      'card-no',
      'card_no',
    ]) {
      assert.equal(isSensitiveField({ name: v }), true, `name=${v}`);
      assert.equal(isSensitiveField({ id: v }), true, `id=${v}`);
    }
  });

  it('names that only resemble them are not masked', () => {
    for (const v of [
      'experience',
      'export',
      'expand',
      'explanation',
      'expected_date',
      'cardNote',
      'card-notes',
      'postcard-node',
    ]) {
      assert.equal(isSensitiveField({ name: v, id: v }), false, v);
    }
  });
});

describe('isSensitiveField — an expiry is told by the words of the name', () => {
  // Strong signals only (core CP-12): an expiry word with a payment word
  // before it or a date part after it, or an expiry word that is the whole
  // name. The words are read across separators, brackets and camelCase.
  it('regression_noissue_an_expiry_named_in_camelcase_in_brackets_or_with_a_longer_date_part_is_sensitive', () => {
    for (const v of [
      'billingExpiry',
      'paymentExpDate',
      'ccExpiry',
      'ccExpDate',
      'ccExpYY',
      'billingCcExp',
      'CCExp',
      'payment[exp_month]',
      'order[cc_exp]',
      'billing[cc_exp_month]',
      'card[exp_month]',
      'exp_mmyy',
      'expiryMMYY',
      'exp-yyyy',
      'expiry_yyyy',
      'exp_mm_yy',
      'expMonthYear',
      'ccexp',
      'cardexpiry',
      'expdate',
    ]) {
      assert.equal(isSensitiveField({ name: v }), true, `name=${v}`);
      assert.equal(isSensitiveField({ id: v }), true, `id=${v}`);
    }
  });

  it('regression_noissue_a_shown_label_of_an_expiry_is_sensitive', () => {
    // The desktop reads the shown label as the name.
    for (const v of ['Expiration Date:', 'Expiry date (MM/YY)', 'Expiration date *', 'Exp. date']) {
      assert.equal(isSensitiveField({ name: v }), true, v);
    }
  });

  it('regression_noissue_exp_without_a_payment_word_or_a_date_part_is_not_masked', () => {
    for (const v of [
      'exp',
      'years_exp',
      'min_exp',
      'work-exp',
      'player exp',
      'scorecard_export',
      'cardExpand',
      'card-explorer',
      'dashcard_expires',
      'Card expanded',
      'Subscription expiry',
    ]) {
      assert.equal(isSensitiveField({ name: v, id: v }), false, v);
    }
  });
});

describe('isSensitiveField — a payment word names the field only beside its detail', () => {
  it('regression_noissue_an_expiry_word_after_another_kind_of_word_is_not_masked', () => {
    for (const v of [
      'passport_expiry_date',
      'license_exp_date',
      'Certificate expiry date',
      'product_expiration_date',
      'trial_expiration_month',
      'Subscription expiry date',
      'Sort by expiration date',
      'billing_cycle_expiry',
      'payment_link_expiry',
      'store_credit_expiry',
      'credit_limit_exp_date',
    ]) {
      assert.equal(isSensitiveField({ name: v, id: v }), false, v);
    }
  });

  it('regression_noissue_card_no_and_security_code_inside_other_words_are_not_masked', () => {
    for (const v of [
      'scorecard_no',
      'Postcard no.',
      'discard_no',
      'securityCodeOfConduct',
      'security_code_review',
      'Run Security Code Analysis',
    ]) {
      assert.equal(isSensitiveField({ name: v, id: v }), false, v);
    }
  });

  it('regression_noissue_more_spellings_of_an_expiry_a_card_number_and_a_card_code_are_sensitive', () => {
    for (const v of [
      'exp_month1',
      'exp2Month',
      'expMonth1',
      'cardExpiry2',
      'ccexp2',
      'expire_month',
      'expire_year',
      'card_expire',
      'cardExpires',
      'exp_yr',
      'expYr',
      'exp_mo',
      'exp_dt',
      'shipping_cc_exp_month',
      'billingCardNo',
      'Card no.',
      'Security code',
      'card_security_code',
      'cc_no',
      'ccNo',
      'cc-no',
      'cardCode',
      'card_code',
      'cvn',
      'cvn2',
    ]) {
      assert.equal(isSensitiveField({ name: v }), true, `name=${v}`);
      assert.equal(isSensitiveField({ id: v }), true, `id=${v}`);
    }
  });
});

describe('isSensitiveField — a one-time code is told by the words of the name', () => {
  it('regression_noissue_a_field_named_for_a_one_time_code_is_sensitive', () => {
    for (const v of [
      'otp_code',
      'otpCode',
      'otp_input',
      'totp',
      'totp_code',
      'hotp',
      'verificationCode',
      'verification_code',
      'Verification code',
      'smsCode',
      'sms-code',
      'mfa_code',
      'mfaCode',
      '2fa_code',
      'twoFactorCode',
      'authenticatorCode',
      'one-time-code',
      'oneTimePassword',
      'One-time code',
      'passcode',
    ]) {
      assert.equal(isSensitiveField({ name: v }), true, `name=${v}`);
      assert.equal(isSensitiveField({ id: v }), true, `id=${v}`);
    }
  });

  it('regression_noissue_other_codes_and_settings_of_a_one_time_code_are_not_masked', () => {
    for (const v of [
      'promo_code',
      'zip_code',
      'country_code',
      'Coupon code',
      'discount_code',
      'verification_status',
      'verification_code_sent',
      'sms_opt_in',
      'mfa_enabled',
      'mfaMethod',
      'smsCodeResend',
      'code',
      'Postal code',
    ]) {
      assert.equal(isSensitiveField({ name: v, id: v }), false, v);
    }
  });
});

describe('isSensitiveField — a one-time code is judged by the words on both sides', () => {
  it('regression_noissue_capitalised_joined_and_framework_names_of_a_one_time_code_are_sensitive', () => {
    for (const v of [
      '2FA code',
      '2FA_Code',
      '2FACode',
      'Enter 2FA code',
      'OTPCode',
      'TOTPCode',
      'txtOTPCode',
      'otpcode',
      'Otpcode',
      'onetimecode',
      'onetime_code',
      'user[otp_attempt]',
      'user_otp_attempt',
      'otp_token',
      'token-otp_token',
      'mfa_token',
      'mfaToken',
      'totp_token',
      'otp_digit_1',
      'OtpTextBox',
      'VerificationCodeTextBox',
      'Enter the verification code',
    ]) {
      assert.equal(isSensitiveField({ name: v }), true, `name=${v}`);
      assert.equal(isSensitiveField({ id: v }), true, `id=${v}`);
    }
  });

  it('regression_noissue_a_time_code_a_factor_code_and_an_action_on_a_one_time_code_are_not_masked', () => {
    for (const v of [
      'Time code',
      'time_code',
      'timeCode',
      'timecode',
      'start_timecode',
      'Start Timecode',
      'Employee time code',
      'risk_factor_code',
      'factorCode',
      'resendSmsCode',
      'send_verification_code',
      'sendOtp',
      'resend_otp',
      'enable_totp',
      'require_otp',
      'use_passcode',
      "Didn't get a verification code?",
    ]) {
      assert.equal(isSensitiveField({ name: v, id: v }), false, v);
    }
  });
});

describe('isSensitiveField — a one-time code with its qualifiers, and acronyms joined to a word', () => {
  it('regression_noissue_a_one_time_code_named_with_its_channel_length_or_kind_is_sensitive', () => {
    for (const v of [
      'sms_otp',
      'smsOtp',
      'email_otp',
      'emailOtp',
      'phone_otp',
      'mfa_otp',
      'sms_verification_code',
      'smsVerificationCode',
      'email_verification_code',
      'phoneVerificationCode',
      'SMS verification code',
      '2FA verification code',
      'otp_verification_code',
      'One-time passcode',
      'Enter your one-time passcode',
      'two_factor_auth_code',
      'Two-factor authentication code',
      'Enter the 6-digit verification code',
      'Verification code (6 digits)',
    ]) {
      assert.equal(isSensitiveField({ name: v }), true, v);
    }
  });

  it('regression_noissue_an_acronym_joined_to_a_lowercase_word_is_read_both_ways', () => {
    for (const v of [
      'CCexp',
      'CCno',
      'CCexpMonth',
      'OTPcode',
      'SMScode',
      'MFAcode',
      'TOTPcode',
      'exp1MM',
      'cvn2CODE',
    ]) {
      assert.equal(isSensitiveField({ name: v }), true, v);
    }
  });

  it('regression_noissue_a_verify_button_is_not_masked', () => {
    for (const v of ['verifyCode', 'verify-code', 'Verify code', 'verify_token']) {
      assert.equal(isSensitiveField({ name: v, id: v }), false, v);
    }
  });
});

// Every name the review rounds of these rules listed, with the answer they
// were ruled to give: a later change that undoes one of them fails here.
const REVIEWED_NAMES_MASKED = [
  'billingExpiry',
  'paymentExpDate',
  'ccExpiry',
  'ccExpDate',
  'ccExpYY',
  'billingCcExp',
  'payment[exp_month]',
  'order[cc_exp]',
  'billing[cc_exp_month]',
  'card[exp_month]',
  'exp_mmyy',
  'expiryMMYY',
  'exp-yyyy',
  'expiry_yyyy',
  'exp_mm_yy',
  'expMonthYear',
  'Expiration Date:',
  'Expiry date (MM/YY)',
  'Expiration date *',
  'Exp. date',
  'cardCode',
  'card_code',
  'cvn',
  'ccNo',
  'cc_no',
  'cc-no',
  'exp_month1',
  'expMonth1',
  'cardExpiry2',
  'ccexp2',
  'expire_month',
  'expire_year',
  'card_expire',
  'cardExpires',
  'exp_yr',
  'expYr',
  'exp_mo',
  'exp_dt',
  'password_expiry_date',
  'otp_code',
  'otpCode',
  'verificationCode',
  'smsCode',
  'totp',
  'mfa_code',
  '2FA code',
  '2FA_Code',
  '2FACode',
  'Enter 2FA code',
  'OTPCode',
  'TOTPCode',
  'txtOTPCode',
  'otpcode',
  'Otpcode',
  'onetimecode',
  'onetime_code',
  'user[otp_attempt]',
  'user_otp_attempt',
  'otp_token',
  'token-otp_token',
  'mfa_token',
  'mfaToken',
  'totp_token',
  'otp_digit_1',
  'OtpTextBox',
  'VerificationCodeTextBox',
  'otpLineEdit',
  'sms_otp',
  'smsOtp',
  'email_otp',
  'emailOtp',
  'phone_otp',
  'mfa_otp',
  'sms_verification_code',
  'smsVerificationCode',
  'email_verification_code',
  'phoneVerificationCode',
  'SMS verification code',
  '2FA verification code',
  'otp_verification_code',
  'One-time passcode',
  'Enter your one-time passcode',
  'two_factor_auth_code',
  'Two-factor authentication code',
  'Enter the 6-digit verification code',
  'Verification code (6 digits)',
  'CCexp',
  'CCno',
  'CCexpMonth',
  'OTPcode',
  'SMScode',
  'MFAcode',
  'TOTPcode',
  'exp1MM',
  'cvn2CODE',
];
const REVIEWED_NAMES_NOT_MASKED = [
  'years_exp',
  'min_exp',
  'work-exp',
  'player exp',
  'scorecard_export',
  'cardExpand',
  'card-explorer',
  'dashcard_expires',
  'Card expanded',
  'passport_expiry_date',
  'license_exp_date',
  'Certificate expiry date',
  'product_expiration_date',
  'trial_expiration_month',
  'Subscription expiry date',
  'Sort by expiration date',
  'billing_cycle_expiry',
  'payment_link_expiry',
  'store_credit_expiry',
  'credit_limit_exp_date',
  'scorecard_no',
  'Postcard no.',
  'discard_no',
  'securityCodeOfConduct',
  'security_code_review',
  'Run Security Code Analysis',
  'Time code',
  'time_code',
  'timeCode',
  'timecode',
  'start_timecode',
  'Start Timecode',
  'Employee time code',
  'risk_factor_code',
  'factorCode',
  'resendSmsCode',
  'send_verification_code',
  'sendOtp',
  'resend_otp',
  'enable_totp',
  'require_otp',
  'use_passcode',
  "Didn't get a verification code?",
  'verifyCode',
  'verify-code',
  'Verify code',
];

describe('isSensitiveField — every name the reviews listed keeps its ruled answer', () => {
  it('regression_noissue_the_reviewed_names_that_are_masked_stay_masked', () => {
    for (const v of REVIEWED_NAMES_MASKED) {
      assert.equal(isSensitiveField({ name: v }), true, `name=${v}`);
      assert.equal(isSensitiveField({ id: v }), true, `id=${v}`);
    }
  });

  it('regression_noissue_the_reviewed_names_that_are_not_masked_stay_unmasked', () => {
    for (const v of REVIEWED_NAMES_NOT_MASKED) {
      assert.equal(isSensitiveField({ name: v, id: v }), false, v);
    }
  });
});

describe('isSensitiveField — does NOT over-mask legitimate fields', () => {
  it('common non-sensitive fields are not masked', () => {
    for (const v of [
      'username',
      'email',
      'search',
      'firstName',
      'lastName',
      'phone',
      'address',
      'country_code',
      'promo_code',
      'account_holder',
      'quantity',
      'comment',
    ]) {
      assert.equal(isSensitiveField({ name: v, id: v }), false, v);
    }
  });

  it('non-payment autocomplete tokens are not masked', () => {
    for (const ac of ['email', 'name', 'username', 'tel', 'street-address']) {
      assert.equal(isSensitiveField({ autocomplete: ac }), false, ac);
    }
  });

  it('absent / malformed input is not sensitive', () => {
    assert.equal(isSensitiveField(), false);
    assert.equal(isSensitiveField(null), false);
    assert.equal(isSensitiveField({}), false);
    assert.equal(isSensitiveField({ type: null, name: null, id: null }), false);
  });
});

describe('redactUrl — masks sensitive query params, preserves the rest', () => {
  it('masks a known-sensitive param value and keeps others', () => {
    const out = redactUrl('https://app.example.com/reset?token=abc123&productId=9');
    assert.ok(!out.includes('abc123'), 'token value removed');
    assert.ok(out.includes('productId=9'), 'non-sensitive param preserved');
  });

  it('matches param names case-insensitively', () => {
    const out = redactUrl('https://x.test/a?Token=secret&Session=zzz');
    assert.ok(!out.includes('secret'));
    assert.ok(!out.includes('zzz'));
  });

  it('masks several auth-ish params', () => {
    const out = redactUrl('https://x.test/cb?access_token=a&id_token=b&sig=c&q=keep');
    for (const leak of ['=a', '=b', '=c']) assert.ok(!out.includes(leak), leak);
    assert.ok(out.includes('q=keep'));
  });

  it('leaves a URL with no sensitive params byte-identical', () => {
    const url = 'https://x.test/page?productId=9&page=2';
    assert.equal(redactUrl(url), url);
  });

  const M = encodeURIComponent(SENSITIVE_MASK);

  it('keeps every other byte of the URL as captured when a parameter is masked', () => {
    const cases = [
      ['https://x.test/a?q=a%20b&token=1&x=%7E', `https://x.test/a?q=a%20b&token=${M}&x=%7E`],
      [
        'https://x.test/a?e=a%2Bb&sid=z&u=%E2%82%AC',
        `https://x.test/a?e=a%2Bb&sid=${M}&u=%E2%82%AC`,
      ],
      ['https://x.test/a?q=a+b&key=1#frag?token=2', `https://x.test/a?q=a+b&key=${M}#frag?token=2`],
      ['https://x.test/a?flag&token=1&empty=', `https://x.test/a?flag&token=${M}&empty=`],
    ];
    for (const [input, expected] of cases) assert.equal(redactUrl(input), expected, input);
  });

  it('masks every repeated sensitive pair, never collapsing them', () => {
    assert.equal(
      redactUrl('https://x.test/a?token=1&q=2&token=3'),
      `https://x.test/a?token=${M}&q=2&token=${M}`,
    );
  });

  it('matches a parameter name after its escapes are decoded', () => {
    assert.equal(redactUrl('https://x.test/a?to%6Ben=abc'), `https://x.test/a?to%6Ben=${M}`);
  });

  it('keeps a value that holds an equals sign whole in the mask', () => {
    assert.equal(redactUrl('https://x.test/a?code=a=b&q=1'), `https://x.test/a?code=${M}&q=1`);
  });

  it('reads no query before a fragment that holds the question mark', () => {
    const url = 'https://x.test/a#frag?token=2';
    assert.equal(redactUrl(url), url);
  });

  it('keeps a name with a malformed escape and still masks the pairs beside it', () => {
    assert.equal(redactUrl('https://x.test/a?%zz=1&token=2'), `https://x.test/a?%zz=1&token=${M}`);
  });

  it('leaves a URL with no query as captured', () => {
    const url = 'https://x.test/a/token=1';
    assert.equal(redactUrl(url), url);
  });

  it('leaves a sensitive name with no value as captured', () => {
    assert.equal(redactUrl('https://x.test/a?token&q=1'), 'https://x.test/a?token&q=1');
  });

  it('returns non-URL / empty input unchanged', () => {
    assert.equal(redactUrl('not a url'), 'not a url');
    assert.equal(redactUrl(''), '');
    assert.equal(redactUrl(null), null);
  });

  it('uses the shared mask glyphs for the redacted value', () => {
    const out = redactUrl('https://x.test/a?token=abc');
    // The mask is URL-encoded in the query string; the raw token is gone.
    assert.ok(!out.includes('abc'));
    assert.ok(out.includes(encodeURIComponent(SENSITIVE_MASK)) || out.includes(SENSITIVE_MASK));
  });
});

// The masking both platforms' storage chokepoints apply (core CP-11): every
// element description of an action is judged on its own, the action's element
// and a drop's dragged element alike.
describe('maskSensitiveElements — each element of an action is judged on its own', () => {
  const plain = () => ({
    tag: 'DIV',
    id: 'bin',
    name: null,
    type: null,
    text: 'Drop here',
    selector: '#bin',
    locators: [
      { strategy: 'id', value: 'bin' },
      { strategy: 'text', value: 'Drop here' },
    ],
  });
  // Flagged by its id, its secret shown as its text.
  const secret = () => ({
    tag: 'SPAN',
    id: 'api_key',
    name: null,
    type: null,
    text: 'sk-live-0123456789',
    selector: '#api_key',
    locators: [
      { strategy: 'id', value: 'api_key' },
      { strategy: 'text', value: 'sk-live-0123456789', match_count: 1, match_index: 0 },
    ],
  });
  const maskedSecret = () => ({
    ...secret(),
    text: null,
    redacted: true,
    locators: [
      { strategy: 'id', value: 'api_key' },
      { strategy: 'text', value: SENSITIVE_MASK, masked: true, match_count: 1, match_index: 0 },
    ],
  });
  const drop = (element, sourceElement) => ({
    type: 'drop',
    element,
    source_element: sourceElement,
  });

  it('masks a flagged element and the value the action carries', () => {
    const out = maskSensitiveElements({
      type: 'type',
      element: secret(),
      value: 'sk-live-0123456789',
    });
    assert.deepEqual(out, { type: 'type', element: maskedSecret(), value: SENSITIVE_MASK });
  });

  it('masks a flagged element that is no field', () => {
    const button = { ...secret(), tag: 'BUTTON', type: 'button' };
    const out = maskSensitiveElements({ type: 'click', element: button });
    assert.deepEqual(out.element, { ...maskedSecret(), tag: 'BUTTON', type: 'button' });
  });

  it('leaves an element the detection does not flag as described', () => {
    const out = maskSensitiveElements({ type: 'type', element: plain(), value: 'kept' });
    assert.deepEqual(out, { type: 'type', element: plain(), value: 'kept' });
  });

  it('leaves an element already flagged redacted, and the value beside it, as they are', () => {
    const field = { tag: 'INPUT', id: 'pw', type: 'password', text: null, redacted: true };
    const out = maskSensitiveElements({ type: 'type', element: { ...field }, value: 'as sent' });
    assert.deepEqual(out, { type: 'type', element: field, value: 'as sent' });
  });

  it("masks a drop's flagged dragged element and keeps the drop target's own judgment", () => {
    const out = maskSensitiveElements(drop(plain(), secret()));
    assert.deepEqual(out, drop(plain(), maskedSecret()));
  });

  it("masks a drop's flagged target and keeps the dragged element's own judgment", () => {
    const out = maskSensitiveElements(drop(secret(), plain()));
    assert.deepEqual(out, drop(maskedSecret(), plain()));
  });

  it("drops the length marks of a masked element's text, the dragged element's too", () => {
    const cut = () => ({ ...secret(), text_truncated: true, text_original_length: 4096 });
    const out = maskSensitiveElements(drop(cut(), cut()));
    assert.deepEqual(out, drop(maskedSecret(), maskedSecret()));
  });

  it('flags a dragged password field redacted', () => {
    const field = { tag: 'Edit', name: 'pw', type: 'password', text: null };
    const out = maskSensitiveElements(drop(plain(), field));
    assert.deepEqual(out.source_element, { ...field, redacted: true });
  });

  it('keeps a drop with no dragged element, and an action with no element, as they are', () => {
    assert.deepEqual(maskSensitiveElements(drop(plain(), null)), drop(plain(), null));
    assert.deepEqual(maskSensitiveElements({ type: 'navigate', url: 'u' }), {
      type: 'navigate',
      url: 'u',
    });
    assert.equal(maskSensitiveElements(null), null);
  });

  it('masks each element in place and returns the same action', () => {
    const action = drop(secret(), secret());
    assert.equal(maskSensitiveElements(action), action);
    assert.deepEqual(action, drop(maskedSecret(), maskedSecret()));
  });

  it("masks a dragged element's role_name by its own text, and leaves one named by a label", () => {
    const roleName = (name_from) => ({
      strategy: 'role_name',
      role: 'button',
      role_source: 'implicit',
      name: 'sk-live-0123456789',
      name_from,
      match_count: 1,
      match_index: 0,
    });
    const source = { ...secret(), locators: [roleName('content'), roleName('aria-label')] };
    const out = maskSensitiveElements(drop(plain(), source));
    assert.deepEqual(out.source_element.locators, [
      { ...roleName('content'), name: SENSITIVE_MASK, masked: true },
      roleName('aria-label'),
    ]);
  });
});

describe('redactUrlSecrets — masks a sensitive value outside a query pair', () => {
  const MASK = encodeURIComponent(SENSITIVE_MASK);

  it('masks a token in the fragment and keeps every other byte', () => {
    assert.equal(
      redactUrlSecrets('https://app.test/cb#access_token=abc&state=xyz&token_type=bearer'),
      `https://app.test/cb#access_token=${MASK}&state=xyz&token_type=bearer`,
    );
  });

  it('masks a token inside a route-style fragment', () => {
    assert.equal(
      redactUrlSecrets('https://app.test/#/reset?token=abc&id=9'),
      `https://app.test/#/reset?token=${MASK}&id=9`,
    );
  });

  it('masks a token after a semicolon in the query or the fragment', () => {
    assert.equal(
      redactUrlSecrets('https://app.test/a?x=1;token=abc;y=2#k=1;sig=def'),
      `https://app.test/a?x=1;token=${MASK};y=2#k=1;sig=${MASK}`,
    );
  });

  it('masks a token after a second question mark', () => {
    assert.equal(
      redactUrlSecrets('https://app.test/a??token=abc'),
      `https://app.test/a??token=${MASK}`,
    );
  });

  it('masks a token whose equals sign is percent-encoded', () => {
    assert.equal(
      redactUrlSecrets('https://app.test/a?token%3Dabc&q=1'),
      `https://app.test/a?token%3D${MASK}&q=1`,
    );
  });

  it('matches names case-insensitively and after decoding the name', () => {
    assert.equal(
      redactUrlSecrets('https://app.test/#Access%5FToken=abc'),
      `https://app.test/#Access%5FToken=${MASK}`,
    );
  });

  it('masks the password in userinfo and keeps the user name', () => {
    assert.equal(
      redactUrlSecrets('https://user:secret@app.test/a?q=1'),
      `https://user:${MASK}@app.test/a?q=1`,
    );
  });

  it('keeps a user name with no password, and a path or fragment with no sensitive name', () => {
    for (const url of [
      'https://user@app.test/a',
      'https://app.test/a/token=abc',
      'https://app.test/#/route/section-2',
      'https://app.test/a?page=2#top',
      'https://app.test/#key',
    ]) {
      assert.equal(redactUrlSecrets(url), url);
    }
  });

  it('masks a pair inside an encoded nested url or after an encoded separator', () => {
    assert.equal(
      redactUrlSecrets('https://app.test/a?redirect=https%3A%2F%2Fb.test%2Fcb%3Ftoken%3DSECRET'),
      `https://app.test/a?redirect=https%3A%2F%2Fb.test%2Fcb%3Ftoken%3D${MASK}`,
    );
    assert.equal(
      redactUrlSecrets('https://app.test/a?next=%2Fcb%26token%3DSECRET'),
      `https://app.test/a?next=%2Fcb%26token%3D${MASK}`,
    );
  });

  it('masks a token in a route or hashbang fragment that puts a prefix before the name', () => {
    assert.equal(
      redactUrlSecrets('https://app.test/#/access_token=SECRET&state=s'),
      `https://app.test/#/access_token=${MASK}&state=s`,
    );
    assert.equal(
      redactUrlSecrets('https://app.test/#!access_token=SECRET'),
      `https://app.test/#!access_token=${MASK}`,
    );
  });

  it('masks all of a password that holds an at sign, and reads no userinfo past a backslash', () => {
    assert.equal(redactUrlSecrets('https://u:p@ss@app.test/a'), `https://u:${MASK}@app.test/a`);
    assert.equal(redactUrlSecrets('https://app.test:443\\a:b@x/'), 'https://app.test:443\\a:b@x/');
  });

  it('is safe to run again and returns non-URL input unchanged', () => {
    const once = redactUrlSecrets('https://u:p@app.test/a?x=1;token=abc#sig=d');
    assert.equal(redactUrlSecrets(once), once);
    assert.equal(redactUrlSecrets('not a url'), 'not a url');
    assert.equal(redactUrlSecrets(''), '');
    assert.equal(redactUrlSecrets(undefined), undefined);
  });
});
