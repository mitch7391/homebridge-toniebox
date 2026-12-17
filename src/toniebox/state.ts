import type { Delivery, DeviceIdentity, DeviceState, ParseResult, StateUpdate, TopicSnapshot, TransportContext, VolumeEvidence } from './types.js';

export function createDeviceState(identity: DeviceIdentity & { readonly macAddress: string }): DeviceState {
  return {
    identity: {
      ...identity,
      macAddress: identity.macAddress.toUpperCase(),
      ...(identity.features === undefined ? {} : { features: [...identity.features] }),
    },
    topics: {},
    playbackNeedsLiveUpdate: true,
    volume: { session: 0, order: 0, shutdown: false },
  };
}

function sameValue(left: object | undefined, right: object): boolean {
  if (!left) {
    return false;
  }
  const entries = Object.entries(left);
  return entries.length === Object.keys(right).length
    && entries.every(([key, value]) => Object.hasOwn(right, key) && value === right[key as keyof typeof right]);
}

function currentOnline(state: DeviceState, transport: TransportContext): boolean {
  const online = state.topics['online-state'];
  return transport.status === 'connected' && online?.session === transport.session && online.value.onlineState === 'connected';
}

/** Discard charging authority without discarding the last reported battery snapshot. */
export function invalidateCharging(state: DeviceState): DeviceState {
  return state.batteryChargingSession === undefined ? state : { ...state, batteryChargingSession: undefined };
}

/** Session and inventory loss retire positive evidence even if delivery timestamps coincide. */
export function retireVolume(state: DeviceState, session: number, shutdown = state.volume.shutdown): DeviceState {
  const v = state.volume;
  if (v.session === session && shutdown === v.shutdown && !v.online && !v.output && !v.percentage && !v.readingInvalid) {
    return state;
  }
  const order = v.order + 1;
  return { ...state, volume: { session, order, shutdown, invalidatedAt: order } };
}

type VolumeTopic = NonNullable<VolumeEvidence['duplicate']>;

export function invalidateVolume(state: DeviceState, topic: VolumeTopic, duplicate = false): DeviceState {
  const v = state.volume;
  const reading = topic === 'volume/state';
  // A future absolute command can be pending without any preceding measurement.
  const affected = reading ? v.percentage || (v.online && v.output) : v.output;
  if (!duplicate && !affected) {
    return state;
  }
  return { ...state, volume: {
    ...v, order: v.order + 1, invalidatedAt: v.order + 1, pair: undefined, duplicate: duplicate ? topic : undefined,
    ...(reading ? { percentage: undefined, readingInvalid: true } : { output: undefined }),
  } };
}

/** These markers identify qualifying observations, never a nominal target or a grant. */
function observeVolume(v: VolumeEvidence, message: Extract<ParseResult, { kind: 'parsed' }>['message'],
  delivery: Delivery, current: boolean): VolumeEvidence {
  const { topic, value } = message;
  if (topic !== 'online-state' && topic !== 'metrics/headphones' && topic !== 'volume/state') {
    return v;
  }
  const order = v.order + 1;
  const next = { ...v, order, duplicate: undefined };
  if (topic === 'online-state') {
    if (value.onlineState !== 'connected') {
      const offline = value.onlineState === 'offline' || value.onlineState === 'disconnected';
      return { session: v.session, order, invalidatedAt: order, shutdown: offline || v.shutdown, duplicate: delivery.duplicate ? topic : undefined };
    }
    if (delivery.duplicate) {
      return v.online ? v : { ...next, duplicate: topic };
    }
    if (!current) {
      return v;
    }
    // A provisional output marker behind a shutdown barrier can only be live and post-barrier.
    return { ...next, online: order, shutdown: v.shutdown && !v.output };
  }
  if (!current) {
    return v;
  }
  if (topic === 'metrics/headphones') {
    if (value.speakerOutput !== true || value.connectedCount !== 0 || (v.shutdown && delivery.retained)) {
      return { ...next, invalidatedAt: order, output: undefined, pair: undefined };
    }
    return { ...next, output: order, shutdown: v.shutdown && !v.online };
  }
  const percentage = value.hardwarePercentage === undefined ? undefined : order;
  const pair = percentage && value.level !== undefined && !delivery.retained && v.online && v.output && !v.shutdown
    ? order : undefined;
  // An absolute operation need not have a previous pair. Keep the event across later complete feedback.
  const partial = value.level === undefined || percentage === undefined;
  const invalidates = (v.pair && !pair) || (partial && !delivery.retained && v.online && v.output && !v.shutdown);
  return { ...next, percentage, pair, readingInvalid: false,
    invalidatedAt: invalidates ? order : v.invalidatedAt };
}

