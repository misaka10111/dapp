// MilestoneFund pin relay.
// Verifies the uploaded CAR before asking the pinning service to store it, so the
// server-side pinning quota can never be spent on malformed or mismatched claims.

import { CarReader } from "@ipld/car";
import { sha256 } from "multiformats/hashes/sha2";
import { digestFromCid, normalizeDigestHex } from "../../src/ipfs.js";
import { pinCar } from "./pinning.js";

export const MAX_CAR_BYTES = 32 * 1024 * 1024;
export const MAX_CAR_BLOCKS = 8192;
export const DEFAULT_PIN_RATE_LIMIT = 30;
const RATE_WINDOW_MS = 60_000;
// Bounds the per-isolate bucket map against clients rotating source IPs.
const RATE_BUCKET_CAP = 4096;
const rateBuckets = new Map();

export function resetRateLimits() {
  rateBuckets.clear();
}

function allowRateLimit(identity, limit, now = Date.now()) {
  if (rateBuckets.size >= RATE_BUCKET_CAP) {
    for (const [key, entry] of rateBuckets)
      if (now >= entry.resetAt) rateBuckets.delete(key);
    // Last resort: fail open rather than grow without bound.
    if (rateBuckets.size >= RATE_BUCKET_CAP) rateBuckets.clear();
  }
  const bucket = rateBuckets.get(identity);
  if (!bucket || now >= bucket.resetAt) {
    rateBuckets.set(identity, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return true;
  }
  if (bucket.count >= limit) return false;
  bucket.count++;
  return true;
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function corsHeaders(env, origin) {
  const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim());
  const headers = {
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type,x-evidence-digest,x-relay-key",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (origin && allowed.includes(origin))
    headers["Access-Control-Allow-Origin"] = origin;
  return headers;
}

function json(body, headers, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const cors = corsHeaders(env, origin);
    const url = new URL(request.url);

    if (request.method === "OPTIONS")
      return new Response(null, { status: 204, headers: cors });

    if (request.method === "GET" && url.pathname === "/health")
      return json({ ok: true }, cors);

    if (request.method === "POST" && url.pathname === "/pin") {
      if (!env.RELAY_KEY)
        return json({ error: "Relay key is not configured" }, cors, 503);
      if (request.headers.get("x-relay-key") !== env.RELAY_KEY)
        return json({ error: "Invalid relay key" }, cors, 401);

      const limit = Number(env.RATE_LIMIT ?? DEFAULT_PIN_RATE_LIMIT);
      if (!Number.isInteger(limit) || limit <= 0)
        return json({ error: "Invalid rate limit" }, cors, 500);
      const identity = request.headers.get("CF-Connecting-IP") ?? "unknown";
      if (!allowRateLimit(identity, limit))
        return json({ error: "Too many pin requests" }, cors, 429);

      let expected;
      try {
        expected = normalizeDigestHex(request.headers.get("x-evidence-digest"));
      } catch {
        return json(
          { error: "Missing or invalid x-evidence-digest header" },
          cors,
          400,
        );
      }

      // Reject an oversized declared body before buffering it into isolate memory.
      const declared = Number(request.headers.get("Content-Length") ?? 0);
      if (declared > MAX_CAR_BYTES)
        return json({ error: "CAR size out of range" }, cors, 413);
      const carBytes = new Uint8Array(await request.arrayBuffer());
      if (carBytes.length === 0 || carBytes.length > MAX_CAR_BYTES)
        return json({ error: "CAR size out of range" }, cors, 413);

      let reader;
      try {
        reader = await CarReader.fromBytes(carBytes);
      } catch {
        return json({ error: "Body is not a valid CAR" }, cors, 400);
      }

      const roots = await reader.getRoots();
      if (roots.length !== 1)
        return json({ error: "CAR must have exactly one root" }, cors, 400);
      let rootDigest;
      try {
        rootDigest = digestFromCid(roots[0]);
      } catch {
        return json({ error: "CAR root CID must use sha256" }, cors, 400);
      }
      if (rootDigest !== expected)
        return json(
          { error: "CAR root does not match x-evidence-digest" },
          cors,
          400,
        );

      let blockCount = 0;
      for await (const cid of reader.cids()) {
        if (++blockCount > MAX_CAR_BLOCKS)
          return json({ error: "CAR contains too many blocks" }, cors, 413);
        const block = await reader.get(cid);
        if (!block) return json({ error: "Incomplete CAR" }, cors, 400);
        const digest = await sha256.digest(block.bytes);
        if (!bytesEqual(digest.digest, cid.multihash.digest))
          return json({ error: "CAR block does not match its CID" }, cors, 400);
      }

      try {
        const pinned = await pinCar(env, carBytes, expected);
        return json(
          {
            ok: true,
            digest: expected,
            cid: pinned.cid,
            isDuplicate: pinned.isDuplicate,
          },
          cors,
        );
      } catch (err) {
        return json(
          { error: "Pinning service rejected the upload", detail: err.message },
          cors,
          502,
        );
      }
    }

    return json({ error: "Not found" }, cors, 404);
  },
};
