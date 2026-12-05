import type { NamingStyle } from "../types.js";

/** Every style the checker recognises, in tie-break order. */
export const NAMING_STYLES: readonly NamingStyle[] = [
  "snake_case",
  "SCREAMING_SNAKE_CASE",
  "camelCase",
  "PascalCase",
  "kebab-case",
  "Title Case",
  "Sentence case",
  "lower case",
];

/**
 * Names the vendor SDKs send on their own (PostHog/Mixpanel `$pageview`,
 * `$identify`; Amplitude `[Amplitude] Page Viewed`). No call site sends them,
 * and their style is not the team's choice.
 */
export function isReserved(name: string): boolean {
  return name.startsWith("$") || name.startsWith("[Amplitude]");
}

/**
 * Events vendor SDKs collect by themselves without a `$` or `[Amplitude]`
 * prefix, from the vendors' documentation: Amplitude's legacy session events,
 * the Segment/RudderStack mobile lifecycle spec, and GA4's automatically
 * collected and enhanced-measurement events. Code rarely sends them by hand,
 * so arriving without a call site is expected; a plan entry or a call site
 * still makes them ordinary events.
 */
export const AUTO_EVENTS: ReadonlySet<string> = new Set([
  // Amplitude (legacy SDKs; current SDKs use "[Amplitude] Start Session" and similar).
  "session_start",
  "session_end",
  // Segment and RudderStack mobile SDKs (Application Lifecycle and Deep Link spec events).
  "Application Installed",
  "Application Opened",
  "Application Updated",
  "Application Backgrounded",
  "Application Foregrounded",
  "Application Uninstalled",
  "Application Crashed",
  "Deep Link Opened",
  // GA4: automatically collected and enhanced measurement.
  "first_visit",
  "first_open",
  "user_engagement",
  "page_view",
  "screen_view",
  "scroll",
  "click",
  "view_search_results",
  "file_download",
  "form_start",
  "form_submit",
  "video_start",
  "video_progress",
  "video_complete",
  "app_remove",
  "app_update",
  "app_clear_data",
  "app_exception",
  "os_update",
  "notification_receive",
  "notification_open",
  "notification_dismiss",
  "notification_foreground",
]);

/** An event a destination's SDK sends by itself, which no call site is expected to send. */
export function isAutoEvent(name: string): boolean {
  return isReserved(name) || AUTO_EVENTS.has(name);
}

/**
 * GA4's recommended event names, from Google's event reference. GA4 only fills its
 * built-in reports (ecommerce, lead and game funnels) when events use these exact
 * names, so they are never held to a team's own naming style.
 */
export const GA4_RECOMMENDED_EVENTS: ReadonlySet<string> = new Set([
  "ad_impression",
  "add_payment_info",
  "add_shipping_info",
  "add_to_cart",
  "add_to_wishlist",
  "begin_checkout",
  "campaign_details",
  "close_convert_lead",
  "close_unconvert_lead",
  "disqualify_lead",
  "earn_virtual_currency",
  "exception",
  "generate_lead",
  "join_group",
  "level_end",
  "level_start",
  "level_up",
  "login",
  "page_view",
  "post_score",
  "purchase",
  "qualify_lead",
  "refund",
  "remove_from_cart",
  "screen_view",
  "search",
  "select_content",
  "select_item",
  "select_promotion",
  "share",
  "sign_up",
  "spend_virtual_currency",
  "tutorial_begin",
  "tutorial_complete",
  "unlock_achievement",
  "view_cart",
  "view_item",
  "view_item_list",
  "view_promotion",
  "view_search_results",
  "working_lead",
]);

/**
 * Styles GA4 cannot store: its event names may only hold letters, digits and
 * underscores, so a call that only sends to GA4 is never asked to use them.
 */
export const STYLES_GA4_REJECTS: ReadonlySet<NamingStyle> = new Set(["Title Case", "Sentence case", "lower case", "kebab-case"]);

