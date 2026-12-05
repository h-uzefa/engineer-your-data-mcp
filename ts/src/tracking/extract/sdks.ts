/**
 * Analytics SDKs recognised without configuration: which packages and
 * browser globals they come from, which methods send an event, and where
 * the event name and properties sit in the call.
 */

export type Destination =
  | "posthog"
  | "segment"
  | "rudderstack"
  | "mixpanel"
  | "amplitude"
  | "ga4"
  | "heap"
  | "gtm"
  | "firebase"
  | "snowplow"
  | "braze"
  | "vercel";

/** Where a sink call holds the event name and properties. */
export type SinkLayout =
  /**
   * `track(name, props)`, or `track({ event, properties })` when the first argument is an object literal or the
   * file imports the server flavour; the object's keys are the SDK's {@link objectKeys}.
   */
  | { form: "auto" }
  | { form: "positional"; event: number; properties: number }
  /**
   * One object argument only: the name under `event` (and `eventSub` below it), the properties under `properties`
   * (and `propertiesSub`), or, without `properties`, the object's other keys. `iglu`: the name is an Iglu schema URI
   * (`iglu:com.acme/signed_up/jsonschema/1-0-0`), whose name part is the event name.
   */
  | { form: "object"; event: string; eventSub?: string; properties?: string; propertiesSub?: string; iglu?: boolean };

interface Sdk {
  destination: Destination;
  /** Packages whose import proves the SDK; absent for SDKs that are only a browser global (GTM's `dataLayer`). */
  packages?: RegExp;
  /** Global names the browser snippet installs, e.g. `window.analytics`. */
  globals: readonly string[];
  /** Methods that send an event: `x.track(name, props)`. */
  methods: Readonly<Record<string, SinkLayout>>;
  /** Named exports that are themselves sinks, e.g. `import { track } from "@amplitude/analytics-browser"`. */
  functions: Readonly<Record<string, SinkLayout>>;
  /** Keys used by the "auto" object form, e.g. posthog-node `capture({ distinctId, event, properties })`. */
  objectKeys: { event: string; properties: string };
}

const AUTO: SinkLayout = { form: "auto" };
const NAME_THEN_PROPS: SinkLayout = { form: "positional", event: 0, properties: 1 };
/** Snowplow structured events have no name: `action` is the closest thing, and is what is reported. */
const SNOWPLOW_STRUCT: SinkLayout = { form: "object", event: "action" };
/** Snowplow self-describing events are named by their schema: `{ event: { schema, data } }`. */
const SNOWPLOW_SELF_DESCRIBING: SinkLayout = { form: "object", event: "event", eventSub: "schema", properties: "event", propertiesSub: "data", iglu: true };

