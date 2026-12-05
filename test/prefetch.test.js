import assert from "node:assert/strict";
import test from "node:test";
import { createNextTrackPrefetcher, selectNextTrack } from "../src/prefetch.js";

const song = (id, overrides = {}) => ({ id, hash: String(id).repeat(32), ...overrides });
function fixture(overrides = {}) {
  const songs = [song(1), song(2), song(3)];
  const queue = { id: "queue:test", songs, queuedNextTrackIds: [] };
  const player = {
    currentTrackId: "1", currentSourceQueueId: queue.id, currentTrackSnapshot: songs[0],
    playMode: "list", isPlaying: true, isLoading: false, currentTime: 10, audioEffect: "none",
    getEffectiveAudioQuality: () => "320", ...overrides,
  };
  const playlist = { activeQueue: queue, getQueueById: (id) => id === queue.id ? queue : null };
  return { songs, queue, player, playlist };
}

test("selects sequential and loop targets without changing the queue", () => {
  const { player, playlist, queue, songs } = fixture();
  assert.equal(selectNextTrack(player, playlist), songs[1]);
  player.currentTrackId = "3";
  assert.equal(selectNextTrack(player, playlist), songs[0]);
  player.playMode = "sequential";
  assert.equal(selectNextTrack(player, playlist), null);
  assert.deepEqual(queue.songs, songs);
});

test("queued-next takes priority and is never consumed by prefetch", () => {
  const { player, playlist, queue, songs } = fixture();
  queue.queuedNextTrackIds = ["missing", "1", "3"];
  assert.equal(selectNextTrack(player, playlist), songs[2]);
  assert.deepEqual(queue.queuedNextTrackIds, ["missing", "1", "3"]);
});

test("shuffle follows the host's existing plan and never guesses or consumes it", () => {
  const { player, playlist, songs } = fixture({ playMode: "random" });
  assert.equal(selectNextTrack(player, playlist), null);
  player.shuffleQueue = [2, 1];
  player.shuffleQueueLength = 3;
  assert.equal(selectNextTrack(player, playlist), songs[2]);
  assert.deepEqual(player.shuffleQueue, [2, 1]);
  player.shuffleQueueLength = 4;
  assert.equal(selectNextTrack(player, playlist), null);
});

test("does not warm a later song when the actual next track is unsupported", () => {
  const { player, playlist, songs } = fixture();
  songs[1].source = "cloud";
  assert.equal(selectNextTrack(player, playlist), null);
  songs[1].playable = false;
  assert.equal(selectNextTrack(player, playlist), songs[2]);
});

test("ignores single repeat, radio, remote sessions, and a missing source queue", () => {
  for (const mode of ["single", "unknown"]) {
    const { player, playlist } = fixture({ playMode: mode });
    assert.equal(selectNextTrack(player, playlist), null);
  }
  for (const id of ["queue:personal-fm", "queue:listen-together"]) {
    const { player, playlist, queue } = fixture();
    queue.id = id;
    player.currentSourceQueueId = id;
    assert.equal(selectNextTrack(player, playlist), null);
  }
  const { player, playlist } = fixture({ currentSourceQueueId: "queue:gone" });
  assert.equal(selectNextTrack(player, playlist), null);
});

function controllerFixture(resolve) {
  const state = fixture();
  const settings = { value: { autoCache: true, prefetchNext: true } };
  const taskStore = { tasks: { value: [] } };
  const callbacks = [];
  const cleared = [];
  let time = 0;
  const prefetch = createNextTrackPrefetcher({
    player: { store: state.player }, playlist: { store: state.playlist },
    kugouVerification: { request: () => assert.fail("background verification must not open a dialog") },
  }, { client: {} }, settings, taskStore, null, {
    resolve, now: () => time,
    timers: { setInterval(fn, ms) { callbacks.push({ fn, ms }); return 1; }, clearInterval(id) { cleared.push(id); } },
  });
  return { ...state, settings, taskStore, prefetch, callbacks, cleared, advance(ms) { time += ms; } };
}

