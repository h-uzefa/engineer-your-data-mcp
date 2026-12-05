import posthog from "posthog-js";
import { PostHog } from "posthog-node";
import { track as amplitudeTrack } from "@amplitude/analytics-browser";
import { RudderAnalytics } from "@rudderstack/analytics-js";

declare const heap: { track(name: string, props?: object): void };
declare function gtag(...args: unknown[]): void;

const rudderanalytics = new RudderAnalytics();
const server = new PostHog("key");

export function sendAll() {
  posthog.capture("PostHog Event", { a: 1 }); // #posthog
  server.capture({ distinctId: "u1", event: "Server Event", properties: { b: 2 } }); // #posthog-node
  amplitudeTrack("Amplitude Event", { c: 3 }); // #amplitude
  rudderanalytics.track("Rudder Event"); // #rudderstack
  window.mixpanel.track("Mixpanel Event"); // #mixpanel
  heap.track("Heap Event", {}); // #heap
  gtag("event", "purchase", { value: 9.99 }); // #ga4
  gtag("config", "G-123"); // #ga4-config
}
