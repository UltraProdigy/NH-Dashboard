/**
 * Public answers kept in the Cache API, so most anonymous views never reach D1.
 * Keys are made here, never taken from the request, and only the public tier
 * uses this: anything per person must not go through it.
 */

const CLIENT = "private, no-store";

const served = (res, state) => {
  const out = new Response(res.body, res);
  out.headers.set("cache-control", CLIENT);
  out.headers.set("x-edge-cache", state);
  return out;
};

export async function edgeCached(ctx, origin, key, ttl, build) {
  const cache = globalThis.caches?.default;
  if (!cache) return build();
  const id = new Request(`${origin}/__edge/${key}`);
  const hit = await cache.match(id).catch(() => undefined);
  if (hit) return served(hit, "hit");
  const res = await build();
  if (res.status !== 200) return res;
  const stored = new Response(res.clone().body, res);
  stored.headers.set("cache-control", `public, max-age=${ttl}`);
  ctx.waitUntil(cache.put(id, stored).catch(() => {}));
  return served(res, "miss");
}
