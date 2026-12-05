// The package isn't part of the config, so the import can't be followed:
// a distinctive wrapper name with a name-like argument is enough evidence.
import { trackEvent } from "@acme/unpublished";

export function external() {
  trackEvent("External Event"); // #unresolvable-import
}
