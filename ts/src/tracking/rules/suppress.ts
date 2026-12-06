import type { AuditReport, Finding, FindingRule, IgnoreEntry, TrackingCall } from "../types.js";
import { dormant } from "./catalog.js";
import { nameGlob, pathGlob, type Glob } from "./glob.js";
import type { RulesConfig } from "./input.js";

/** What a finding is about, as ignore entries match it. */
export interface Subject {
  event?: string;
  property?: string;
}

type Mechanism = "comment" | "ignore";

interface Entry {
  rule?: FindingRule;
  event?: Glob;
  property?: Glob;
  path?: Glob;
}

/**
 * Rules whose findings list call sites that are each at fault on their own:
 * a suppressed call site is taken out of the finding (its message counts only
 * the others), and the finding is left out once none remain. Every other
 * rule's findings are about an event as a whole and are left out only when
 * every call site they list is suppressed.
 */
export const CALL_LEVEL_RULES: ReadonlySet<FindingRule> = new Set<FindingRule>([
  "unplanned_event",
  "deprecated_event_sent",
  "property_unplanned",
  "property_missing",
  "property_type_mismatch",
  "unresolved_event_name",
]);

/**
 * Applies `rules`, `ignore` and `// tracking-audit-ignore` comments, counting
 * what each leaves out. Precedence: a rule turned off counts under
 * `byRuleConfig`; otherwise a finding left out because of its call sites counts
 * under `byIgnore` when an ignore entry silenced any of them, else `byComment`.
 *
 * A call site is silenced for a rule when its comment names the rule (or all
 * rules), or when an ignore entry matches the finding (`rule`, `event` and
 * `property`, each only when given) and the call's `"<repo>/<file>"` (`path`,
 * when given). An entry with a `path` only applies to findings with call sites.
 */
export class Suppression {
  readonly counts: Omit<NonNullable<AuditReport["suppressed"]>, "byBaseline" | "ignored"> = { byRuleConfig: 0, byIgnore: 0, byComment: 0 };
  private readonly entries: Entry[];
  /**
   * Whether each ignore entry matched a call site (or a finding without any),
   * whether or not that left a finding out. A call site a comment already
   * silences is not matched against the entries.
   */
  private readonly used: boolean[];
  /** Entries not used yet. */
  private unused: number;
  /** Per ignore entry, the findings it left out or took call sites out of. */
  private readonly removed: number[];

  constructor(
    private readonly settings: RulesConfig["rules"] = {},
    private readonly ignore: readonly IgnoreEntry[] = [],
  ) {
    this.entries = ignore.map((e) => ({
      ...(e.rule ? { rule: e.rule } : {}),
      ...(e.event !== undefined ? { event: nameGlob(e.event) } : {}),
      ...(e.property !== undefined ? { property: nameGlob(e.property) } : {}),
      ...(e.path !== undefined ? { path: pathGlob(e.path) } : {}),
    }));
    this.used = ignore.map(() => false);
    this.unused = ignore.length;
    this.removed = ignore.map(() => 0);
  }

  /**
   * Ignore entries that matched nothing in this audit (by index), leaving out
   * those whose rule is turned off, or opt-in and not turned on: its findings
   * never reach the entries. Call after `apply`.
   */
  unmatched(): { index: number; entry: IgnoreEntry }[] {
    return this.ignore.flatMap((entry, index) =>
      this.used[index] || (entry.rule && (this.settings?.[entry.rule] === "off" || dormant(this.settings, entry.rule))) ? [] : [{ index, entry }],
    );
  }

  /**
   * Each ignore entry, in config order, with how many findings it left out or
   * took call sites out of (`AuditReport.suppressed.ignored`). An entry that
   * only matched call sites of findings other call sites kept in the report
   * counts 0. Call after `apply`.
   */
  ignored(): { entry: IgnoreEntry; matched: number }[] {
    return this.ignore.map((entry, i) => ({ entry, matched: this.removed[i]! }));
  }

  /**
   * The call sites of a call-level finding that stay in it. When none do, the
   * finding is counted as left out and the caller drops it. A rule that is
   * turned off keeps every call site, so the finding counts under `byRuleConfig`.
   */
  keep<T extends TrackingCall>(rule: FindingRule, subject: Subject, calls: readonly T[]): T[] {
    if (this.settings?.[rule] === "off") return [...calls];
    const kept: T[] = [];
    const hits = new Set<number>();
    for (const call of calls) {
      if (!this.silenced(rule, subject, call, hits)) kept.push(call);
    }
    // Every entry that took a call site out changed this finding, whether or not others remain.
    for (const i of hits) this.removed[i]!++;
    if (calls.length && !kept.length) this.counts[hits.size ? "byIgnore" : "byComment"]++;
    return kept;
  }

