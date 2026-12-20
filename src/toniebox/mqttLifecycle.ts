import { performance } from 'node:perf_hooks';

import { VolumeAuthority } from './volumeGrant.js';
import type { VolumeGrant, VolumeLevel } from './routingTypes.js';
import type { VolumeChannel, VolumePublication } from './mqttTransportTypes.js';
import { createMqttTransport } from './mqttTransport.js';
import type { PlaybackBoundary } from './mqttTransportTypes.js';
import type { MqttMessage, MqttStatus, MqttTransport, PlaybackAction, PlaybackPublishFailure, PlaybackPublishResult } from './mqttTransportTypes.js';
import type { CredentialSnapshot, TokenManagerFailureKind, TokenManagerStatus } from './tokenManagerTypes.js';
import type {
  MqttLifecycle, MqttLifecycleFailure, MqttLifecycleOptions, MqttLifecycleStatus,
} from './mqttLifecycleTypes.js';

const DELAYS = [10000, 20000, 40000, 60000, 120000, 300000] as const;
const STABLE_MS = 300000;
const MIN_TOKEN_MS = 31000; // 5A's 30-second establishment window plus a local one-second allowance.
const MAX_TIMER_MS = 2147483647;
const TOKEN_KINDS: readonly TokenManagerFailureKind[] = [
  'invalid-input', 'cancelled', 'invalidated', 'stopped', 'credentials-required', 'reauthorization-required',
  'backoff', 'authentication-failed', 'rate-limited', 'refresh-recovery-exhausted', 'insufficient-lifetime', 'clock-invalid',
];
const MQTT_KINDS = [
  'invalid-input', 'closed', 'cancelled', 'timeout', 'transport', 'protocol',
  'subscription-refused', 'authentication-refused', 'resource-limit', 'unsafe-tracing', 'dependency',
] as const;
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256
  && !/\s/u.test(v) && [...v].every(c => c.charCodeAt(0) > 31 && (c.charCodeAt(0) < 127 || c.charCodeAt(0) > 159));
const duration = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
  && v >= 0 && v <= Number.MAX_SAFE_INTEGER;
const cancel = (fn?: () => void): void => {
  try {
    fn?.();
  } catch { /* Identity checks invalidate late callbacks even if scheduler cleanup throws. */ }
};
const defaultScheduler = {
  schedule(callback: () => void, delayMs: number): () => void {
    const timer = setTimeout(callback, delayMs);
    timer.unref();
    return () => clearTimeout(timer);
  },
};
interface Attempt {
  readonly controller: AbortController;
  transport?: MqttTransport;
  connecting: boolean;
  retired?: boolean;
  revision?: number;
  replacement?: 'proactive' | 'recovery';
  readyAt?: number;
  session?: number;
}
interface Publication {
  readonly operation?: AbortSignal;
  volume?: VolumePublication;
  readonly controller: AbortController;
  readonly resolve: (result: PlaybackPublishResult) => void;
  invoked: boolean;
  cleanup?: () => void;
}
const PUBLISH_FAILURES: readonly PlaybackPublishFailure[] = ['invalid-input', 'not-authorised', 'not-ready', 'capacity',
  'closed', 'interrupted', 'cancelled', 'timeout', 'invalid-acknowledgement', 'no-subscribers', 'broker-refused',
  'publish-error', 'unsafe-tracing', 'dependency'];
/** Internal defensive projection shared with the coordinator; never forwards dependency metadata. */
export function playbackPublishResult(raw: unknown): PlaybackPublishResult | undefined {
  if (!object(raw)) {
    return undefined;
  }
  const { ok, acknowledgement, reason, delivery } = raw;
  if (ok === true && acknowledgement === 'broker') {
    return Object.freeze({ ok: true, acknowledgement: 'broker' });
  }
  const kind = PUBLISH_FAILURES.find(value => value === reason);
  if (ok === false && kind && (delivery === 'not-dispatched' || delivery === 'uncertain')) {
    return Object.freeze({ ok: false, reason: kind, delivery });
  }
  return undefined;
}
const publishFailure = (reason: PlaybackPublishFailure, invoked = false): PlaybackPublishResult =>
  Object.freeze({ ok: false, reason, delivery: invoked ? 'uncertain' : 'not-dispatched' });
interface Preparation { controller: AbortController; target: number }
interface Alarm { cancel?: () => void; run?: () => void }
const revision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
function copyToken(raw: unknown): { accessToken: string; remainingLifetimeMs: number; revision: number } | undefined {
  if (!object(raw)) {
    return undefined;
  }
  const { ok, tokenType, accessToken, remainingLifetimeMs, revision: version } = raw;
  if (ok !== true || tokenType !== 'Bearer' || typeof accessToken !== 'string'
    || !/^[\x21-\x7e]+$/u.test(accessToken) || accessToken.length > 65535
    || !duration(remainingLifetimeMs) || remainingLifetimeMs <= 0 || !revision(version)) {
    return undefined;
  }
  return { accessToken, remainingLifetimeMs, revision: version };
}

