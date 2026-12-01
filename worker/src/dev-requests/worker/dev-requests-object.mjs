import { createDevRequestQueue } from "./gtnh-dev-requests.mjs";

export class DevRequests {
  constructor(ctx, env) {
    if (!env.ORG_MANAGER_PRIVATE_KEY) throw new Error("Org Manager key is missing on nh-dashboard-app.");
    this.queue = createDevRequestQueue(ctx.storage, env);
  }

  fetch(request) {
    return this.queue.fetch(request);
  }

  alarm() {
    return this.queue.alarm();
  }
}
