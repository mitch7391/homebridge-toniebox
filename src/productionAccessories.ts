import type { API, Characteristic, PlatformAccessory } from 'homebridge';
import type { AccountCoordinator, CommandOptions, PlaybackRequestResult, PlaybackTarget, ProductionInventory } from './toniebox/accountCoordinatorTypes.js';
import { PLUGIN_NAME } from './settings.js';

export type ProductionReader = Pick<AccountCoordinator, 'getProductionInventory' | 'getDevice'>
  & Partial<Pick<AccountCoordinator, 'requestPlayback' | 'requestSpeakerVolume' | 'getSpeakerVolumePresentation'>>;
type Mode = 'disabled' | 'grouped' | 'separate';
export interface ControlLayout {
  readonly playbackSwitch: Mode;
  readonly volumeSlider: Mode;
}
export interface DeviceSettings extends ControlLayout { readonly debug: boolean }
export interface PresentationLayout extends ControlLayout {
  readonly resolve?: (primary: string) => DeviceSettings;
}
export interface PlaybackPresentationOptions {
  readonly enablePlaybackCommands?: boolean;
  readonly layout?: PresentationLayout;
  readonly diagnostic?: (message: string) => void;
  readonly catalogue?: (devices: { accessoryId: string; displayName: string }[]) => void;
}
type Role = 'playback' | 'slider';
interface Recipient {
  readonly accessory: PlatformAccessory;
  published?: boolean;
  commandsReady?: boolean;
  failed?: boolean;
}
interface Surface {
  writes?: AbortController;
  readonly characteristic: Characteristic;
  readonly recipient: Recipient;
  recovery: boolean;
}
interface PendingWrite {
  readonly play: boolean;
  readonly recipient: Recipient;
  readonly target: PlaybackTarget;
  readonly controller: AbortController;
  readonly callback: (status: number | null) => void;
  settled: boolean;
}
/** One-shot presentation deadline only; never a backend retry or poll. */
export interface PresentationTiming {
  readonly now?: () => number;
  readonly schedule?: (callback: () => void, ms: number) => () => void;
}
// Apple HMCharacteristicValueCurrentMediaState.unknown = 3; absent from HAP-NodeJS 2.2.2 constants.
// https://developer.apple.com/documentation/homekit/hmcharacteristicvaluecurrentmediastate
const APPLE_MEDIA_UNKNOWN = 3;
const LOW_BATTERY_THRESHOLD_PERCENT = 20;
const OFFLINE_GRACE_MS = 10000;
const CONTROL_TRANSPORT_GRACE_MS = 10000;
const SWITCH_WAKE_GRACE_MS = 5000;

type ControlPhase = 'stable' | 'offline' | 'wake' | 'transport';

interface PresentationMemory<T> {
  readonly target: PlaybackTarget;
  readonly session: number;
  readonly value: T;
  phase: ControlPhase;
  deadline?: number;
  last?: number;
  token?: object;
  cancel?: () => void;
}

interface PresentationSlot<T> {
  memory?: PresentationMemory<T>;
  reading?: boolean;
}

interface DeviceVolume extends PresentationSlot<number> {
  readonly native: Surface;
  brightness?: Surface;
  availability?: Surface;
  readonly power: PresentationSlot<boolean>;
  owner?: number;
  order?: number;
  readonly ownerKey: NonNullable<CommandOptions['volumeOwner']>;
}

interface ControlObservation {
  readonly target: PlaybackTarget;
  readonly observation: NonNullable<ReturnType<ProductionReader['getDevice']>>;
  readonly epoch: object;
  readonly generation: number;
}
interface Outage { readonly start: number; last: number; expired: boolean; cancel?: () => void }
export interface ProductionPresentation { refresh(): void; stop(): void }
// External accessories cannot be publicly unpublished. Bound the process-lifetime registry too.
const MAX_EXTERNAL_ACCESSORIES = 100;
const owners = new WeakSet<API>();
type BatteryKind = 'level' | 'charging' | 'low';
interface BatterySlot extends Surface { readonly kind: BatteryKind }
interface Entry {
  readonly settings: DeviceSettings;
  readonly reference: number;
  readonly events: Map<string, number>;
  readonly uuid: string;
  current?: Characteristic;
  target?: Characteristic;
  playbackSwitch?: Characteristic;
  battery?: BatterySlot[];
  volume?: DeviceVolume;
  primary?: Recipient;
  playback?: Recipient;
  readonly switchPresentation: PresentationSlot<boolean>;
  readonly targetPresentation: PresentationSlot<number>;
  controlGeneration: number;
  controlFaulting?: boolean;
  targetRecoveryPending?: boolean;
  switchRecoveryPending?: boolean; // Notification history only; GET/SET can independently clear HAP status.
  pending?: PendingWrite;
  pause?: PendingWrite;
  failed: boolean;
  published?: boolean;
  outage?: Outage;
  timingFailed?: boolean;
  confirmed?: number;
  session?: number;
}
type Inventory = Extract<ProductionInventory, { accountUuid: string }>;
const text = (s: unknown): s is string => typeof s === 'string' && s.length <= 4096 && /\S/u.test(s)
  && ![...s].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);

/** Private account namespace. Keep the version and tuple encoding stable across restarts.
 * MAC spelling is normalised exactly as in routing; physical MAC stability remains a cloud assumption. */
export function productionAccessoryUuid(api: Pick<API, 'hap'>, account: string, mac: string): string {
  return api.hap.uuid.generate(JSON.stringify([PLUGIN_NAME, 'external-smartspeaker', 1, account, mac.toUpperCase()]));
}

/** Observed HAP projection with an explicit, default-disabled coordinator command adapter.
 * No backend state ownership or storage. Only a bounded last-confirmed presentation.
 * Independent, bounded presentation deadlines; never command authority.
 * Homebridge owns pairing/server lifetime. A dispatched publication is never retried in-process:
 * its void API cannot distinguish failure before side effects from failure after publication. */
export class ProductionAccessories implements ProductionPresentation {
  readonly #api: API;
  readonly #timing: PresentationTiming;
  readonly #commands: boolean;
  readonly #settings: (id: string) => DeviceSettings;
  readonly #diagnostic?: PlaybackPresentationOptions['diagnostic'];
  readonly #catalogue?: PlaybackPresentationOptions['catalogue'];
  readonly #reserved = new Set<string>();
  readonly #warn: (message: string) => void;
  #reader?: ProductionReader;
  #entries = new Map<string, Entry>();
  #warnings = new Set<string>();
  #stopped = false;
  #queued = false;
  #epoch: object = {};

