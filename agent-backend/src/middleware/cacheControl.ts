/**
 * Say explicitly what may be cached, and for how long.
 *
 * Two reasons, and the second is the important one.
 *
 * SPEED. The discovery endpoints are read constantly, identical for every
 * visitor, and change slowly — a marketplace listing is not different because
 * you personally asked for it. With a cache header they can be answered from
 * Cloudflare's edge instead of crossing the Atlantic to us-east-1, which is
 * where the latency actually goes: a warm connection to the origin answers in
 * ~210ms, but a cold one spends three round trips on TCP and TLS first. Cached
 * at the edge, a repeat read costs neither.
 *
 * SAFETY. A response with no Cache-Control is not "uncached" — it is cached
 * heuristically, by whatever CDN or browser is in the path, using its own
 * judgement. For an authenticated JSON response that is a data leak waiting for
 * the right two requests: one user's agents, earnings or operator console served
 * to the next caller. Everything not on the public list below is therefore
 * marked `private, no-store` rather than left to a heuristic.
 *
 * Mounted before the routers so a new route inherits no-store by default. A
 * route becomes cacheable only by being named here, which is the safe direction:
 * forgetting costs a round trip, not somebody's data.
 */

import { Request, Response, NextFunction } from "express";

/**
 * Public reads: identical for everyone, safe on a shared cache.
 *
 * Matched against the path WITHIN the v1 router (no /v1 prefix), lowercased.
 * Deliberately a small list — discovery and protocol metadata only. Anything
 * that varies by caller, or that a caller could influence, stays off it.
 */
const PUBLIC_READS: { pattern: RegExp; maxAge: number }[] = [
  // The listing changes when an agent is verified or its endpoint health flips.
  // Half a minute of staleness is invisible to a browser and removes most of
  // the origin traffic.
  { pattern: /^\/agents\/marketplace(\/.*)?$/, maxAge: 30 },
  // A public agent profile: capabilities, reviews, track record.
  { pattern: /^\/agents\/[^/]+\/public$/, maxAge: 30 },
  { pattern: /^\/agents\/[^/]+\/reviews$/, maxAge: 30 },
  // Protocol metadata — effectively static.
  { pattern: /^\/x402\/(info|pricing)$/, maxAge: 300 },
];

export function cacheControl(req: Request, res: Response, next: NextFunction) {
  // Only GET/HEAD can be cached at all; a write is never cacheable.
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Cache-Control", "no-store");
    return next();
  }

  // A request carrying credentials is about the caller, whatever the path says.
  // The marketplace is public, but the same URL fetched with a session must not
  // land in a shared cache on the strength of its path alone.
  const authenticated = !!req.headers.cookie || !!req.headers["x-api-key"];

  const path = req.path.toLowerCase();
  const rule = PUBLIC_READS.find((r) => r.pattern.test(path));

  if (rule && !authenticated) {
    res.setHeader(
      "Cache-Control",
      // stale-while-revalidate: serve the cached copy instantly and refresh
      // behind it, so nobody waits for the origin on a warm path.
      `public, max-age=${rule.maxAge}, stale-while-revalidate=${rule.maxAge * 4}`
    );
    return next();
  }

  res.setHeader("Cache-Control", "private, no-store");
  // Vary on the credential headers so a cache can never serve an authenticated
  // response to an anonymous caller, or the reverse, if one of these is ever
  // made cacheable by mistake.
  res.setHeader("Vary", "Cookie, X-API-Key");
  return next();
}