  /**
   * Leave out the findings of rules turned off, and event-level findings whose
   * call sites are all silenced (or, without call sites, that a path-less
   * ignore entry matches), then apply severity overrides. `callsOf` gives
   * every call site behind a finding, beyond the ones its evidence lists.
   */
  apply(findings: readonly Finding[], callsOf: (f: Finding) => readonly TrackingCall[]): Finding[] {
    const out: Finding[] = [];
    for (const f of findings) {
      const setting = this.settings?.[f.rule];
      if (setting === "off") {
        this.counts.byRuleConfig++;
        continue;
      }
      const why = this.findingSilenced(f, callsOf(f));
      if (why) {
        this.counts[why === "ignore" ? "byIgnore" : "byComment"]++;
        continue;
      }
      out.push(setting && setting !== f.severity ? { ...f, severity: setting } : f);
    }
    return out;
  }

  /** Why a finding is left out, if it is; the entries that left it out are credited with it. */
  private findingSilenced(f: Finding, calls: readonly TrackingCall[]): Mechanism | undefined {
    const subject: Subject = { ...(f.event !== undefined ? { event: f.event } : {}), ...(f.property !== undefined ? { property: f.property } : {}) };
    const hits = new Set<number>();
    if (!calls.length) {
      for (const i of this.matching(f.rule, subject, (e) => !e.path)) hits.add(i);
      if (!hits.size) return undefined;
    } else {
      let all = true;
      for (const call of calls) {
        if (this.silenced(f.rule, subject, call, hits)) continue;
        all = false;
        // The finding stays; the rest of its call sites only tell which entries matched something.
        if (this.unused === 0) break;
      }
      if (!all) return undefined;
      if (!hits.size) return "comment";
    }
    for (const i of hits) this.removed[i]!++;
    return "ignore";
  }

  /** Whether a comment or an ignore entry silences `call` for `rule`; the entries that match are added to `hits`. */
  private silenced(rule: FindingRule, subject: Subject, call: TrackingCall, hits: Set<number>): Mechanism | undefined {
    if (call.suppress?.some((r) => r === "*" || r === rule)) return "comment";
    if (!this.entries.length) return undefined;
    const where = `${call.location.repo}/${call.location.file}`;
    const matched = this.matching(rule, subject, (e) => !e.path || e.path(where));
    for (const i of matched) hits.add(i);
    return matched.length ? "ignore" : undefined;
  }

  /** The indices of the ignore entries that match; every one of them is marked as used, not just the first. */
  private matching(rule: FindingRule, subject: Subject, where: (e: Entry) => boolean): number[] {
    const found: number[] = [];
    this.entries.forEach((e, i) => {
      if (!matches(e, rule, subject) || !where(e)) return;
      found.push(i);
      if (!this.used[i]) {
        this.used[i] = true;
        this.unused--;
      }
    });
    return found;
  }
}

/**
 * A warning naming the ignore entries that matched nothing, so a mistyped
 * entry (a path without its repo name, say) or one left over after a fix
 * does not go unnoticed; undefined when every entry matched.
 */
export function unmatchedIgnoreWarning(unmatched: readonly { index: number; entry: IgnoreEntry }[]): string | undefined {
  if (!unmatched.length) return undefined;
  const shown = unmatched.slice(0, 5).map(({ index, entry }) => `ignore[${index}] (${describe(entry)})`);
  const more = unmatched.length > shown.length ? ` and ${unmatched.length - shown.length} more` : "";
  const paths = unmatched.some(({ entry }) => entry.path !== undefined) ? ' A `path` is matched against "<repo>/<file>" of the call sites, starting with the repo name.' : "";
  return (
    `${unmatched.length === 1 ? "An `ignore` entry" : `${unmatched.length} \`ignore\` entries`} matched no finding: ${shown.join(", ")}${more}.${paths} ` +
    `Remove ${unmatched.length === 1 ? "it" : "them"} if no longer needed.`
  );
}

function describe(entry: IgnoreEntry): string {
  const fields = (["rule", "event", "property", "path"] as const).flatMap((k) => (entry[k] !== undefined ? [`${k} ${JSON.stringify(entry[k])}`] : []));
  return fields.join(", ");
}

function matches(entry: Entry, rule: FindingRule, subject: Subject): boolean {
  return (
    (entry.rule === undefined || entry.rule === rule) &&
    (!entry.event || (subject.event !== undefined && entry.event(subject.event))) &&
    (!entry.property || (subject.property !== undefined && entry.property(subject.property)))
  );
}
