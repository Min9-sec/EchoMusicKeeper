import assert from "node:assert/strict";
import test from "node:test";
import { createNextTrackPrefetcher, selectNextTrack } from "../src/prefetch.js";

const song = id => ({ id: String(id), hash: id.toString(16).padStart(32, "0") });
function setup(resolve) {
  const queue = { id: "queue:test", songs: [song(1), song(2), song(3)], queuedNextTrackIds: [] };
  const player = { currentTrackId: "1", currentSourceQueueId: queue.id, currentTime: 10,
    isPlaying: true, playMode: "list", audioEffect: "none", getEffectiveAudioQuality: () => "320" };
  const playlist = { activeQueue: queue, getQueueById: id => id === queue.id ? queue : null };
  const runtime = { client: {}, status: () => ({ state: "online" }) };
  const settings = { value: { autoCache: true, prefetchNext: true } };
  const taskStore = { tasks: { value: [] }, error: { value: null } };
  const calls = [];
  let time = 0;
  const prefetch = createNextTrackPrefetcher({ player: { store: player }, playlist: { store: playlist } },
    runtime, settings, taskStore, null, { resolve: async request => {
      calls.push(request);
      return resolve ? resolve(request, calls.length) : { url: "file:///cached.mp3" };
    }, now: () => time, timers: { setInterval: () => 0, clearInterval() {} } });
  return { queue, player, playlist, runtime, settings, taskStore, calls, prefetch, advance(ms) { time += ms; } };
}

for (const invalidTime of [NaN, Infinity, -Infinity, "broken"]) {
  test(`invalid playback clock ${String(invalidTime)} never starts background work`, async () => {
    const f = setup();
    try { f.player.currentTime = invalidTime; await f.prefetch.refresh(); assert.equal(f.calls.length, 0); }
    finally { f.prefetch.dispose(); }
  });
}

test("foreground work beginning during source lookup invalidates the prefetch", async () => {
  let release;
  const f = setup(async request => {
    await new Promise(resolve => { release = resolve; });
    assert.equal(request.isCurrent(), false);
    return null;
  });
  try {
    const pending = f.prefetch.refresh();
    f.taskStore.tasks.value = [{ kind: "cache", state: "running" }];
    assert.equal(f.calls[0].isCurrent(), false);
    release();
    await pending;
  } finally { f.prefetch.dispose(); }
});

test("canceling twice through pause and resume does not exhaust network retries", async () => {
  let release;
  const f = setup(async () => { await new Promise(resolve => { release = resolve; }); return null; });
  try {
    for (let i = 0; i < 2; i++) {
      const pending = f.prefetch.refresh();
      f.player.isPlaying = false;
      await f.prefetch.refresh();
      release(); await pending;
      f.player.isPlaying = true;
      f.advance(30_000);
    }
    const pending = f.prefetch.refresh();
    assert.equal(f.calls.length, 3);
    release(); await pending;
  } finally { f.prefetch.dispose(); }
});

test("restarting the helper clears success remembered for the old helper", async () => {
  const f = setup();
  try {
    await f.prefetch.refresh();
    f.runtime.client = {};
    await f.prefetch.refresh();
    assert.equal(f.calls.length, 2);
  } finally { f.prefetch.dispose(); }
});

test("a same-length queue reorder cannot reinterpret stale shuffle indices", async () => {
  const f = setup();
  try {
    f.player.playMode = "random";
    f.player.shuffleQueue = [1, 2];
    f.player.shuffleQueueLength = 3;
    await f.prefetch.refresh();
    assert.equal(f.calls[0].track.id, "2");
    [f.queue.songs[1], f.queue.songs[2]] = [f.queue.songs[2], f.queue.songs[1]];
    await f.prefetch.refresh();
    assert.equal(f.calls.length, 1);
    // The host subsequently publishes a fresh shuffle for the reordered queue.
    f.player.shuffleQueue = [1, 2];
    await f.prefetch.refresh();
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].track.id, "3");
  } finally { f.prefetch.dispose(); }
});

