import posthog from "posthog-js";

export function signedUp(plan) {
  posthog.capture("Signed Up", { plan });
}
