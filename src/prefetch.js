import { normalizeQuality } from "./kugou-source.js";
import { resolveCachedOrProxy } from "./resolver.js";

const HASH = /^[0-9a-f]{16,128}$/i;
const identity = (track) => String(track?.id ?? track?.trackId ?? track?.songId ?? "");
const supported = (track) => track && String(track.source ?? "").toLowerCase() !== "cloud"
  && HASH.test(String(track.hash ?? "").trim());
const playable = (track) => track && track.isPlayable !== false && track.playable !== false
  && Boolean(String(track.hash ?? "").trim() || String(track.audioUrl ?? "").trim())
  && track.privilege !== 40 && (track.privilege !== 5 || track.oldCpy === 1);

/** Read the host's queue without consuming queued-next entries or shuffle state. */
export function selectNextTrack(player, playlist, { shuffleValid = true } = {}) {
  const currentID = String(player?.currentTrackId ?? "");
  if (!currentID || player.playMode === "single") return null;
  const sourceID = player.currentSourceQueueId;
  const queue = sourceID ? playlist?.getQueueById?.(sourceID) : playlist?.activeQueue;
  // Radio and remote sessions have their own scheduling authority.
  if (queue?.id === "queue:personal-fm" || queue?.id === "queue:listen-together") return null;
  if (sourceID && !queue) return null;
  const songs = queue?.songs ?? player.currentPlaylist;
  if (!Array.isArray(songs) || !songs.length) return null;
  const index = songs.findIndex((song) => identity(song) === currentID);
  if (index < 0) return null;
  for (const id of queue?.queuedNextTrackIds ?? []) {
    const candidate = songs.find((song) => identity(song) === String(id) && identity(song) !== currentID && playable(song));
    if (candidate) return supported(candidate) ? candidate : null;
  }
  const mode = queue?.id === "queue:home-discover" ? "sequential" : player.playMode;
  if (mode === "random") {
    // Never invent a different shuffle order just to warm the cache.
    if (!shuffleValid || player.shuffleQueueLength !== songs.length || !Array.isArray(player.shuffleQueue)) return null;
    const nextIndex = player.shuffleQueue.find((value) => Number.isInteger(value)
      && value !== index && playable(songs[value]));
    const candidate = songs[nextIndex];
    return supported(candidate) ? candidate : null;
  }
  if (mode !== "list" && mode !== "sequential") return null;
  for (let offset = 1; offset < songs.length; offset += 1) {
    const nextIndex = index + offset;
    if (mode === "sequential" && nextIndex >= songs.length) return null;
    const candidate = songs[nextIndex % songs.length];
    if (playable(candidate)) return supported(candidate) ? candidate : null;
  }
  return null;
}

