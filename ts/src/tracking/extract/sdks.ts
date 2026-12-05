/**
 * Analytics SDKs recognised without configuration: which packages and
 * browser globals they come from, which methods send an event, and where
 * the event name and properties sit in the call.
 */

export type Destination = "posthog" | "segment" | "rudderstack" | "mixpanel" | "amplitude" | "ga4" | "heap";

interface Sdk {
  destination: Destination;
  packages: RegExp;
  /** Global names the browser snippet installs, e.g. `window.analytics`. */
  globals: readonly string[];
  /** Methods that send an event: `x.track(name, props)` or `x.track({ event, properties })`. */
  methods: readonly string[];
  /** Named exports that are themselves sinks, e.g. `import { track } from "@amplitude/analytics-browser"`. */
  functions: readonly string[];
  /** Keys used by the object form, e.g. posthog-node `capture({ distinctId, event, properties })`. */
  objectKeys: { event: string; properties: string };
}

const SDKS: readonly Sdk[] = [
  {
    destination: "posthog",
    packages: /^(posthog-js|posthog-node|posthog-react-native)(\/|$)|^@posthog\//,
    globals: ["posthog"],
    methods: ["capture"],
    functions: [],
    objectKeys: { event: "event", properties: "properties" },
  },
  {
    destination: "segment",
    packages: /^(@segment\/analytics-(next|node|react-native)|analytics-node|@segment\/analytics\.js-core)(\/|$)/,
    globals: ["analytics"],
    methods: ["track"],
    functions: [],
    objectKeys: { event: "event", properties: "properties" },
  },
  {
    destination: "rudderstack",
    packages: /^(@rudderstack\/|rudder-sdk-js$|rudder-sdk-node$)/,
    globals: ["rudderanalytics"],
    methods: ["track"],
    functions: [],
    objectKeys: { event: "event", properties: "properties" },
  },
  {
    destination: "mixpanel",
    packages: /^(mixpanel-browser|mixpanel|mixpanel-react-native)$/,
    globals: ["mixpanel"],
    methods: ["track"],
    functions: [],
    objectKeys: { event: "event", properties: "properties" },
  },
  {
    destination: "amplitude",
    packages: /^(@amplitude\/(analytics-[a-z-]+|unified)|amplitude-js)(\/|$)/,
    globals: ["amplitude"],
    methods: ["track", "logEvent"],
    functions: ["track", "logEvent"],
    objectKeys: { event: "event_type", properties: "event_properties" },
  },
  {
    destination: "heap",
    packages: /^(@heap\/|heap-api$|reactjs-heap$)/,
    globals: ["heap"],
    methods: ["track"],
    functions: [],
    objectKeys: { event: "event", properties: "properties" },
  },
  {
    destination: "ga4",
    packages: /^react-ga4$/,
    globals: [],
    methods: ["event"],
    functions: [],
    objectKeys: { event: "action", properties: "params" },
  },
];

const BY_DESTINATION = new Map(SDKS.map((sdk) => [sdk.destination, sdk]));
const BY_GLOBAL = new Map(SDKS.flatMap((sdk) => sdk.globals.map((g) => [g, sdk.destination] as const)));

/** `gtag('event', name, params)`: the GA4 global function. */
export const GTAG = "gtag";

export function sdkForPackage(source: string): Destination | undefined {
  return SDKS.find((sdk) => sdk.packages.test(source))?.destination;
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
  return BY_DESTINATION.get(destination)?.methods.includes(method) ?? false;
}

export function isSinkFunction(destination: Destination, name: string): boolean {
  return BY_DESTINATION.get(destination)?.functions.includes(name) ?? false;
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
  if (lower === "heap") return "heap";
  return undefined;
}

/** Every method or function name that can be a sink, for pre-filtering files and calls. */
export const SINK_NAMES: ReadonlySet<string> = new Set([
  GTAG,
  ...SDKS.flatMap((sdk) => [...sdk.methods, ...sdk.functions]),
]);