test("an offline task snapshot cannot authorize a new prefetch", async () => {
  const f = setup();
  try {
    f.taskStore.error.value = "helper-offline";
    await f.prefetch.refresh();
    assert.equal(f.calls.length, 0);
  } finally { f.prefetch.dispose(); }
});

test("an accepted session that later fails is retried once, with a delay", async () => {
  const f = setup(async () => ({ url: "http://127.0.0.1/stream", taskId: "prefetch-task" }));
  try {
    await f.prefetch.refresh();
    f.taskStore.tasks.value = [{ id: "prefetch-task", kind: "cache", state: "failed" }];
    await f.prefetch.refresh();
    assert.equal(f.calls.length, 1);
    f.advance(30_000);
    await f.prefetch.refresh();
    assert.equal(f.calls.length, 2);
    f.advance(30_000);
    await f.prefetch.refresh();
    assert.equal(f.calls.length, 2);
  } finally { f.prefetch.dispose(); }
});

test("audio quality changes invalidate an in-flight request", async () => {
  let release;
  const f = setup(async request => {
    await new Promise(resolve => { release = resolve; });
    assert.equal(request.isCurrent(), false);
    return null;
  });
  try {
    const pending = f.prefetch.refresh();
    f.player.getEffectiveAudioQuality = () => "flac";
    await f.prefetch.refresh();
    assert.equal(f.calls[0].signal.aborted, true);
    release(); await pending;
  } finally { f.prefetch.dispose(); }
});

test("removing the candidate while resolving prevents submission", async () => {
  let release;
  const f = setup(async request => {
    await new Promise(resolve => { release = resolve; });
    assert.equal(request.isCurrent(), false);
    return null;
  });
  try {
    const pending = f.prefetch.refresh();
    f.queue.songs.splice(1, 1);
    await f.prefetch.refresh();
    assert.equal(f.calls[0].signal.aborted, true);
    release(); await pending;
  } finally { f.prefetch.dispose(); }
});

test("switching to an uncached radio or remote source never falls back to the active queue", () => {
  const f = setup();
  try {
    f.player.currentSourceQueueId = "queue:personal-fm";
    assert.equal(selectNextTrack(f.player, f.playlist), null);
    f.player.currentSourceQueueId = "queue:listen-together";
    assert.equal(selectNextTrack(f.player, f.playlist), null);
  } finally { f.prefetch.dispose(); }
});

for (const terminal of ["completed", "canceled"]) {
  test(`a ${terminal} prefetch task is not automatically restarted`, async () => {
    const f = setup(async () => ({ url: "local", taskId: "prefetch-task" }));
    try {
      await f.prefetch.refresh();
      f.taskStore.tasks.value = [{ id: "prefetch-task", kind: "cache", state: terminal }];
      f.advance(60_000);
      await f.prefetch.refresh();
      assert.equal(f.calls.length, 1);
    } finally { f.prefetch.dispose(); }
  });
}

test("delayed task snapshots do not cause duplicate session creation", async () => {
  const f = setup(async () => ({ url: "local", taskId: "prefetch-task" }));
  try {
    await f.prefetch.refresh();
    f.advance(60_000);
    await f.prefetch.refresh();
    assert.equal(f.calls.length, 1);
    f.taskStore.tasks.value = [{ id: "prefetch-task", kind: "cache", state: "running" }];
    await f.prefetch.refresh();
    assert.equal(f.calls.length, 1);
  } finally { f.prefetch.dispose(); }
});

test("unknown shuffle plans wait safely, then follow the host when it publishes one", async () => {
  const f = setup();
  try {
    f.player.playMode = "random";
    await f.prefetch.refresh();
    assert.equal(f.calls.length, 0);
    f.player.shuffleQueue = [2, 1];
    f.player.shuffleQueueLength = 3;
    await f.prefetch.refresh();
    assert.equal(f.calls[0].track.id, "3");
    assert.deepEqual(f.player.shuffleQueue, [2, 1]);
  } finally { f.prefetch.dispose(); }
});

