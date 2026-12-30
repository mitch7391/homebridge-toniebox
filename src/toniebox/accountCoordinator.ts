import { CommissioningObserver } from './commissioning.js';
import { performance } from 'node:perf_hooks';
import { createAuthClient } from './authClient.js';
import { exactVolume, mapVolume, type VolumeTarget } from './volumeCommand.js';
import { capturePermissions, VolumeAuthority } from './volumeGrant.js';
import { createTokenManager } from './tokenManager.js';
import { createDiscoveryClient } from './discoveryClient.js';
import { createDiscoveryRunner } from './discoveryRunner.js';
import { createMqttLifecycle, playbackPublishResult } from './mqttLifecycle.js';
import { createBackendState } from './backendState.js';
import { approveRoutes, reconcileRoutes, volumeCapabilities } from './routingPolicy.js';
import type { PlaybackAction } from './mqttTransportTypes.js';
import type { AuthCredentials } from './authTypes.js';
import type { BackendState } from './backendState.js';
import type { DiscoveryResult, DiscoveryRequestOptions } from './discoveryTypes.js';
import type { DiscoveryRunner, DiscoveryRunResult } from './discoveryRunnerTypes.js';
import type { MqttLifecycle, MqttLifecycleStatus } from './mqttLifecycleTypes.js';
import type { ApprovedRoutePlan, CompatibilityPolicy, VolumeCapability, VolumeGrant } from './routingTypes.js';
import type { TokenClock, TokenManager } from './tokenManagerTypes.js';
import { MAX_EXPERIMENTAL_CONNECTIONS } from './accountCoordinatorTypes.js';
import type { AccountCoordinator, AccountCoordinatorOptions, CommandOptions, CoordinatorFailure, CoordinatorResult, CoordinatorStatus,
  DiscoveryRecovery, DiscoveryRecoveryReason, ProductionChangeReason, ProductionInventory,
  PlaybackTarget, PlaybackRequestResult, PlaybackRequestFailure, VolumeRequestResult } from './accountCoordinatorTypes.js';

