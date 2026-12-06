import type { Finding, NamingStyle, TrackingCall } from "../types.js";
import { dormant } from "./catalog.js";
import { compareText, count, finding, groupBy, list, num, type Context } from "./context.js";
import {
  GA4_RECOMMENDED_EVENTS,
  NAMING_STYLES,
  NameIndex,
  STYLES_GA4_REJECTS,
  code,
  isReserved,
  nameKey,
  patternMatcher,
  stylesOf,
  toStyle,
} from "./names.js";

/** Fewer distinct names than this give too little evidence to infer a repo's style. */
export const MIN_NAMES_TO_INFER_STYLE = 5;
/** Near-duplicate groups reported, those with the most call sites first; the rest are counted. */
export const MAX_NEAR_DUPLICATE_GROUPS = 50;

/** Code-only checks: naming_convention, near_duplicate_names, inconsistent_properties (opt-in), unresolved_event_name. */
export function hygieneRules(ctx: Context): Finding[] {
  return [...namingRules(ctx), ...nearDuplicateRules(ctx), ...inconsistentPropertyRules(ctx), ...unresolvedRules(ctx)];
}

/**
 * Each repo is held to its `repos[].naming` style, else the configured
 * `naming`, else the style most of its distinct names follow (when one covers
 * more than half); `naming: off` on a repo skips it. Repos often differ, e.g.
 * a backend in snake_case and a frontend in Title Case.
 *
 * Names a vendor fixes are not the team's to style: GA4's recommended events
 * (`purchase`, `add_to_cart`, `sign_up`...) are never reported, and calls that
 * only send to GA4 or Firebase Analytics are not held to styles they cannot
 * store (Title Case, Sentence case, lower case, kebab-case). Neither counts
 * when inferring a style.
 *
 * The fix never asks for a blind rename: renaming an event that is already
 * collected splits its history unless the destination maps the old name.
 */
function namingRules(ctx: Context): Finding[] {
  // byName is sorted, so names within each repo are too.
  const byRepo = new Map<string, Map<string, TrackingCall[]>>();
  for (const [name, calls] of ctx.byName) {
    if (isReserved(name) || GA4_RECOMMENDED_EVENTS.has(name)) continue;
    for (const [repo, repoCalls] of groupBy(calls, (c) => c.location.repo)) {
      const names = byRepo.get(repo) ?? new Map<string, TrackingCall[]>();
      names.set(name, repoCalls);
      byRepo.set(repo, names);
    }
  }

  const perRepo = new Map(ctx.config.repos.map((r) => [r.name, r.naming]));
  const findings: Finding[] = [];
  for (const repo of [...byRepo.keys()].sort(compareText)) {
    const setting = perRepo.get(repo) ?? ctx.config.naming;
    if (setting === "off") continue;
    const names = byRepo.get(repo)!;
    const styles = new Map([...names.keys()].map((n) => [n, stylesOf(n)]));
    let expected: NamingStyle;
    let basis: string;
    if (setting) {
      expected = setting;
      basis = perRepo.get(repo) ? `${expected}, the naming style configured for ${code(repo)}` : `the configured naming style, ${expected}`;
    } else {
      const own = [...names].filter(([, calls]) => !calls.every(onlyGa4)).map(([name]) => name);
      if (own.length < MIN_NAMES_TO_INFER_STYLE) continue;
      const tally = NAMING_STYLES.map((style) => ({ style, n: own.filter((name) => styles.get(name)!.includes(style)).length }))
        .filter((t) => t.n > 0)
        .sort((a, b) => b.n - a.n);
      const top = tally[0];
      if (!top || top.n * 2 <= own.length) {
        findings.push(
          finding("naming_convention", {
            message: `Event names in ${code(repo)} mix naming styles${tally.length ? `: ${list(tally.map((t) => `${t.style} (${num(t.n)})`))}` : ""}; none covers more than half of its ${num(own.length)} names.`,
            fix: "Choose one style and set `naming` in the audit config (or `naming` on this repo); every name that does not follow it is then reported.",
            scope: repo,
          }),
        );
        continue;
      }
      expected = top.style;
      basis = `${expected}, the style of ${num(top.n)} of ${num(own.length)} event names in ${code(repo)}`;
    }

    for (const [name, all] of names) {
      if (styles.get(name)!.includes(expected)) continue;
      const calls = STYLES_GA4_REJECTS.has(expected) ? all.filter((c) => !onlyGa4(c)) : all;
      if (!calls.length) continue;
      const renamed = toStyle(name, expected);
      const use = stylesOf(renamed).includes(expected) ? code(renamed) : `a name in ${expected}`;
      findings.push(
        finding("naming_convention", {
          event: name,
          message: `${code(name)} does not follow ${basis}.`,
          fix: `Use ${use} for new events; to rename an existing event, add an alias or a rename in the destination so its history is kept.`,
          calls,
          scope: repo,
        }),
      );
    }
  }
  return findings;
}

