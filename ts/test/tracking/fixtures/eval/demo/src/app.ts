import { analytics } from "./analytics";

export function signUp(plan: string) {
  analytics.track("Signed Up", { plan });
}

export function placeOrder(total: number) {
  analytics
    .track("Order Placed", { total });
}
