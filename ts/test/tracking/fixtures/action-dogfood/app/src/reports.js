import posthog from "posthog-js";

export function reportExported(format, rows) {
  // `rows` is not in the plan: property_unplanned.
  posthog.capture("Report Exported", { format, rows });
}

export function reportShared() {
  // Not in the plan at all: unplanned_event.
  posthog.capture("Report Shared");
}
