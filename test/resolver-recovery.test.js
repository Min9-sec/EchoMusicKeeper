import assert from "node:assert/strict";
import test from "node:test";
import { resolveCachedOrProxy } from "../src/resolver.js";

const hash = "a".repeat(32);
const track = { hash, title: "Song" };
const keyFor = (quality) => `${hash}.${quality}.none`;
const cached = (quality, status = "complete") => ({
  key: keyFor(quality), status, path: `/cache/song.${quality}`,
  ranges: [{ start: 0, end: 1024 }],
  track: { key: keyFor(quality), hash, catalogHash: hash, requestedQuality: quality, quality, effect: "none" },
});
const context = (getFileUrl = async (path) => ({ ok: true, url: `file://${path}` })) => ({ fs: { getFileUrl } });
const runtime = (client) => ({ status: () => ({ state: "online" }), client });
const downloads = (records) => ({ records: { value: records } });

test("a saved download plays before contacting an unresponsive helper", async () => {
  let helperCalls = 0;
  const result = await resolveCachedOrProxy({
    ctx: context(), runtime: runtime({ cacheLookup: async () => { helperCalls += 1; throw new Error("helper disconnected"); } }),
    downloads: downloads([{ key: keyFor("320"), quality: "320", path: "/Music/song.mp3" }]),
    track, quality: "320",
  });
  assert.deepEqual(result, { url: "file:///Music/song.mp3", quality: "320", effect: "none" });
  assert.equal(helperCalls, 0);
});

test("an unreadable download does not block another saved copy", async () => {
  const result = await resolveCachedOrProxy({
    ctx: context(async (path) => {
      if (path === "/Music/missing.mp3") throw new Error("file unavailable");
      return { ok: true, url: `file://${path}` };
    }),
    runtime: { status: () => ({ state: "offline" }) },
    downloads: downloads([
      { key: keyFor("320"), quality: "320", path: "/Music/missing.mp3" },
      { key: keyFor("flac"), quality: "flac", path: "/Music/song.flac" },
    ]), track, quality: "320",
  });
  assert.deepEqual(result, { url: "file:///Music/song.flac", quality: "flac", effect: "none" });
});

test("one failed cache lookup does not block another complete cached quality", async () => {
  const result = await resolveCachedOrProxy({
    ctx: context(), runtime: runtime({
      cacheLookup: async ({ key }) => {
        if (!key) return { status: "miss" };
        if (key === keyFor("320")) throw new Error("entry unavailable");
        return cached("flac");
      },
      cacheList: async () => ({ items: [cached("320"), cached("flac")] }),
    }), track, quality: "320",
  });
  assert.deepEqual(result, { url: "file:///cache/song.flac", quality: "flac", effect: "none" });
});

test("an unreadable exact cache hit still tries another complete cached quality", async () => {
  const result = await resolveCachedOrProxy({
    ctx: context(async (path) => {
      if (path === "/cache/song.320") throw new Error("cache file moved");
      return { ok: true, url: `file://${path}` };
    }),
    runtime: runtime({
      cacheLookup: async ({ key }) => key === keyFor("flac") ? cached("flac") : cached("320"),
      cacheList: async () => ({ items: [cached("320"), cached("flac")] }),
    }), track, quality: "320",
  });
  assert.deepEqual(result, { url: "file:///cache/song.flac", quality: "flac", effect: "none" });
});

test("a rejected proxy session falls back to its existing cached prefix", async () => {
  const ctx = { ...context(), kugou: { music: {
    getSongPrivilegeLite: async () => ({ data: [{ relate_goods: [{ quality: "320", hash }] }] }),
    getSongUrl: async () => ({ url: "https://cdn.example/song.mp3" }),
  } } };
  const result = await resolveCachedOrProxy({
    ctx, runtime: runtime({
      cacheLookup: async () => cached("320", "partial"),
      cacheList: async () => ({ items: [] }),
      createSession: async () => { throw new Error("proxy unavailable"); },
    }), track, quality: "320",
  });
  assert.deepEqual(result, { url: "file:///cache/song.320", quality: "320", effect: "none" });
});

test("a superseded prefetch cannot start a cache session after source resolution", async () => {
  let release;
  let started;
  const sourceStarted = new Promise(resolve => { started = resolve; });
  let current = true;
  let sessions = 0;
  const pending = resolveCachedOrProxy({
    ctx: { ...context(), kugou: { music: {
      getSongPrivilegeLite: async () => {
        started();
        await new Promise(resolve => { release = resolve; });
        return { data: [{ relate_goods: [{ quality: "320", hash }] }] };
      },
      getSongUrl: async () => ({ url: "https://cdn.example/song.mp3" }),
    } } },
    runtime: runtime({
      cacheLookup: async () => ({ status: "miss" }),
      createSession: async () => { sessions += 1; return { playUrl: "local" }; },
    }), track, quality: "320", isCurrent: () => current,
  });
  await sourceStarted;
  current = false;
  release();
  assert.equal(await pending, null);
  assert.equal(sessions, 0);
});

test("aborted prefetch never opens a file or contacts the helper", async () => {
  const controller = new AbortController();
  controller.abort();
  const result = await resolveCachedOrProxy({
    ctx: context(async () => assert.fail("must not open a file")),
    runtime: runtime({ cacheLookup: async () => assert.fail("must not contact helper") }),
    downloads: downloads([{ key: keyFor("320"), quality: "320", path: "/Music/song.mp3" }]),
    track, quality: "320", signal: controller.signal,
  });
  assert.equal(result, null);
});