/** Internal pure counter boundary, exported to exercise exhaustion without billions of connections. */
export function nextMqttSession(current: number): number {
  if (!Number.isSafeInteger(current) || current < 0 || current >= Number.MAX_SAFE_INTEGER) {
    throw new RangeError('MQTT session exhausted');
  }
  return current + 1;
}

class AccountMqttLifecycle implements MqttLifecycle {
  readonly #options: MqttLifecycleOptions;
  readonly #clock: { now(): number };
  readonly #scheduler: NonNullable<MqttLifecycleOptions['scheduler']>;
  #status: MqttLifecycleStatus = { phase: 'idle', connected: false };
  #attempt?: Attempt;
  readonly #invokedVolumes = new WeakSet<AbortSignal>();
  #publication?: Publication;
  #publicationCleanup = false;
  #preparation?: Preparation;
  #unsubscribe?: () => void;
  #started = false;
  #queued = false;
  #desired = 0;
  #lastConnect = -Infinity;
  #recoveryFloor = 0;
  #recovery?: { rejected: number; candidate?: number; ready: boolean };
  #alarm?: Alarm;
  #session = 0;
  #step = 0;
  #lastTime = -Infinity;
  readonly #onAbort = (): void => this.#terminate('stopped', { kind: 'invalidated' });

  constructor(options: MqttLifecycleOptions) {
    this.#options = options;
    this.#clock = options.clock ?? { now: () => performance.now() };
    this.#scheduler = options.scheduler ?? defaultScheduler;
    options.contextSignal.addEventListener('abort', this.#onAbort, { once: true });
    if (options.contextSignal.aborted) {
      this.#onAbort();
    }
  }

  #terminal(): boolean {
    return this.#status.phase === 'stopped' || this.#status.phase === 'attention-required';
  }