const SDKS: readonly Sdk[] = [
  {
    destination: "posthog",
    packages: /^(posthog-js|posthog-node|posthog-react-native)(\/|$)|^@posthog\//,
    globals: ["posthog"],
    methods: { capture: AUTO },
    functions: {},
    objectKeys: { event: "event", properties: "properties" },
  },
  {
    destination: "segment",
    packages: /^(@segment\/analytics-(next|node|react-native)|analytics-node|@segment\/analytics\.js-core)(\/|$)/,
    globals: ["analytics"],
    methods: { track: AUTO },
    functions: {},
    objectKeys: { event: "event", properties: "properties" },
  },
  {
    destination: "rudderstack",
    packages: /^(@rudderstack\/|rudder-sdk-js$|rudder-sdk-node$)/,
    globals: ["rudderanalytics"],
    methods: { track: AUTO },
    functions: {},
    objectKeys: { event: "event", properties: "properties" },
  },
  {
    destination: "mixpanel",
    packages: /^(mixpanel-browser|mixpanel|mixpanel-react-native)$/,
    globals: ["mixpanel"],
    methods: { track: AUTO },
    functions: {},
    objectKeys: { event: "event", properties: "properties" },
  },
  {
    destination: "amplitude",
    packages: /^(@amplitude\/(analytics-[a-z-]+|unified)|amplitude-js)(\/|$)/,
    globals: ["amplitude"],
    methods: { track: AUTO, logEvent: AUTO },
    functions: { track: AUTO, logEvent: AUTO },
    objectKeys: { event: "event_type", properties: "event_properties" },
  },
  {
    destination: "heap",
    packages: /^(@heap\/|heap-api$|reactjs-heap$)/,
    globals: ["heap"],
    methods: { track: AUTO },
    functions: {},
    objectKeys: { event: "event", properties: "properties" },
  },
  {
    destination: "ga4",
    packages: /^react-ga4$/,
    globals: [],
    methods: { event: AUTO },
    functions: {},
    objectKeys: { event: "action", properties: "params" },
  },
  {
    // `dataLayer.push({ event: "x", ...props })`: only an object with an `event` key is an event.
    destination: "gtm",
    globals: ["dataLayer"],
    methods: { push: { form: "object", event: "event" } },
    functions: {},
    objectKeys: { event: "event", properties: "properties" },
  },
  {
    // Web (modular) `logEvent(analytics, name, params)`; React Native `analytics().logEvent(name, params)`.
    destination: "firebase",
    packages: /^(firebase\/analytics|@firebase\/analytics|@react-native-firebase\/analytics)$/,
    globals: [],
    methods: { logEvent: NAME_THEN_PROPS },
    functions: { logEvent: { form: "positional", event: 1, properties: 2 } },
    objectKeys: { event: "event", properties: "properties" },
  },
  {
    destination: "snowplow",
    packages: /^@snowplow\//,
    globals: [],
    methods: { trackStructEvent: SNOWPLOW_STRUCT, trackStructuredEvent: SNOWPLOW_STRUCT, trackSelfDescribingEvent: SNOWPLOW_SELF_DESCRIBING },
    functions: { trackStructEvent: SNOWPLOW_STRUCT, trackSelfDescribingEvent: SNOWPLOW_SELF_DESCRIBING },
    objectKeys: { event: "event", properties: "properties" },
  },
  {
    destination: "braze",
    packages: /^@braze\//,
    globals: ["braze"],
    methods: { logCustomEvent: NAME_THEN_PROPS },
    functions: { logCustomEvent: NAME_THEN_PROPS },
    objectKeys: { event: "event", properties: "properties" },
  },
  {
    // `track(name, props)` from `@vercel/analytics` and `@vercel/analytics/server`.
    destination: "vercel",
    packages: /^@vercel\/analytics(\/|$)/,
    globals: [],
    methods: { track: NAME_THEN_PROPS },
    functions: { track: NAME_THEN_PROPS },
    objectKeys: { event: "event", properties: "properties" },
  },
];

const BY_DESTINATION = new Map(SDKS.map((sdk) => [sdk.destination, sdk]));
const BY_GLOBAL = new Map(SDKS.flatMap((sdk) => sdk.globals.map((g) => [g, sdk.destination] as const)));

/** `gtag('event', name, params)`: the GA4 global function. */
export const GTAG = "gtag";

export function sdkForPackage(source: string): Destination | undefined {
  return SDKS.find((sdk) => sdk.packages?.test(source))?.destination;
}

/** Server SDKs take one object (`capture({ distinctId, event, properties })`) instead of positional arguments. */
export function isServerPackage(source: string): boolean {
  return /^(posthog-node|@segment\/analytics-node|analytics-node|@rudderstack\/rudder-sdk-node|rudder-sdk-node|@amplitude\/analytics-node)$/.test(source);
}

export function sdkForGlobal(name: string): Destination | undefined {
  if (name === GTAG) return "ga4";
  return BY_GLOBAL.get(name);
}

export function isSinkMethod(destination: Destination, method: string): boolean {
  return Object.hasOwn(BY_DESTINATION.get(destination)?.methods ?? {}, method);
}

export function isSinkFunction(destination: Destination, name: string): boolean {
  return Object.hasOwn(BY_DESTINATION.get(destination)?.functions ?? {}, name);
}

/** How a sink reads its arguments: `fn` when called as an imported function rather than a method. */
export function sinkLayout(destination: Destination, sink: string, fn: boolean): SinkLayout {
  const sdk = BY_DESTINATION.get(destination);
  const table = fn ? sdk?.functions : sdk?.methods;
  return (table && Object.hasOwn(table, sink) ? table[sink] : undefined) ?? AUTO;
}

export function objectKeys(destination: Destination): { event: string; properties: string } {
  return BY_DESTINATION.get(destination)?.objectKeys ?? { event: "event", properties: "properties" };
}

/**
 * The SDK a receiver's name refers to, for receivers like `this.rudderStack`
 * or `postHogClient`. Only used together with other evidence (an import of
 * that SDK in the same file), because the name alone proves nothing.
 */