export function volumeAuthority(state: DeviceState, transport: TransportContext) {
  const v = state.volume;
  const online = transport.status === 'connected' && v.session === transport.session && v.online !== undefined;
  const speaker = online && v.output !== undefined && !v.shutdown;
  return {
    online, speaker,
    percentage: online && v.percentage ? state.topics['volume/state']?.value.hardwarePercentage : undefined,
    // Suppression additionally needs an exact target match. Confirmation needs a post-invocation order and PUBACK.
    livePairOrder: speaker ? v.pair : undefined,
  };
}

/** Live evidence outranks historical snapshots within the same session. */
export function applyMessage(
  state: DeviceState,
  result: ParseResult,
  delivery: Delivery,
  transport: TransportContext,
  inventoryCurrent = true,
  volumeCurrent = inventoryCurrent,
): StateUpdate {
  const unchanged = { state, accepted: false, changed: false };
  if (result.kind !== 'parsed' || transport.status !== 'connected'
    || !Number.isSafeInteger(delivery.session) || delivery.session < 0 || delivery.session !== transport.session
    || !Number.isSafeInteger(delivery.receivedAtMs) || delivery.receivedAtMs < 0 || typeof delivery.retained !== 'boolean'
    || (delivery.duplicate !== undefined && typeof delivery.duplicate !== 'boolean')) {
    return unchanged;
  }
  const metadata = { receivedAtMs: delivery.receivedAtMs, retained: delivery.retained, session: delivery.session,
    ...(delivery.duplicate && result.message.topic === 'online-state' ? { duplicate: true } : {}) };
  const message = result.message;
  if (message.macAddress !== state.identity.macAddress) {
    return unchanged;
  }
  if (message.topic === 'settings-applied') {
    return {
      accepted: true,
      changed: !sameValue(state.settingsEvent?.value, message.value),
      state: { ...state, settingsEvent: { ...metadata, value: { ...message.value } } },
    };
  }

  const previous = state.topics[message.topic];
  const volumeTopic = message.topic === 'volume/state' || message.topic === 'metrics/headphones';
  if ((volumeTopic || message.topic === 'online-state' || message.topic === 'playback/state' || message.topic === 'metrics/battery') && delivery.retained
    && previous?.session === delivery.session && !previous.retained) {
    return unchanged;
  }
  const current = state.volume.session === delivery.session ? state : retireVolume(state, delivery.session);
  if (volumeTopic && delivery.duplicate) {
    if (previous?.session === delivery.session && sameValue(previous.value, message.value)) {
      // Preserve the receipt contract without relabelling retained data as live or advancing evidence.
      const receipt = { ...previous, duplicate: true, receivedAtMs: delivery.receivedAtMs };
      return { accepted: true, changed: false, state: { ...current, topics: { ...current.topics, [message.topic]: receipt } } };
    }
    // A possible retransmission cannot replace telemetry or confer fresh evidence.
    return { ...unchanged, state: invalidateVolume(current, message.topic, true) };
  }
  // Semantic repeat only. Keep shared receipts and the independent Playback and Battery barriers below.
  const repeatedOffline = message.topic === 'online-state' && delivery.duplicate
    && (message.value.onlineState === 'offline' || message.value.onlineState === 'disconnected')
    && previous?.session === delivery.session && sameValue(previous.value, message.value);
  const volume = repeatedOffline ? current.volume : observeVolume(current.volume, message, delivery, volumeCurrent);
  let batteryChargingSession = state.batteryChargingSession;
  if (message.topic === 'online-state' && message.value.onlineState !== 'connected') {
    batteryChargingSession = undefined;
  } else if (message.topic === 'metrics/battery') {
    // Only evidence received while already online can authorise current charging.
    // A later online report cannot retrospectively qualify this snapshot.
    batteryChargingSession = inventoryCurrent && !delivery.retained && currentOnline(state, transport)
      && (message.value.status === 'charging' || message.value.status === 'discharging')
      ? delivery.session : undefined;
  }
  let playbackNeedsLiveUpdate = state.playbackNeedsLiveUpdate;
  if (message.topic === 'online-state' && message.value.onlineState !== 'connected') {
    playbackNeedsLiveUpdate = true;
  } else if (message.topic === 'playback/state') {
    // Historical field name: a new accepted snapshot (including retained) clears
    // the offline barrier. Mere connected status cannot revive pre-offline playback.
    playbackNeedsLiveUpdate = false;
  }
  return {
    accepted: true,
    changed: !sameValue(previous?.value, message.value),
    state: {
      ...state,
      volume,
      playbackNeedsLiveUpdate,
      batteryChargingSession,
      topics: { ...state.topics, [message.topic]: { ...metadata, value: { ...message.value } } },
    },
  };
}

