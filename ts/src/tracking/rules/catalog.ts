import type { AuditConfig, Finding, FindingRule } from "../types.js";

export interface RuleInfo {
  /** The severity its findings get, unless `rules` in the config sets another. */
  severity: Finding["severity"];
  /** Short title, e.g. for SARIF `shortDescription`. */
  title: string;
  /** What the rule checks and how to resolve it. */
  description: string;
  /**
   * The rule runs only when `rules` in the config names it (with a severity), because too many
   * of its findings are intended behaviour to report them by default.
   */
  optIn?: true;
}

/**
 * Every rule with its fixed severity: errors break a contract the plan states,
 * warnings are drift between code, plan and data, info is hygiene.
 * Key order is the order findings and reports list rules in.
 */
export const RULES: Record<FindingRule, RuleInfo> = {
  property_missing: {
    severity: "error",
    title: "Required property missing",
    description:
      "A call site omits a property the tracking plan marks as required. Calls whose properties come from a spread or a variable are not checked, since their full list is unknown.",
  },
  property_type_mismatch: {
    severity: "error",
    title: "Property type or value differs from the plan",
    description:
      "A call site sends a literal whose type differs from the planned type, a value outside the planned allowed values, or null for a required property.",
  },
  unplanned_event: {
    severity: "warning",
    title: "Event not in the tracking plan",
    description:
      "Code sends an event the tracking plan does not define. Template names count as planned when their pattern matches a planned name, and a conditional name (`a ? \"X\" : \"Y\"`) counts as each of its names. Vendor events such as $pageview are ignored unless the plan defines them.",
  },
  deprecated_event_sent: {
    severity: "warning",
    title: "Deprecated event still sent",
    description:
      "The tracking plan marks an event as deprecated, but code still sends it, or it still arrives at a destination although no audited call site sends it (an older client release, or another app).",
  },
  planned_not_in_code: {
    severity: "warning",
    title: "Planned event never sent",
    description: "An active event in the tracking plan has no call site in the audited repos. Deprecated plan entries are expected to be absent and are not reported.",
  },
  property_unplanned: {
    severity: "warning",
    title: "Property not in the tracking plan",
    description: "A call site sends a property the tracking plan does not define for that event.",
  },
  planned_not_observed: {
    severity: "warning",
    title: "Planned event never arrived",
    description:
      "An active planned event is missing from a destination's exported data, after applying that destination's event transforms. Only destinations the plan lists (or all, when it lists none) and that have exported data are checked.",
  },
  observed_not_in_code: {
    severity: "warning",
    title: "Arriving event not sent by any call site",
    description:
      "A destination receives an event no audited call site sends, after applying that destination's event transforms. Events the vendor's SDK sends by itself ($pageview, [Amplitude] Page Viewed, Amplitude session_start, Segment's Application Opened, GA4's page_view and the like) are ignored, as are the destination's `ignoreEvents` from the config. Deprecated plan events are reported as deprecated_event_sent instead.",
  },
  observed_property_type_drift: {
    severity: "warning",
    title: "Property arrives with mixed or unexpected types",
    description:
      "In exported data, a property arrives with a type other than the planned or dominant one, or a required property arrives missing or null, in at least 1% of events and at least 10 events (`thresholds.driftMinShare` and `driftMinEvents` in the config). Destination property transforms suppress the differences they explain.",
  },
  naming_convention: {
    severity: "info",
    title: "Event name breaks the naming convention",
    description:
      "An event name does not follow the naming style configured for its repo (`repos[].naming`, else `naming`), or the style most names in its repo use. Namespace prefixes such as `area:` are ignored, and so are GA4's recommended event names (`purchase`, `sign_up`...) and, against styles GA4 cannot store (Title Case, Sentence case, lower case, kebab-case), calls that only send to GA4 or Firebase Analytics.",
  },
  near_duplicate_names: {
    severity: "info",
    title: "Event names that look like the same event",
    description:
      "Several event names differ only in case, spacing, punctuation or a small typo, so the same action is likely tracked under more than one name. Names are compared within a repo group (`repos[].group`; repos without one form a single group).",
  },
  inconsistent_properties: {
    severity: "info",
    title: "Call sites send different properties",
    description:
      "Call sites of one event send different property sets. Off unless `rules` in the config sets a severity for it (`inconsistent_properties: info`): on open-source code about half of its findings were intended, such as error details sent only on failure. Planned events are checked against the plan instead, calls with spread or variable properties are ignored, keys a wrapper adds count as sent by its calls, and call sites are compared within a repo group (`repos[].group`).",
    optIn: true,
  },
  unresolved_event_name: {
    severity: "info",
    title: "Event name could not be resolved",
    description:
      "The checker could not determine the event name at these call sites (a variable, a function result or an unresolved constant), so they are excluded from the other checks. Conditionals whose every branch is a known name are not reported: they count as each name.",
  },
};

/**
 * Whether `rule` is opt-in and `rules` does not name it, so it does not run:
 * nothing it would find is reported or counted as left out.
 */
export function dormant(rules: AuditConfig["rules"], rule: FindingRule): boolean {
  return RULES[rule].optIn === true && rules?.[rule] === undefined;
}

export const RULE_ORDER = Object.keys(RULES) as FindingRule[];
export const SEVERITY_ORDER: readonly Finding["severity"][] = ["error", "warning", "info"];
