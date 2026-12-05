import { AnalyticsBrowser } from "@segment/analytics-next";
import mixpanel from "mixpanel-browser";

const analytics = AnalyticsBrowser.load({ writeKey: "test" });

/** Shared wrapper: one call fans out to two destinations. */
export function trackEvent(name: string, properties?: Record<string, unknown>) {
  const payload = { ...properties, sdk_version: "1.0.0" };
  analytics.track(name, payload);
  mixpanel.track(name, payload);
}

export class Tracker {
  track(event: string, props: Record<string, unknown> = {}) {
    trackEvent(event, { ...props, source: "tracker" });
  }
}
