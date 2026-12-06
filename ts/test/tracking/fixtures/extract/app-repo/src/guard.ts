// Calls whose method names match a discovered wrapper ("track", "send") but
// that are not analytics: none of them may be reported.
import { progress } from "./progress";
import { analytics } from "./not-segment";

declare const queue: { track(entry: unknown): void };
declare const socket: { send(data: string): void };
declare const item: { id: string };

class Cache {
  track(key: string) {
    return key;
  }
}

export function unrelated(meta: { track(status: string): void }) {
  queue.track(item); // #queue
  socket.send("hello"); // #socket
  progress.track(item); // #progress
  new Cache().track("key"); // #cache
  analytics.track("Looks Like Segment"); // #local-analytics
  meta.track("model_failed"); // #one-word
}
