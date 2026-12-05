import type { Finding, FindingRule } from "../types.js";

export interface RuleInfo {
  severity: Finding["severity"];
  /** Short title, e.g. for SARIF `shortDescription`. */
  title: string;
  /** What the rule checks and how to resolve it. */
  description: string;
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
      "Code sends an event the tracking plan does not define, or one the plan marks as deprecated. Template names count as planned when their pattern matches a planned name. Vendor events such as $pageview are ignored unless the plan defines them.",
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
      "A destination receives an event no audited call site sends, after applying that destination's event transforms. Vendor events such as $pageview are ignored.",
  },
  observed_property_type_drift: {
    severity: "warning",
    title: "Property arrives with mixed or unexpected types",
    description:
      "In exported data, a property arrives with a type other than the planned or dominant one, or a required property arrives missing or null, in at least 1% of events and at least 10 events. Destination property transforms suppress the differences they explain.",
  },
  naming_convention: {
    severity: "info",
    title: "Event name breaks the naming convention",
    description:
      "An event name does not follow the configured naming style, or the style most names in its repo use. Namespace prefixes such as `area:` are ignored.",
  },
  near_duplicate_names: {
    severity: "info",
    title: "Event names that look like the same event",
    description: "Several event names differ only in case, spacing, punctuation or a small typo, so the same action is likely tracked under more than one name.",
  },
  inconsistent_properties: {
    severity: "info",
    title: "Call sites send different properties",
    description:
      "Call sites of one event send different property sets. Planned events are checked against the plan instead, and calls with spread or variable properties are ignored.",
  },
  unresolved_event_name: {
    severity: "info",
    title: "Event name could not be resolved",
    description:
      "The checker could not determine the event name at these call sites (a variable, a function result or an unresolved constant), so they are excluded from the other checks.",
  },
};

export const RULE_ORDER = Object.keys(RULES) as FindingRule[];
export const SEVERITY_ORDER: readonly Finding["severity"][] = ["error", "warning", "info"];