/**
 * Destinations with GA4's event-name rules (letters, digits and underscores only):
 * GA4 itself and Firebase Analytics, which is GA4 for apps and rejects the same names.
 */
const GA4_NAMING = new Set(["ga4", "firebase"]);

/** A call whose only destinations store names of letters, digits and underscores only (GA4, Firebase Analytics). */
function onlyGa4(call: TrackingCall): boolean {
  return call.destinations.length > 0 && call.destinations.every((d) => GA4_NAMING.has(d.toLowerCase()));
}

/**
 * Calls by event name within each repo group (`repos[].group`), so unrelated
 * products audited together are never compared with each other. Groups and
 * names are sorted.
 */
function byGroup(ctx: Context): [string, Map<string, TrackingCall[]>][] {
  const groups = new Map<string, Map<string, TrackingCall[]>>();
  for (const [name, calls] of ctx.byName) {
    for (const call of calls) {
      const group = ctx.groupOf(call.location.repo);
      let names = groups.get(group);
      if (!names) groups.set(group, (names = new Map()));
      const list = names.get(name);
      if (list) list.push(call);
      else names.set(name, [call]);
    }
  }
  return [...groups].sort(([a], [b]) => compareText(a, b));
}

/**
 * Names that differ only in case, spacing or punctuation, or by a small typo,
 * grouped across the repos of each repo group (one finding per set of names,
 * not per pair).
 *
 * Names with the same key always group. Typo links only merge two groups when
 * every name in one is a typo away from every name in the other, so chains
 * (A~B, B~C, C~D…) never snowball into one meaningless group.
 */
function nearDuplicateRules(ctx: Context): Finding[] {
  const groups = byGroup(ctx);
  const sets = groups.flatMap(([group, byName]) => nearDuplicates(ctx, byName).map((set) => ({ ...set, group })));
  sets.sort((a, b) => b.total - a.total || compareText(a.variants[0]!, b.variants[0]!) || compareText(a.group, b.group));
  const named = groups.length > 1;
  const findings = sets.slice(0, MAX_NEAR_DUPLICATE_GROUPS).map(({ variants, byName, group }) => {
    const calls = (name: string) => byName.get(name)!.length;
    const [keep, ...rename] = variants as [string, ...string[]];
    const exact = new Set(variants.map(nameKey)).size === 1;
    const why = exact ? "differ only in case, spacing or punctuation" : "differ by a small edit";
    const shown = variants.map((n) => `${code(n)} (${count(calls(n), "call site")})`);
    const reason = ctx.plan?.has(keep)
      ? " (the planned name)"
      : calls(keep) > calls(rename[0]!)
        ? " (the name with the most call sites)"
        : "";
    const where = named ? ` in repo group ${code(group || "(no group)")}` : "";
    return finding("near_duplicate_names", {
      event: keep,
      message: `${list(shown, 6)} ${why}${where}, so one event is likely tracked under ${num(variants.length)} names.`,
      fix:
        `Use ${code(keep)} everywhere${reason} and rename ${list(rename.map(code))}, unless they really are different events; ` +
        "add an alias or a rename in the destination so the history of the old names is kept.",
      calls: rename.flatMap((n) => byName.get(n)!),
      scope: group,
    });
  });
  const hidden = sets.length - findings.length;
  if (hidden > 0) {
    findings.push(
      finding("near_duplicate_names", {
        message: `${count(hidden, "more group")} of near-duplicate names ${hidden === 1 ? "is" : "are"} not listed; only the ${num(MAX_NEAR_DUPLICATE_GROUPS)} groups with the most call sites are.`,
        fix: "Resolve the listed groups, then run the audit again to see the rest.",
      }),
    );
  }
  return findings;
}