/** Warm one known next song after foreground cache work finishes. */
export function createNextTrackPrefetcher(ctx, runtime, settingsRef, taskStore, downloads, options = {}) {
  const timers = options.timers ?? globalThis;
  const resolve = options.resolve ?? resolveCachedOrProxy;
  const now = options.now ?? Date.now;
  const attempts = new Map();
  let disposed = false;
  let active = null;
  let timer = null;
  let observedClient = runtime?.client;
  let shuffleSnapshot = null;
  const player = () => ctx?.player?.store ?? ctx?.stores?.player;
  const playlist = () => ctx?.playlist?.store ?? ctx?.stores?.playlist;
  // Background preparation must not open a verification dialog during playback.
  const backgroundContext = { ...ctx, kugouVerification: { request: async () => ({ ok: false }) } };

  function shuffleValid(state, library) {
    if (state.playMode !== "random") {
      shuffleSnapshot = null;
      return true;
    }
    const queue = state.currentSourceQueueId
      ? library?.getQueueById?.(state.currentSourceQueueId) : library?.activeQueue;
    const songs = queue?.songs ?? state.currentPlaylist ?? [];
    const order = JSON.stringify([queue?.id, songs.map((song) => [identity(song), song?.hash])]);
    const indices = JSON.stringify(state.shuffleQueue);
    const unchangedShuffle = Boolean(shuffleSnapshot) && shuffleSnapshot.reference === state.shuffleQueue && shuffleSnapshot.indices === indices;
    const stale = unchangedShuffle && (shuffleSnapshot.stale || shuffleSnapshot.order !== order);
    shuffleSnapshot = { order, indices, reference: state.shuffleQueue, stale };
    return !stale;
  }

  const busy = () => (taskStore?.tasks?.value ?? []).some((task) => task?.kind === "cache"
    && (task.state === "buffering" || task.state === "running" || task.state === "queued"));
  const helperAvailable = () => !taskStore?.error?.value;

  function plan() {
    const settings = settingsRef?.value ?? {};
    const state = player();
    const position = Number(state?.currentTime);
    if (disposed || settings.autoCache === false || settings.prefetchNext === false
      || !runtime?.client || !state?.isPlaying || state.isLoading || state.awaitingTrackLoad
      || state.autoNextSuppressed || (state.audioEffect ?? "none") !== "none"
      || !Number.isFinite(position) || position < 5) return null;
    const library = playlist();
    const track = selectNextTrack(state, library, { shuffleValid: shuffleValid(state, library) });
    if (!track) return null;
    const quality = normalizeQuality(state.getEffectiveAudioQuality?.(track)
      ?? ctx?.player?.audioQuality?.value?.effective);
    if (!quality) return null;
    return {
      track, quality,
      key: JSON.stringify([state.currentSourceQueueId, state.currentTrackId, identity(track), track.hash.toLowerCase(), quality]),
    };
  }

  async function refresh() {
    if (observedClient !== runtime?.client) {
      active?.controller.abort();
      attempts.clear();
      observedClient = runtime?.client;
    }
    const next = plan();
    if (active && (active.key !== next?.key || !helperAvailable() || busy())) active.controller.abort();
    if (!next || active || !helperAvailable()) return;
    const previous = attempts.get(next.key);
    if (previous?.taskId) {
      const task = (taskStore?.tasks?.value ?? []).find((entry) => entry?.id === previous.taskId);
      // Session acceptance is not completion. Wait for the task snapshot and retry
      // recoverable failures, but never restart a task the user explicitly canceled.
      if (!task || !["failed", "needs-url"].includes(task.state)) return;
    }
    if (previous && (previous.done || previous.count >= 2 || now() < previous.retryAt)) return;
    // The helper fills the current song first. Recheck again before submission.
    if (busy()) return;
    const controller = new AbortController();
    const operation = { key: next.key, controller };
    const client = runtime.client;
    const validPlan = () => !controller.signal.aborted && runtime.client === client && plan()?.key === next.key;
    const canSubmit = () => validPlan() && helperAvailable() && !busy();
    const attempt = { count: (previous?.count ?? 0) + 1, retryAt: now() + 30_000 };
    active = operation;
    attempts.set(next.key, attempt);
    while (attempts.size > 64) attempts.delete(attempts.keys().next().value);
    try {
      const result = await resolve({
        ctx: backgroundContext, runtime, settings: settingsRef?.value ?? {}, taskStore, downloads,
        track: next.track, quality: next.quality, signal: controller.signal, prefetch: true,
        isCurrent: canSubmit,
      });
      if (result?.url && validPlan()) {
        if (result.taskId) attempt.taskId = result.taskId;
        else attempt.done = true;
      }
    } catch {
      // Prefetch failure must never interrupt playback or produce unhandled errors.
    } finally {
      // Pauses, queue edits and foreground priority are cancellations, not failed
      // network attempts. Returning to the same plan must remain possible.
      if ((!validPlan() || (!attempt.taskId && !attempt.done && !canSubmit())) && attempts.get(next.key) === attempt) {
        if (previous) attempts.set(next.key, previous);
        else attempts.delete(next.key);
      }
      if (active === operation) active = null;
    }
  }

  if (player()) timer = timers.setInterval(() => { void refresh().catch(() => undefined); }, 2_000);
  return Object.freeze({
    refresh,
    dispose() {
      disposed = true;
      active?.controller.abort();
      if (timer !== null) timers.clearInterval(timer);
      timer = null;
      attempts.clear();
    },
  });
}