export function sdkForName(name: string): Destination | undefined {
  const lower = name.toLowerCase();
  if (lower.includes("posthog")) return "posthog";
  if (lower.includes("rudder")) return "rudderstack";
  if (lower.includes("mixpanel")) return "mixpanel";
  if (lower.includes("amplitude")) return "amplitude";
  if (lower.includes("segment")) return "segment";
  if (lower.includes("firebase")) return "firebase";
  if (lower.includes("snowplow")) return "snowplow";
  if (lower.includes("braze")) return "braze";
  if (lower === "heap") return "heap";
  return undefined;
}

/**
 * Every method or function name that can be a sink, for recording calls the analysis can't bind. GTM's `push` is
 * left out (`list.push(x)` is everywhere): `dataLayer.push` is bound to the global when the file is analysed.
 */
export const SINK_NAMES: ReadonlySet<string> = new Set([
  GTAG,
  ...SDKS.flatMap((sdk) => [...Object.keys(sdk.methods), ...Object.keys(sdk.functions)]).filter((n) => n !== "push"),
]);

/**
 * Text a file must contain to hold an SDK call, for skipping the others before parsing them again: a sink name, or for
 * names too common as words (GA4's `event`, GTM's `push`), the call itself (`.event(`) or the global (`dataLayer`).
 */
export const SINK_TEXT = new RegExp(
  `(?<![\\w$])(?:${[...SINK_NAMES].filter((n) => n !== "event").join("|")}|dataLayer)(?![\\w$])|\\.event\\s*\\(`,
);

/**
 * A first-party analytics endpoint: a URL path with an `analytics`, `telemetry`, `track` or `tracking` segment
 * (`/api/v2/analytics/event`, `${base}/telemetry/page-hide`). A request posting an event-shaped body to one is a
 * sink whose destination is unknown (whatever the backend forwards to).
 */
export const ANALYTICS_URL = /(?:^|\/)(?:analytics|telemetry|track|tracking)(?:[/?#]|$)/;
/**
 * Source text that may hold such a request, for skipping the files that can't: a request call, and a URL with such a
 * segment (an import of `@acme/telemetry` alone matches the second).
 */
export function mentionsAnalyticsRequest(text: string): boolean {
  // `api.post<T>(` with its type arguments, or a comparison: a filter that may let through what the parse then drops.
  // Not `<[^>]*>`: with no `>` after it, every `.post <` would scan the rest of the file.
  return /(?:(?<![\w$])fetch|\.post|\.sendBeacon)\s*[<(]/.test(text) && /\/(?:analytics|telemetry|track|tracking)(?:[/?#`'"]|$)/m.test(text);
}
/** Keys of a request body that hold an event name; the generic ones only next to a `properties` key. */
export const HTTP_EVENT_KEYS = ["event", "eventName", "event_name", "eventType", "event_type"];
export const HTTP_GENERIC_EVENT_KEYS = ["type", "name", "action"];

/** Analytics packages (the package name is the first group) and the destination their events reach. */
const ANALYTICS_PACKAGES: readonly (readonly [RegExp, Destination])[] = [
  [/^(posthog-js|posthog-node|posthog-react-native|@posthog\/[^/]+)(\/|$)/, "posthog"],
  [/^(@segment\/[^/]+|analytics-node)(\/|$)/, "segment"],
  [/^(@rudderstack\/[^/]+|rudder-sdk-js|rudder-sdk-node)(\/|$)/, "rudderstack"],
  [/^(mixpanel[\w-]*)(\/|$)/, "mixpanel"],
  [/^(@amplitude\/[^/]+|amplitude-js)(\/|$)/, "amplitude"],
  [/^(firebase\/analytics|@firebase\/analytics|@react-native-firebase\/analytics)(\/|$)/, "firebase"],
  [/^(@snowplow\/[^/]+)(\/|$)/, "snowplow"],
  [/^(@braze\/[^/]+)(\/|$)/, "braze"],
  [/^(@vercel\/analytics)(\/|$)/, "vercel"],
  // Not the `heap` package: that is a binary heap, not Heap's SDK (which `sdkForPackage` doesn't take it for either).
  [/^(@heap\/[^/]+|heap-api|reactjs-heap)(\/|$)/, "heap"],
  [/^(react-ga4)(\/|$)/, "ga4"],
];

/**
 * Analytics packages whose import, with no recognised call to that destination, is worth reporting: the package
 * as imported (`@segment/analytics-next`, `firebase/analytics`), or undefined for any other import.
 */
export function analyticsPackage(source: string): { name: string; destination: Destination } | undefined {
  for (const [re, destination] of ANALYTICS_PACKAGES) {
    const m = re.exec(source);
    if (m) return { name: m[1]!, destination };
  }
  return undefined;
}
