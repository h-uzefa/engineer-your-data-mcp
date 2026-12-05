import { telemetry } from "../telemetry";

export function inTest() {
  telemetry.track("Test Only Event"); // #test
}
