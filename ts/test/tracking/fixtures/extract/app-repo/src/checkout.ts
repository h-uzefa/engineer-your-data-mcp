import { Events, Tracker } from "@acme/analytics";
import * as C from "@/constants";
import Defaults from "./constants/events";
import { Checkout as CO, EVENT_DEFS, NAMES } from "./constants";
import { logEvent, send, telemetry } from "./telemetry";

declare const extra: Record<string, unknown>;
let eventName = "Changes At Runtime";

export function checkout(step: number, user: { id: string }) {
  eventName = String(step);
  telemetry.track(Events.SIGNED_UP, { plan: "pro", seats: 3, trial: false, coupon: null, total: -1.5, user, ...extra }); // #reexport
  telemetry.track(Events.nested.opened); // #nested
  telemetry.track(CO.Started, { step: 1, id: user.id, ok: !step, tags: ["a"], meta: {}, label: `s${step}` }); // #enum
  telemetry.track(C.PAGE_EVENTS.VIEWED); // #namespace
  telemetry.track(Defaults.LOGGED_OUT); // #default
  telemetry.track(NAMES.clicked); // #const-template
  telemetry.track(EVENT_DEFS.INVITED); // #event-object
  telemetry.track(`checkout:${step}:done`); // #template
  telemetry.track(eventName); // #dynamic
  telemetry.track(C.MISSING); // #unresolved
  const local = "Local Constant";
  telemetry.track(local); // #local
  logEvent({ type: "Checkout Completed", total: 10, currency: "EUR" }); // #object-arg
  new Tracker().track("Tracker Event", { a: 1 }); // #method
  send("Sent Event"); // #generic-import
}