  constructor(api: API, reader: ProductionReader, warn: (message: string) => void,
    timing: PresentationTiming = {}, commands: PlaybackPresentationOptions = {}) {
    this.#commands = commands.enablePlaybackCommands === true;
    const fallback = { playbackSwitch: commands.layout?.playbackSwitch ?? 'grouped',
      volumeSlider: commands.layout?.volumeSlider ?? 'disabled', debug: false };
    this.#settings = commands.layout?.resolve ?? (() => fallback);
    this.#diagnostic = commands.diagnostic;
    this.#catalogue = commands.catalogue;
    this.#timing = timing; this.#api = api; this.#reader = reader; this.#warn = warn;
    // Singular platform: a second owner in the same Homebridge process must not republish externals.
    if (owners.has(api)) {
      this.#stopped = true; this.#reader = undefined;
    } else {
      owners.add(api);
    }
  }
  // Per-process ordinal only. No route, inventory name, payload or dependency error is logged.
  #event(entry: Entry, event: string): void {
    if (!entry.settings.debug || !this.#diagnostic || this.#stopped) {
      return;
    }
    try {
      const now = performance.now();
      if (now - (entry.events.get(event) ?? -Infinity) < 60000) {
        return;
      }
      entry.events.set(event, now);
      void Promise.resolve().then(() => {
        if (!this.#stopped) {
          return this.#diagnostic?.('[Toniebox Debug] Device ' + entry.reference + ' ' + event);
        }
      }).catch(() => undefined);
    } catch { /* Diagnostics cannot own an operation. */ }
  }
  #outcome(entry: Entry, control: string, result: PlaybackRequestResult): void {
    if (!entry.settings.debug) {
      return;
    }
    try {
      const state = result.ok ? (result.outcome === 'confirmed' ? 'confirmed' : 'already-satisfied')
        : (result.reason === 'timeout' ? 'timeout ' : '') + (result.delivery === 'uncertain' ? 'uncertain'
          : result.reason === 'busy' || result.reason === 'capacity' ? 'busy' : 'rejected');
      this.#event(entry, control + ' ' + state);
    } catch { /* Never inspect arbitrary exception contents. */ }
  }
  #availabilityEvents(entry: Entry, routed: boolean): void {
    if (!entry.settings.debug) {
      return;
    }
    try {
      const report = (name: string, ok: boolean) => this.#event(entry, name + (ok ? ' available' : ' unavailable'));
      report('Presentation', !!entry.published && !entry.failed && routed);
      report('Playback', entry.current?.statusCode === 0);
      report('Volume', entry.volume?.native.characteristic.statusCode === 0);
      report('Battery', !!entry.battery?.some(b => b.kind === 'level' && b.characteristic.statusCode === 0));
    } catch { /* Host presentation failures are isolated. */ }
  }
  #notice(kind: 'inventory' | 'publication' | 'capacity'): void {
    if (this.#warnings.has(kind) || this.#stopped) {
      return;
    }
    this.#warnings.add(kind);
    const messages = {
      inventory: 'Toniebox presentation inventory unavailable; accessories remain unavailable until verified.',
      publication: 'Toniebox accessory publication requires attention; restart after resolving the Homebridge error.',
      capacity: 'Toniebox external accessory lifetime limit reached; new publication deferred until restart.',
    };
    try {
      void Promise.resolve(this.#warn(messages[kind])).catch(() => undefined);
    } catch { /* Diagnostics never own backend or HAP authority. */ }
  }
  #inventory(): Inventory | undefined {
    const input = this.#reader?.getProductionInventory();
    if (this.#stopped || !input) {
      return undefined;
    }
    if (input.authority === 'none' && Array.isArray(input.devices) && input.devices.length === 0) {
      return undefined;
    }
    if ((input.authority !== 'current' && input.authority !== 'last-known') || input.identitySource !== 'uuid'
      || !text(input.accountUuid) || !Array.isArray(input.devices) || input.devices.length > 100) {
      throw new Error('Invalid presentation inventory');
    }
    const ids = new Set<string>(), macs = new Set<string>();
    const devices = input.devices.map(d => {
      if (!d || !text(d.routeId) || !text(d.macAddress) || /[\s/+#]/u.test(d.macAddress)) {
        throw new Error('Invalid presentation identity');
      }
      const mac = d.macAddress.toUpperCase();
      if (ids.has(d.routeId) || macs.has(mac)) {
        throw new Error('Ambiguous presentation inventory');
      }
      ids.add(d.routeId); macs.add(mac);
      return { routeId: d.routeId, macAddress: mac,
        displayName: text(d.displayName) ? d.displayName.slice(0, 64) : 'Toniebox' };
    });
    return { authority: input.authority, identitySource: 'uuid', accountUuid: input.accountUuid, devices };
  }
  #route(entry: Entry) {
    if (this.#stopped || entry.failed) {
      return undefined;
    }
    const inventory = this.#inventory();
    if (inventory?.authority !== 'current') {
      return undefined;
    }
    return inventory.devices.find(d => productionAccessoryUuid(this.#api, inventory.accountUuid, d.macAddress) === entry.uuid);
  }
  #commandTarget(entry: Entry): PlaybackTarget | undefined {
    if (this.#stopped || entry.failed || !entry.published) {
      return undefined;
    }
    const inventory = this.#inventory();
    if (inventory?.authority !== 'current') {
      return undefined;
    }
    const route = inventory.devices.find(d => productionAccessoryUuid(this.#api, inventory.accountUuid, d.macAddress) === entry.uuid);
    return route && { accountUuid: inventory.accountUuid, routeId: route.routeId, macAddress: route.macAddress };
  }
  // Separate controls depend on the primary, never the reverse. Publication dispatch
  // still permits presentation reads while a compatibility promise is outstanding.
  #commandReady(entry: Entry, recipient?: Recipient): recipient is Recipient {
    return !this.#stopped && !entry.failed && !!entry.primary?.commandsReady
      && !!recipient?.commandsReady && !recipient.failed;
  }
  #ownsWrite(entry: Entry, pending: PendingWrite): boolean {
    const target = this.#commandTarget(entry);
    return this.#commandReady(entry, pending.recipient)
      && (entry.pending === pending || entry.pause === pending) && !!target
      && target.accountUuid === pending.target.accountUuid && target.routeId === pending.target.routeId
      && target.macAddress === pending.target.macAddress;
  }
  #finishWrite(entry: Entry, pending: PendingWrite, status: number | null): void {
    if ((entry.pending !== pending && entry.pause !== pending) || pending.settled) {
      return;
    }
    pending.settled = true;
    try {
      pending.controller.abort();
    } catch { /* Local cancellation cannot retract a transmitted command. */ }
    try {
      if (!this.#ownsWrite(entry, pending)) {
        status = this.#api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;
      }
    } catch {
      status = this.#api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;
    }
    if (this.#stopped || entry.failed) {
      status = this.#api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE;
    }
    try {
      pending.callback(status);
    } catch { /* Host callback failures must not escape or cause another acknowledgement. */ } finally {
      // HAP's callback synchronously caches the submitted value. Reconcile afterwards,
      // retaining the busy guard through both the callback and characteristic notifications.
      this.#sync(entry);
      if (entry.pending === pending) {
        entry.pending = undefined;
      } else if (entry.pause === pending) {
        entry.pause = undefined;
      }
    }
  }
  #cancelWrite(entry: Entry): void {
    if (entry.pause) {
      this.#finishWrite(entry, entry.pause, this.#api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    if (entry.pending) {
      this.#finishWrite(entry, entry.pending, this.#api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }
  #write(entry: Entry, value: unknown, callback: (status: number | null) => void, fromSwitch = false, connection?: object): void {
    const { HAPStatus: H } = this.#api.hap;
    const C = this.#api.hap.Characteristic.TargetMediaState;
    if (!this.#commands) {
      callback(H.NOT_ALLOWED_IN_CURRENT_STATE); return;
    }
    if (typeof value !== 'number' || !Number.isInteger(value) || ![C.PLAY, C.PAUSE, C.STOP].includes(value)) {
      callback(H.INVALID_VALUE_IN_REQUEST); return;
    }
    if (value === C.STOP) {
      callback(H.NOT_ALLOWED_IN_CURRENT_STATE); return;
    }
    const priority = value === C.PAUSE && entry.pending?.play && !entry.pending.settled && this.#reader?.requestSpeakerVolume;
    if (entry.pause || (entry.pending && !priority)) {
      this.#event(entry, 'Playback busy'); callback(H.RESOURCE_BUSY); return;
    }
    // Reserve before invoking inventory getters or dependency callbacks.
    const recipient = fromSwitch ? entry.playback : entry.primary;
    if (!this.#commandReady(entry, recipient)) {
      callback(H.SERVICE_COMMUNICATION_FAILURE); return;
    }
    const pending: PendingWrite = { recipient, target: { accountUuid: '', routeId: '', macAddress: '' },
      controller: new AbortController(), callback, settled: false, play: value === C.PLAY };
    if (priority) {
      entry.pause = pending;
    } else {
      entry.pending = pending;
    }
    try {
      const target = this.#commandTarget(entry);
      const reader = this.#reader, request = reader?.requestPlayback;
      if (!target || typeof request !== 'function' || this.#stopped || pending.settled) {
        this.#finishWrite(entry, pending, H.SERVICE_COMMUNICATION_FAILURE); return;
      }
      Object.assign(pending.target, target);
      if (!this.#ownsWrite(entry, pending) || pending.settled) {
        this.#finishWrite(entry, pending, H.SERVICE_COMMUNICATION_FAILURE); return;
      }
      if (fromSwitch) {
        // Reserve before reading offline evidence. A nested write must
        // encounter the same busy guard used by the ordinary command path.
        const snapshot = this.#controlObservation(entry);
        const offline = this.#verifiedOffline(snapshot.observation);
        this.#assertControl(entry, snapshot);
        if (!this.#sameTarget(snapshot.target, pending.target)
          || (entry.pending !== pending && entry.pause !== pending) || pending.settled) {
          this.#finishWrite(entry, pending, H.SERVICE_COMMUNICATION_FAILURE); return;
        }
        if (offline) {
          this.#finishWrite(entry, pending, H.NOT_ALLOWED_IN_CURRENT_STATE); return;
        }
      }
      const result = request.call(reader, { ...target }, value === C.PLAY ? 'play' : 'pause', {
        signal: pending.controller.signal, accessory: recipient.accessory, connection, volumeOwner: entry.volume?.ownerKey,
      });
      this.#event(entry, 'Playback submitted');
      void Promise.resolve(result).then(outcome => {
        this.#outcome(entry, 'Playback', outcome);
        this.#finishWrite(entry, pending, this.#writeStatus(outcome));
      }).catch(() => this.#finishWrite(entry, pending, H.SERVICE_COMMUNICATION_FAILURE));
    } catch {
      this.#finishWrite(entry, pending, H.SERVICE_COMMUNICATION_FAILURE);
    }
  }
  #writeStatus(outcome: PlaybackRequestResult): number | null {
    const { HAPStatus: H } = this.#api.hap;
    let status: number | null = H.SERVICE_COMMUNICATION_FAILURE;
    if (outcome?.ok === true && ['confirmed', 'already-satisfied'].includes(outcome.outcome)) {
      status = null;
    } else if (outcome?.ok === false && outcome.delivery === 'not-dispatched') {
      if (outcome.reason === 'busy' || outcome.reason === 'capacity') {
        status = H.RESOURCE_BUSY;
      } else if (outcome.reason === 'insufficient-state') {
        status = H.NOT_ALLOWED_IN_CURRENT_STATE;
      } else if (outcome.reason === 'invalid-input') {
        status = H.INVALID_VALUE_IN_REQUEST;
      }
    }
    return status;
  }
  #sameTarget(a: PlaybackTarget, b: PlaybackTarget): boolean {
    return a.accountUuid === b.accountUuid
      && a.routeId === b.routeId
      && a.macAddress === b.macAddress;
  }

  #assertControl(entry: Entry, snapshot: ControlObservation): void {
    const still = this.#commandTarget(entry);
    if (this.#stopped || entry.failed || entry.controlFaulting
      || snapshot.epoch !== this.#epoch
      || snapshot.generation !== entry.controlGeneration
      || !still || !this.#sameTarget(snapshot.target, still)) {
      throw this.#unavailable();
    }
  }

  #controlObservation(entry: Entry): ControlObservation {
    const epoch = this.#epoch;
    const generation = entry.controlGeneration;
    const target = this.#commandTarget(entry);
    const observation = target && this.#reader?.getDevice(target.routeId, 'production');

    if (!target || !observation
      || observation.state.identity.id !== target.routeId
      || observation.state.identity.macAddress !== target.macAddress) {
      throw this.#unavailable();
    }

    const snapshot = { target, observation, epoch, generation };
    this.#assertControl(entry, snapshot);
    return snapshot;
  }

  #verifiedOffline(observation: ControlObservation['observation']): boolean {
    const online = observation.state.topics?.['online-state'];
    const freshness = observation.freshness['online-state'];

    return observation.transport.status === 'connected'
      && online?.session === observation.transport.session
      && ['offline', 'disconnected'].includes(online.value.onlineState)
      && ((online.retained === false && freshness === 'observed')
        || (online.retained === true && freshness === 'retained'));
  }

  #clearControl<T>(slot: PresentationSlot<T>): void {
    const old = slot.memory;
    slot.memory = undefined;

    // Block reentrant reads from recreating this slot during cancellation.
    const reading = slot.reading;
    slot.reading = true;
    try {
      old?.cancel?.();
    } catch {
      // An obsolete timer cannot restore presentation authority.
    } finally {
      slot.reading = reading;
    }
  }

  #readControl<T>(
    entry: Entry,
    slot: PresentationSlot<T>,
    project: (snapshot: ControlObservation) => T,
  ): T {
    if (slot.reading || entry.controlFaulting) {
      throw this.#unavailable();
    }

    slot.reading = true;
    try {
      const snapshot = this.#controlObservation(entry);

      if (slot.memory && !this.#sameTarget(slot.memory.target, snapshot.target)) {
        this.#clearControl(slot);
        this.#assertControl(entry, snapshot);
      }

      const value = project(snapshot);

      // Timing, cancellation and inventory callbacks may be reentrant.
      // Never return an obsolete presentation after authority changes.
      this.#assertControl(entry, snapshot);
      return value;
    } catch {
      this.#clearControl(slot);
      throw this.#unavailable();
    } finally {
      slot.reading = false;
    }
  }

  #rememberControl<T>(
    entry: Entry,
    slot: PresentationSlot<T>,
    snapshot: ControlObservation,
    value: T,
    phase: 'stable' | 'offline',
  ): T {
    this.#clearControl(slot);
    this.#assertControl(entry, snapshot);

    slot.memory = {
      target: { ...snapshot.target },
      session: snapshot.observation.transport.session,
      value,
      phase,
    };

    return value;
  }

  #holdControl<T>(
    entry: Entry,
    slot: PresentationSlot<T>,
    snapshot: ControlObservation,
    memory: PresentationMemory<T>,
    phase: 'stable' | 'wake' | 'transport',
    duration: number,
  ): T {
    const now = (this.#timing.now ?? (() => performance.now()))();
    this.#assertControl(entry, snapshot);

    if (slot.memory !== memory || !Number.isFinite(now) || now < 0
      || (memory.last !== undefined && now < memory.last)) {
      throw this.#unavailable();
    }

    // Existing deadlines cannot be extended by reads, repeated
    // interruptions, session replacement or a change of grace phase.
    memory.deadline ??= now + duration;
    memory.last = now;
    memory.phase = phase;

    if (!Number.isFinite(memory.deadline) || now >= memory.deadline) {
      throw this.#unavailable();
    }

    if (!memory.cancel) {
      const token = {};
      memory.token = token;

      let installing = true;
      let synchronous = false;

      const cancel = (this.#timing.schedule ?? ((fn, ms) => {
        const timer = setTimeout(fn, ms);
        timer.unref();
        return () => clearTimeout(timer);
      }))(() => {
        if (this.#stopped || slot.memory !== memory || memory.token !== token) {
          return;
        }
        if (installing) {
          synchronous = true;
          return;
        }

        memory.token = undefined;
        memory.cancel = undefined;

        // A refresh checks the original deadline and may rearm only
        // its remaining interval. This never polls or sends a command.
        this.refresh();
      }, Math.max(1, Math.ceil(memory.deadline - now)));

      installing = false;

      if (typeof cancel !== 'function') {
        throw this.#unavailable();
      }

      try {
        this.#assertControl(entry, snapshot);

        if (synchronous || slot.memory !== memory || memory.token !== token) {
          throw this.#unavailable();
        }

        memory.cancel = cancel;
      } catch {
        // Revoke the new timer even if installation reentered shutdown.
        if (memory.token === token) {
          memory.token = undefined;
        }
        try {
          cancel();
        } catch {
          // Token and slot identity make obsolete callbacks inert.
        }
        throw this.#unavailable();
      }
    }

    return memory.value;
  }

  #targetMedia(entry: Entry): number {
    const slot = entry.targetPresentation;
    const C = this.#api.hap.Characteristic.TargetMediaState;

    try {
      return this.#readControl(entry, slot, snapshot => {
        const { observation } = snapshot;
        const session = observation.transport.session;
        const online = observation.state.topics?.['online-state'];
        const previous = slot.memory;

        const hold = (memory: PresentationMemory<number>) =>
          this.#holdControl(entry, slot, snapshot, memory, 'transport', CONTROL_TRANSPORT_GRACE_MS);

        if (observation.transport.status === 'disconnected') {
          if (previous) {
            return hold(previous);
          }
          throw this.#unavailable();
        }

        if (observation.transport.status !== 'connected') {
          throw this.#unavailable();
        }

        const recovering = previous
          && (previous.phase === 'transport' || previous.session !== session);

        if (!online || online.session !== session) {
          if (recovering && observation.playback === 'unknown') {
            return hold(previous);
          }
          throw this.#unavailable();
        }

        // Known physical offline, inactive and same-session unknown
        // are not valid TargetMediaState values.
        if (online.value.onlineState !== 'connected') {
          throw this.#unavailable();
        }

        let value: number;
        if (observation.playback === 'playing') {
          value = C.PLAY;
        } else if (observation.playback === 'paused') {
          value = C.PAUSE;
        } else if (observation.playback === 'empty') {
          value = C.STOP;
        } else if (recovering && observation.playback === 'unknown') {
          return hold(previous);
        } else {
          throw this.#unavailable();
        }

        return this.#rememberControl(entry, slot, snapshot, value, 'stable');
      });
    } catch {
      entry.targetRecoveryPending = true;
      throw this.#unavailable();
    }
  }

  #switchValue(entry: Entry): boolean {
    const slot = entry.switchPresentation;

    return this.#readControl(entry, slot, snapshot => {
      const { observation } = snapshot;
      const session = observation.transport.session;
      const online = observation.state.topics?.['online-state'];
      const previous = slot.memory;

      const transportHold = (memory: PresentationMemory<boolean>) =>
        this.#holdControl(entry, slot, snapshot, memory, 'transport', CONTROL_TRANSPORT_GRACE_MS);

      if (observation.transport.status === 'disconnected') {
        if (previous) {
          return transportHold(previous);
        }
        throw this.#unavailable();
      }

      if (observation.transport.status !== 'connected') {
        throw this.#unavailable();
      }

      // Current-session offline evidence presents Off, not permission
      // to issue a playback command.
      if (this.#verifiedOffline(observation)) {
        return this.#rememberControl(entry, slot, snapshot, false, 'offline');
      }

      const recovering = previous
        && (previous.phase === 'transport' || previous.session !== session);

      if (!online || online.session !== session) {
        if (recovering && observation.playback === 'unknown') {
          return transportHold(previous);
        }
        throw this.#unavailable();
      }

      if (online.value.onlineState !== 'connected') {
        throw this.#unavailable();
      }

      if (observation.playback === 'playing') {
        return this.#rememberControl(entry, slot, snapshot, true, 'stable');
      }

      if (['paused', 'empty', 'inactive'].includes(observation.playback)) {
        return this.#rememberControl(entry, slot, snapshot, false, 'stable');
      }

      if (observation.playback !== 'unknown' || !previous) {
        throw this.#unavailable();
      }

      if (recovering) {
        return transportHold(previous);
      }

      if (previous.phase === 'offline' || previous.phase === 'wake') {
        return this.#holdControl(
          entry, slot, snapshot, previous, 'wake', SWITCH_WAKE_GRACE_MS,
        );
      }

      throw this.#unavailable();
    });
  }
  #unavailable(): Error {
    return new this.#api.hap.HapStatusError(this.#api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }
  #clearOutage(entry: Entry): void {
    const old = entry.outage; entry.outage = undefined;
    try {
      old?.cancel?.();
    } catch { /* Revoked timer callbacks are inert even if cancellation fails. */ }
  }
  #arm(entry: Entry, outage: Outage): void {
    try {
      const now = (this.#timing.now ?? (() => performance.now()))();
      if (!Number.isFinite(now) || now < outage.last) {
        throw new Error('Invalid presentation clock');
      }
      outage.last = now;
      const remaining = Math.max(0, OFFLINE_GRACE_MS - (now - outage.start));
      if (remaining === 0) {
        outage.expired = true; this.refresh(); return;
      }
      let scheduling = true;
      const cancel = (this.#timing.schedule ?? ((fn, ms) => {
        const timer = setTimeout(fn, ms); timer.unref(); return () => clearTimeout(timer);
      }))(() => {
        if (this.#stopped || entry.outage !== outage) {
          return;
        }
        if (scheduling) {
          entry.timingFailed = true; this.#clearOutage(entry); return;
        }
        outage.cancel = undefined;
        this.#arm(entry, outage);
      }, remaining);
      scheduling = false;
      if (typeof cancel !== 'function') {
        throw new Error('Invalid presentation scheduler');
      }
      outage.cancel = cancel;
      if (this.#stopped || entry.outage !== outage) {
        cancel();
      }
    } catch {
      entry.timingFailed = true; this.#clearOutage(entry);
    }
  }
  #media(entry: Entry): number {
    const epoch = this.#epoch;
    let observation;
    try {
      const route = this.#route(entry);
      if (!route) {
        throw this.#unavailable();
      }
      observation = this.#reader?.getDevice(route.routeId, 'production');
      const still = this.#route(entry);
      if (!observation && !this.#stopped && epoch === this.#epoch && still?.routeId === route.routeId) {
        this.#clearOutage(entry); entry.confirmed = undefined; entry.session = undefined;
        return APPLE_MEDIA_UNKNOWN;
      }
      if (this.#stopped || epoch !== this.#epoch || still?.routeId !== route.routeId
        || observation?.state.identity.id !== route.routeId || observation.state.identity.macAddress !== route.macAddress
        || !['connected', 'disconnected'].includes(observation.transport.status)) {
        throw this.#unavailable();
      }
    } catch {
      this.#clearOutage(entry); entry.confirmed = undefined; entry.session = undefined; throw this.#unavailable();
    }
    const C = this.#api.hap.Characteristic.CurrentMediaState;
    if (observation.transport.status === 'connected') {
      const online = observation.state.topics?.['online-state'];
      // Current-session physical disconnection (live or retained) bypasses the transport grace.
      if (online && ['disconnected', 'offline'].includes(online.value.onlineState)
        && online.session === observation.transport.session) {
        this.#clearOutage(entry);
        entry.outage = { start: 0, last: 0, expired: true };
        entry.confirmed = undefined;
        return APPLE_MEDIA_UNKNOWN;
      }
      if (['playing', 'paused', 'empty'].includes(observation.playback)) {
        this.#clearOutage(entry); entry.timingFailed = false;
        entry.session = observation.transport.session;
        entry.confirmed = observation.playback === 'playing' ? C.PLAY : observation.playback === 'paused' ? C.PAUSE : C.STOP;
        return entry.confirmed;
      }
      // The backend projection already applies playbackActivity's session and retained-message rules.
      if (observation.playback === 'inactive') {
        this.#clearOutage(entry); entry.confirmed = undefined; return APPLE_MEDIA_UNKNOWN;
      }
    }
    if ((observation.transport.status === 'disconnected' || (entry.session !== undefined
      && entry.session !== observation.transport.session)) && !entry.outage && !entry.timingFailed) {
      try {
        const now = (this.#timing.now ?? (() => performance.now()))();
        if (!Number.isFinite(now) || now < 0) {
          throw new Error('Invalid presentation clock');
        }
        const outage: Outage = { start: now, last: now, expired: false }; entry.outage = outage;
        this.#arm(entry, outage);
      } catch {
        entry.timingFailed = true; this.#clearOutage(entry);
      }
    }
    // Readiness alone cannot restore PLAY or restart the deadline; usable playback above cancels it.
    if (entry.outage?.expired) {
      entry.confirmed = undefined; return APPLE_MEDIA_UNKNOWN;
    }
    if (entry.outage && !entry.timingFailed) {
      return entry.confirmed ?? APPLE_MEDIA_UNKNOWN;
    }
    entry.confirmed = undefined;
    return APPLE_MEDIA_UNKNOWN;
  }
  #batteryValue(entry: Entry, kind: BatteryKind): number {
    const epoch = this.#epoch;
    const route = this.#route(entry);
    const observation = route && this.#reader?.getDevice(route.routeId, 'production');
    const still = this.#route(entry);
    if (!route || !still || epoch !== this.#epoch || still.routeId !== route.routeId
      || !observation || observation.state.identity.id !== route.routeId
      || observation.state.identity.macAddress !== route.macAddress) {
      throw this.#unavailable();
    }
    const snapshot = observation.state.topics?.['metrics/battery'];
    const C = this.#api.hap.Characteristic;
    if (kind === 'charging') {
      const online = observation.state.topics?.['online-state'];
      const session = observation.transport.session;
      if (!Number.isSafeInteger(session) || observation.transport.status !== 'connected'
        || observation.state.batteryChargingSession !== session
        || online?.session !== session || online.value.onlineState !== 'connected'
        || !snapshot || snapshot.session !== session || snapshot.retained !== false) {
        throw this.#unavailable();
      }
      if (snapshot.value.status === 'charging') {
        return C.ChargingState.CHARGING;
      }
      if (snapshot.value.status === 'discharging') {
        return C.ChargingState.NOT_CHARGING;
      }
      throw this.#unavailable();
    }
    const percent = snapshot?.value.percent;
    if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) {
      throw this.#unavailable();
    }
    const level = Math.round(percent);
    return kind === 'level' ? level : level <= LOW_BATTERY_THRESHOLD_PERCENT
      ? C.StatusLowBattery.BATTERY_LEVEL_LOW : C.StatusLowBattery.BATTERY_LEVEL_NORMAL;
  }
  #faultSurface(slot: Surface): void {
    slot.recovery = true;
    try {
      slot.characteristic.updateValue(this.#unavailable());
    } catch { /* A failed HAP error update must not affect playback or sibling characteristics. */ }
  }
  #syncBattery(entry: Entry): void {
    for (const slot of entry.battery ?? []) {
      this.#syncSurface(slot, () => this.#batteryValue(entry, slot.kind));
    }
  }
  #volumeValue(entry: Entry, volume: DeviceVolume): number {
    return this.#readControl(entry, volume, snapshot => {
      const { observation, target } = snapshot;
      const access = this.#reader?.getSpeakerVolumePresentation?.(target.routeId);
      const { ownerGeneration, speaker, percentage } = observation.volume;
      // A normal-speaker reading needs a safe output context, but no exact pair or permitted target level.
      if (access?.current && speaker && percentage !== undefined && Number.isFinite(percentage) && percentage >= 0 && percentage <= 100) {
        volume.owner = ownerGeneration;
        volume.order = observation.state.volume.percentage;
        // A silent token expiry during renewal backoff need not emit a status transition.
        // Reuse the presentation timer to re-read authority at expiry, without polling the device.
        this.#rememberControl(entry, volume, snapshot, Math.round(percentage), 'stable');
        return this.#holdControl(entry, volume, snapshot, volume.memory!, 'stable', access.validForMs);
      }
      const hold = access?.hold, previous = volume.memory;
      if (hold && previous && previous.session === hold.session && volume.order === hold.order && volume.owner === ownerGeneration) {
        if (previous.phase === 'stable') {
          this.#clearControl(volume);
          volume.memory = { target, session: hold.session, value: previous.value, phase: 'transport' };
        }
        return this.#holdControl(entry, volume, snapshot, volume.memory!, 'transport', Math.min(CONTROL_TRANSPORT_GRACE_MS, hold.remainingMs));
      }
      throw this.#unavailable();
    });
  }

  #assertRecipient(recipient: Recipient): void {
    if (!recipient.published || recipient.failed || this.#stopped) {
      throw this.#unavailable();
    }
  }

  #syncSurface(surface: Surface, read: () => number | boolean): void {
    try {
      this.#assertRecipient(surface.recipient);
      const value = read();
      this.#assertRecipient(surface.recipient);
      const ch = surface.characteristic;
      if (surface.recovery || ch.statusCode !== 0) {
        surface.recovery = false;
        ch.sendEventNotification(value);
      } else if (ch.value !== value) {
        ch.updateValue(value);
      }
    } catch {
      this.#faultSurface(surface);
    }
  }

  #syncVolume(entry: Entry): void {
    const volume = entry.volume;
    if (volume) {
      // Re-read through the same projection after each possibly reentrant host notification.
      for (const surface of [volume.native, volume.brightness]) {
        if (surface) {
          this.#syncSurface(surface, () => this.#volumeValue(entry, volume));
        }
      }
    }
  }

  #faultVolume(volume: DeviceVolume): void {
    this.#clearControl(volume);
    this.#clearControl(volume.power);
    for (const surface of [volume.native, volume.brightness, volume.availability]) {
      if (surface) {
        this.#faultSurface(surface);
      }
    }
  }

  #configured(routeId: string): boolean {
    try {
      return this.#commands && !!this.#reader?.requestSpeakerVolume && !!this.#reader.getSpeakerVolumePresentation?.(routeId);
    } catch {
      return false;
    }
  }

  #registerVolume(entry: Entry): void {
    if (entry.volume || !this.#commands || !entry.primary || entry.failed) {
      return;
    }
    const route = this.#route(entry);
    if (!route || !this.#configured(route.routeId)) {
      return;
    }
    const { Characteristic: C, Service: S } = this.#api.hap;
    const characteristic = entry.primary.accessory.getService(S.SmartSpeaker)!.getCharacteristic(C.Volume);
    const native = { characteristic, recipient: entry.primary, recovery: true };
    const volume: DeviceVolume = {
      native, power: {},
      ownerKey: (accessory, action) => {
        // Overlap only. While Playback owns its callback it can reject a scene's Play locally,
        // leaving the coordinator unable to classify its Volume component as standalone.
        if (action === 'volume' && (entry.pending || entry.pause)) {
          return false;
        }
        const separate = action === 'volume' ? volume.brightness?.recipient : entry.playback;
        return [entry.primary, separate].some(r => this.#commandReady(entry, r) && r.accessory === accessory);
      },
    };
    entry.volume = volume;
    this.#bindVolume(entry, volume, native);
    if (entry.settings.volumeSlider === 'grouped') {
      this.#addSlider(entry, entry.primary, volume);
    }
  }

  #availability(entry: Entry, volume: DeviceVolume): boolean {
    return this.#readControl(entry, volume.power, snapshot => {
      const access = this.#reader?.getSpeakerVolumePresentation?.(snapshot.target.routeId);
      const online = snapshot.observation.volume.online;
      if (!access?.current || (!online && !this.#verifiedOffline(snapshot.observation))) {
        throw this.#unavailable();
      }
      // Expiry applies even without a numeric reading. Never hold availability through replacement.
      this.#rememberControl(entry, volume.power, snapshot, online, 'stable');
      return this.#holdControl(entry, volume.power, snapshot, volume.power.memory!, 'stable', access.validForMs);
    });
  }

  #addSlider(entry: Entry, recipient: Recipient, volume: DeviceVolume): void {
    const { Characteristic: C, Service: S, HAPStatus: H } = this.#api.hap;
    const light = recipient.accessory.addService(S.Lightbulb, 'Volume', 'volume-slider');
    if (recipient !== entry.primary) {
      light.setPrimaryService(true);
    }
    light.addLinkedService(recipient.accessory.getService(S.Battery)!);
    const on = light.getCharacteristic(C.On);
    const availability: Surface = { characteristic: on, recipient, recovery: true };
    volume.availability = availability;
    this.#faultSurface(availability);
    const read = () => {
      this.#assertRecipient(recipient);
      return this.#availability(entry, volume);
    };
    on.on('get', callback => {
      let value: boolean;
      try {
        value = read();
      } catch {
        availability.recovery = true;
        callback(H.SERVICE_COMMUNICATION_FAILURE); return;
      }
      callback(null, value);
    });
    on.on('set', (value, callback) => {
      let status: number | null = null;
      try {
        read();
        if (typeof value !== 'boolean') {
          status = H.INVALID_VALUE_IN_REQUEST;
        }
      } catch {
        status = H.SERVICE_COMMUNICATION_FAILURE;
      }
      try {
        callback(status);
      } catch { /* Local acknowledgement owns no command. */ } finally {
        this.#syncSurface(availability, read);
      }
    });
    const brightness = { characteristic: light.getCharacteristic(C.Brightness), recipient, recovery: true };
    volume.brightness = brightness;
    this.#bindVolume(entry, volume, brightness);
  }

  #bindVolume(entry: Entry, volume: DeviceVolume, surface: Surface): void {
    const { characteristic, recipient } = surface;
    const { HAPStatus: H } = this.#api.hap;
    this.#faultSurface(surface);
    characteristic.on('get', callback => {
      let value: number;
      try {
        this.#assertRecipient(recipient);
        value = this.#volumeValue(entry, volume);
      } catch {
        surface.recovery = true;
        callback(H.SERVICE_COMMUNICATION_FAILURE); return;
      }
      callback(null, value);
    });
    characteristic.on('set', (value, callback, _context, connection) => {
      // The coordinator owns overlap. Retiring a surface cancels both its active and waiting writes.
      const { signal } = surface.writes ??= new AbortController();
      let settled = false;
      const finish = (status: number | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        try {
          callback(status);
        } catch { /* Never call a throwing host twice. */ } finally {
          // HAP synchronously caches the request inside callback. Re-read after all nested changes.
          this.#syncVolume(entry);
        }
      };
      const cancel = (): void => finish(H.SERVICE_COMMUNICATION_FAILURE);
      try {
        if (!this.#commandReady(entry, recipient)) {
          cancel(); return;
        }
        const reader = this.#reader;
        const target = this.#commandTarget(entry);
        if (!target || !reader?.requestSpeakerVolume || settled) {
          cancel(); return;
        }
        // Forward even invalid percentages before rejection so a visible invalid intent withholds Play.
        const result = reader.requestSpeakerVolume(target, typeof value === 'number' ? value : NaN, {
          signal, accessory: recipient.accessory, connection, volumeOwner: volume.ownerKey,
        });
        this.#event(entry, 'Volume submitted');
        void result.then(outcome => {
          if (settled) {
            return;
          }
          const current = this.#commandTarget(entry);
          if (signal.aborted || recipient.failed || !current || !this.#sameTarget(target, current)) {
            cancel(); return;
          }
          this.#outcome(entry, 'Volume', outcome);
          finish(this.#writeStatus(outcome));
        }).catch(cancel);
      } catch {
        cancel();
      }
    });
  }

  #addPlayback(entry: Entry, recipient: Recipient): void {
    const { Characteristic: C, Service: S, HAPStatus } = this.#api.hap;
    const { accessory } = recipient;
    entry.playback = recipient;
    const playback = accessory.addService(S.Switch, 'Playback', 'playback');
    const on = playback.getCharacteristic(C.On); entry.playbackSwitch = on;
    entry.switchRecoveryPending = true;
    on.updateValue(this.#unavailable());
    on.on('get', callback => {
      let value: boolean;
      try {
        this.#assertRecipient(recipient);
        value = this.#switchValue(entry);
      } catch {
        entry.switchRecoveryPending = true;
        callback(HAPStatus.SERVICE_COMMUNICATION_FAILURE); return;
      }
      callback(null, value);
    });
    on.on('set', (value, callback, _context, connection) => {
      const done = (status: number | null): void => {
        try {
          callback(status);
        } catch { /* Host callbacks cannot escape the shared command adapter. */ }
      };
      if (typeof value !== 'boolean') {
        done(HAPStatus.INVALID_VALUE_IN_REQUEST); return;
      }
      this.#write(entry, value ? C.TargetMediaState.PLAY : C.TargetMediaState.PAUSE, done, true, connection);
    });
    if (recipient !== entry.primary) {
      playback.setPrimaryService(true);
    }
    playback.addLinkedService(accessory.getService(S.Battery)!);
  }

  #addBattery(entry: Entry, recipient: Recipient): void {
    const { Characteristic: C, Service: S, HAPStatus } = this.#api.hap;
    const { accessory } = recipient;
    const battery = accessory.addService(S.Battery, 'Battery', 'battery');
    const slots: BatterySlot[] = [
      { recipient, kind: 'level', characteristic: battery.getCharacteristic(C.BatteryLevel), recovery: true },
      { recipient, kind: 'charging', characteristic: battery.getCharacteristic(C.ChargingState), recovery: true },
      { recipient, kind: 'low', characteristic: battery.getCharacteristic(C.StatusLowBattery), recovery: true },
    ];
    (entry.battery ??= []).push(...slots);
    for (const slot of slots) {
      this.#faultSurface(slot);
      slot.characteristic.on('get', callback => {
        let value: number;
        try {
          this.#assertRecipient(recipient);
          value = this.#batteryValue(entry, slot.kind);
        } catch {
          slot.recovery = true;
          callback(HAPStatus.SERVICE_COMMUNICATION_FAILURE); return;
        }
        callback(null, value);
      });
    }
  }

  #recipient(uuid: string, role?: Role): Recipient {
    const { Characteristic: C, Service: S, Categories } = this.#api.hap;
    const category = role === 'slider' ? Categories.LIGHTBULB : role === 'playback' ? Categories.SWITCH : Categories.SPEAKER;
    const label = role === 'slider' ? 'Toniebox Volume' : role === 'playback' ? 'Toniebox Playback' : 'Toniebox';
    const accessory = new this.#api.platformAccessory(label, uuid, category);
    const info = accessory.getService(S.AccessoryInformation)!;
    info.setCharacteristic(C.Manufacturer, 'Tonies');
    info.setCharacteristic(C.Model, 'Toniebox');
    info.setCharacteristic(C.SerialNumber, uuid);
    return { accessory };
  }

  #build(entry: Entry, primary: Recipient): void {
    const { Characteristic: C, Service: S, HAPStatus } = this.#api.hap;
    const { accessory } = primary;
    entry.primary = primary;
    const speaker = accessory.addService(S.SmartSpeaker, 'Toniebox');
    speaker.setPrimaryService(true);
    const current = speaker.getCharacteristic(C.CurrentMediaState); entry.current = current;
    current.setProps({ validValues: [...new Set([...(current.props.validValues ?? []), APPLE_MEDIA_UNKNOWN])].sort((a, b) => a - b) });
    // Public synchronous callback prevents onGet's awaited return from restoring a revoked cached value.
    current.on('get', callback => {
      let value: number;
      try {
        value = this.#media(entry);
      } catch {
        callback(HAPStatus.SERVICE_COMMUNICATION_FAILURE); return;
      }
      callback(null, value);
    });
    current.updateValue(this.#unavailable());
    const target = speaker.getCharacteristic(C.TargetMediaState); entry.target = target;
    if (this.#commands) {
      entry.targetRecoveryPending = true;
    }
    target.on('get', callback => {
      let value: number;
      try {
        if (!this.#commands) {
          throw this.#unavailable();
        }
        value = this.#targetMedia(entry);
      } catch {
        callback(HAPStatus.SERVICE_COMMUNICATION_FAILURE); return;
      }
      callback(null, value);
    });
    target.on('set', (value, callback, _context, connection) => this.#write(entry, value, status => {
      try {
        callback(status);
      } catch { /* Host callbacks never escape the adapter, including immediate rejection. */ }
    }, false, connection));
    target.updateValue(this.#unavailable()); // No desired physical state is known or commanded.
    this.#addBattery(entry, primary);
    if (this.#commands && entry.settings.playbackSwitch === 'grouped') {
      this.#addPlayback(entry, primary);
    }
    const name = speaker.getCharacteristic(C.ConfiguredName);
    this.#registerVolume(entry);
    const initialRoute = this.#route(entry);
    name.updateValue(initialRoute?.displayName ?? this.#unavailable());
    name.on('get', callback => {
      try {
        const route = this.#route(entry);
        if (!route) {
          callback(HAPStatus.SERVICE_COMMUNICATION_FAILURE); return;
        }
        callback(null, route.displayName ?? 'Toniebox');
      } catch {
        callback(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      }
    });
    name.on('set', (_value, callback) => callback(HAPStatus.NOT_ALLOWED_IN_CURRENT_STATE));
  }
  #sync(entry: Entry): void {
    let routed: boolean;
    try {
      if ([entry.pending, entry.pause].some(p => p && !p.settled && !this.#ownsWrite(entry, p))) {
        this.#cancelWrite(entry);
      }
      const route = this.#route(entry);
      routed = !!route;
      if (route && entry.primary) {
        const name = entry.primary.accessory.getService(this.#api.hap.Service.SmartSpeaker)!
          .getCharacteristic(this.#api.hap.Characteristic.ConfiguredName);
        if (name.value !== route.displayName || name.statusCode !== 0) {
          name.updateValue(route.displayName ?? 'Toniebox');
        }
      }
      let value: number | Error;
      try {
        value = this.#media(entry);
      } catch {
        value = this.#unavailable();
      }
      if (entry.current && (value instanceof Error || entry.current.value !== value || entry.current.statusCode !== 0)) {
        entry.current.updateValue(value);
      }
      if (this.#commands && entry.target) {
        let target: number | Error;
        try {
          target = this.#targetMedia(entry);
        } catch {
          target = this.#unavailable();
        }
        if (target instanceof Error) {
          entry.targetRecoveryPending = true;
          entry.target.updateValue(target);
        } else if (entry.targetRecoveryPending || entry.target.statusCode !== 0) {
          // Consume before notification. A reentrant fault can rearm
          // the recovery requirement without being overwritten here.
          entry.targetRecoveryPending = false;
          entry.target.sendEventNotification(target);
        } else if (entry.target.value !== target) {
          entry.target.updateValue(target);
        }
      }
      if (entry.playbackSwitch) {
        let value: boolean | Error;
        try {
          this.#assertRecipient(entry.playback!);
          value = this.#switchValue(entry);
        } catch {
          value = this.#unavailable();
        }
        try {
          if (value instanceof Error) {
            entry.switchRecoveryPending = true;
            entry.playbackSwitch.updateValue(value); // HAP errors are available to reads, not event notifications.
          } else if (entry.switchRecoveryPending) {
            // HAP retains the Boolean during errors and filters ordinary same-value recovery.
            // A GET may already have cleared statusCode. Consume before synchronous event reentrancy;
            // a nested fault can then mark recovery pending again without being overwritten here.
            entry.switchRecoveryPending = false;
            entry.playbackSwitch.sendEventNotification(value);
          } else if (entry.playbackSwitch.value !== value || entry.playbackSwitch.statusCode !== 0) {
            entry.playbackSwitch.updateValue(value);
          }
        } catch {
          entry.switchRecoveryPending = true;
          try {
            entry.playbackSwitch.updateValue(this.#unavailable());
          } catch { /* A broken Switch cannot fault the other recipients. */ }
        }
      }
      this.#syncBattery(entry);
      try {
        this.#registerVolume(entry);
        this.#syncVolume(entry);
        const volume = entry.volume;
        if (volume?.availability) {
          this.#syncSurface(volume.availability, () => this.#availability(entry, volume));
        }
      } catch {
        if (entry.volume) {
          this.#faultVolume(entry.volume);
        }
      }
    } catch { /* Fault one accessory, never the backend or unrelated accessories. */
      this.#fault(entry);
      routed = false;
    }
    this.#availabilityEvents(entry, routed);
  }
  #fault(entry: Entry): void {
    this.#cancelWrite(entry);
    if (entry.volume) {
      for (const surface of [entry.volume.native, entry.volume.brightness]) {
        if (surface) {
          surface.writes?.abort();
          surface.writes = undefined;
        }
      }
      this.#faultVolume(entry.volume);
    }
    entry.controlGeneration++;
    const faulting = entry.controlFaulting;
    entry.controlFaulting = true;
    try {
      this.#clearControl(entry.targetPresentation);
      this.#clearControl(entry.switchPresentation);
    } finally {
      entry.controlFaulting = faulting;
    }
    for (const slot of entry.battery ?? []) {
      this.#faultSurface(slot);
    }
    this.#clearOutage(entry); entry.confirmed = undefined; entry.session = undefined;
    entry.targetRecoveryPending = true;
    entry.switchRecoveryPending = true;
    try {
      entry.current?.updateValue(this.#unavailable());
      entry.target?.updateValue(this.#unavailable());
      entry.playbackSwitch?.updateValue(this.#unavailable());
    } catch { /* A broken host characteristic cannot regain read authority. */ }
  }
  #publish(device: string, uuid: string, role: Role | undefined, epoch: object): void {
    let entry = this.#entries.get(device);
    if (!role) {
      const settings = this.#settings(device);
      entry = { settings, reference: this.#entries.size + 1, events: new Map(),
        uuid: device, failed: false, controlGeneration: 0, switchPresentation: {}, targetPresentation: {} };
      this.#entries.set(device, entry);
      this.#event(entry, 'layout Playback ' + settings.playbackSwitch + ', Volume ' + settings.volumeSlider);
    }
    if (!entry || entry.failed || (role && !entry.published)) {
      return;
    }
    const owner = entry;
    this.#reserved.add(uuid); // Never retry a possibly dispatched publication.
    let recipient: Recipient | undefined;
    const fail = () => {
      if (recipient) {
        recipient.failed = true;
      }
      if (!role) {
        owner.failed = true;
        this.#fault(owner);
      } else if (recipient) {
        if (owner.volume?.brightness?.recipient === recipient) {
          owner.volume.brightness.writes?.abort();
        }
        this.#sync(owner);
      }
      this.#notice('publication');
    };
    try {
      recipient = this.#recipient(uuid, role);
      if (!role) {
        this.#build(entry, recipient);
      } else {
        this.#addBattery(entry, recipient);
        if (role === 'playback') {
          this.#addPlayback(entry, recipient);
        } else {
          this.#registerVolume(entry);
          if (!entry.volume) {
            fail(); return;
          }
          this.#addSlider(entry, recipient, entry.volume);
        }
      }
      const route = this.#route(entry);
      if (!route || (role === 'slider' && !this.#configured(route.routeId)) || this.#stopped || this.#epoch !== epoch) {
        fail(); return;
      }
      // Public API returns void. Dispatch is not proof of successful host publication.
      const returned: unknown = this.#api.publishExternalAccessories(PLUGIN_NAME, [recipient.accessory]);
      recipient.published = true;
      if (!role) {
        entry.published = true;
      }
      const dispatched = recipient;
      const ready = (): void => {
        const current = role === 'slider' ? owner.volume?.brightness?.recipient : role === 'playback' ? owner.playback : owner.primary;
        if (!this.#stopped && !owner.failed && !dispatched.failed && this.#entries.get(device) === owner && current === dispatched) {
          dispatched.commandsReady = true;
        }
      };
      if (returned === undefined) {
        ready();
      } else {
        void Promise.resolve(returned).then(ready, fail);
      }
    } catch {
      fail();
    }
  }

  refresh(): void {
    if (this.#stopped) {
      return;
    }
    this.#epoch = {};
    for (const entry of this.#entries.values()) {
      if (entry.pending || entry.pause) {
        try {
          if ([entry.pending, entry.pause].some(p => p && !p.settled && !this.#ownsWrite(entry, p))) {
            this.#cancelWrite(entry);
          }
        } catch {
          this.#cancelWrite(entry);
        }
      }
    }
    if (this.#queued) {
      return;
    }
    this.#queued = true;
    void Promise.resolve().then(() => {
      this.#queued = false;
      if (this.#stopped) {
        return;
      }
      const epoch = this.#epoch;
      try {
        const inventory = this.#inventory();
        if (inventory?.authority === 'current') {
          const desired: { device: string; uuid: string; role?: Role }[] = [];
          for (const d of inventory.devices) {
            const device = productionAccessoryUuid(this.#api, inventory.accountUuid, d.macAddress);
            const settings = this.#entries.get(device)?.settings ?? this.#settings(device);
            desired.push({ device, uuid: device });
            const roleUuid = (key: string) => this.#api.hap.uuid.generate(
              JSON.stringify([PLUGIN_NAME, key, 1, inventory.accountUuid, d.macAddress.toUpperCase()]));
            if (this.#commands && settings.playbackSwitch === 'separate') {
              desired.push({ device, uuid: roleUuid('external-playback-switch'), role: 'playback' });
            }
            if (settings.volumeSlider === 'separate' && this.#configured(d.routeId)) {
              desired.push({ device, uuid: roleUuid('external-volume-slider'), role: 'slider' });
            }
          }
          if (new Set(desired.map(d => d.uuid)).size !== desired.length) {
            throw new Error('Ambiguous presentation UUID');
          }
          if (this.#catalogue) {
            try {
              const devices = inventory.devices.map(d => ({
                accessoryId: productionAccessoryUuid(this.#api, inventory.accountUuid, d.macAddress), displayName: d.displayName ?? 'Toniebox',
              }));
              this.#catalogue(devices);
            } catch { /* Catalogue failure cannot affect publication. */ }
          }
          const missing = desired.filter(d => !this.#reserved.has(d.uuid));
          // Admit the entire missing set or none of it. Historical reservations count too.
          if (this.#reserved.size + missing.length > MAX_EXTERNAL_ACCESSORIES) {
            this.#notice('capacity');
          } else {
            for (const { device, uuid, role } of missing) {
              if (this.#stopped || this.#epoch !== epoch) {
                break;
              }
              this.#publish(device, uuid, role, epoch);
            }
          }
        } else {
          try {
            this.#catalogue?.([]);
          } catch { /* A degraded catalogue cannot affect presentation. */ }
        }
        for (const entry of this.#entries.values()) {
          if (this.#stopped || this.#epoch !== epoch) {
            break;
          }
          this.#sync(entry);
        }
      } catch {
        try {
          this.#catalogue?.([]);
        } catch { /* Keep the original fault isolated. */ }
        for (const entry of this.#entries.values()) {
          this.#fault(entry);
        }
        this.#notice('inventory');
      }
    }).catch(() => undefined);
  }
  stop(): void {
    if (this.#stopped) {
      return;
    }
    this.#stopped = true; this.#reader = undefined; this.#epoch = {};
    for (const entry of this.#entries.values()) {
      this.#fault(entry);
    }
    // Do not unregister bridged accessories or reach into Homebridge's private external servers.
  }
}
