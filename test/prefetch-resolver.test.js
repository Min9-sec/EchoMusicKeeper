import assert from "node:assert/strict";
import test from "node:test";
import { resolveCachedOrProxy } from "../src/resolver.js";
import { resolveKugouSource } from "../src/kugou-source.js";

const hash = "a".repeat(32);
const key = `${hash}.320.none`;
const track = { hash, title: "Song" };
const partial = {
  key, status: "partial", path: "/cache/song.part", ranges: [{ start: 0, end: 1024 }],
  track: { key, hash, catalogHash: hash, requestedQuality: "320", quality: "320", effect: "none" },
};
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
function setup() {
  const client = {
    cacheLookup: async () => ({ status: "miss" }), cacheList: async () => ({ items: [] }),
    createSession: async () => ({ taskId: "prefetch-task", playUrl: "http://127.0.0.1/stream" }),
  };
  const ctx = {
    fs: { getFileUrl: async path => ({ ok: true, url: `file://${path}` }) },
    kugou: { music: {
      getSongPrivilegeLite: async () => ({ data: [{ relate_goods: [{ quality: "320", hash }] }] }),
      getSongUrl: async () => ({ url: "https://cdn.example/song.mp3" }),
    } },
  };
  return { ctx, client, options: { ctx, runtime: { client, status: () => ({ state: "online" }) }, track, quality: "320" } };
}

test("partial offline playback remains available but is not reported as successful prefetch", async () => {
  const { ctx, client, options } = setup();
  client.cacheLookup = async () => partial;
  ctx.kugou.music.getSongPrivilegeLite = async () => null;
  assert.deepEqual(await resolveCachedOrProxy(options), { url: "file:///cache/song.part", quality: "320", effect: "none" });
  assert.equal(await resolveCachedOrProxy({ ...options, prefetch: true }), null);
});

test("session IDs are available for prefetch task tracking without changing the player result contract", async () => {
  const { options } = setup();
  const normal = await resolveCachedOrProxy(options);
  const prefetch = await resolveCachedOrProxy({ ...options, prefetch: true });
  assert.deepEqual(normal, { url: "http://127.0.0.1/stream", quality: "320", effect: "none" });
  assert.deepEqual(prefetch, { ...normal, taskId: "prefetch-task" });
});

test("aborting during a hung source lookup releases the prefetch slot immediately", async () => {
  const { ctx, client, options } = setup();
  const started = deferred(), source = deferred();
  let sessions = 0, urls = 0;
  ctx.kugou.music.getSongPrivilegeLite = async () => { started.resolve(); return source.promise; };
  ctx.kugou.music.getSongUrl = async () => { urls += 1; return { url: "https://cdn.example/song.mp3" }; };
  client.createSession = async () => { sessions += 1; return { playUrl: "local" }; };
  const controller = new AbortController();
  const pending = resolveCachedOrProxy({ ...options, prefetch: true, signal: controller.signal });
  await started.promise;
  controller.abort();
  const result = await Promise.race([pending, new Promise(resolve => setImmediate(() => resolve("still-blocked")))]);
  source.resolve({ data: [{ relate_goods: [{ quality: "320", hash }] }] });
  await pending;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result, null);
  assert.equal(sessions, 0);
  assert.equal(urls, 0);
});

test("aborting an in-flight helper lookup forwards the signal and stays silent", async () => {
  const { client, options } = setup();
  const started = deferred(), fallback = deferred();
  let receivedSignal, warnings = 0;
  client.cacheLookup = async (_, requestOptions) => {
    receivedSignal = requestOptions?.signal;
    started.resolve();
    return new Promise((resolve, reject) => {
      receivedSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      fallback.promise.then(() => resolve({ status: "miss" }));
    });
  };
  const controller = new AbortController();
  const pending = resolveCachedOrProxy({ ...options, prefetch: true, signal: controller.signal, warn: () => { warnings += 1; } });
  await started.promise;
  controller.abort();
  const result = await Promise.race([pending, new Promise(resolve => setImmediate(() => resolve("still-blocked")))]);
  fallback.resolve();
  await pending;
  assert.equal(receivedSignal, controller.signal);
  assert.equal(result, null);
  assert.equal(warnings, 0);
});

test("a canceled file lookup does not proceed to helper or network requests", async () => {
  const { ctx, client, options } = setup();
  const started = deferred(), file = deferred();
  let helperCalls = 0;
  ctx.fs.getFileUrl = async () => { started.resolve(); return file.promise; };
  client.cacheLookup = async () => { helperCalls += 1; return { status: "miss" }; };
  const controller = new AbortController();
  const pending = resolveCachedOrProxy({ ...options, signal: controller.signal,
    downloads: { records: { value: [{ key, quality: "320", path: "/Music/song.mp3" }] } } });
  await started.promise;
  controller.abort();
  file.resolve({ ok: true, url: "file:///Music/song.mp3" });
  assert.equal(await pending, null);
  assert.equal(helperCalls, 0);
});

test("canceling during verification prevents a late automatic retry", async () => {
  const { ctx } = setup();
  const started = deferred(), verified = deferred();
  let requests = 0;
  ctx.kugou.music.getSongPrivilegeLite = async () => {
    requests += 1;
    return { status: 0, error_code: 20028, eventId: "challenge" };
  };
  ctx.kugouVerification = { request: async () => { started.resolve(); return verified.promise; } };
  const controller = new AbortController();
  const pending = resolveKugouSource(ctx, track, "320", { signal: controller.signal });
  await started.promise;
  controller.abort();
  verified.resolve({ ok: true });
  assert.equal(await pending, null);
  assert.equal(requests, 1);
});

test("a late challenge from a superseded plan never opens verification", async () => {
  const { ctx } = setup();
  const started = deferred(), privilege = deferred();
  let current = true, verifications = 0;
  ctx.kugou.music.getSongPrivilegeLite = async () => { started.resolve(); return privilege.promise; };
  ctx.kugouVerification = { request: async () => { verifications += 1; return { ok: true }; } };
  const pending = resolveKugouSource(ctx, track, "320", { isCurrent: () => current });
  await started.promise;
  current = false;
  privilege.resolve({ status: 0, error_code: 20028, eventId: "late-challenge" });
  assert.equal(await pending, null);
  assert.equal(verifications, 0);
});

test("a changed plan during exact-key lookup cannot create a session", async () => {
  const { client, options } = setup();
  const started = deferred(), lookup = deferred();
  let current = true, sessions = 0;
  client.cacheLookup = async request => {
    if (!request.key) return { status: "miss" };
    started.resolve(); return lookup.promise;
  };
  client.createSession = async () => { sessions += 1; return { playUrl: "local" }; };
  const pending = resolveCachedOrProxy({ ...options, prefetch: true, isCurrent: () => current });
  await started.promise;
  current = false;
  lookup.resolve({ status: "miss" });
  assert.equal(await pending, null);
  assert.equal(sessions, 0);
});
