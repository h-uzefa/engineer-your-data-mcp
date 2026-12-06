import { analytics } from "./analytics";

export function completeCheckout(total: number, coupon?: string) {
  analytics.logEvent({ type: "Checkout Completed", total, coupon });
}
