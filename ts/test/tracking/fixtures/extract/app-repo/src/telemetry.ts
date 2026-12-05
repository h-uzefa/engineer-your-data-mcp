import { trackEvent } from "@acme/analytics";

/** App-level wrapper around the shared SDK repo's wrapper. */
export const telemetry = {
  track(event: string | { name: string }, props?: Record<string, unknown>) {
    const name = typeof event === "string" ? event : event.name;
    trackEvent(name, props);
  },
};

/** The event name travels inside the object argument. */
export function logEvent(ev: { type: string; [key: string]: unknown }) {
  trackEvent(ev.type, ev);
}

/** A wrapper with a very generic name. */
export function send(event: string) {
  telemetry.track(event);
}