  #current(attempt: Attempt): boolean {
    if (this.#options.contextSignal.aborted && this.#status.phase !== 'stopped') {
      this.#onAbort();
    }
    return !this.#terminal() && this.#status.phase !== 'waiting-retry' && this.#attempt === attempt && !attempt.retired;
  }

  #now(): number | undefined {
    try {
      const value = this.#clock.now();
      if (duration(value) && value >= this.#lastTime) {
        this.#lastTime = value;
        return value;
      }
    } catch { /* No raw dependency exceptions. */ }
    this.#terminate('attention-required', { kind: 'clock-invalid' });
    return undefined;
  }

  #notify(): void {
    try {
      const returned: unknown = this.#options.onStatus?.(this.getStatus());
      if (returned !== undefined) {
        void Promise.resolve(returned).catch(() => undefined);
      }
    } catch { /* Observational status callbacks cannot disrupt cleanup or leak exceptions. */ }
  }

  #settlePublication(p: Publication, result: PlaybackPublishResult): void {
    if (this.#publication !== p) {
      return;
    }
    this.#publication = undefined;
    this.#publicationCleanup = true;
    try {
      cancel(p.cleanup);
      p.resolve(result);
      p.controller.abort();
    } finally {
      this.#publicationCleanup = false;
    }
  }
  #cancelPublication(reason: PlaybackPublishFailure = 'interrupted'): void {
    const p = this.#publication;
    if (p) {
      this.#settlePublication(p, publishFailure(reason, p.invoked));
    }
  }
  publishPlayback(routeId: string, action: PlaybackAction,
    options: { readonly session: number; readonly signal?: AbortSignal; readonly boundary?: PlaybackBoundary }): Promise<PlaybackPublishResult> {
    return this.#publish(routeId, action, options);
  }
  publishVolume(grant: VolumeGrant, level: VolumeLevel,
    options: { readonly session: number; readonly deadline: number; readonly signal?: AbortSignal }): Promise<PlaybackPublishResult> {
    try {
      if (!object(options) || !Number.isInteger(level) || level < 1 || level > 12) {
        return Promise.resolve(publishFailure('invalid-input'));
      }
      return this.#publish(grant.routeId, 'volume', options, { grant, level, deadline: options.deadline });
    } catch {
      return Promise.resolve(publishFailure('invalid-input'));
    }
  }
  volumeInvoked(signal: AbortSignal): boolean {
    return this.#invokedVolumes.has(signal);
  }
  volumeSessionCurrent(session: number): boolean {
    const attempt = this.#attempt;
    return !!attempt && this.#sessionCurrent(attempt, session);
  }
  #sessionCurrent(attempt: Attempt, session: number): boolean {
    const revision = attempt.revision;
    return revision !== undefined && this.#options.tokenProvider.isCurrentRevision(revision) === true
      && this.#current(attempt) && this.#status.phase === 'ready' && attempt.session === session && revision >= this.#desired;
  }
  #volumeCurrent(attempt: Attempt, request: VolumePublication): boolean {
    return this.#sessionCurrent(attempt, request.session) && this.#publication?.volume === request && !request.signal.aborted
      && !!VolumeAuthority.signal(this.#options.volume, request.grant, request.level, request.session);
  }
  #volumeChannel(attempt: Attempt, owner: VolumeAuthority): VolumeChannel {
    return Object.freeze({
      owner,
      current: (request: VolumePublication) => this.#volumeCurrent(attempt, request),
      invoking: (request: VolumePublication) => {
        const p = this.#publication;
        // Credential lifetime can elapse during the transport's deadline and tracing checks.
        if (!p || p.volume !== request || p.invoked || !this.#volumeCurrent(attempt, request)) {
          return false;
        }
        // Mark the caller's unique operation synchronously, without a callback into application code.
        if (p.operation) {
          this.#invokedVolumes.add(p.operation);
        }
        p.invoked = true;
        return true;
      },
    });
  }
  #publish(routeId: string, action: PlaybackAction | 'volume',
    options: { readonly session: number; readonly signal?: AbortSignal; readonly boundary?: PlaybackBoundary },
    volume?: Pick<VolumePublication, 'grant' | 'level' | 'deadline'>): Promise<PlaybackPublishResult> {
    try {
      if (!object(options)) {
        return Promise.resolve(publishFailure('invalid-input'));
      }
      const { session, signal } = options;
      if (!text(routeId) || (!volume && action !== 'play' && action !== 'pause')
        || !revision(session) || (signal !== undefined && !(signal instanceof AbortSignal))) {
        return Promise.resolve(publishFailure('invalid-input'));
      }
      if (signal?.aborted) {
        return Promise.resolve(publishFailure('cancelled'));
      }
      const revoked = volume && VolumeAuthority.signal(this.#options.volume, volume.grant, volume.level, session);
      if (volume ? !revoked : !this.#options.playbackRouteIds?.includes(routeId)) {
        return Promise.resolve(publishFailure('not-authorised'));
      }
      const attempt = this.#attempt;
      const ready = (): boolean => !!attempt && this.#current(attempt) && this.#status.phase === 'ready'
        && this.#status.connected && attempt.session === session && this.#status.session === session;
      if (!ready() || !this.#permitted() || !ready()) {
        return Promise.resolve(publishFailure('not-ready'));
      }
      if (this.#publication || this.#publicationCleanup) {
        return Promise.resolve(publishFailure('capacity'));
      }
      return new Promise<PlaybackPublishResult>(resolve => {
        const p: Publication = { controller: new AbortController(), resolve, invoked: false, operation: volume ? signal : undefined };
        this.#publication = p;
        try {
          const abort = (): void => this.#settlePublication(p, publishFailure('cancelled', p.invoked));
          p.cleanup = () => {
            signal?.removeEventListener('abort', abort);
            revoked?.removeEventListener('abort', abort);
          };
          revoked?.addEventListener('abort', abort, { once: true });
          signal?.addEventListener('abort', abort, { once: true });
          if (this.#publication !== p) {
            cancel(p.cleanup); return;
          }
          if (signal?.aborted || revoked?.aborted) {
            abort(); return;
          }
          const transport = attempt!.transport;
          const publish = volume ? undefined : transport?.publishPlayback;
          if (!ready() || !this.#permitted() || !ready() || this.#publication !== p) {
            this.#settlePublication(p, publishFailure('interrupted', p.invoked)); return;
          }
          let pending: Promise<PlaybackPublishResult>;
          if (volume) {
            const now = this.#now();
            if (now === undefined || !duration(volume.deadline) || volume.deadline - now > 5000 || volume.deadline <= now) {
              this.#settlePublication(p, publishFailure(now !== undefined && volume.deadline <= now ? 'timeout' : 'invalid-input'));
              return;
            }
            p.volume = Object.freeze({ ...volume, deadline: Math.min(volume.deadline, now + 3000), session, signal: p.controller.signal });
            if (!this.#volumeCurrent(attempt!, p.volume)) {
              this.#settlePublication(p, publishFailure('not-authorised')); return;
            }
            pending = transport!.publishVolume(p.volume);
          } else {
            if (typeof publish !== 'function' || action === 'volume') {
              throw new Error('Invalid publisher');
            }
            const gate = options.boundary;
            const boundary = gate && {
              deadline: gate.deadline,
              invoking: () => {
                if (this.#publication !== p || p.invoked || !this.#sessionCurrent(attempt!, session) || !gate.invoking()) {
                  return false;
                }
                p.invoked = true;
                return true;
              },
            };
            p.invoked = !boundary;
            pending = publish.call(transport, routeId, action, { signal: p.controller.signal, boundary });
          }
          void Promise.resolve(pending).then(raw => {
            if (this.#publication !== p) {
              return;
            }
            const result = playbackPublishResult(raw);
            if (!ready() || !this.#permitted() || !ready() || (p.volume && !this.#volumeCurrent(attempt!, p.volume))) {
              this.#settlePublication(p, publishFailure('interrupted', p.invoked));
            } else if (p.volume && (this.#now() ?? Infinity) >= p.volume.deadline) {
              this.#settlePublication(p, publishFailure('timeout', p.invoked));
            } else if (!result || (p.volume && (result.ok ? !p.invoked : p.invoked && result.delivery === 'not-dispatched'))) {
              this.#settlePublication(p, publishFailure('dependency', p.invoked));
            } else {
              this.#settlePublication(p, result);
            }
          }).catch(() => this.#settlePublication(p, publishFailure('dependency', p.invoked)));
        } catch {
          this.#settlePublication(p, publishFailure('dependency', p.invoked));
        }
      });
    } catch {
      return Promise.resolve(publishFailure('invalid-input'));
    }
  }
  #close(transport?: MqttTransport): boolean {
    try {
      transport?.close();
      return true;
    } catch {
      return false;
    }
  }

  #cancelPreparation(): void {
    const preparation = this.#preparation;
    this.#preparation = undefined;
    preparation?.controller.abort();
  }

  #credentialStatus(): Pick<TokenManagerStatus, 'renewal' | 'reason' | 'retryAfterMs'> {
    const raw = this.#options.tokenProvider.getStatus();
    if (!object(raw)) {
      throw new Error('Invalid credential status');
    }
    const { renewal, reason, retryAfterMs } = raw;
    if (!['ready', 'backoff', 'attention-required', 'stopped'].includes(renewal)
      || (reason !== undefined && !TOKEN_KINDS.includes(reason))
      || (retryAfterMs !== undefined && !duration(retryAfterMs))) {
      throw new Error('Invalid credential status');
    }
    return { renewal, ...(reason === undefined ? {} : { reason }), ...(retryAfterMs === undefined ? {} : { retryAfterMs }) };
  }

  #permitted(): boolean {
    const status = this.#credentialStatus();
    if (status.renewal === 'stopped') {
      this.#terminate('stopped', { kind: 'invalidated' });
      return false;
    }
    if (status.renewal === 'attention-required') {
      this.#cancelPublication();
      // A locally unexpired token is not permission to reauthenticate after terminal renewal failure.
      if (this.#attempt?.session === undefined) {
        this.#terminate('attention-required', { kind: 'token', tokenFailure: status.reason ?? 'reauthorization-required' });
      }
      return false;
    }
    return true;
  }

  #credential(snapshot: CredentialSnapshot): void {
    if (this.#terminal() || !this.#started) {
      return;
    }
    try {
      if (!object(snapshot)) {
        throw new Error('Invalid credential observation');
      }
      const version = snapshot.revision;
      if (version !== undefined && !revision(version)) {
        throw new Error('Invalid credential observation');
      }
      this.#desired = Math.max(this.#desired, version ?? 0);
      if (this.#publication?.volume && (this.#desired > (this.#attempt?.revision ?? 0)
        || snapshot.status.access === 'expired' || snapshot.status.access === 'unavailable')) {
        this.#cancelPublication();
      }
      if (this.#permitted()) {
        this.#kick();
      } else {
        this.#cancelPreparation();
      }
    } catch {
      this.#terminate('attention-required', { kind: 'dependency' });
    }
  }

  #kick(): void {
    if (this.#queued || this.#terminal() || !this.#started) {
      return;
    }
    this.#queued = true;
    void Promise.resolve().then(() => {
      this.#queued = false;
      if (this.#terminal() || this.#options.contextSignal.aborted || this.#alarm || this.#preparation) {
        return;
      }
      if (!this.#permitted()) {
        return;
      }
      const attempt = this.#attempt;
      if (attempt?.session !== undefined && this.#desired > (attempt.revision ?? 0)) {
        this.#prepare(attempt);
      } else if (!attempt) {
        this.#begin();
      }
    }).catch(() => this.#terminate('attention-required', { kind: 'dependency' }));
  }

  #spacing(run: () => void): boolean {
    const now = this.#now();
    if (now === undefined || this.#terminal()) {
      return false;
    }
    const delay = Math.max(0, 10000 - (now - this.#lastConnect));
    if (delay === 0) {
      return true;
    }
    const alarm: Alarm = { run };
    this.#alarm = alarm;
    this.#arm(alarm, now, delay);
    return false;
  }

  #prepare(previous: Attempt): void {
    if (!this.#current(previous) || this.#preparation || !this.#spacing(() => this.#kick())) {
      return;
    }
    const preparation: Preparation = { controller: new AbortController(), target: this.#desired };
    this.#preparation = preparation;
    const current = (): boolean => this.#preparation === preparation && this.#current(previous);
    try {
      const pending = this.#options.tokenProvider.getAccessToken({ signal: preparation.controller.signal });
      void Promise.resolve(pending).then(raw => {
        if (!current()) {
          return;
        }
        if (!this.#permitted() || !current()) {
          this.#cancelPreparation();
          return;
        }
        if (object(raw) && raw.ok === false && object(raw.error) && raw.error.kind === 'backoff') {
          this.#cancelPreparation(); // The manager owns renewal and its next notification.
          return;
        }
        const value = copyToken(raw);
        if (!value) {
          throw new Error('Invalid replacement credential');
        }
        const received = this.#now();
        if (received === undefined || !current()) {
          return;
        }
        if (value.revision < this.#desired) {
          this.#cancelPreparation();
          if (this.#desired > preparation.target && this.#current(previous)) {
            this.#kick(); // One newer notification superseded this acquisition, not a polling loop.
          }
          return;
        }
        if (value.revision <= (previous.revision ?? 0) || value.remainingLifetimeMs < MIN_TOKEN_MS) {
          this.#cancelPreparation();
          return;
        }
        // Do not expose a candidate credential to observers. Recheck authority after every dependency call.
        if (!this.#permitted() || !current()) {
          this.#cancelPreparation();
          return;
        }
        const dispatch = this.#now();
        if (dispatch === undefined || !current()) {
          return;
        }
        if (value.remainingLifetimeMs - (dispatch - received) < MIN_TOKEN_MS) {
          this.#cancelPreparation();
          return;
        }
        this.#cancelPreparation();
        if (!this.#current(previous)) {
          return; // Abort listeners may synchronously stop or invalidate this lifecycle.
        }
        this.#status = { phase: 'connecting', connected: false, replacement: 'proactive' };
        // Revoke old callback authority before publishing the nonterminal transition or closing it.
        previous.retired = true;
        previous.session = undefined;
        this.#cancelPublication();
        this.#notify();
        previous.controller.abort();
        const closed = this.#close(previous.transport);
        previous.transport = undefined;
        if (this.#terminal()) {
          return;
        }
        if (!closed) {
          this.#terminate('attention-required', { kind: 'dependency' });
          return;
        }
        const attempt: Attempt = { controller: new AbortController(), connecting: false,
          revision: value.revision, replacement: 'proactive' };
        this.#attempt = attempt;
        this.#connect(attempt, value.accessToken, value.remainingLifetimeMs, received);
      }).catch(() => {
        if (current()) {
          this.#terminate('attention-required', { kind: 'dependency' });
        }
      });
    } catch {
      if (current()) {
        this.#terminate('attention-required', { kind: 'dependency' });
      }
    }
  }

  #release(): boolean {
    this.#cancelPreparation();
    const attempt = this.#attempt;
    this.#attempt = undefined; // Revoke authority BEFORE abort/close can invoke callbacks.
    this.#cancelPublication();
    const alarm = this.#alarm;
    this.#alarm = undefined;
    cancel(alarm?.cancel);
    if (attempt) {
      attempt.session = undefined;
      const transport = attempt.transport;
      attempt.transport = undefined;
      attempt.controller.abort();
      return this.#close(transport);
    }
    return true;
  }

  #terminate(phase: 'attention-required' | 'stopped', error: MqttLifecycleFailure): void {
    if (this.#status.phase === 'stopped' || (this.#terminal() && phase === 'attention-required')) {
      return;
    }
    const terminal = { phase, connected: false, error };
    this.#status = terminal;
    const unsubscribe = this.#unsubscribe;
    this.#unsubscribe = undefined;
    cancel(unsubscribe);
    this.#options.contextSignal.removeEventListener('abort', this.#onAbort);
    this.#release();
    if (this.#status === terminal) {
      this.#notify();
    }
  }

  #retry(attempt: Attempt, error: MqttLifecycleFailure, minimum = 0): void {
    if (!this.#current(attempt)) {
      return;
    }
    const readyAt = attempt.readyAt;
    // Revoke delivery before clock, jitter or cleanup code can reenter.
    this.#status = { phase: 'waiting-retry', connected: false, error };
    const now = this.#now(); // Observe disconnect before cleanup can consume stability-threshold time.
    if (now === undefined || this.#terminal()) {
      return;
    }
    if (!this.#release()) {
      this.#terminate('attention-required', { kind: 'dependency' });
      return;
    }
    if (this.#terminal()) {
      return;
    }
    try {
      if (!this.#permitted() || this.#terminal()) {
        return;
      }
    } catch {
      this.#terminate('attention-required', { kind: 'dependency' });
      return;
    }
    if (readyAt !== undefined && now - readyAt >= STABLE_MS) {
      this.#step = 0;
    }
    let wait: number;
    try {
      const random = (this.#options.jitter ?? Math.random)();
      if (!Number.isFinite(random) || random < 0 || random > 1) {
        throw new Error('Invalid jitter');
      }
      const base = DELAYS[this.#step];
      wait = Math.max(minimum, Math.min(300000, Math.max(10000, base + Math.round(base * 0.2 * (2 * random - 1)))));
    } catch {
      this.#terminate('attention-required', { kind: 'dependency' });
      return;
    }
    if (this.#terminal()) {
      return;
    }
    this.#step = Math.min(this.#step + 1, DELAYS.length - 1);
    this.#status = { phase: 'waiting-retry', connected: false, error, retryAfterMs: wait };
    const alarm: Alarm = {};
    this.#alarm = alarm;
    this.#notify();
    if (this.#alarm === alarm && !this.#terminal()) {
      this.#arm(alarm, now, wait);
    }
  }

  #arm(alarm: Alarm, start: number, delay: number): void {
    const now = this.#now();
    if (now === undefined || this.#alarm !== alarm || this.#terminal()) {
      return;
    }
    let installing = true;
    try {
      const cleanup = this.#scheduler.schedule(() => {
        if (this.#alarm !== alarm || this.#terminal()) {
          return;
        }
        if (installing) {
          this.#terminate('attention-required', { kind: 'dependency' });
          return;
        }
        // Each one-shot callback is consumed once, even if invoked again by an injected scheduler.
        this.#alarm = undefined;
        const time = this.#now();
        if (time === undefined || this.#terminal()) {
          return;
        }
        if (time - start < delay) {
          const next: Alarm = { run: alarm.run };
          this.#alarm = next;
          this.#arm(next, start, delay);
        } else {
          (alarm.run ?? (() => this.#begin()))();
        }
      }, Math.max(1, Math.min(MAX_TIMER_MS, Math.ceil(delay - (now - start)))));
      installing = false;
      if (typeof cleanup !== 'function') {
        throw new Error('Invalid scheduler');
      }
      if (this.#alarm === alarm && !this.#terminal()) {
        alarm.cancel = cleanup;
      } else {
        cancel(cleanup);
      }
    } catch {
      installing = false;
      this.#terminate('attention-required', { kind: 'dependency' });
    }
  }

  #failure(attempt: Attempt, raw: unknown): void {
    if (!this.#current(attempt)) {
      return;
    }
    try {
      const kind = object(raw) ? MQTT_KINDS.find(k => k === raw.kind) : undefined;
      if (!kind) {
        throw new Error('Invalid transport failure');
      }
      if (kind === 'authentication-refused') {
        const rawOrigin = object(raw) ? raw.origin : undefined;
        const rawCode = object(raw) ? raw.reasonCode : undefined;
        const origin = rawOrigin === 'disconnect' || rawOrigin === 'error' ? rawOrigin : undefined;
        const reasonCode = rawCode === 134 || rawCode === 135 ? rawCode : undefined;
        const error: MqttLifecycleFailure = { kind, ...(origin ? { origin } : {}),
          ...(reasonCode ? { reasonCode } : {}) };
        if (attempt.session !== undefined && origin === 'disconnect' && reasonCode === 135 && !this.#recovery) {
          this.#recovery = { rejected: attempt.revision!, ready: false };
          this.#retry(attempt, error);
        } else {
          this.#terminate('attention-required', error);
        }
      } else if (kind === 'transport' || kind === 'timeout') {
        this.#retry(attempt, { kind });
      } else {
        this.#terminate('attention-required', { kind });
      }
    } catch {
      if (this.#current(attempt)) {
        this.#terminate('attention-required', { kind: 'dependency' });
      }
    }
  }

  #onStatus(attempt: Attempt, raw: MqttStatus): void {
    if (!this.#current(attempt)) {
      return;
    }
    try {
      if (!attempt.connecting || !object(raw)) {
        throw new Error('Invalid transport callback');
      }
      if (raw.phase === 'closed') {
        this.#failure(attempt, raw.error);
      } else if (raw.phase === 'ready') {
        if (attempt.session !== undefined) {
          return;
        }
        const now = this.#now();
        if (now === undefined || !this.#current(attempt)) {
          return;
        }
        try {
          this.#session = nextMqttSession(this.#session);
        } catch {
          this.#terminate('attention-required', { kind: 'generation-exhausted' });
          return;
        }
        attempt.session = this.#session;
        attempt.readyAt = now;
        if (this.#recovery) {
          if (attempt.replacement === 'proactive' && attempt.revision! > (this.#recovery.candidate ?? this.#recovery.rejected)) {
            this.#recovery = undefined; // Only a later ordinary rotation completes a recovery episode.
          } else if (attempt.revision === this.#recovery.candidate) {
            this.#recovery.ready = true;
          }
        }
        this.#status = { phase: 'ready', connected: true, session: attempt.session,
          ...(attempt.replacement ? { replacement: attempt.replacement } : {}) };
        this.#notify(); // 5A drains retained messages immediately after this callback.
        this.#kick(); // Deferred: never replace a session in the middle of its first buffered delivery.
      } else if (!['connecting', 'subscribing'].includes(raw.phase) || attempt.session !== undefined) {
        throw new Error('Invalid transport phase');
      }
    } catch {
      if (this.#current(attempt)) {
        this.#terminate('attention-required', { kind: 'dependency' });
      }
    }
  }

  #onMessage(attempt: Attempt, message: MqttMessage): void {
    if (!this.#current(attempt)) {
      return;
    }
    if (attempt.session === undefined) {
      this.#terminate('attention-required', { kind: 'dependency' });
      return;
    }
    try {
      // 5A owns payload/routing validation; explicitly project its private message contract.
      const delivery = {
        session: attempt.session, routeId: message.routeId, topic: message.topic, payload: message.payload,
        retained: message.retained, qos: message.qos, duplicate: message.duplicate, receivedAtMs: message.receivedAtMs,
      };
      if (this.#current(attempt)) {
        const returned: unknown = this.#options.onMessage(delivery);
        if (returned !== undefined) {
          void Promise.resolve(returned).catch(() => {
            if (this.#current(attempt)) {
              this.#terminate('attention-required', { kind: 'dependency' });
            }
          });
        }
      }
    } catch {
      if (this.#current(attempt)) {
        this.#terminate('attention-required', { kind: 'dependency' });
      }
    }
  }

  #connect(attempt: Attempt, accessToken: string, lifetime: number, received: number): void {
    if (!this.#current(attempt)) {
      return;
    }
    let transport: MqttTransport | undefined;
    try {
      transport = (this.#options.transportFactory ?? createMqttTransport)({
        // Use the coordinator's monotonic time origin for both layers of an absolute deadline.
        ...(this.#options.volume ? {
          clock: { now: () => ({ monotonicMs: this.#clock.now(), wallMs: Date.now() }) }, scheduler: this.#scheduler,
        } : {}),
        onStatus: status => this.#onStatus(attempt, status),
        onMessage: message => this.#onMessage(attempt, message),
      });
      if (!this.#current(attempt)) {
        this.#close(transport);
        return;
      }
      attempt.transport = transport;
      if (!transport || typeof transport.connect !== 'function' || typeof transport.close !== 'function'
        || typeof transport.getStatus !== 'function' || transport.getStatus().phase !== 'idle') {
        throw new Error('Invalid transport');
      }
      const now = this.#now();
      if (now === undefined || !this.#current(attempt)) {
        return;
      }
      if (lifetime - (now - received) < MIN_TOKEN_MS) {
        this.#retry(attempt, { kind: 'insufficient-lifetime' });
        return;
      }
      this.#status = { phase: 'connecting', connected: false,
        ...(attempt.replacement ? { replacement: attempt.replacement } : {}) };
      this.#notify();
      if (!this.#current(attempt)) {
        return;
      }
      if (!this.#permitted() || !this.#current(attempt)) {
        return;
      }
      // Owner callbacks may consume time; never double-count the token acquisition itself.
      const dispatch = this.#now();
      if (dispatch === undefined || !this.#current(attempt)) {
        return;
      }
      if (lifetime - (dispatch - received) < MIN_TOKEN_MS) {
        this.#retry(attempt, { kind: 'insufficient-lifetime' });
        return;
      }
      if (attempt.replacement === 'recovery') {
        if (attempt.revision! <= this.#recoveryFloor) {
          throw new Error('Recovery revision reused');
        }
        this.#recoveryFloor = attempt.revision!;
        this.#recovery!.candidate = attempt.revision;
      }
      this.#lastConnect = dispatch;
      attempt.connecting = true;
      const pending = transport.connect(
        { uuid: this.#options.accountUuid, accessToken }, this.#options.routes, { signal: attempt.controller.signal,
          ...(this.#options.volume ? { volume: this.#volumeChannel(attempt, this.#options.volume) } : {}),
          ...(this.#options.playbackRouteIds?.length ? { playbackRouteIds: this.#options.playbackRouteIds } : {}) },
      );
      void Promise.resolve(pending).then(result => {
        if (!this.#current(attempt)) {
          return;
        }
        if (!object(result) || typeof result.ok !== 'boolean') {
          throw new Error('Invalid transport result');
        }
        if (!result.ok) {
          this.#failure(attempt, result.error);
        } else if (attempt.session === undefined) {
          throw new Error('Missing readiness callback');
        }
      }).catch(() => {
        if (this.#current(attempt)) {
          this.#terminate('attention-required', { kind: 'dependency' });
        }
      });
    } catch {
      if (this.#current(attempt)) {
        this.#terminate('attention-required', { kind: 'dependency' });
      }
    }
  }

  #token(attempt: Attempt, raw: unknown): void {
    if (!this.#current(attempt)) {
      return;
    }
    try {
      if (!object(raw)) {
        throw new Error('Invalid token result');
      }
      if (raw.ok === false && object(raw.error)) {
        const error = raw.error;
        const kind = TOKEN_KINDS.find(k => k === error.kind);
        if (!kind || (error.retryAfterMs !== undefined && !duration(error.retryAfterMs))) {
          throw new Error('Invalid token failure');
        }
        if (kind === 'backoff') {
          this.#retry(attempt, { kind: 'token', tokenFailure: kind }, error.retryAfterMs as number | undefined);
        } else if (kind === 'invalidated') {
          this.#terminate('stopped', { kind: 'invalidated' });
        } else {
          this.#terminate('attention-required', { kind: 'token', tokenFailure: kind });
        }
        return;
      }
      const value = copyToken(raw);
      if (!value) {
        throw new Error('Invalid token result');
      }
      if (!this.#permitted() || !this.#current(attempt)) {
        return;
      }
      if (value.revision < this.#desired) {
        // A provider must not dispatch a credential already known to be superseded.
        this.#retry(attempt, { kind: 'token', tokenFailure: 'backoff' });
        return;
      }
      attempt.revision = value.revision;
      if (this.#recovery && !this.#recovery.ready) {
        if (value.revision <= Math.max(this.#recovery.rejected, this.#recoveryFloor)) {
          this.#status = { phase: 'waiting-retry', connected: false, error: { kind: 'authentication-refused' } };
          this.#release();
          this.#notify();
          return;
        }
        attempt.replacement = 'recovery';
      }
      const received = this.#now();
      if (received === undefined || !this.#current(attempt)) {
        return;
      }
      if (value.remainingLifetimeMs < MIN_TOKEN_MS) {
        this.#retry(attempt, { kind: 'insufficient-lifetime' });
      } else {
        this.#connect(attempt, value.accessToken, value.remainingLifetimeMs, received);
      }
    } catch {
      if (this.#current(attempt)) {
        this.#terminate('attention-required', { kind: 'dependency' });
      }
    }
  }

  #begin(): void {
    if (this.#terminal() || this.#attempt || this.#alarm) {
      return;
    }
    if (this.#options.contextSignal.aborted) {
      this.#onAbort();
      return;
    }
    try {
      if (!this.#permitted() || this.#terminal()) {
        return;
      }
    } catch {
      this.#terminate('attention-required', { kind: 'dependency' });
      return;
    }
    if (this.#recovery && !this.#recovery.ready && this.#desired <= Math.max(this.#recovery.rejected, this.#recoveryFloor)) {
      return; // No polling or grant request while awaiting a genuinely newer revision.
    }
    if (!this.#spacing(() => this.#begin()) || this.#terminal()) {
      return;
    }
    const attempt: Attempt = { controller: new AbortController(), connecting: false };
    this.#attempt = attempt;
    this.#status = { phase: 'acquiring-token', connected: false };
    if (this.#now() === undefined || !this.#current(attempt)) {
      return;
    }
    this.#notify();
    if (!this.#current(attempt)) {
      return;
    }
    try {
      if (!this.#permitted() || !this.#current(attempt)) {
        return;
      }
      // Installed authority precedes invocation, including synchronous/reentrant injected providers.
      const pending = this.#options.tokenProvider.getAccessToken({ signal: attempt.controller.signal });
      void Promise.resolve(pending).then(result => this.#token(attempt, result)).catch(() => {
        if (this.#current(attempt)) {
          this.#terminate('attention-required', { kind: 'dependency' });
        }
      });
    } catch {
      if (this.#current(attempt)) {
        this.#terminate('attention-required', { kind: 'dependency' });
      }
    }
  }

  start(): void {
    if (this.#status.phase === 'idle' && !this.#started) {
      this.#started = true;
      try {
        const unsubscribe = this.#options.tokenProvider.observeCredentials(snapshot => this.#credential(snapshot),
          { signal: this.#options.contextSignal });
        if (typeof unsubscribe !== 'function') {
          throw new Error('Invalid credential subscription');
        }
        if (this.#terminal()) {
          cancel(unsubscribe);
          return;
        }
        this.#unsubscribe = unsubscribe;
        this.#begin();
      } catch {
        this.#terminate('attention-required', { kind: 'dependency' });
      }
    }
  }

  getStatus(): MqttLifecycleStatus {
    return { ...this.#status, ...(this.#status.error ? { error: { ...this.#status.error } } : {}) };
  }

  stop(): void {
    this.#terminate('stopped', { kind: 'stopped' });
  }
}

/**
 * One immutable account context, with logical single-attempt ownership. Uncooperative injected
 * dependencies can remain physically pending after abort; their late results have no authority.
 * Ordinary retries cover transport/timeout, token backoff, and a usable-but-too-short token.
 * A newer adopted access revision prepares a replacement while preserving the current transport.
 * Only post-ready broker DISCONNECT 135 admits revision-gated recovery; no forced renewal.
 */
export function createMqttLifecycle(options: MqttLifecycleOptions): MqttLifecycle {
  try {
    if (!options || typeof options.tokenProvider?.getAccessToken !== 'function'
      || typeof options.tokenProvider.getStatus !== 'function' || typeof options.tokenProvider.observeCredentials !== 'function'
      || (options.volume !== undefined && (!(options.volume instanceof VolumeAuthority) || typeof options.tokenProvider.isCurrentRevision !== 'function'))
      || !text(options.accountUuid)
      || !(options.contextSignal instanceof AbortSignal) || typeof options.onMessage !== 'function'
      || (options.onStatus !== undefined && typeof options.onStatus !== 'function')
      || (options.transportFactory !== undefined && typeof options.transportFactory !== 'function')
      || (options.clock !== undefined && typeof options.clock.now !== 'function')
      || (options.scheduler !== undefined && typeof options.scheduler.schedule !== 'function')
      || (options.jitter !== undefined && typeof options.jitter !== 'function')
      || !Array.isArray(options.routes) || options.routes.length === 0 || options.routes.length > 100) {
      throw new Error('Invalid options');
    }
    const ids = new Set<string>();
    const macs = new Set<string>();
    const routes = options.routes.map(route => {
      if (!route || !text(route.routeId) || !text(route.macAddress) || /[/\\+#]/u.test(route.macAddress)
        || ids.has(route.routeId) || macs.has(route.macAddress.toUpperCase())) {
        throw new Error('Invalid routes');
      }
      ids.add(route.routeId);
      macs.add(route.macAddress.toUpperCase());
      return Object.freeze({ routeId: route.routeId, macAddress: route.macAddress });
    });
    const permissions = options.playbackRouteIds === undefined ? [] : options.playbackRouteIds;
    if (!Array.isArray(permissions) || permissions.length > routes.length || new Set(permissions).size !== permissions.length
      || permissions.some(id => !text(id) || !ids.has(id))) {
      throw new Error('Invalid playback permission');
    }
    return new AccountMqttLifecycle({ ...options, routes: Object.freeze(routes), playbackRouteIds: Object.freeze([...permissions]) });
  } catch {
    throw new TypeError('Invalid MQTT lifecycle options');
  }
}