test("warms one next song at the selected quality without background verification", async () => {
  const calls = [];
  const f = controllerFixture(async (request) => { calls.push(request); return { url: "http://127.0.0.1/stream" }; });
  try {
    assert.equal(f.callbacks[0].ms, 2000);
    await f.prefetch.refresh();
    await f.prefetch.refresh();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].track.id, 2);
    assert.equal(calls[0].quality, "320");
    assert.equal(calls[0].isCurrent(), true);
    assert.deepEqual(await calls[0].ctx.kugouVerification.request("challenge"), { ok: false });
  } finally { f.prefetch.dispose(); }
  assert.deepEqual(f.cleared, [1]);
});

test("waits for foreground caching and stable playback", async () => {
  let calls = 0;
  const f = controllerFixture(async () => { calls += 1; return { url: "local" }; });
  try {
    f.taskStore.tasks.value = [{ kind: "cache", state: "running" }];
    await f.prefetch.refresh();
    assert.equal(calls, 0);
    f.taskStore.tasks.value[0].state = "completed";
    f.player.currentTime = 1;
    await f.prefetch.refresh();
    assert.equal(calls, 0);
    f.player.currentTime = 10;
    await f.prefetch.refresh();
    assert.equal(calls, 1);
  } finally { f.prefetch.dispose(); }
});

test("does not prefetch when disabled, paused, loading, suppressed, or using effects", async () => {
  for (const change of [
    f => { f.settings.value.autoCache = false; },
    f => { f.settings.value.prefetchNext = false; },
    f => { f.player.isPlaying = false; },
    f => { f.player.isLoading = true; },
    f => { f.player.autoNextSuppressed = true; },
    f => { f.player.audioEffect = "vocal"; },
  ]) {
    const f = controllerFixture(async () => assert.fail("must not prefetch"));
    try { change(f); await f.prefetch.refresh(); } finally { f.prefetch.dispose(); }
  }
});

test("invalidates stale work on queue changes and serializes replacement work", async () => {
  const calls = [];
  let release;
  const f = controllerFixture(async (request) => {
    calls.push(request);
    if (calls.length === 1) await new Promise(resolve => { release = resolve; });
    return { url: "local" };
  });
  try {
    const first = f.prefetch.refresh();
    await f.prefetch.refresh();
    assert.equal(calls.length, 1);
    f.queue.queuedNextTrackIds = ["3"];
    assert.equal(calls[0].isCurrent(), false);
    await f.prefetch.refresh();
    assert.equal(calls[0].signal.aborted, true);
    assert.equal(calls.length, 1);
    release();
    await first;
    await f.prefetch.refresh();
    assert.equal(calls.length, 2);
    assert.equal(calls[1].track.id, 3);
  } finally { f.prefetch.dispose(); }
});

test("retries failures with a delay and caps attempts per playback plan", async () => {
  let calls = 0;
  const f = controllerFixture(async () => { calls += 1; throw new Error("offline"); });
  try {
    await f.prefetch.refresh();
    await f.prefetch.refresh();
    assert.equal(calls, 1);
    f.advance(30_000);
    await f.prefetch.refresh();
    f.advance(30_000);
    await f.prefetch.refresh();
    assert.equal(calls, 2);
  } finally { f.prefetch.dispose(); }
});

test("disposal aborts an in-flight warmup and prevents later work", async () => {
  let request, release;
  const f = controllerFixture(async (value) => { request = value; await new Promise(resolve => { release = resolve; }); return null; });
  const pending = f.prefetch.refresh();
  f.prefetch.dispose();
  assert.equal(request.signal.aborted, true);
  assert.equal(request.isCurrent(), false);
  release();
  await pending;
  await f.prefetch.refresh();
  assert.deepEqual(f.cleared, [1]);
});