test("a fresh queued-next instruction can override a stale shuffle plan", async () => {
  const f = setup();
  try {
    f.player.playMode = "random";
    f.player.shuffleQueue = [1, 2];
    f.player.shuffleQueueLength = 3;
    await f.prefetch.refresh();
    [f.queue.songs[1], f.queue.songs[2]] = [f.queue.songs[2], f.queue.songs[1]];
    f.queue.queuedNextTrackIds = ["3"];
    await f.prefetch.refresh();
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].track.id, "3");
    assert.deepEqual(f.queue.queuedNextTrackIds, ["3"]);
  } finally { f.prefetch.dispose(); }
});

test("helper replacement during an in-flight lookup cannot retain an old success", async () => {
  let release;
  const f = setup(async (_, count) => {
    if (count === 1) await new Promise(resolve => { release = resolve; });
    return { url: "local" };
  });
  try {
    const pending = f.prefetch.refresh();
    f.runtime.client = {};
    await f.prefetch.refresh();
    assert.equal(f.calls[0].signal.aborted, true);
    release(); await pending;
    await f.prefetch.refresh();
    assert.equal(f.calls.length, 2);
  } finally { f.prefetch.dispose(); }
});

test("timer handle zero is cleared and queued timer callbacks are harmless after disposal", async () => {
  let callback, cleared;
  const f = setup();
  f.prefetch.dispose();
  const p = createNextTrackPrefetcher({ player: { store: f.player }, playlist: { store: f.playlist } },
    f.runtime, f.settings, f.taskStore, null, {
      resolve: async () => { f.calls.push("unexpected"); },
      timers: { setInterval(fn) { callback = fn; return 0; }, clearInterval(id) { cleared = id; } },
    });
  p.dispose();
  callback();
  await p.refresh();
  assert.equal(cleared, 0);
  assert.equal(f.calls.length, 0);
});

// A small independent model of the installed host's scheduling contract.
const hostPlayable = track => Boolean(track && (track.hash?.trim() || track.audioUrl?.trim()))
  && track.privilege !== 40 && (track.privilege !== 5 || track.oldCpy === 1);
function hostNext(player, queue) {
  if (player.playMode === "single") return null;
  const current = queue.songs.findIndex(track => track.id === player.currentTrackId);
  for (const id of queue.queuedNextTrackIds) {
    const candidate = queue.songs.find(track => track.id === id && id !== player.currentTrackId && hostPlayable(track));
    if (candidate) return candidate;
  }
  if (player.playMode === "random") {
    return player.shuffleQueue.map(i => queue.songs[i]).find(track => track?.id !== player.currentTrackId && hostPlayable(track)) ?? null;
  }
  const remaining = player.playMode === "list"
    ? [...queue.songs.slice(current + 1), ...queue.songs.slice(0, current)] : queue.songs.slice(current + 1);
  return remaining.find(hostPlayable) ?? null;
}

test("10,000 seeded queue cases agree with the host selection contract and preserve queue state", () => {
  let seed = 0x51f15e;
  const random = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  for (let iteration = 0; iteration < 10_000; iteration++) {
    const length = 2 + random(14);
    const songs = Array.from({ length }, (_, i) => ({ ...song(i + 1),
      privilege: [0, 5, 40][random(3)], oldCpy: random(2), source: random(8) === 0 ? "cloud" : "kugou" }));
    const current = random(length);
    const queue = { id: "queue:test", songs, queuedNextTrackIds: Array.from({ length: random(4) }, () => String(1 + random(length + 2))) };
    const player = { currentTrackId: songs[current].id, currentSourceQueueId: queue.id,
      playMode: ["list", "sequential", "random", "single"][random(4)], shuffleQueueLength: length,
      shuffleQueue: Array.from({ length }, (_, i) => i).filter(i => i !== current) };
    for (let i = player.shuffleQueue.length - 1; i > 0; i--) {
      const j = random(i + 1);
      [player.shuffleQueue[i], player.shuffleQueue[j]] = [player.shuffleQueue[j], player.shuffleQueue[i]];
    }
    const before = JSON.stringify({ queue, player });
    const expected = hostNext(player, queue);
    const actual = selectNextTrack(player, { getQueueById: () => queue });
    assert.equal(actual, expected?.source === "cloud" ? null : expected, `case ${iteration}`);
    assert.equal(JSON.stringify({ queue, player }), before, `mutation in case ${iteration}`);
  }
});