/** Delivery freshness only, not device availability. Silence does not cause automatic expiry. */
export function snapshotFreshness(
  snapshot: TopicSnapshot<unknown> | undefined,
  transport: TransportContext,
): 'unknown' | 'last-known' | 'retained' | 'observed' {
  if (!snapshot) {
    return 'unknown';
  }
  if (transport.status !== 'connected' || snapshot.session !== transport.session) {
    return 'last-known';
  }
  return snapshot.retained ? 'retained' : 'observed';
}

/**
 * Current-session playback plus connected online evidence estimates activity.
 * Retained snapshots bootstrap/recover state; their delivery provenance remains
 * visible through snapshotFreshness. They are cloud snapshots, not proof of liveness.
 * Prior sessions, missing evidence and playback invalidated by offline reports do not qualify.
 */
export function playbackActivity(
  state: DeviceState,
  transport: TransportContext,
): 'unknown' | 'empty' | 'paused' | 'playing' | 'inactive' {
  const snapshot = state.topics['playback/state'];
  if (!currentOnline(state, transport) || state.playbackNeedsLiveUpdate
    || !snapshot || snapshot.session !== transport.session) {
    return 'unknown';
  }
  const value = snapshot.value;
  if (value.tonie === null) {
    return 'empty';
  }
  if (!value.tonie) {
    return 'unknown';
  }
  if (value.blocked === true || value.downloading === true || value.ended === true) {
    return 'inactive';
  }
  if (value.paused === true) {
    return 'paused';
  }
  return value.paused === false ? 'playing' : 'unknown';
}

export function playbackPositionMs(state: DeviceState, transport: TransportContext, nowMs: number): number | undefined {
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    return undefined;
  }
  // Activity may use retained state, but do not extrapolate a retained chapter deadline.
  if (snapshotFreshness(state.topics['playback/state'], transport) !== 'observed') {
    return undefined;
  }
  const activity = playbackActivity(state, transport);
  const value = state.topics['playback/state']?.value;
  if (!value || value.chapter === undefined || value.chapterDurationSeconds === undefined) {
    return undefined;
  }
  const durationMs = value.chapterDurationSeconds * 1000;
  let position: number;
  if (activity === 'paused' && value.chapterPositionMs !== undefined) {
    position = value.chapterPositionMs;
  } else if (activity === 'playing' && value.chapterUntilMs !== undefined) {
    position = durationMs - (value.chapterUntilMs - nowMs);
  } else {
    return undefined;
  }
  return Math.max(0, Math.min(durationMs, position));
}

/** Countdown of the reported deadline; zero does not change the reported timer state. */
export function sleepRemainingMs(state: DeviceState, transport: TransportContext, nowMs: number): number | undefined {
  const snapshot = state.topics['app-reply/bedtime-state'];
  if (!Number.isFinite(nowMs) || nowMs < 0 || !currentOnline(state, transport)
    || !snapshot || snapshot.session !== transport.session
    || snapshot.value.state !== 'on' || snapshot.value.untilEpochSeconds === undefined) {
    return undefined;
  }
  return Math.max(0, snapshot.value.untilEpochSeconds * 1000 - nowMs);
}
