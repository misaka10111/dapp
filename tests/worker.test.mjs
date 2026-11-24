import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { CarReader, CarWriter } from "@ipld/car";
import { CID } from "multiformats/cid";
import { sha512 } from "multiformats/hashes/sha2";
import * as raw from "multiformats/codecs/raw";

import worker, { MAX_CAR_BYTES, resetRateLimits } from "../worker/src/index.js";
import { buildEvidencePackage } from "../src/ipfs.js";

const FIXED_NOW = "2026-11-16T04:00:00.000Z";
const ENV = {
  RELAY_KEY: "secret",
  PINATA_JWT: "test-pinata-jwt",
  ALLOWED_ORIGINS: "http://localhost:5173",
};

async function packageEvidence() {
  const encoder = new TextEncoder();
  return buildEvidencePackage(
    [{ name: "report.txt", bytes: encoder.encode("Delivered milestone evidence") }],
    "Milestone delivered.",
    { now: FIXED_NOW },
  );
}

async function pinRequest(pkg, key = ENV.RELAY_KEY) {
  return new Request("https://relay.example.workers.dev/pin", {
    method: "POST",
    headers: {
      "Content-Type": "application/vnd.ipld.car",
      "x-evidence-digest": pkg.digestHex,
      "x-relay-key": key,
    },
    body: pkg.car,
  });
}

function mockPinata(calls = []) {
  mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, init });
    return new Response(
      JSON.stringify({ data: { cid: "QmPinned", is_duplicate: false } }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  });
}

function concatBytes(parts) {
  const total = parts.reduce((n, part) => n + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function corruptOneBlock(pkg) {
  const reader = await CarReader.fromBytes(pkg.car);
  const roots = await reader.getRoots();
  const blocks = [];
  for await (const cid of reader.cids()) {
    const block = await reader.get(cid);
    blocks.push({ cid, bytes: new Uint8Array(block.bytes) });
  }
  const target = blocks.find(({ cid }) => !roots.some((root) => root.equals(cid)));
  assert.ok(target, "Expected at least one non-root block");
  target.bytes[0] ^= 0xff;

  const { writer, out } = CarWriter.create(roots);
  const parts = [];
  const drain = (async () => {
    for await (const part of out) parts.push(part);
  })();
  for (const block of blocks) await writer.put(block);
  await writer.close();
  await drain;
  return concatBytes(parts);
}

test("valid CAR is hash-checked, rate limited and pinned", async () => {
  resetRateLimits();
  const calls = [];
  mockPinata(calls);
  const pkg = await packageEvidence();

  const response = await worker.fetch(await pinRequest(pkg), ENV);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body, {
    ok: true,
    digest: pkg.digestHex,
    cid: "QmPinned",
    isDuplicate: false,
  });
  assert.equal(calls[0].url, "https://uploads.pinata.cloud/v3/files");
  assert.equal(calls[0].init.headers.Authorization, "Bearer test-pinata-jwt");
});

test("missing relay key configuration is rejected before pinning", async () => {
  resetRateLimits();
  let fetched = false;
  mock.method(globalThis, "fetch", async () => {
    fetched = true;
    return new Response("{}", { status: 200 });
  });
  const pkg = await packageEvidence();

  const response = await worker.fetch(
    await pinRequest(pkg),
    { ...ENV, RELAY_KEY: "" },
  );
  assert.equal(response.status, 503);
  assert.match((await response.json()).error, /Relay key is not configured/);
  assert.equal(fetched, false);
});

test("wrong relay key is rejected before pinning", async () => {
  resetRateLimits();
  let fetched = false;
  mock.method(globalThis, "fetch", async () => {
    fetched = true;
    return new Response("{}", { status: 200 });
  });
  const pkg = await packageEvidence();

  const response = await worker.fetch(await pinRequest(pkg, "wrong"), ENV);
  assert.equal(response.status, 401);
  assert.match((await response.json()).error, /Invalid relay key/);
  assert.equal(fetched, false);
});

test("a block whose bytes do not match its CID is rejected", async () => {
  resetRateLimits();
  let fetched = false;
  mock.method(globalThis, "fetch", async () => {
    fetched = true;
    return new Response("{}", { status: 200 });
  });
  const pkg = await packageEvidence();
  const corrupted = await corruptOneBlock(pkg);

  const response = await worker.fetch(await pinRequest({ ...pkg, car: corrupted }), ENV);
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /block does not match its CID/);
  assert.equal(fetched, false);
});

test("a CAR whose root CID is not sha256-based gets a clean 400", async () => {
  resetRateLimits();
  let fetched = false;
  mock.method(globalThis, "fetch", async () => {
    fetched = true;
    return new Response("{}", { status: 200 });
  });
  const bytes = new TextEncoder().encode("hello");
  const cid = CID.create(1, raw.code, await sha512.digest(bytes));
  const { writer, out } = CarWriter.create([cid]);
  const parts = [];
  const drain = (async () => {
    for await (const part of out) parts.push(part);
  })();
  await writer.put({ cid, bytes });
  await writer.close();
  await drain;
  const car = concatBytes(parts);

  const pkg = await packageEvidence();
  const response = await worker.fetch(await pinRequest({ ...pkg, car }), ENV);
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /sha256/);
  assert.equal(fetched, false);
});

test("an oversized declared body is rejected before pinning", async () => {
  resetRateLimits();
  let fetched = false;
  mock.method(globalThis, "fetch", async () => {
    fetched = true;
    return new Response("{}", { status: 200 });
  });
  const pkg = await packageEvidence();
  const request = await pinRequest(pkg);
  request.headers.set("Content-Length", String(MAX_CAR_BYTES + 1));

  const response = await worker.fetch(request, ENV);
  assert.equal(response.status, 413);
  assert.match((await response.json()).error, /CAR size out of range/);
  assert.equal(fetched, false);
});

test("the per-isolate rate limit returns 429 after the configured requests", async () => {
  resetRateLimits();
  mockPinata();
  const pkg = await packageEvidence();
  const limitedEnv = { ...ENV, RATE_LIMIT: "2" };

  assert.equal((await worker.fetch(await pinRequest(pkg), limitedEnv)).status, 200);
  assert.equal((await worker.fetch(await pinRequest(pkg), limitedEnv)).status, 200);
  const response = await worker.fetch(await pinRequest(pkg), limitedEnv);
  assert.equal(response.status, 429);
  assert.match((await response.json()).error, /Too many pin requests/);
});