/**
 * Split a namespace prefix such as `ai_gateway:` or `App: ` off a name, so
 * `ai_gateway:api_key_created` is judged as `api_key_created`.
 */
export function splitNamespace(name: string): { prefix: string; base: string } {
  const match = /^(.*:\s*)(\S.*)$/s.exec(name);
  return match ? { prefix: match[1]!, base: match[2]! } : { prefix: "", base: name };
}

const JOINED_STYLES: [NamingStyle, RegExp][] = [
  ["snake_case", /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/],
  ["SCREAMING_SNAKE_CASE", /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/],
  ["camelCase", /^[a-z][a-zA-Z0-9]*$/],
  ["PascalCase", /^[A-Z](?=[A-Z0-9]*[a-z])[a-zA-Z0-9]*$/],
  ["kebab-case", /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/],
];

/** Words separated by single spaces; letters, digits and light punctuation only. */
const SPACED = /^[\p{L}\p{N}'’&()/,?!+#-]+(?: [\p{L}\p{N}'’&()/,?!+#-]+)*$/u;
/** Short words Title Case leaves lowercase ("Added to Cart"). */
const MINOR_WORDS = new Set(["a", "an", "and", "as", "at", "by", "for", "from", "in", "into", "of", "on", "or", "per", "the", "to", "via", "vs", "with"]);

type Initial = "upper" | "lower" | "none";
const initial = (word: string): Initial => {
  const letter = /\p{L}/u.exec(word)?.[0];
  if (!letter) return "none";
  return letter === letter.toLowerCase() && letter !== letter.toUpperCase() ? "lower" : "upper";
};
/** All-caps words of two or more letters (AI, PKI): allowed in any spaced style. */
const isAcronym = (word: string): boolean => {
  const letters = word.replace(/[^\p{L}]/gu, "");
  return letters.length >= 2 && letters === letters.toUpperCase() && letters !== letters.toLowerCase();
};

function spacedStyles(base: string): NamingStyle[] {
  // All-caps names are SCREAMING_SNAKE_CASE territory, not a spaced style.
  if (!SPACED.test(base) || !/\p{Ll}/u.test(base)) return [];
  const words = base.split(" ");
  // A single word with a camel hump ("SignedUp") is a joined style, not a spaced one.
  if (words.length === 1 && /\p{Ll}\p{Lu}/u.test(base)) return [];
  const rest = words.slice(1);
  if (initial(words[0]!) === "lower") {
    return words.every((w) => isAcronym(w) || !/\p{Lu}/u.test(w)) ? ["lower case"] : [];
  }
  const neutral = (w: string) => isAcronym(w) || initial(w) === "none" || MINOR_WORDS.has(w);
  const styles: NamingStyle[] = [];
  if (rest.every((w) => neutral(w) || initial(w) === "upper")) styles.push("Title Case");
  if (rest.every(neutral) || rest.some((w) => initial(w) === "lower" && !MINOR_WORDS.has(w))) styles.push("Sentence case");
  return styles;
}

/**
 * Every style a name conforms to, ignoring any namespace prefix. Single words
 * fit several styles ("signup" is snake_case, camelCase, kebab-case and
 * lower case), so a name is only an outlier when it fits none of the expected one.
 */
export function stylesOf(name: string): NamingStyle[] {
  const { base } = splitNamespace(name);
  const matches = new Set<NamingStyle>(JOINED_STYLES.filter(([, re]) => re.test(base)).map(([style]) => style));
  for (const style of spacedStyles(base)) matches.add(style);
  return NAMING_STYLES.filter((style) => matches.has(style));
}

/** Split a name into words at separators and camelCase boundaries. */
export function words(name: string): string[] {
  return name
    .split(/[\s_\-:./]+/)
    .flatMap((part) => part.split(/(?<=[\p{Ll}\p{N}])(?=\p{Lu})|(?<=\p{Lu})(?=\p{Lu}\p{Ll})/u))
    .filter((w) => w.length > 0);
}

const capitalise = (w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();

/** Rewrite a name in another style, keeping its namespace prefix as written. */
export function toStyle(name: string, style: NamingStyle): string {
  const { prefix, base } = splitNamespace(name);
  const parts = words(base);
  if (parts.length === 0) return name;
  // Keep acronyms ("AI", "PKI") unless the whole name is upper case, where every word looks like one.
  const keepAcronyms = base !== base.toUpperCase();
  const lower = (w: string) => (keepAcronyms && isAcronym(w) ? w : w.toLowerCase());
  const cap = (w: string) => (keepAcronyms && isAcronym(w) ? w : capitalise(w));
  let out: string;
  switch (style) {
    case "snake_case":
      out = parts.map((w) => w.toLowerCase()).join("_");
      break;
    case "SCREAMING_SNAKE_CASE":
      out = parts.map((w) => w.toUpperCase()).join("_");
      break;
    case "camelCase":
      out = parts.map((w, i) => (i === 0 ? w.toLowerCase() : capitalise(w))).join("");
      break;
    case "PascalCase":
      out = parts.map(capitalise).join("");
      break;
    case "kebab-case":
      out = parts.map((w) => w.toLowerCase()).join("-");
      break;
    case "Title Case":
      out = parts.map((w, i) => (i > 0 && MINOR_WORDS.has(w.toLowerCase()) ? w.toLowerCase() : cap(w))).join(" ");
      break;
    case "Sentence case":
      out = parts.map((w, i) => (i === 0 ? cap(w) : lower(w))).join(" ");
      break;
    case "lower case":
      out = parts.map(lower).join(" ");
      break;
  }
  return prefix + out;
}

/** Case, spacing and punctuation removed: "Sign Up Completed" and "signup_completed" share a key. */
export function nameKey(name: string): string {
  return name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Whether two different strings are one insertion, deletion or substitution apart. O(n), no allocation. */
function oneEditApart(a: string, b: string): boolean {
  if (a.length < b.length) [a, b] = [b, a];
  if (a.length - b.length > 1) return false;
  let i = 0;
  while (i < b.length && a[i] === b[i]) i++;
  // Skip the differing character in the longer string (insertion) or in both (substitution).
  const rest = a.length === b.length ? i + 1 : i;
  return a.slice(i + 1) === b.slice(rest);
}

/**
 * One typo is allowed from 8 characters. Two edits are not: across real
 * codebases they matched almost only opposite actions (imported/exported,
 * attached/detached, read/unread, pull/push).
 */
/** Default for `thresholds.typoMinLength`: shorter names one edit apart are usually different words. */
export const MIN_LENGTH_FOR_TYPO = 8;

/**
 * Longer keys are only matched up to case, spacing and punctuation: event
 * names are far shorter, and indexing the typos of a key takes time and memory
 * quadratic in its length (a few generated names of 100,000 characters took minutes).
 */
export const MAX_LENGTH_FOR_TYPO = 200;

/**
 * How far apart two names are when they look like the same event, else
 * undefined: 0 when equal once case, spaces and punctuation are ignored,
 * 1 for a one-character typo.
 *
 * Names that differ only in a number ("Step 1 Completed" / "Step 2 Completed")
 * or in one short word ("Signed In" / "Signed Up", "Turned On" / "Turned Off")
 * are distinct by design and never match.
 */
export function similarity(a: string, b: string, ka = nameKey(a), kb = nameKey(b), typoMinLength = MIN_LENGTH_FOR_TYPO): 0 | 1 | undefined {
  if (a === b || !ka || !kb) return undefined;
  if (ka === kb) return 0;
  if (Math.min(ka.length, kb.length) < typoMinLength || Math.max(ka.length, kb.length) > MAX_LENGTH_FOR_TYPO || !oneEditApart(ka, kb)) return undefined;
  if (ka.replace(/\p{N}+/gu, "") === kb.replace(/\p{N}+/gu, "") || differInOneShortWord(a, b)) return undefined;
  return 1;
}

function differInOneShortWord(a: string, b: string): boolean {
  const wa = words(a).map((w) => w.toLowerCase());
  const wb = words(b).map((w) => w.toLowerCase());
  if (wa.length !== wb.length) return false;
  const diff = wa.flatMap((w, i) => (w === wb[i] ? [] : [[w, wb[i]!] as const]));
  return diff.length === 1 && diff[0]![0].length <= 3 && diff[0]![1].length <= 3;
}

/**
 * Finds names similar to a given one without comparing every pair: two keys
 * one edit apart always share a one-character deletion (or one is a deletion
 * of the other), so only keys sharing one are compared.
 */
export class NameIndex {
  private readonly byKey = new Map<string, string[]>();
  private readonly byDeletion = new Map<string, string[]>();

  constructor(
    names: Iterable<string>,
    private readonly typoMinLength = MIN_LENGTH_FOR_TYPO,
  ) {
    for (const name of names) {
      const key = nameKey(name);
      if (!key) continue;
      const group = this.byKey.get(key);
      if (group) {
        if (!group.includes(name)) group.push(name);
        continue;
      }
      this.byKey.set(key, [name]);
      for (const variant of deletions(key, typoMinLength)) {
        const keys = this.byDeletion.get(variant);
        if (keys) keys.push(key);
        else this.byDeletion.set(variant, [key]);
      }
    }
  }

  /** Indexed names that look like the same event as `name`, closest first, then alphabetical. */
  similar(name: string): { name: string; distance: 0 | 1 }[] {
    const key = nameKey(name);
    if (!key) return [];
    const keys = new Set<string>([key]);
    for (const variant of deletions(key, this.typoMinLength)) for (const k of this.byDeletion.get(variant) ?? []) keys.add(k);
    const found: { name: string; distance: 0 | 1 }[] = [];
    for (const k of keys) {
      for (const candidate of this.byKey.get(k) ?? []) {
        const distance = similarity(name, candidate, key, k, this.typoMinLength);
        if (distance !== undefined) found.push({ name: candidate, distance });
      }
    }
    return found.sort((a, b) => a.distance - b.distance || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  /** The indexed name that most likely names the same thing as `name`, if any. */
  closest(name: string): string | undefined {
    return this.similar(name)[0]?.name;
  }
}

/** The key itself and every string with one character removed. */
function deletions(key: string, typoMinLength: number): Set<string> {
  const out = new Set([key]);
  if (key.length >= typoMinLength && key.length <= MAX_LENGTH_FOR_TYPO) for (let i = 0; i < key.length; i++) out.add(key.slice(0, i) + key.slice(i + 1));
  return out;
}

export interface NameMatcher {
  test(name: string): boolean;
}

/**
 * Wildcard matcher for a template pattern (`* opened`), or undefined when the
 * pattern has no letters or digits outside the wildcards and would match any name.
 *
 * Not a `.*` regular expression: on long names that do not match, those
 * backtrack for seconds per pattern with a few wildcards, and they run once per
 * template and observed event.
 */
export function patternMatcher(pattern: string): NameMatcher | undefined {
  const parts = pattern.split("*");
  if (!/[\p{L}\p{N}]/u.test(parts.join(""))) return undefined;
  return { test: (name) => wildcardMatch(parts, name) };
}

/**
 * Whether `name` matches a pattern split at its wildcards. The first part must
 * start it and the last end it; the parts between are found left to right,
 * since the leftmost match leaves the most room for the rest.
 */
export function wildcardMatch(parts: readonly string[], name: string): boolean {
  const first = parts[0]!;
  if (parts.length === 1) return name === first;
  const last = parts.at(-1)!;
  const end = name.length - last.length;
  if (end < first.length || !name.startsWith(first) || !name.endsWith(last)) return false;
  let at = first.length;
  for (const part of parts.slice(1, -1)) {
    const found = name.indexOf(part, at);
    if (found < 0 || found + part.length > end) return false;
    at = found + part.length;
  }
  return true;
}

/** Wrap text in a Markdown code span that survives backticks inside it. */
export function code(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return longest > 0 ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}