const fail = (reason: CoordinatorFailure, retryAfterMs?: number): CoordinatorResult =>
  ({ ok: false, reason, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
const quiet = (fn: () => void): void => {
  try {
    fn();
  } catch { /* Revoked authority cannot be restored by cleanup failure. */ }
};
const number = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;
const kinds = ['invalid-input', 'closed', 'cancelled', 'timeout', 'transport', 'protocol', 'subscription-refused',
  'authentication-refused', 'resource-limit', 'unsafe-tracing', 'dependency', 'token', 'insufficient-lifetime',
  'clock-invalid', 'generation-exhausted', 'invalidated', 'stopped'] as const;
const tokenKinds = ['invalid-input', 'cancelled', 'invalidated', 'stopped', 'credentials-required', 'reauthorization-required',
  'backoff', 'authentication-failed', 'rate-limited', 'refresh-recovery-exhausted', 'insufficient-lifetime', 'clock-invalid'] as const;
const phases = ['idle', 'acquiring-token', 'connecting', 'ready', 'waiting-retry', 'attention-required', 'stopped'] as const;
function safeStatus(raw: MqttLifecycleStatus): MqttLifecycleStatus {
  const phase = phases.find(p => p === raw.phase);
  if (!phase || raw.connected !== (phase === 'ready') || (phase === 'ready'
    ? !Number.isSafeInteger(raw.session) || raw.session! <= 0 : raw.session !== undefined)) {
    throw new Error('Invalid lifecycle status');
  }
  const kind = kinds.find(k => k === raw.error?.kind);
  const tokenFailure = tokenKinds.find(k => k === raw.error?.tokenFailure);
  const origin = raw.error?.origin;
  const reasonCode = raw.error?.reasonCode;
  const replacement = raw.replacement;
  return { phase, connected: phase === 'ready', ...(phase === 'ready' ? { session: raw.session } : {}),
    ...(kind ? { error: { kind, ...(tokenFailure ? { tokenFailure } : {}),
      ...(kind === 'authentication-refused' && (origin === 'disconnect' || origin === 'error')
        ? { origin } : {}),
      ...(kind === 'authentication-refused' && (reasonCode === 134 || reasonCode === 135)
        ? { reasonCode } : {}) } } : {}),
    ...(replacement === 'proactive' || replacement === 'recovery' ? { replacement } : {}),
    ...(number(raw.retryAfterMs) ? { retryAfterMs: raw.retryAfterMs } : {}) };
}
function policyCopy(value?: CompatibilityPolicy): CompatibilityPolicy | undefined {
  try {
    return structuredClone(value);
  } catch {
    return { rules: null } as unknown as CompatibilityPolicy;
  }
}
const same = (a: ApprovedRoutePlan, b: ApprovedRoutePlan): boolean => a.accountUuid === b.accountUuid
  && a.routes.length === b.routes.length && a.routes.every(r => b.routes.some(t => r.routeId === t.routeId
    && r.macAddress === t.macAddress && r.householdId === t.householdId
    // Missing optional evidence is not a model change; 6A retains trusted authority in that case.
    && (t.identity.product === undefined || r.identity.product === t.identity.product)
    && (t.identity.generation === undefined || r.identity.generation === t.identity.generation)));
interface Slot {
  active: boolean;
  plan: ApprovedRoutePlan;
  state: BackendState;
  lifecycle?: MqttLifecycle;
  volume?: VolumeAuthority;
  // Only the identities of eligible pre-cutover readings. The presentation owns the displayed value.
  volumeHold?: { until: number; readings: Map<string, { order: number; session: number }> };
  status: MqttLifecycleStatus;
}
const validTargetText = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/\s/u.test(v);
const commandFailure = (reason: PlaybackRequestFailure, invoked = false): PlaybackRequestResult =>
  Object.freeze({ ok: false, reason, delivery: invoked ? 'uncertain' : 'not-dispatched' });
const playbackEligible = (route: ApprovedRoutePlan['routes'][number]): boolean => route.identity.product === 'tb2'
  && route.identity.generation === 'tng' && route.identity.features?.includes('playbackControls') === true;
interface Turn {
  readonly owner?: CommandOptions['volumeOwner'];
  // A collection lasts one microtask. Only a standalone collection can displace next.
  collecting?: Turn;
  next?: Turn;
  displacing?: boolean;
  detach?: () => void;
  promoted?: boolean;
  readonly target: PlaybackTarget;
  readonly slot: Slot;
  readonly session?: number;
  readonly deadline: number;
  readonly grant?: VolumeGrant;
  accessory?: object;
  connection?: object;
  play?: { signal?: AbortSignal; resolve(result: PlaybackRequestResult): void };
  volume?: { signal?: AbortSignal; percentage: number; resolve(result: VolumeRequestResult): void };
  ambiguous?: boolean;
  paused?: boolean;
  cancelPlay?: () => void;
  invalid?: boolean;
  established?: VolumeTarget;
}
function volumeFailure(reason: PlaybackRequestFailure): VolumeRequestResult {
  return { ok: false, reason, delivery: 'not-dispatched', acknowledged: false };
}
interface OwnedCommand {
  readonly context: Context;
  readonly slot: Slot;
  readonly target: PlaybackTarget;
  readonly session: number;
  readonly controller: AbortController;
  readonly resolve: (result: PlaybackRequestResult) => void;
  readonly deadline: number;
  acknowledged: boolean;
  timerEpoch?: object;
  cancelTimer?: () => void;
  removeAbort?: () => void;
}
interface Command extends OwnedCommand {
  readonly action: PlaybackAction;
  invoked: boolean;
  /** Undefined until synchronous dispatch admission has returned; reentrant preparation messages cannot confirm. */
  evidence?: boolean;
}
interface SpeakerCommand extends OwnedCommand {
  readonly action: 'volume';
  readonly grant: VolumeGrant;
  readonly mapped: VolumeTarget;
  readonly revoked: AbortSignal;
  readonly invoked: boolean;
  readonly admittedOrder: number;
  evidence?: number;
}
type Pending = Command | SpeakerCommand;
interface Operation { promise: Promise<CoordinatorResult>; resolve(value: CoordinatorResult): void }
// The account context owns only negative evidence. Sessions, output and Volume stay in BackendState.
function speakerOwner(account: string, household: string, mac: string): string {
  return JSON.stringify([account, household, mac.toUpperCase(), 'tb2', 'tng', 'normal-speaker']);
}

interface Context {
  readonly unsettled: Map<string, string>;
  readonly shutdown: Map<string, string>;
  key: symbol;
  controller: AbortController;
  runner?: DiscoveryRunner;
  operation?: Operation;
  production?: Slot;
  experiments: Map<string, Slot>;
  uuid?: string;
  started: boolean;
}
const emptyDiagnostics = { requests: 0, retries: 0, rejectedEntries: 0, degradedEntries: 0, duplicateEntries: 0,
  continuationDetected: false, failedHouseholds: 0, unattemptedHouseholds: 0, interruptedHouseholds: 0,
  identityConflictEntries: 0, ambiguousRoutingEntries: 0, missingMacEntries: 0 };
const unavailable: DiscoveryRunResult = { ok: false, error: { kind: 'request' }, diagnostics: emptyDiagnostics };

class Coordinator implements AccountCoordinator {
  readonly #options: AccountCoordinatorOptions;
  readonly #commissioning?: CommissioningObserver;
  readonly #clock: TokenClock;
  readonly #tokens: TokenManager;
  #context?: Context;
  #bindingSequence = 0;
  readonly #commands = new Map<string, Command>();
  readonly #speakers = new Map<string, SpeakerCommand>();
  readonly #turns = new Map<string, Turn>();
  #publisher?: Pending;
  #priority?: Command;
  // One fence per immutable session grant. A replacement has no inherited positive evidence.
  readonly #uncertain = new WeakMap<VolumeGrant, number>();
  declare readonly requestSpeakerVolume?: AccountCoordinator['requestSpeakerVolume'];
  #commandAdmission = false;
  #commandCleanup = false;
  #productionEpoch: object = {};
  #productionPending = new Map<ProductionChangeReason, () => boolean>();
  #productionQueued = false;
  #credentials?: AuthCredentials;
  #policy?: CompatibilityPolicy;
  #stopped = false;
  #changing = false;
  #attention = false;
  #lastTime = -Infinity;
  #cooldown?: { start: number; duration: number };
  #status: CoordinatorStatus = { phase: 'not-configured', discovery: 'never', authority: 'none', devices: 0, connections: [] };

  constructor(options: AccountCoordinatorOptions) {
    const { volumePermissions, ...rest } = options;
    this.#options = { ...rest, volumePermissions: capturePermissions(volumePermissions) };
    if (this.#options.volumePermissions?.length) {
      this.requestSpeakerVolume = this.#submitVolume.bind(this);
    }
    if (typeof options.onCommissioning === 'function') {
      this.#commissioning = new CommissioningObserver(options.onCommissioning);
    }
    this.#clock = options.clock ?? { now: () => ({ monotonicMs: performance.now(), wallMs: Date.now() }) };
    this.#tokens = createTokenManager({ authClient: options.authClient ?? createAuthClient(), clock: this.#clock, scheduler: options.scheduler });
    this.#policy = policyCopy(options.policy);
  }
  #current(c: Context): boolean {
    return !this.#stopped && this.#context === c && !c.controller.signal.aborted;
  }
  #slots(c: Context): Slot[] {
    return [...(c.production ? [c.production] : []), ...c.experiments.values()];
  }
  #now(): number {
    const n = this.#clock.now().monotonicMs;
    if (!number(n) || n < this.#lastTime) {
      throw new Error('Invalid clock');
    }
    this.#lastTime = n;
    return n;
  }
  #ownsPending(p: Pending): boolean {
    return (p.action === 'volume' ? this.#speakers : this.#commands).get(p.target.routeId) === p;
  }
  #settleCommand(p: Pending, result: PlaybackRequestResult): void {
    if (!this.#ownsPending(p)) {
      return;
    }
    if (p.action === 'volume') {
      if (result.ok) {
        this.#uncertain.delete(p.grant);
        const turn = this.#turns.get(p.target.routeId);
        if (turn?.volume && turn.grant === p.grant) {
          turn.established = p.mapped;
        }
      } else if (result.delivery === 'uncertain') {
        // Do not reuse even provisional feedback from this failed attempt for suppression.
        const last = p.slot.state.getDevice(p.target.routeId)?.state.volume.order;
        this.#uncertain.set(p.grant, last ?? Number.MAX_SAFE_INTEGER);
      }
      // Definitive non-dispatch leaves any earlier unresolved fence intact.
      this.#speakers.delete(p.target.routeId);
    } else {
      if (result.ok) {
        p.context.unsettled.delete(p.target.routeId);
      }
      this.#commands.delete(p.target.routeId);
      if (this.#priority === p) {
        this.#priority = undefined;
      }
    }
    this.#releasePublisher(p);
    p.timerEpoch = undefined;
    const cleaning = this.#commandCleanup;
    this.#commandCleanup = true;
    try {
      quiet(() => p.cancelTimer?.()); quiet(() => p.removeAbort?.());
      p.resolve(result);
      p.controller.abort();
    } finally {
      this.#commandCleanup = cleaning;
    }
  }
  #cancelCommands(reason: PlaybackRequestFailure, slot?: Slot): void {
    for (const turn of this.#turns.values()) {
      if (!slot || turn.slot === slot) {
        turn.invalid = true;
      }
    }
    for (const p of [...this.#commands.values(), ...this.#speakers.values()]) {
      if (!slot || p.slot === slot) {
        this.#settleCommand(p, commandFailure(reason, p.invoked));
      }
    }
  }
  #commandState(c: Context, slot: Slot, target: PlaybackTarget, session?: number) {
    const authorised = (): boolean => this.#options.enablePlaybackCommands === true && this.#current(c) && c.started
      && !this.#changing && c.production === slot && slot.active && slot.plan.context === c.key
      && slot.plan.lane === 'production' && this.#status.authority === 'current'
      && c.uuid === target.accountUuid && slot.plan.accountUuid === target.accountUuid;
    if (!authorised()) {
      return { reason: 'not-authorised' as const };
    }
    const route = slot.plan.routes.find(r => r.routeId === target.routeId);
    if (!route || route.macAddress !== target.macAddress || route.identity.id !== target.routeId
      || route.identity.macAddress !== target.macAddress || !playbackEligible(route)) {
      return { reason: 'not-authorised' as const };
    }
    const renewal = this.#tokens.getStatus().renewal;
    if (renewal === 'attention-required' || renewal === 'stopped') {
      return { reason: 'not-ready' as const };
    }
    const status = safeStatus(slot.lifecycle!.getStatus());
    if (!authorised()) {
      return { reason: 'invalidated' as const };
    }
    if (status.phase !== 'ready' || !status.connected || status.session !== slot.status.session
      || slot.status.phase !== 'ready' || (session !== undefined && status.session !== session)) {
      return { reason: 'not-ready' as const };
    }
    return { ...this.#commandObservation(slot, target), session: status.session! };
  }
  #commandObservation(slot: Slot, target: PlaybackTarget) {
    const observation = slot.state.getDevice(target.routeId);
    if (!observation || observation.state.identity.id !== target.routeId || observation.state.identity.macAddress !== target.macAddress) {
      return { reason: 'not-authorised' as const };
    }
    const online = observation.state.topics['online-state'];
    if (observation.transport.status !== 'connected' || online?.session !== observation.transport.session
      || online.value.onlineState !== 'connected') {
      return { reason: 'not-ready' as const };
    }
    if (!['playing', 'paused'].includes(observation.playback)) {
      return { reason: 'insufficient-state' as const };
    }
    return { observation };
  }
  #ownsCommand(c: Context, slot: Slot, target: PlaybackTarget, session: number): boolean {
    return this.#current(c) && c.started && !this.#changing && c.production === slot && slot.active
      && this.#status.authority === 'current' && c.uuid === target.accountUuid && slot.plan.accountUuid === target.accountUuid
      && slot.status.phase === 'ready' && slot.status.connected && slot.status.session === session
      && slot.plan.routes.some(r => r.routeId === target.routeId && r.macAddress === target.macAddress && playbackEligible(r));
  }
  #checkCommand(p: Command): boolean {
    if (!this.#ownsPending(p)) {
      return false;
    }
    try {
      const now = this.#now();
      if (!this.#ownsPending(p)) {
        return false;
      }
      if (now >= p.deadline) {
        this.#settleCommand(p, commandFailure('timeout', p.invoked)); return false;
      }
      const state = this.#commandState(p.context, p.slot, p.target, p.session);
      const after = this.#now();
      if (!this.#ownsPending(p)) {
        return false;
      }
      if (after >= p.deadline) {
        this.#settleCommand(p, commandFailure('timeout', p.invoked)); return false;
      }
      const current = this.#commandObservation(p.slot, p.target);
      const expired = this.requestSpeakerVolume && !p.slot.lifecycle!.volumeSessionCurrent(p.session);
      if (expired || state.reason || current.reason || !this.#ownsCommand(p.context, p.slot, p.target, p.session)) {
        this.#settleCommand(p, commandFailure(state.reason === 'not-ready' ? 'interrupted' : 'invalidated', p.invoked));
        return false;
      }
      return this.#ownsPending(p);
    } catch {
      this.#settleCommand(p, commandFailure('dependency', p.invoked)); return false;
    }
  }
  #completeCommand(p: Command): void {
    if (!this.#checkCommand(p) || !p.acknowledged || !p.evidence) {
      return;
    }
    const state = p.slot.state.getDevice(p.target.routeId);
    if (state?.playback === (p.action === 'play' ? 'playing' : 'paused') && state.freshness['playback/state'] === 'observed') {
      this.#settleCommand(p, Object.freeze({ ok: true, outcome: 'confirmed' }));
    }
  }
  #armCommand(p: Pending): void {
    if (p.action === 'volume' ? !this.#checkVolume(p) : !this.#checkCommand(p)) {
      return;
    }
    const epoch = p.timerEpoch = {};
    let installing = true;
    const schedule = this.#options.scheduler?.schedule.bind(this.#options.scheduler) ?? ((callback: () => void, ms: number) => {
      const timer = setTimeout(callback, ms); timer.unref(); return () => clearTimeout(timer);
    });
    const cleanup = schedule(() => {
      if (!this.#ownsPending(p) || p.timerEpoch !== epoch) {
        return;
      }
      p.timerEpoch = undefined;
      if (installing) {
        this.#settleCommand(p, commandFailure('dependency', p.invoked)); return;
      }
      try {
        this.#armCommand(p);
      } catch {
        this.#settleCommand(p, commandFailure('dependency', p.invoked));
      }
    }, Math.max(1, Math.ceil(p.deadline - this.#now())));
    installing = false;
    if (typeof cleanup !== 'function') {
      throw new Error('Invalid command scheduler');
    }
    if (this.#ownsPending(p)) {
      p.cancelTimer = cleanup;
    } else {
      quiet(cleanup);
    }
  }
  #checkVolume(p: SpeakerCommand) {
    const id = p.target.routeId;
    if (this.#speakers.get(id) !== p) {
      return;
    }
    try {
      const { slot, grant, session } = p;
      const current = slot.lifecycle!.volumeSessionCurrent(session);
      const now = this.#now();
      if (this.#speakers.get(id) !== p) {
        return;
      }
      const observation = slot.state.getDevice(id);
      if (now >= p.deadline) {
        this.#settleCommand(p, commandFailure('timeout', p.invoked));
      } else if (!current || p.revoked.aborted || slot.volume?.get(id) !== grant || slot.status.session !== session
        || observation?.volume.ownerGeneration !== grant.ownerGeneration
        || (observation.state.volume.invalidatedAt ?? 0) > p.admittedOrder) {
        this.#settleCommand(p, commandFailure('invalidated', p.invoked));
      } else if (!observation.volume.speaker) {
        this.#settleCommand(p, commandFailure('insufficient-state', p.invoked));
      } else {
        return observation;
      }
    } catch {
      this.#settleCommand(p, commandFailure('dependency', p.invoked));
    }
  }

  #volumeSuccess(p: SpeakerCommand, outcome: 'already-satisfied' | 'confirmed'): void {
    // The detached snapshot and target comparison can straddle a deadline or credential expiry.
    if (this.#now() >= p.deadline) {
      this.#settleCommand(p, commandFailure('timeout', p.invoked));
    } else if (!p.slot.lifecycle!.volumeSessionCurrent(p.session)) {
      this.#settleCommand(p, commandFailure('invalidated', p.invoked));
    } else {
      this.#settleCommand(p, Object.freeze({ ok: true, outcome }));
    }
  }

  #completeVolume(p: SpeakerCommand): void {
    const observation = this.#checkVolume(p);
    if (observation && p.acknowledged && p.evidence !== undefined && exactVolume(observation, p.mapped) === p.evidence) {
      this.#volumeSuccess(p, 'confirmed');
    }
  }

  // Only trusted dual-command construction collects HAP writes. Direct D.1 calls stay synchronous.
  #collect(raw: PlaybackTarget, options: CommandOptions, action: 'volume' | 'play'): Turn | undefined {
    if (!this.requestSpeakerVolume || !options || typeof options.connection !== 'object' || !options.connection
      || typeof options.accessory !== 'object' || !options.accessory || !raw || !validTargetText(raw.routeId)) {
      return;
    }
    const deadline = this.#now() + 5000;
    const slot = this.#context?.production;
    const { accountUuid, routeId, macAddress } = raw;
    if (!slot || slot.plan.accountUuid !== accountUuid || !slot.plan.routes.some(r => r.routeId === routeId && r.macAddress === macAddress)) {
      return;
    }
    if (this.#commands.has(routeId) || this.#commandCleanup || this.#commandAdmission) {
      return;
    }
    const active = this.#turns.get(routeId);
    const owner = options.volumeOwner;
    const overlap = active && !active.connection ? active : undefined;
    if (overlap) {
      if (!overlap.volume || overlap.play || overlap.paused || !owner || overlap.owner !== owner
        || !owner(options.accessory, action) || !this.#currentTurn(overlap)) {
        return;
      }
    } else if (this.#speakers.has(routeId)) {
      return;
    }
    const existing = overlap ? overlap.collecting : active;
    if (existing) {
      return existing.connection === options.connection && existing.accessory === options.accessory && existing.slot === slot
        && existing.owner === owner && existing.target.accountUuid === accountUuid && existing.target.macAddress === macAddress
        ? existing : undefined;
    }
    const turn: Turn = {
      owner, target: { accountUuid, routeId, macAddress }, slot, session: slot.status.session, deadline,
      grant: slot.volume?.get(routeId), accessory: options.accessory, connection: options.connection,
    };
    if (overlap) {
      overlap.collecting = turn;
    } else {
      this.#turns.set(routeId, turn);
    }
    queueMicrotask(() => {
      turn.connection = turn.accessory = undefined;
      if (overlap) {
        overlap.collecting = undefined;
        this.#retain(overlap, turn);
      } else {
        void this.#runTurn(turn);
      }
    });
    return turn;
  }

  #discard(active: Turn, reason: PlaybackRequestFailure): void {
    const next = active.next;
    active.next = undefined;
    if (next) {
      next.detach?.();
      active.displacing = true;
      next.volume?.resolve(volumeFailure(reason));
      // A displaced HAP callback may synchronously submit a newer write.
      queueMicrotask(() => {
        active.displacing = false;
      });
    }
  }

  #retain(active: Turn, turn: Turn): void {
    const { volume, play, grant, session, slot, target } = turn;
    if (play || !volume || turn.ambiguous || turn.invalid) {
      play?.resolve(commandFailure('busy'));
      volume?.resolve(volumeFailure('busy'));
      return;
    }
    const reject = (reason: PlaybackRequestFailure): void => volume.resolve(volumeFailure(reason));
    try {
      const signal = volume.signal;
      if (!(signal instanceof AbortSignal) || signal.aborted || active.paused || !this.#currentTurn(active)
        || slot !== active.slot || grant !== active.grant || session !== active.session || !grant || session === undefined) {
        return reject('invalidated');
      }
      // A genuine later intent withdraws the older one even if its requested level is prohibited.
      this.#discard(active, 'busy');
      const mapped = mapVolume(volume.percentage);
      if (!mapped) {
        return reject('invalid-input');
      }
      if (!VolumeAuthority.signal(slot.volume, grant, mapped.level, session)) {
        return reject('not-authorised');
      }
      if (this.#now() >= turn.deadline) {
        return reject('timeout');
      }
      const state = slot.state.getDevice(target.routeId);
      if (!state?.volume.speaker || state.volume.ownerGeneration !== grant.ownerGeneration
        || !slot.lifecycle?.volumeSessionCurrent(session) || active.paused || !this.#currentTurn(active)) {
        return reject('invalidated');
      }
      const cancel = (): void => {
        if (active.next === turn) {
          this.#discard(active, 'cancelled');
        }
      };
      // The active deadline is no later than this request's. No second timer is necessary.
      turn.detach = () => signal.removeEventListener('abort', cancel);
      signal.addEventListener('abort', cancel, { once: true });
      active.next = turn;
      if (signal.aborted) {
        cancel();
      }
    } catch {
      reject('dependency');
    }
  }

  #submitVolume(target: PlaybackTarget, percentage: number, options: CommandOptions = {}): Promise<VolumeRequestResult> {
    let turn: Turn | undefined;
    try {
      turn = this.#collect(target, options, 'volume');
      if (!turn) {
        return this.#requestSpeakerVolume(target, percentage, options);
      }
      // Collect even invalid percentages. Rejecting before registration could strand a standalone Play.
      if (turn.volume) {
        turn.ambiguous = true;
        return Promise.resolve(volumeFailure('busy'));
      }
      const signal = options.signal;
      return new Promise(resolve => {
        turn!.volume = { percentage, signal, resolve };
      });
    } catch {
      if (turn) {
        turn.invalid = true;
      }
      return Promise.resolve(volumeFailure('dependency'));
    }
  }

  requestPlayback(target: PlaybackTarget, action: PlaybackAction, options: CommandOptions = {}): Promise<PlaybackRequestResult> {
    try {
      const turn = action === 'play' && this.#collect(target, options, 'play');
      if (!turn) {
        return this.#playback(target, action, options);
      }
      if (turn.play) {
        turn.ambiguous = true;
        return Promise.resolve(commandFailure('busy'));
      }
      const signal = options.signal;
      return new Promise(resolve => {
        turn.play = { signal, resolve };
      });
    } catch {
      return Promise.resolve(commandFailure('dependency'));
    }
  }

  #currentTurn(t: Turn): boolean {
    return !t.invalid && this.#turns.get(t.target.routeId) === t && this.#context?.production === t.slot && t.slot.active
      && t.session !== undefined && t.slot.status.session === t.session && (!t.volume || t.slot.volume?.get(t.target.routeId) === t.grant);
  }

  #dependentReady(t: Turn): boolean {
    const observation = t.slot.state.getDevice(t.target.routeId);
    return !!t.established && !!t.grant && !t.paused && !t.play?.signal?.aborted && this.#currentTurn(t)
      && !!observation?.volume.speaker && observation.volume.ownerGeneration === t.grant.ownerGeneration
      && exactVolume(observation, t.established) !== undefined && !!t.slot.lifecycle?.volumeSessionCurrent(t.session!);
  }

  async #runTurn(t: Turn): Promise<void> {
    const { volume, target } = t;
    let play = t.play;
    const signal = play?.signal;
    let completed = false;
    let success = false;
    const cancel = (): void => {
      play?.resolve(commandFailure('cancelled'));
      play = undefined;
    };
    try {
      if (t.ambiguous || !this.#currentTurn(t)) {
        const reason = t.ambiguous ? 'busy' : 'invalidated';
        volume?.resolve(volumeFailure(reason));
        play?.resolve(commandFailure(reason));
        return;
      }
      if (volume) {
        // Cancellation of one HAP write must not take the other callback with it.
        if (play && (t.paused || signal?.aborted)) {
          cancel();
        } else if (play && (!signal || signal instanceof AbortSignal)) {
          t.cancelPlay = cancel;
          signal?.addEventListener('abort', cancel, { once: true });
        }
        const result = await this.#requestSpeakerVolume(target, volume.percentage, { signal: volume.signal }, t);
        completed = true;
        success = result.ok;
        volume.resolve(result);
        if (!result.ok) {
          play?.resolve(commandFailure('invalidated'));
          return;
        }
        // Let the Volume callback run while the device remains reserved. Revalidate after reentrancy.
        await Promise.resolve();
        t.cancelPlay = undefined;
        if (signal instanceof AbortSignal) {
          signal.removeEventListener('abort', cancel);
        }
      }
      if (play) {
        if (t.paused || play.signal?.aborted) {
          play.resolve(commandFailure('cancelled'));
        } else if (!this.#currentTurn(t) || (volume && !this.#dependentReady(t))) {
          play.resolve(commandFailure('invalidated'));
        } else {
          // Admission is synchronous. The Playback operation now owns cancellation and completion.
          void this.#playback(target, 'play', { signal: play.signal }, t).then(play.resolve);
        }
      }
    } catch {
      if (!completed) {
        volume?.resolve(volumeFailure('dependency'));
      }
      play?.resolve(commandFailure('dependency'));
    } finally {
      t.cancelPlay = undefined;
      if (signal instanceof AbortSignal) {
        signal.removeEventListener('abort', cancel);
      }
      // Keep the route reserved through callback reconciliation and any supersession callbacks.
      // A reentrant PUT must finish classification before we transfer ownership.
      while (t.collecting || t.displacing) {
        await Promise.resolve();
      }
      const next = t.next;
      if (next && success && !t.paused && !volume?.signal?.aborted && this.#currentTurn(t)) {
        t.next = undefined;
        next.detach?.();
        next.promoted = true;
        this.#turns.set(target.routeId, next);
        void this.#runTurn(next);
      } else {
        this.#discard(t, 'invalidated');
        if (this.#turns.get(target.routeId) === t) {
          this.#turns.delete(target.routeId);
        }
      }
    }
  }

  #requestSpeakerVolume(raw: PlaybackTarget, percentage: number, options: CommandOptions, turn?: Turn): Promise<VolumeRequestResult> {
    const reject = (reason: PlaybackRequestFailure): Promise<VolumeRequestResult> =>
      Promise.resolve({ ok: false, reason, delivery: 'not-dispatched', acknowledged: false });
    if (this.#commandAdmission || this.#commandCleanup) {
      return reject('busy');
    }
    this.#commandAdmission = true;
    try {
      const deadline = turn?.deadline ?? this.#now() + 5000;
      if (!number(deadline)) {
        return reject('dependency');
      }
      const mapped = mapVolume(percentage);
      const target = raw && { accountUuid: raw.accountUuid, routeId: raw.routeId, macAddress: raw.macAddress };
      if (!mapped || !target || ![target.accountUuid, target.routeId, target.macAddress].every(validTargetText)
        || !options || typeof options !== 'object' || Array.isArray(options)) {
        return reject('invalid-input');
      }
      const signal = options.signal;
      if (signal !== undefined && !(signal instanceof AbortSignal)) {
        return reject('invalid-input');
      }
      if (signal?.aborted) {
        return reject('cancelled');
      }
      if (this.#stopped) {
        return reject('stopped');
      }
      const context = this.#context, slot = context?.production, lifecycle = slot?.lifecycle;
      const id = target.routeId, grant = slot?.volume?.get(id), session = slot?.status.session;
      if (!context?.started || !slot || !grant || grant.context !== context.key || grant.accountUuid !== target.accountUuid
        || grant.macAddress !== target.macAddress || !lifecycle || session === undefined) {
        return reject('not-authorised');
      }
      const revoked = VolumeAuthority.signal(slot.volume, grant, mapped.level, session);
      if (!revoked) {
        return reject('not-authorised');
      }
      if (this.#speakers.has(id) || this.#commands.has(id) || this.#turns.get(id) !== turn) {
        return reject('busy');
      }
      const observation = slot.state.getDevice(id);
      if (!observation?.volume.speaker) {
        return reject('insufficient-state');
      }
      return new Promise<VolumeRequestResult>(resolve => {
        const controller = new AbortController();
        const p: SpeakerCommand = {
          action: 'volume', context, slot, grant, target, session, mapped, deadline, revoked, controller,
          admittedOrder: observation.state.volume.order, acknowledged: false,
          get invoked() {
            return lifecycle.volumeInvoked(controller.signal);
          },
          resolve: result => resolve(result.ok ? result : Object.freeze({ ...result, acknowledged: p.acknowledged })),
        };
        this.#speakers.set(id, p);
        try {
          const abort = (): void => this.#settleCommand(p, commandFailure('cancelled', p.invoked));
          const revoke = (): void => this.#settleCommand(p, commandFailure('invalidated', p.invoked));
          p.removeAbort = () => {
            revoked.removeEventListener('abort', revoke);
            signal?.removeEventListener('abort', abort);
          };
          revoked.addEventListener('abort', revoke, { once: true });
          signal?.addEventListener('abort', abort, { once: true });
          if (this.#speakers.get(id) !== p) {
            quiet(p.removeAbort); return;
          }
          if (signal?.aborted) {
            abort(); return;
          }
          const current = this.#checkVolume(p);
          if (!current) {
            return;
          }
          const order = exactVolume(current, mapped);
          if (order !== undefined && order > (this.#uncertain.get(grant) ?? 0)) {
            this.#volumeSuccess(p, 'already-satisfied');
            return;
          }
          this.#armCommand(p);
          if (!this.#checkVolume(p)) {
            return;
          }
          if (this.#publisher || this.#priority) {
            this.#settleCommand(p, commandFailure('busy'));
            return;
          }
          if (turn?.promoted) {
            // Only physical follow-ups require a full ACK window within the original SET budget.
            const remaining = deadline - this.#now();
            if (remaining < 3000 || turn.paused || !this.#currentTurn(turn) || !this.#ownsPending(p)) {
              this.#settleCommand(p, commandFailure(remaining < 3000 ? 'timeout' : 'invalidated'));
              return;
            }
          }
          this.#publisher = p;
          const pending = lifecycle.publishVolume(grant, mapped.level, { session, deadline, signal: controller.signal });
          void pending.then(rawResult => {
            this.#releasePublisher(p);
            if (this.#speakers.get(id) !== p) {
              return;
            }
            const result = playbackPublishResult(rawResult);
            if (!result || (result.ok && !p.invoked)) {
              this.#settleCommand(p, commandFailure('dependency', true));
            } else if (!result.ok) {
              const reason = result.reason === 'capacity' ? 'busy' : result.reason;
              this.#settleCommand(p, commandFailure(reason, p.invoked || result.delivery === 'uncertain'));
            } else {
              p.acknowledged = true;
              this.#completeVolume(p);
            }
          }).catch(() => this.#settleCommand(p, commandFailure('dependency', p.invoked)));
        } catch {
          this.#settleCommand(p, commandFailure('dependency', p.invoked));
        }
      });
    } catch {
      return reject('dependency');
    } finally {
      this.#commandAdmission = false;
    }
  }

  #playbackOwner(slot: Slot, target: PlaybackTarget): string {
    const route = slot.plan.routes.find(r => r.routeId === target.routeId)!;
    return speakerOwner(target.accountUuid, route.householdId, target.macAddress);
  }

  #releasePublisher(p: Pending): void {
    if (this.#publisher !== p) {
      return;
    }
    this.#publisher = undefined;
    const next = this.#priority;
    if (next) {
      // Never dispatch inside transport/abort cleanup. Ordinary publications cannot take the reservation.
      queueMicrotask(() => {
        if (this.#priority === next && !this.#publisher) {
          this.#publishPlayback(next);
        }
      });
    }
  }

  #publishPlayback(p: Command, turn?: Turn): void {
    const { slot, action, target } = p;
    const guarded = !!this.requestSpeakerVolume;
    try {
      const lifecycle = slot.lifecycle, publish = lifecycle?.publishPlayback;
      if (typeof publish !== 'function') {
        throw new Error('Missing publisher');
      }
      if (!this.#checkCommand(p)) {
        return;
      }
      if (guarded) {
        if (this.#publisher || (this.#priority && this.#priority !== p)) {
          this.#settleCommand(p, commandFailure('busy'));
          return;
        }
        this.#publisher = p;
        if (this.#priority === p) {
          this.#priority = undefined;
        }
      }
      const boundary = guarded ? {
        deadline: p.deadline,
        invoking: () => {
          if (this.#publisher !== p || p.invoked || !this.#checkCommand(p)) {
            return false;
          }
          if (turn?.volume && !this.#dependentReady(turn)) {
            this.#settleCommand(p, commandFailure('invalidated'));
            return false;
          }
          const remaining = p.deadline - this.#now();
          if (remaining <= 0 || (turn?.volume && remaining < 1000)) {
            this.#settleCommand(p, commandFailure('timeout'));
            return false;
          }
          if (this.#publisher !== p || !lifecycle!.volumeSessionCurrent(p.session)) {
            return false;
          }
          // No earlier observation may suppress an opposing request from this point.
          // A definitive refusal before this point cannot retire a previous operation's fence.
          p.context.unsettled.set(target.routeId, this.#playbackOwner(slot, target));
          p.invoked = true;
          return true;
        },
      } : undefined;
      p.invoked = !guarded;
      const pending = publish.call(lifecycle, target.routeId, action, { session: p.session, signal: p.controller.signal, boundary });
      p.evidence = false;
      void Promise.resolve(pending).then(rawResult => {
        this.#releasePublisher(p);
        if (!this.#checkCommand(p)) {
          return;
        }
        const result = playbackPublishResult(rawResult);
        if (!result || (guarded && result.ok && !p.invoked)) {
          this.#settleCommand(p, commandFailure('dependency', true));
        } else if (!result.ok) {
          this.#settleCommand(p, commandFailure(result.reason === 'capacity' ? 'busy' : result.reason,
            (guarded && p.invoked) || result.delivery === 'uncertain'));
        } else {
          p.acknowledged = true; this.#completeCommand(p);
        }
      }).catch(() => this.#settleCommand(p, commandFailure('dependency', p.invoked)));
    } catch {
      this.#settleCommand(p, commandFailure('dependency', p.invoked));
    }
  }

  #playback(raw: PlaybackTarget, action: PlaybackAction, options: CommandOptions, turn?: Turn): Promise<PlaybackRequestResult> {
    const priority = !!this.requestSpeakerVolume && action === 'pause';
    const admitting = this.#commandAdmission;
    if ((admitting && !priority) || this.#commandCleanup) {
      return Promise.resolve(commandFailure('busy'));
    }
    this.#commandAdmission = true;
    try {
      if (this.#stopped) {
        return Promise.resolve(commandFailure('stopped'));
      }
      if (this.#options.enablePlaybackCommands !== true) {
        return Promise.resolve(commandFailure('not-authorised'));
      }
      const deadline = turn?.deadline ?? this.#now() + 5000;
      if (deadline > Number.MAX_SAFE_INTEGER) {
        return Promise.resolve(commandFailure('dependency'));
      }
      const target = raw && { accountUuid: raw.accountUuid, routeId: raw.routeId, macAddress: raw.macAddress };
      if (!target || !validTargetText(target.accountUuid) || !validTargetText(target.routeId) || !validTargetText(target.macAddress)
        || (action !== 'play' && action !== 'pause') || !options || typeof options !== 'object' || Array.isArray(options)) {
        return Promise.resolve(commandFailure('invalid-input'));
      }
      const signal = options.signal;
      if (signal !== undefined && !(signal instanceof AbortSignal)) {
        return Promise.resolve(commandFailure('invalid-input'));
      }
      if (signal?.aborted) {
        return Promise.resolve(commandFailure('cancelled'));
      }
      const c = this.#context, slot = c?.production;
      if (!c || !slot) {
        return Promise.resolve(commandFailure('not-authorised'));
      }
      const id = target.routeId, active = this.#commands.get(id), collecting = this.#turns.get(id);
      if (priority ? (this.#priority || active?.action === 'pause') : (active || this.#speakers.has(id) || collecting !== turn)) {
        return Promise.resolve(commandFailure('busy'));
      }
      const state = this.#commandState(c, slot, target);
      if (state.reason) {
        return Promise.resolve(commandFailure(state.reason));
      }
      const remaining = deadline - this.#now();
      if (remaining <= 0 || (turn?.volume && remaining < 1000)) {
        return Promise.resolve(commandFailure('timeout'));
      }
      if (!this.#ownsCommand(c, slot, target, state.session!)) {
        return Promise.resolve(commandFailure('invalidated'));
      }
      if (signal?.aborted) {
        return Promise.resolve(commandFailure('cancelled'));
      }
      const current = this.#commandObservation(slot, target);
      if (current.reason) {
        return Promise.resolve(commandFailure(current.reason));
      }
      if (turn?.volume && !this.#dependentReady(turn)) {
        return Promise.resolve(commandFailure('invalidated'));
      }
      if (this.requestSpeakerVolume && !slot.lifecycle!.volumeSessionCurrent(state.session!)) {
        return Promise.resolve(commandFailure('invalidated'));
      }
      if (priority && collecting) {
        if (collecting.owner && !collecting.play && (options.volumeOwner !== collecting.owner
          || !options.accessory || !collecting.owner(options.accessory, action) || !options.connection || typeof options.connection !== 'object')) {
          return Promise.resolve(commandFailure('not-authorised'));
        }
        collecting.paused = true;
        this.#discard(collecting, 'cancelled');
        collecting.cancelPlay?.();
      }
      if (current.observation!.playback === (action === 'play' ? 'playing' : 'paused')
        && current.observation!.freshness['playback/state'] === 'observed' && !active
        && c.unsettled.get(id) !== this.#playbackOwner(slot, target)) {
        return Promise.resolve(Object.freeze({ ok: true, outcome: 'already-satisfied' }));
      }
      return new Promise<PlaybackRequestResult>(resolve => {
        const p: Command = { context: c, slot, target, action, session: state.session!, deadline,
          controller: new AbortController(), resolve, invoked: false, acknowledged: false };
        // If retiring the active Play releases capacity, its cleanup schedules the handoff.
        const handoff = priority && !!active && active === this.#publisher;
        if (priority) {
          this.#priority = p;
          if (active) {
            this.#settleCommand(active, commandFailure('cancelled', active.invoked));
          }
        }
        this.#commands.set(target.routeId, p);
        try {
          const abort = (): void => this.#settleCommand(p, commandFailure('cancelled', p.invoked));
          p.removeAbort = () => signal?.removeEventListener('abort', abort);
          signal?.addEventListener('abort', abort, { once: true });
          if (this.#commands.get(target.routeId) !== p) {
            quiet(p.removeAbort); return;
          }
          if (signal?.aborted) {
            abort(); return;
          }
          this.#armCommand(p);
          if (!handoff && this.#ownsPending(p) && !(priority && this.#publisher)) {
            this.#publishPlayback(p, turn);
          }
        } catch {
          this.#settleCommand(p, commandFailure('dependency', p.invoked));
        }
      });
    } catch {
      return Promise.resolve(commandFailure('dependency'));
    } finally {
      this.#commandAdmission = admitting;
    }
  }
  #remaining(): number {
    const now = this.#now();
    return this.#cooldown ? Math.max(0, this.#cooldown.duration - (now - this.#cooldown.start)) : 0;
  }
  #notify(): void {
    try {
      void Promise.resolve(this.#options.onStatus?.(this.getStatus())).catch(() => undefined);
    } catch { /* Observer only. */ }
  }
  #productionNotice(reason: ProductionChangeReason, current: () => boolean): void {
    if (typeof this.#options.onProductionChange !== 'function') {
      return;
    }
    // At most five fixed reasons and one microtask; never retain payloads or snapshots.
    this.#productionPending.set(reason, current);
    if (this.#productionQueued) {
      return;
    }
    this.#productionQueued = true;
    void Promise.resolve().then(() => {
      this.#productionQueued = false;
      const pending = this.#productionPending;
      this.#productionPending = new Map();
      const reasons = [...pending].filter(([, valid]) => valid()).map(([kind]) => kind);
      if (reasons.length) {
        return this.#options.onProductionChange?.(Object.freeze({ reasons: Object.freeze(reasons) }));
      }
    }).catch(() => undefined);
  }

  #refresh(c: Context): void {
    if (!this.#current(c)) {
      return;
    }
    const slots = this.#slots(c);
    const statuses = slots.map(s => ({ lane: s.plan.lane, status: safeStatus(s.status) }));
    let phase = this.#status.phase;
    if (!c.operation) {
      phase = statuses.some(s => s.status.phase === 'attention-required') ? 'attention-required'
        : statuses.some(s => s.status.phase === 'waiting-retry') ? 'retrying'
          : statuses.some(s => s.status.phase === 'acquiring-token' || s.status.phase === 'connecting') ? 'connecting'
            : statuses.some(s => s.status.connected) ? 'connected'
              : this.#status.discovery === 'degraded' ? 'degraded' : 'idle';
    }
    this.#status = { ...this.#status, phase, connections: statuses, devices: slots.reduce((n, s) => n + s.plan.routes.length, 0) };
  }
  #close(slot: Slot): void {
    slot.active = false;
    slot.volume?.refresh();
    this.#cancelCommands('invalidated', slot);
    slot.state.invalidate();
    quiet(() => slot.lifecycle?.stop());
  }
  #release(reason: CoordinatorFailure): void {
    const c = this.#context;
    this.#context = undefined; // Revoke every callback before abort/stop can reenter.
    this.#cancelCommands(reason === 'stopped' ? 'stopped' : 'invalidated');
    if (!c) {
      return;
    }
    const epoch = this.#productionEpoch = {};
    if (reason !== 'stopped') {
      this.#productionNotice('revoked', () => !this.#stopped && this.#productionEpoch === epoch);
    }
    const operation = c.operation; c.operation = undefined;
    operation?.resolve(fail(reason));
    for (const slot of this.#slots(c)) {
      slot.active = false; slot.volume?.refresh(); slot.state.invalidate();
    }
    c.controller.abort();
    quiet(() => c.runner?.stop());
    for (const slot of this.#slots(c)) {
      quiet(() => slot.lifecycle?.stop());
    }
    c.shutdown.clear(); c.experiments.clear(); c.production = undefined;
  }
  #fatal(reason: CoordinatorFailure): void {
    if (this.#stopped) {
      return;
    }
    this.#attention = true;
    this.#release(reason);
    if (this.#stopped) {
      return;
    }
    this.#credentials = undefined;
    quiet(() => this.#tokens.clear());
    this.#status = { phase: 'attention-required', discovery: 'degraded', authority: 'none', devices: 0, connections: [], reason };
    this.#notify();
  }
  setCredentials(raw: AuthCredentials): CoordinatorResult {
    if (this.#stopped) {
      return fail('stopped');
    }
    if (this.#changing) {
      return fail('busy');
    }
    let value: AuthCredentials;
    try {
      if (!raw || typeof raw.username !== 'string' || !/\S/u.test(raw.username)
        || typeof raw.password !== 'string' || !raw.password.length) {
        return fail('invalid-input');
      }
      value = { username: raw.username, password: raw.password };
    } catch {
      return fail('invalid-input');
    }
    if (this.#attention) {
      return fail('authentication');
    }
    if (this.#credentials?.username === value.username && this.#credentials.password === value.password) {
      return { ok: true };
    }
    this.#changing = true;
    try {
      this.#release('invalidated');
      if (this.#stopped) {
        return fail('stopped');
      }
      const result = this.#tokens.setCredentials(value);
      if (!result.ok) {
        this.#credentials = undefined; this.#fatal('authentication'); return fail('authentication');
      }
      this.#credentials = value;
      const c: Context = { key: Symbol(), controller: new AbortController(), experiments: new Map(),
        shutdown: new Map(), unsettled: new Map(), started: false };
      this.#context = c;
      this.#commissioning?.reset();
      if (this.#commissioning || this.#options.enablePlaybackCommands === true || this.#options.volumePermissions?.length) {
        let grantKey = '';
        this.#tokens.observeCredentials(snapshot => {
          if (!this.#current(c)) {
            return;
          }
          if (this.requestSpeakerVolume) {
            for (const p of [...this.#commands.values()]) {
              this.#checkCommand(p);
            }
          }
          for (const p of [...this.#speakers.values()]) {
            if (p.context === c) {
              this.#checkVolume(p);
            }
          }
          if (snapshot.status.renewal === 'attention-required' || snapshot.status.renewal === 'stopped') {
            c.production?.volume?.refresh();
            this.#cancelCommands('invalidated');
          }
          if (this.requestSpeakerVolume && (snapshot.status.access === 'expired' || snapshot.status.access === 'unavailable'
            || snapshot.status.renewal === 'attention-required' || snapshot.status.renewal === 'stopped')) {
            if (c.production) {
              c.production.volumeHold = undefined;
              this.#productionNotice('transport', () => this.#current(c));
            }
          }
          const grant = snapshot.grant;
          const key = grant ? JSON.stringify([snapshot.revision, grant.kind, grant.outcome, grant.accessChanged]) : '';
          if (key !== grantKey) {
            grantKey = key;
            if (grant && this.#commissioning) {
              quiet(() => this.#commissioning!.renewal(grant, () => this.#current(c)));
            }
          }
        }, { signal: c.controller.signal });
      }
      const client = this.#options.discoveryClient ?? createDiscoveryClient();
      const request = async <T>(invoke: () => Promise<DiscoveryResult<T>>, options?: DiscoveryRequestOptions): Promise<DiscoveryResult<T>> => {
        if (!this.#current(c) || options?.signal?.aborted) {
          return { ok: false, error: { kind: 'cancelled' } };
        }
        const remaining = this.#remaining();
        if (remaining > 0) {
          return { ok: false, error: { kind: 'rate-limited', status: 429, retryAfterMs: Math.ceil(remaining) } };
        }
        this.#status = { ...this.#status, phase: 'discovering' };
        this.#notify();
        if (!this.#current(c) || options?.signal?.aborted) {
          return { ok: false, error: { kind: 'cancelled' } };
        }
        const result = await invoke();
        // Observe before 4B adopts the promise; do not transfer responses first observed after abandonment.
        if (this.#current(c) && !options?.signal?.aborted && result.ok === false) {
          const e = result.error;
          const valid = Number.isSafeInteger(e.retryAfterMs) && number(e.retryAfterMs);
          if (e.status === 429 || e.kind === 'rate-limited' || (e.status === 503 && valid)) {
            const now = this.#now();
            const old = this.#cooldown ? Math.max(0, this.#cooldown.duration - (now - this.#cooldown.start)) : 0;
            this.#cooldown = { start: now, duration: Math.max(old, valid ? e.retryAfterMs! : 60000) };
          }
        }
        return result;
      };
      c.runner = createDiscoveryRunner({ tokenProvider: this.#tokens, contextSignal: c.controller.signal,
        clock: this.#clock, scheduler: this.#options.scheduler, discoveryClient: {
          getAccount: (t, o) => request(() => client.getAccount(t, o), o),
          getHouseholds: (t, o) => request(() => client.getHouseholds(t, o), o),
          getTonieboxes: (t, h, o) => request(() => client.getTonieboxes(t, h, o), o),
        } });
      this.#status = { phase: 'idle', discovery: 'never', authority: 'none', devices: 0, connections: [] };
    } catch {
      this.#fatal('dependency'); return fail('dependency');
    } finally {
      this.#changing = false;
    }
    this.#notify();
    return { ok: true };
  }
  setPolicy(value?: CompatibilityPolicy): CoordinatorResult {
    if (this.#stopped) {
      return fail('stopped');
    }
    if (this.#changing || this.#context?.operation) {
      return fail('busy');
    }
    this.#policy = policyCopy(value);
    const c = this.#context;
    if (c) {
      try {
        this.#apply(c, unavailable); this.#refresh(c); this.#notify();
      } catch {
        this.#fatal('dependency'); return fail('dependency');
      }
    }
    return { ok: true };
  }
  start(): CoordinatorResult {
    if (this.#stopped) {
      return fail('stopped');
    }
    const c = this.#context;
    if (!c) {
      return fail(this.#attention ? 'invalidated' : 'not-configured');
    }
    if (!c.started) {
      c.started = true; void this.discover();
    }
    return { ok: true };
  }
  #volumeInventory(c: Context, slot: Slot, qualified: ReadonlyMap<string, VolumeCapability>): boolean {
    const shutdown = new Set<string>();
    for (const r of slot.plan.routes) {
      if (slot.plan.lane === 'production' && r.identity.product === 'tb2' && r.identity.generation === 'tng'
        && c.shutdown.get(r.routeId) === speakerOwner(slot.plan.accountUuid, r.householdId, r.macAddress)) {
        shutdown.add(r.routeId);
      }
    }
    const changed = slot.state.setVolumeInventory(qualified, shutdown);
    if (changed && slot.volumeHold) {
      for (const id of slot.volumeHold.readings.keys()) {
        if (!qualified.has(id) || shutdown.has(id)) {
          slot.volumeHold.readings.delete(id);
        }
      }
    }
    slot.volume?.refresh(slot.status.session);
    return changed;
  }

  #install(c: Context, plan: ApprovedRoutePlan, qualified: ReadonlyMap<string, VolumeCapability> = new Map()): Slot {
    const state = createBackendState({ context: c.key, ownerSeed: this.#bindingSequence++ });
    const slot: Slot = { active: true, plan, state, status: { phase: 'idle', connected: false } };
    // Install the gate before a lifecycle factory or start() can deliver buffered observations.
    if (plan.lane === 'production') {
      slot.state.setBatteryInventoryCurrent(this.#status.authority === 'current');
    }
    const bound = slot.state.bind(plan);
    if (!bound.ok) {
      throw new Error('Invalid binding');
    }
    this.#volumeInventory(c, slot, qualified);
    const live = (): boolean => this.#current(c) && slot.active;
    if (plan.lane === 'production' && this.#options.volumePermissions?.length) {
      slot.volume = new VolumeAuthority(plan, state, this.#options.volumePermissions,
        () => live() && c.production === slot && !this.#changing && this.#status.authority === 'current');
    }
    let previouslyReady = false;
    let diagnosticTransition: object = {};
    let diagnosticKey = '';
    const lifecycle = (this.#options.lifecycleFactory ?? createMqttLifecycle)({
      tokenProvider: this.#tokens, accountUuid: plan.accountUuid, routes: plan.routes, contextSignal: c.controller.signal,
      ...(slot.volume ? { volume: slot.volume } : {}),
      ...(this.#options.enablePlaybackCommands === true && plan.lane === 'production'
        ? { playbackRouteIds: plan.routes.filter(playbackEligible).map(route => route.routeId) } : {}),
      clock: { now: () => this.#now() }, scheduler: this.#options.scheduler,
      onStatus: raw => {
        if (!live()) {
          return;
        }
        try {
          const status = safeStatus(raw);
          if (slot.volume && status.replacement === 'proactive' && status.phase === 'connecting' && slot.status.connected) {
            const readings = new Map<string, { order: number; session: number }>();
            for (const { routeId } of plan.routes) {
              const old = slot.state.getDevice(routeId);
              if (old?.volume.speaker && old.volume.percentage !== undefined && old.state.volume.percentage && slot.volume.get(routeId)) {
                readings.set(routeId, { order: old.state.volume.percentage, session: old.transport.session });
              }
            }
            slot.volumeHold = { until: this.#now() + 10000, readings };
          }
          const accepted = bound.binding.onStatus(status);
          if (!accepted.accepted) {
            if (accepted.reason === 'stale') {
              return;
            }
            throw new Error('State contract');
          }
          const newSession = status.phase === 'ready' && slot.status.session !== status.session;
          if (status.replacement !== 'proactive' || (status.phase !== 'connecting' && status.phase !== 'ready')) {
            slot.volumeHold = undefined;
          }
          slot.status = status;
          slot.volume?.refresh(status.session);
          for (const p of [...this.#commands.values(), ...this.#speakers.values()]) {
            if (p.slot === slot && (status.phase !== 'ready' || status.session !== p.session)) {
              this.#settleCommand(p, commandFailure('interrupted', p.invoked));
            }
          }
          if (this.#commissioning) {
            quiet(() => {
              previouslyReady ||= status.phase === 'ready';
              const key = JSON.stringify([status.phase, status.session, status.error?.kind, status.error?.tokenFailure,
                status.error?.origin, status.error?.reasonCode, status.replacement]);
              if (key !== diagnosticKey) {
                diagnosticKey = key;
                const transition = diagnosticTransition = {};
                this.#commissioning!.replacement(plan.lane, status, () => live() && diagnosticTransition === transition);
                this.#commissioning!.lifecycle(plan.lane, status, previouslyReady,
                  () => live() && diagnosticTransition === transition);
              }
            });
          }
          if (newSession && this.#commissioning) {
            quiet(() => this.#commissioning!.session(plan.lane, () => live() && slot.status.session === status.session));
          }
          this.#refresh(c);
          if (plan.lane === 'production' && accepted.changed) {
            this.#productionNotice('transport', () => live() && c.production === slot);
          }
          this.#notify();
        } catch {
          if (live()) {
            this.#fatal('dependency');
          }
        }
      },
      onMessage: message => {
        if (live()) {
          const applied = bound.binding.onMessage(message);
          // A rejected malformed report can arrive before the new session has anything to invalidate.
          // Retire the hold synchronously, even if a later receipt coalesces into the same refresh.
          if (slot.volumeHold?.readings.has(message.routeId) && message.session === slot.status.session) {
            const mac = slot.plan.routes.find(r => r.routeId === message.routeId)?.macAddress;
            const base = 'external/toniebox/' + mac + '/';
            const malformed = !applied.accepted && applied.reason === 'invalid-message'
              && [base + 'volume/state', base + 'metrics/headphones', base + 'online-state'].includes(message.topic);
            if (malformed || applied.volumeInvalidation !== undefined || (applied.accepted && message.topic === base + 'volume/state')) {
              slot.volumeHold.readings.delete(message.routeId);
              this.#productionNotice('observation', () => live() && c.production === slot && slot.status.session === message.session);
            }
          }
          if (applied.accepted && plan.lane === 'production'
            && (message.topic.endsWith('/online-state') || message.topic.endsWith('/metrics/headphones'))) {
            const route = plan.routes.find(r => r.routeId === message.routeId);
            if (route?.identity.product === 'tb2' && route.identity.generation === 'tng') {
              const owner = speakerOwner(plan.accountUuid, route.householdId, route.macAddress);
              const observation = slot.state.getDevice(route.routeId);
              if (observation?.state.volume.shutdown) {
                c.shutdown.set(route.routeId, owner);
              } else if (observation?.volume.speaker && c.shutdown.get(route.routeId) === owner) {
                c.shutdown.delete(route.routeId);
              }
            }
          }
          const turn = this.#turns.get(message.routeId);
          if (turn?.slot === slot && turn.session === message.session && turn.established
            && (applied.volumeInvalidation !== undefined || (applied.accepted && message.topic.endsWith('/volume/state')
              && exactVolume(slot.state.getDevice(message.routeId)!, turn.established) === undefined))) {
            turn.invalid = true;
          }
          const pending = this.#speakers.get(message.routeId);
          if (pending?.action === 'volume' && pending.slot === slot && pending.session === message.session) {
            // Consume the binding's ordered decision before any observer or coalesced presentation refresh.
            if (applied.volumeInvalidation !== undefined) {
              this.#settleCommand(pending, commandFailure('invalidated', pending.invoked));
            } else if (applied.accepted && !message.retained && !message.duplicate && message.topic.endsWith('/volume/state') && pending.invoked) {
              const observation = slot.state.getDevice(message.routeId);
              const order = observation && exactVolume(observation, pending.mapped);
              if (order === undefined || order <= pending.admittedOrder) {
                this.#settleCommand(pending, commandFailure('invalidated', true));
              } else {
                pending.evidence = order;
                this.#completeVolume(pending);
              }
            }
          }
          const playback = this.#commands.get(message.routeId);
          if (applied.accepted && plan.lane === 'production' && !playback && !message.retained && !message.duplicate
            && message.topic.endsWith('/playback/state') && c.unsettled.has(message.routeId)) {
            const current = slot.state.getDevice(message.routeId);
            if (current && current.state.topics['online-state']?.session === message.session
              && current.state.topics['online-state'].value.onlineState === 'connected' && ['playing', 'paused'].includes(current.playback)
              && current.freshness['playback/state'] === 'observed') {
              c.unsettled.delete(message.routeId);
            }
          }
          if (applied.accepted && plan.lane === 'production' && playback?.slot === slot && playback.context === c) {
            // Capture acceptance before any clock/status callback can reenter. A duplicate cannot renew confirmation.
            if (playback.evidence !== undefined && message.topic.endsWith('/playback/state')) {
              playback.evidence = playback.invoked && message.session === playback.session && !message.retained && !message.duplicate
                && slot.state.getDevice(message.routeId)?.playback === (playback.action === 'play' ? 'playing' : 'paused');
            }
            this.#completeCommand(playback);
          }
          if (plan.lane === 'production' && (applied.accepted || applied.authorityChanged) && live()) {
            const session = slot.status.session;
            this.#productionNotice('observation',
              () => live() && c.production === slot && slot.status.phase === 'ready' && slot.status.session === session);
          }
          if (this.#commissioning && live()) {
            quiet(() => this.#commissioning!.message(plan.lane, message, applied,
              () => slot.state.getDevice(message.routeId), () => live() && slot.status.phase === 'ready' && slot.status.session === message.session));
          }
        }
      },
    });
    slot.lifecycle = lifecycle;
    if (!live()) {
      this.#close(slot); return slot;
    }
    if (!lifecycle || typeof lifecycle.start !== 'function' || typeof lifecycle.stop !== 'function'
      || lifecycle.getStatus().phase !== 'idle') {
      this.#close(slot); throw new Error('Invalid lifecycle');
    }
    return slot;
  }
  #apply(c: Context, result: DiscoveryRunResult): void {
    const previousProduction = c.production;
    const previousAuthority = this.#status.authority;
    const snapshot = result.ok ? result.snapshot : result.partial;
    if (c.uuid && snapshot?.account.identitySource === 'uuid' && snapshot.account.id !== c.uuid) {
      this.#fatal('invalidated'); return;
    }
    const decision = reconcileRoutes({ previous: c.production?.plan, discovery: result, context: c.key, policy: this.#policy });
    if (decision.authority === 'revoked') {
      this.#fatal('invalidated'); return;
    }
    this.#status = { ...this.#status, authority: decision.plan?.routes.length ? decision.authority : 'none' };
    const approval = approveRoutes(result, c.key, this.#policy);
    const qualified = this.#status.authority === 'current' ? volumeCapabilities(approval) : new Map<string, VolumeCapability>();
    // Only complete, unambiguous discovery can prove removal or a change of owner.
    if (approval.production) {
      for (const [id, owner] of [...c.shutdown, ...c.unsettled]) {
        const absent = !approval.observations.some(o => o.device.id === id);
        // Enumeration proves absence, but only a freshly validated route can prove replacement.
        const route = approval.production.routes.find(r => r.routeId === id);
        if (absent || (route && (route.identity.product !== 'tb2' || route.identity.generation !== 'tng'
          || owner !== speakerOwner(approval.production.accountUuid, route.householdId, route.macAddress)))) {
          if (c.shutdown.get(id) === owner) {
            c.shutdown.delete(id);
          }
          if (c.unsettled.get(id) === owner) {
            c.unsettled.delete(id);
          }
        }
      }
    }
    const volumeChanged = c.production && this.#volumeInventory(c, c.production, qualified);
    // Retained slots keep receiving telemetry. Revoke charging before command cancellation can reenter.
    c.production?.state.setBatteryInventoryCurrent(this.#status.authority === 'current');
    if (this.#status.authority !== 'current') {
      this.#cancelCommands('invalidated');
    }
    // 6A's retain action compares routing identifiers; its approved plan may confirm a new model.
    const modelChanged = c.production && decision.plan && (!same(c.production.plan, decision.plan)
      // Opted-in command grants are immutable for a transport; changed capability requires a new slot.
      || (this.#options.enablePlaybackCommands === true && c.production.plan.routes.some(route =>
        playbackEligible(route) !== decision.plan!.routes.some(next => next.routeId === route.routeId && playbackEligible(next)))));
    if (decision.action !== 'retain' || modelChanged) {
      const old = c.production; c.production = undefined;
      if (old) {
        this.#close(old);
      }
      if (!this.#current(c)) {
        return;
      }
      if (decision.plan?.routes.length) {
        c.uuid = decision.plan.accountUuid;
        c.production = this.#install(c, decision.plan, qualified);
      }
    }
    // Experimental authority is fresh-run-only; never reinterpret a production-only reconciliation API.
    // Reject the entire oversized set: no ordering-dependent selection and no production disruption.
    const limited = approval.experimental.length > MAX_EXPERIMENTAL_CONNECTIONS;
    this.#status = { ...this.#status, experimentalAdmission: limited ? 'resource-limit' : undefined };
    const desired = limited ? [] : approval.experimental;
    for (const [id, slot] of c.experiments) {
      const next = desired.find(p => p.routes[0].routeId === id);
      if (!next || !same(slot.plan, next)) {
        c.experiments.delete(id); this.#close(slot);
      }
    }
    for (const plan of desired) {
      if (!this.#current(c)) {
        return;
      }
      const id = plan.routes[0].routeId;
      if (!c.experiments.has(id)) {
        c.uuid = plan.accountUuid; c.experiments.set(id, this.#install(c, plan));
      }
    }
    if (this.#commissioning && this.#current(c)) {
      quiet(() => this.#commissioning!.discovery(result, approval, c.production?.plan.routes.length ?? 0,
        this.#policy, () => this.#current(c)));
    }
    if (this.#current(c) && (volumeChanged || c.production !== previousProduction || this.#status.authority !== previousAuthority)) {
      const production = c.production;
      this.#productionNotice('inventory', () => this.#current(c) && c.production === production);
    }
    // All slots/bindings are installed before any lifecycle can emit ready and buffered messages.
    for (const slot of this.#slots(c)) {
      if (!this.#current(c)) {
        return;
      }
      if (slot.status.phase === 'idle') {
 slot.lifecycle!.start();
      }
    }
  }
  #recovery(result: DiscoveryRunResult): DiscoveryRecovery {
    const coverage = result.ok ? result.snapshot.enumeration === 'finished' ? 'complete' : 'partial'
      : result.partial ? 'partial' : 'unknown';
    if (result.ok) {
      return { disposition: 'none', reason: coverage === 'complete' ? 'complete' : 'incomplete', coverage };
    }
    const e = result.error;
    const none = (reason: DiscoveryRecoveryReason): DiscoveryRecovery => ({ disposition: 'none', reason, coverage });
    const attention = (reason: DiscoveryRecoveryReason): DiscoveryRecovery => ({ disposition: 'attention', reason, coverage });
    if (e.kind === 'cancelled' || e.kind === 'invalidated' || e.kind === 'stopped') {
      return none(e.kind);
    }
    if (e.kind === 'clock-invalid' || e.kind === 'dependency') {
      return attention(e.kind);
    }
    try {
      const token = this.#tokens.getStatus();
      const retry = (reason: DiscoveryRecoveryReason): DiscoveryRecovery => {
        const delays = [e.retryAfterMs, e.discoveryFailure?.retryAfterMs, e.tokenFailure?.retryAfterMs,
          this.#remaining(), token.renewal === 'backoff' ? token.retryAfterMs : undefined];
        const minimumRetryDelayMs = Math.max(0, ...delays.filter(number));
        return { disposition: 'retry', reason, coverage, ...(minimumRetryDelayMs > 0 ? { minimumRetryDelayMs } : {}) };
      };
      if (token.renewal === 'attention-required') {
        return attention(token.reason === 'clock-invalid' ? 'clock-invalid' : 'authentication');
      }
      if (token.renewal === 'stopped') {
        return none('stopped');
      }
      if (e.kind === 'authentication') {
        return e.tokenFailure?.kind === 'backoff' || e.tokenFailure?.kind === 'rate-limited'
          ? retry(e.tokenFailure.kind === 'rate-limited' ? 'rate-limited' : 'authentication') : attention('authentication');
      }
      const http = e.discoveryFailure;
      if (http?.status === 401 || http?.kind === 'unauthorized') {
        return attention('authentication');
      }
      if (http?.status === 403 || http?.kind === 'forbidden') {
        return attention('permission');
      }
      if (http?.status === 429 || http?.kind === 'rate-limited' || e.kind === 'cooldown') {
        return retry('rate-limited');
      }
      if (e.kind === 'deadline' || e.kind === 'token-expired') {
        return retry(e.kind);
      }
      if (http?.kind === 'transport' || http?.kind === 'timeout'
        || (http?.kind === 'http' && [408, 500, 502, 503, 504].includes(http.status ?? 0))) {
        return retry('transient');
      }
      return attention(http?.kind === 'invalid-response' ? 'invalid-response' : 'dependency');
    } catch {
      return attention('clock-invalid');
    }
  }
  discover(options: { readonly signal?: AbortSignal } = {}): Promise<CoordinatorResult> {
    // Detach metadata for each waiter, including shared runs; do not inspect a replacement context here.
    return this.#discover(options).then(result => {
      if (result.recovery) {
        return structuredClone(result);
      }
      const reason = result.ok ? undefined : result.reason;
      const recovery: DiscoveryRecovery = reason === 'cooldown'
        ? { disposition: 'retry', reason: 'rate-limited', coverage: 'unknown',
          ...(number(result.ok ? undefined : result.retryAfterMs) ? { minimumRetryDelayMs: result.ok ? undefined : result.retryAfterMs } : {}) }
        : reason === 'cancelled' || reason === 'invalidated' || reason === 'stopped'
          ? { disposition: 'none', reason, coverage: 'unknown' }
          : { disposition: 'attention', reason: reason === 'clock-invalid' || reason === 'dependency' || reason === 'authentication' ? reason : 'not-ready',
            coverage: 'unknown' };
      return { ...result, recovery };
    });
  }
  #discover(options: { readonly signal?: AbortSignal } = {}): Promise<CoordinatorResult> {
    if (this.#stopped) {
      return Promise.resolve(fail('stopped'));
    }
    if (!options || (options.signal !== undefined && !(options.signal instanceof AbortSignal))) {
      return Promise.resolve(fail('invalid-input'));
    }
    if (options.signal?.aborted) {
      return Promise.resolve(fail('cancelled'));
    }
    const c = this.#context;
    if (!c) {
      return Promise.resolve(fail(this.#attention ? 'invalidated' : 'not-configured'));
    }
    if (!c.started) {
      return Promise.resolve(fail('not-started'));
    }
    if (!c.operation) {
      try {
        const remaining = this.#remaining();
        if (remaining > 0) {
          return Promise.resolve(fail('cooldown', Math.ceil(remaining)));
        }
      } catch {
        this.#fatal('clock-invalid'); return Promise.resolve(fail('clock-invalid'));
      }
      let resolve!: (result: CoordinatorResult) => void;
      const promise = new Promise<CoordinatorResult>(done => {
        resolve = done;
      });
      const op = { promise, resolve }; c.operation = op;
      this.#status = { ...this.#status, phase: 'authentication-pending', discovery: 'running' };
      this.#notify();
      void Promise.resolve().then(async () => {
        if (!this.#current(c) || c.operation !== op) {
          return;
        }
        const result = await c.runner!.discover();
        if (!this.#current(c) || c.operation !== op) {
          return;
        }
        this.#status = { ...this.#status, discovery: result.ok && result.snapshot.enumeration === 'finished' ? 'complete' : 'degraded' };
        this.#apply(c, result);
        if (!this.#current(c) || c.operation !== op) {
          return;
        }
        c.operation = undefined;
        const authentication = !result.ok && (result.error.kind === 'authentication'
          || result.error.discoveryFailure?.kind === 'unauthorized');
        const retry = !result.ok ? result.error.retryAfterMs : undefined;
        this.#status = { ...this.#status, reason: result.ok ? undefined : authentication ? 'authentication' : 'discovery',
          ...(number(retry) ? { retryAfterMs: retry } : { retryAfterMs: undefined }) };
        this.#refresh(c);
        if (authentication && this.#tokens.getStatus().renewal === 'attention-required') {
          this.#status = { ...this.#status, phase: 'attention-required' };
        }
        op.resolve({ ...(result.ok ? { ok: true as const } : fail(authentication ? 'authentication' : 'discovery', retry)),
          recovery: this.#recovery(result) });
        this.#notify();
      }).catch(() => {
        if (this.#current(c) && c.operation === op) {
          this.#fatal('dependency');
        }
      });
    }
    const pending = c.operation?.promise;
    if (!pending) {
      return Promise.resolve(fail('invalidated'));
    }
    const signal = options.signal;
    if (!signal) {
      return pending;
    }
    return new Promise(resolve => {
      let done = false;
      const abort = (): void => {
        if (!done) {
          done = true;
          signal.removeEventListener('abort', abort);
          resolve(fail('cancelled'));
        }
      };
      const finish = (value: CoordinatorResult): void => {
        if (!done) {
          done = true; signal.removeEventListener('abort', abort); resolve(value);
        }
      };
      signal.addEventListener('abort', abort, { once: true });
      void pending.then(finish);
      if (signal.aborted) {
        abort();
      }
    });
  }
  getProductionInventory(): ProductionInventory {
    const c = this.#context;
    const slot = c?.production;
    if (!c || !this.#current(c) || !slot?.active || slot.plan.lane !== 'production'
      || (this.#status.authority !== 'current' && this.#status.authority !== 'last-known')) {
      return Object.freeze({ authority: 'none', devices: Object.freeze([]) });
    }
    // Only installed approved plans supply identity. Never project raw discovery or last-known state.
    return Object.freeze({
      authority: this.#status.authority, accountUuid: slot.plan.accountUuid, identitySource: 'uuid',
      devices: Object.freeze(slot.plan.routes.map(route => Object.freeze({
        routeId: route.routeId, macAddress: route.macAddress,
        ...(route.identity.name === undefined ? {} : { displayName: route.identity.name }),
      }))),
    });
  }

  getSpeakerVolumePresentation(routeId: string) {
    const slot = this.#context?.production;
    if (this.#options.enablePlaybackCommands !== true || !slot?.volume?.configured(routeId)) {
      return undefined;
    }
    const { session } = slot.status;
    const current = session !== undefined && slot.lifecycle?.volumeSessionCurrent(session) === true;
    const token = this.#tokens.getStatus();
    const validForMs = Math.min(2147483647, token.accessRemainingMs ?? 0);
    const hold = slot.volumeHold;
    const reading = hold?.readings.get(routeId);
    if (hold && reading && (current || slot.status.phase === 'connecting')) {
      const remainingMs = Math.min(validForMs, hold.until - this.#now());
      if (remainingMs > 0 && (token.access === 'usable' || token.access === 'expiring')
        && token.renewal !== 'attention-required' && token.renewal !== 'stopped') {
        return { current, validForMs, hold: { ...reading, remainingMs } };
      }
    }
    return { current, validForMs };
  }

  getVolumeCapability(routeId: string): VolumeCapability | undefined {
    const c = this.#context;
    return c && this.#current(c) && this.#status.authority === 'current' ? c.production?.state.getVolumeCapability(routeId) : undefined;
  }

  getStatus(): CoordinatorStatus {
    return structuredClone(this.#status);
  }
  getDevice(routeId: string, lane: 'production' | 'experimental' = 'production', nowMs?: number) {
    const c = this.#context;
    if (!c || !this.#current(c)) {
      return undefined;
    }
    return (lane === 'production' ? c.production : c.experiments.get(routeId))?.state.getDevice(routeId, nowMs);
  }
  clear(): void {
    if (this.#stopped || this.#changing) {
      return;
    }
    this.#changing = true;
    this.#release('invalidated');
    if (this.#stopped) {
      this.#changing = false; return;
    }
    this.#credentials = undefined; this.#attention = false;
    quiet(() => this.#tokens.clear());
    this.#status = { phase: 'not-configured', discovery: 'never', authority: 'none', devices: 0, connections: [] };
    this.#changing = false; this.#notify();
  }
  invalidate(): void {
    if (this.#stopped) {
      return;
    }
    this.#attention = true; this.#release('invalidated');
    if (this.#stopped) {
      return;
    }
    this.#credentials = undefined;
    quiet(() => this.#tokens.clear());
    this.#status = { phase: 'invalidated', discovery: 'never', authority: 'none', devices: 0, connections: [] };
    this.#notify();
  }
  stop(): void {
    if (this.#stopped) {
      return;
    }
    this.#stopped = true; this.#release('stopped'); this.#credentials = undefined;
    quiet(() => this.#tokens.stop());
    this.#status = { phase: 'stopped', discovery: 'never', authority: 'none', devices: 0, connections: [] };
    const epoch = this.#productionEpoch;
    this.#productionNotice('stopped', () => this.#stopped && this.#productionEpoch === epoch);
    this.#notify();
  }
}

export function createAccountCoordinator(options: AccountCoordinatorOptions = {}): AccountCoordinator {
  try {
    return new Coordinator(options);
  } catch {
    throw new TypeError('Invalid account coordinator options');
  }
}