/** Sets of near-duplicate names among `byName`, each with its variants ordered keep-first. */
function nearDuplicates(ctx: Context, byName: Map<string, TrackingCall[]>): { variants: string[]; total: number; byName: Map<string, TrackingCall[]> }[] {
  const names = [...byName.keys()].filter((n) => !isReserved(n) && nameKey(n));
  const byKey = groupBy(names, nameKey);
  const keys = [...byKey.keys()].sort(compareText);
  const index = new NameIndex(names, ctx.thresholds.typoMinLength);
  const pair = (a: string, b: string) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);
  const linked = new Set<string>();
  const links: [string, string][] = [];
  for (const a of keys) {
    for (const { name, distance } of index.similar(byKey.get(a)![0]!)) {
      const b = nameKey(name);
      if (distance === 0 || b < a || linked.has(pair(a, b))) continue;
      linked.add(pair(a, b));
      links.push([a, b]);
    }
  }
  const clusterOf = new Map(keys.map((k) => [k, [k]]));
  for (const [a, b] of links) {
    const ca = clusterOf.get(a)!;
    const cb = clusterOf.get(b)!;
    if (ca === cb || !ca.every((x) => cb.every((y) => linked.has(pair(x, y))))) continue;
    const merged = [...ca, ...cb];
    for (const k of merged) clusterOf.set(k, merged);
  }

  const calls = (name: string) => byName.get(name)!.length;
  return [...new Set(clusterOf.values())]
    .map((cluster) => cluster.flatMap((k) => byKey.get(k)!))
    .filter((members) => members.length > 1)
    .map((members) => {
      // Prefer the planned name, then the one with most call sites.
      const variants = [...members].sort(
        (a, b) => Number(ctx.plan?.has(b) ?? 0) - Number(ctx.plan?.has(a) ?? 0) || calls(b) - calls(a) || compareText(a, b),
      );
      return { variants, total: members.reduce((sum, n) => sum + calls(n), 0), byName };
    });
}

/**
 * Call sites of one event that send different property sets, within each repo
 * group. Opt-in (see `RULES`): it runs only when `rules` in the config names it.
 * Planned events are skipped: the plan, not the majority of call sites, says
 * what is right, and the plan rules already compare every call against it.
 *
 * Only keys some call site writes itself are compared, and a key a wrapper
 * adds counts as sent by the calls through it: a call through a wrapper that
 * adds `orgId` and a direct call writing `orgId` send the same keys. Keys that
 * only wrappers add differ by wrapper, not by call site, so they are left out
 * of the comparison; the message still names them, with the wrapper.
 */
function inconsistentPropertyRules(ctx: Context): Finding[] {
  if (dormant(ctx.config.rules, "inconsistent_properties")) return [];
  const findings: Finding[] = [];
  for (const [group, byName] of byGroup(ctx)) {
    for (const [name, calls] of byName) {
      if (ctx.plan?.has(name)) continue;
      const closed = calls.filter((c) => !c.propertiesOpen);
      if (closed.length < 2) continue;
      const found = inconsistentProperties(name, closed, group);
      if (found) findings.push(found);
    }
  }
  return findings;
}

