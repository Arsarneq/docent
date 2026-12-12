/**
 * Capture Timing Configuration
 *
 * Central configuration for the timing windows and thresholds used to
 * distinguish user actions from side-effects. Values are in milliseconds
 * unless a constant's name states another unit.
 *
 * These windows exist because Chrome's APIs don't provide causality
 * information — we only know WHAT happened, not WHY. Timing is used
 * as a proxy to infer whether a browser event was caused by a preceding
 * in-page user action or by the user interacting with browser chrome.
 *
 * Rule of thumb: humans cannot perform two deliberate actions faster
 * than ~200ms apart. Anything under 100ms is reliably "same action."
 *
 * This file is imported by the service worker (ES module).
 * The content script (IIFE, not a module) duplicates the values it uses inline
 * with a reference comment pointing here as the source of truth. The recorder
 * and the service worker also carry inline windows of their own that this
 * module does not declare.
 */
// Governance declared in scripts/area-map.json (see its declared-governance entry): these suppression windows decide whether context lifecycle actions are emitted or suppressed, so mis-tuning bears on the format's context-introduction rule; the per-platform schemas are authoritative for field semantics.

// ─── Human-action floor ───────────────────────────────────────────────────────

/**
 * The minimum interval between two deliberate human actions (~200ms — see the
 * "rule of thumb" in the file header). Single source of truth for that floor so
 * derived bars don't hard-code a magic number: e.g. content-script injection
 * MUST complete within half this (a frame must be ready to capture before the
 * user could plausibly act in it), and in practice completes well under it.
 */
export const DELIBERATE_ACTION_FLOOR = 200;

/**
 * The inject→ready bound derived from that floor: a frame MUST go from
 * finishing load to its recorder reporting ready within half the floor, so it
 * is capture-ready before anyone could plausibly act in it (extension
 * capture-principles ECP-5); the observed gap sits well under the bound, which
 * is practice, not the bound. Derived here, in the doctrine's own home, rather
 * than recomputed by each consumer — one definition, so the bar and the floor
 * it comes from can never part.
 */
export const INJECT_TO_READY_BOUND = DELIBERATE_ACTION_FLOOR / 2;

// ─── Content Script Timing ──────────────────────────────────────────────────

/** Suppress synthetic clicks from native select confirmation. */
export const SELECT_SYNTHETIC_CLICK_WINDOW = 50;

/**
 * Scroll settle debounce: a scroll action is committed once no further scroll
 * event arrives for this long.
 */
export const SCROLL_DEBOUNCE = 300;

/**
 * Scroll significance floor in PIXELS (not milliseconds): a settled scroll
 * whose net movement is at or below this on both axes is discarded as
 * incidental (docent#232 tracks the deliberate-insufficiency consequences).
 */
export const SCROLL_MIN_DISTANCE_PX = 200;

// ─── Service Worker Timing ──────────────────────────────────────────────────

/**
 * Mark a new tab page-opened (window.open(), a target=_blank link) when an
 * in-page action came this recently; its context_open is written either way.
 *
 * Trade-off at 500ms:
 * - Too short → a tab an async handler opens is not marked, so its scripted
 *   close is written as the user's.
 * - Too long → a Ctrl+T tab shortly after a click is marked, so the user's
 *   close of it soon after a click is not written.
 */
export const TAB_CREATED_USER_ACTION_WINDOW = 500;

/**
 * Determine if the close of a page-opened tab is from window.close().
 * Only applies to tabs in the page-opened tab set (lib/page-opened-tabs.js).
 *
 * Trade-off at 2000ms:
 * - Too short → delayed window.close() leaks context_close.
 * - Too long → user closing a page-opened tab shortly after a click is suppressed.
 */
export const TAB_CLOSED_USER_ACTION_WINDOW = 2000;

/** Suppress auto-switch after tab creation. Fallback for per-tab ID tracking. */
export const TAB_CREATED_SWITCH_SUPPRESSION = 100;

/** Suppress auto-switch after tab close. */
export const TAB_REMOVED_SWITCH_SUPPRESSION = 100;

/** Suppress cascading navigations after tab creation (e.g. Ctrl+Shift+T reload). */
export const TAB_CREATED_NAVIGATION_SUPPRESSION = 100;

// ─── Waits ───────────────────────────────────────────────────────────────────
// Not a causality window: a bound on how long the worker waits for an answer.

/**
 * How long the worker waits for the frames it asked to end their typing: at a
 * step commit, at a stop, and at a pointer press (where what the pressing
 * frame writes next is held for it). A frame answers within a message round
 * trip; one that cannot answer in time (its page is busy with a long task) is
 * not waited on past this, so a commit is never held by it for longer than a
 * person would notice.
 */
export const END_TYPING_BOUND = 500;

/**
 * How long an action waits for the frames asked of the keys they hold, the
 * ask and the wait for the report a frame names as its last together. What a
 * frame appends is held for that time, its typed entry included, and another
 * frame's press waits END_TYPING_BOUND for that entry: half of it leaves the
 * entry time to be stored ahead of the press's click.
 */
export const HELD_KEYS_ASK_BOUND = 250;