function inconsistentProperties(name: string, closed: readonly TrackingCall[], group: string): Finding | undefined {
  // `$`-prefixed keys ($set, $groups) are vendor instructions, not event properties.
  const written = new Set(closed.flatMap((c) => c.properties.filter((p) => !p.addedBy && !p.name.startsWith("$")).map((p) => p.name)));
  const sets = new Map<string, { props: string[]; calls: TrackingCall[] }>();
  for (const call of closed) {
    const props = [...new Set(call.properties.filter((p) => written.has(p.name)).map((p) => p.name))].sort(compareText);
    const key = props.join("\u0000");
    const set = sets.get(key) ?? { props, calls: [] };
    set.calls.push(call);
    sets.set(key, set);
  }
  if (sets.size < 2) return undefined;

  const variants = [...sets.values()].sort((a, b) => b.calls.length - a.calls.length || compareText(a.props.join(), b.props.join()));
  const differing = [...written].filter((p) => !variants.every((v) => v.props.includes(p))).sort(compareText);
  // Keys only a wrapper adds are not compared, but leaving them out of the message could say calls send nothing
  // (a component that sends `id` and `title` for its callers); keys every call site gets are no difference and stay out.
  const wrapperOnly = (c: TrackingCall) => c.properties.filter((p) => p.addedBy && !written.has(p.name) && !p.name.startsWith("$"));
  const everywhere = closed.map((c) => new Set(wrapperOnly(c).map((p) => p.name))).reduce((all, keys) => new Set([...all].filter((k) => keys.has(k))));
  const shown = variants.slice(0, 4).map((v) => {
    const added = v.calls.flatMap(wrapperOnly).filter((p) => !everywhere.has(p.name));
    const own = v.props.length ? list(v.props.map(code), 8) : "no properties";
    const extra = added.length
      ? ` written at the call, plus ${list([...new Set(added.map((p) => p.name))].sort(compareText).map(code), 8)} added by ${list([...new Set(added.map((p) => p.addedBy!))].sort(compareText).map(code))}`
      : "";
    return `${own}${extra} (${count(v.calls.length, "call site")})`;
  });
  if (variants.length > 4) shown.push(`${num(variants.length - 4)} more`);
  return finding("inconsistent_properties", {
    event: name,
    ...(differing.length === 1 ? { property: differing[0]! } : {}),
    message: `${code(name)} is sent with ${num(variants.length)} different property sets across ${count(closed.length, "call site")}: ${shown.join("; ")}.`,
    fix: `Send the same properties from every call site (${list(differing.map(code), 8)} ${differing.length === 1 ? "differs" : "differ"}), or use separate events if the calls mean different things.`,
    calls: variants.slice(1).flatMap((v) => v.calls),
    scope: group,
  });
}

/**
 * Calls whose event name is unknown, one finding per callee and expression.
 * Without a plan, template names are reported here too: only a plan gives
 * their pattern something to match against. Reported per call site, so
 * suppressed call sites are left out.
 */
function unresolvedRules(ctx: Context): Finding[] {
  const pending = [...ctx.unresolved, ...(ctx.plan ? [] : ctx.templates.map((t) => t.call))];
  const groups = groupBy(pending, (call) => `${call.callee}\u0000${expressionOf(call)}`);
  return [...groups].flatMap(([identity, all]) => {
    const calls = ctx.suppression.keep("unresolved_event_name", {}, all);
    if (!calls.length) return [];
    const call = calls[0]!;
    const expr = code(expressionOf(call));
    const callee = code(call.callee);
    const where = count(calls.length, "call site");
    const event = call.event;
    if (event.kind === "reference") {
      return finding("unresolved_event_name", {
        message: `${expr} passed to ${callee} did not resolve to a string at ${where}, so ${calls.length === 1 ? "it is" : "they are"} not checked.`,
        fix:
          `Define ${expr} with a string value in an audited repo. If it comes from an installed package, list the package ` +
          "under `resolvePackages` in the audit config; if it comes from another repo, add that repo to the audit.",
        calls,
        unsuppressed: all,
        identity,
      });
    }
    // Catch-all templates (`${name}`) land in `unresolved`; the rest only reach here without a plan.
    if (event.kind === "template" && patternMatcher(event.pattern)) {
      return finding("unresolved_event_name", {
        message: `${callee} builds its event name from the template ${expr} (pattern ${code(event.pattern)}) at ${where}; without a tracking plan it is only matched against exported data.`,
        fix: "Add a tracking plan so the pattern is checked against planned names, or send one literal name per event.",
        calls,
        unsuppressed: all,
        identity,
      });
    }
    return finding("unresolved_event_name", {
      message: `The event name ${expr} passed to ${callee} could not be resolved at ${where}, so ${calls.length === 1 ? "it is" : "they are"} not checked.`,
      fix: "Pass a string literal, or a constant defined with a string value in an audited repo.",
      calls,
      unsuppressed: all,
      identity,
    });
  });
}

function expressionOf(call: TrackingCall): string {
  return call.event.kind === "literal" ? call.event.name : call.event.expression;
}
