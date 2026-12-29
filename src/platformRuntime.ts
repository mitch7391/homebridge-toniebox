import { validAccessoryId } from './deviceCatalogue.js';
import type { ControlLayout, DeviceSettings, PresentationLayout, ProductionPresentation, ProductionReader } from './productionAccessories.js';
import { COMMISSIONING_BUILD } from './toniebox/commissioning.js';
import { performance } from 'node:perf_hooks';
import { createAccountCoordinator } from './toniebox/accountCoordinator.js';
import type { AuthCredentials } from './toniebox/authTypes.js';
import type { AccountCoordinator, CoordinatorResult, CoordinatorStatus, ProductionChange } from './toniebox/accountCoordinatorTypes.js';

export interface PlatformRuntimeOptions {
  /** Trusted construction option only; never read from Homebridge user configuration. */
  readonly enablePlaybackCommands?: boolean;
  readonly coordinatorFactory?: (onStatus: (status: CoordinatorStatus) => void,
    onProductionChange: (notice: ProductionChange) => void, enablePlaybackCommands: boolean) => AccountCoordinator;
  readonly presentationFactory?: (reader: ProductionReader, enablePlaybackCommands: boolean, layout: PresentationLayout) => ProductionPresentation;
  readonly bindCatalogue?: (credentials: AuthCredentials) => void;
  readonly staleCatalogue?: () => void;
  readonly now?: () => number;
  readonly schedule?: (callback: () => void, delayMs: number) => () => void;
  readonly jitter?: () => number;
}
export interface RuntimeLogger {
  debug?(message: string): void;
  info(message: string): void;
  warn(message: string): void;
}
const messages = {
  devices: 'Invalid device settings. Check record identities, controls and Debug values.',
  playbackSwitch: 'Invalid playbackSwitch setting. Playback Switch disabled.',
  volumeSlider: 'Invalid volumeSlider setting. Volume Slider disabled.',
  starting: 'Toniebox backend starting.',
  presentation: 'Toniebox accessory presentation requires attention; backend operation continues.',
  missing: 'Toniebox credentials are not configured; backend inactive.',
  invalid: 'Toniebox credentials are invalid or incomplete; backend inactive.',
  complete: 'Toniebox discovery completed.',
  partial: 'Toniebox discovery incomplete; no automatic rediscovery scheduled.',
  retry: 'Toniebox discovery temporarily unavailable; retry scheduled.',
  authentication: 'Toniebox authentication requires attention.',
  permission: 'Toniebox discovery permission requires attention.',
  attention: 'Toniebox backend requires attention; automatic discovery paused.',
  connected: 'Toniebox production connection established.',
  rotationStarted: 'Toniebox production connection replacing credentials.',
  rotationCompleted: 'Toniebox production credential replacement complete.',
  reconnecting: 'Toniebox production connection retrying.',
  interrupted: 'Toniebox production connection interrupted.',
  productionAttention: 'Toniebox production connection requires attention.',
  experimentalAttention: 'Toniebox experimental connectivity requires attention.',
  shutdown: 'Toniebox backend shutdown.',
} as const;
type Notice = keyof typeof messages;
const reasons = ['complete', 'incomplete', 'transient', 'rate-limited', 'authentication', 'permission', 'invalid-response',
  'deadline', 'token-expired', 'cancelled', 'invalidated', 'stopped', 'clock-invalid', 'dependency', 'not-ready'];
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
  && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
const quietly = (fn: () => void): void => {
  try {
    fn();
  } catch { /* Revoked authority never depends on successful cleanup. */ }
};
const schedule = (fn: () => void, ms: number): (() => void) => {
  const timer = setTimeout(fn, ms); timer.unref(); return () => clearTimeout(timer);
};
interface Flight { controller: AbortController }
interface Alarm { cancel?: () => void }

/** Homebridge lifetime adapter only: all account, routing and MQTT algorithms remain in the coordinator. */
export class PlatformRuntime {
  readonly #layout: PresentationLayout;
  readonly #globalDebug: boolean;
  #invalidDevices = false;
  readonly #invalidControls: (keyof ControlLayout)[] = [];
  readonly #log: RuntimeLogger;
  readonly #options: PlatformRuntimeOptions;
  #credentials?: AuthCredentials;
  #configuration: 'valid' | 'missing' | 'invalid' = 'invalid';
  #launched = false;
  #stopped = false;
  #coordinator?: AccountCoordinator;
  #presentation?: ProductionPresentation;
  #flight?: Flight;
  #alarm?: Alarm;
  #retry = 0;
  #lastTime = 0;
  // Logging correlation only; never owns MQTT attempts or session authority.
  #readySession?: number;
  #rotationSession?: number;
  #lastNotice = new Map<string, Notice>();
  #logged = new Map<Notice, number>();

  constructor(config: unknown, log: RuntimeLogger, options: PlatformRuntimeOptions = {}) {
    this.#log = log; this.#options = { ...options };
    const debug = (source: unknown) => {
      try {
        if (!source || typeof source !== 'object' || !Object.hasOwn(source, 'debug')) {
          return false;
        }
        const value = Reflect.get(source, 'debug');
        if (typeof value === 'boolean') {
          return value;
        }
      } catch { /* Reject untrusted getters. */ }
      this.#invalidDevices = true;
      return false;
    };
    const mode = (config: unknown, key: keyof ControlLayout, fallback: ControlLayout[typeof key]) => {
      try {
        if (!config || typeof config !== 'object' || !Object.hasOwn(config, key)) {
          return fallback;
        }
        const value: unknown = Reflect.get(config, key);
        if (value === 'disabled' || value === 'grouped' || value === 'separate') {
          return value;
        }
      } catch { /* Never log user input or getter errors. */ }
      this.#invalidControls.push(key);
      return 'disabled' as const;
    };
    this.#globalDebug = debug(config);
    const fallback = Object.freeze({
      playbackSwitch: mode(config, 'playbackSwitch', 'grouped'), volumeSlider: mode(config, 'volumeSlider', 'disabled'),
    });
    const devices = new Map<string, DeviceSettings>();
    const off = Object.freeze({ playbackSwitch: 'disabled', volumeSlider: 'disabled', debug: false } as const);
    let invalidCollection = false;
    try {
      if (config && typeof config === 'object' && Object.hasOwn(config, 'devices')) {
        const rows: unknown = Reflect.get(config, 'devices');
        const count = Array.isArray(rows) ? rows.length : -1;
        if (!Array.isArray(rows) || !Number.isSafeInteger(count) || count < 0 || count > 100) {
          invalidCollection = true;
        } else {
          for (let i = 0; i < count; i++) {
            const row: unknown = rows[i];
            let id: unknown;
            try {
              if (row && typeof row === 'object' && !Array.isArray(row) && Object.hasOwn(row, 'accessoryId')) {
                id = Reflect.get(row, 'accessoryId');
              }
            } catch { /* Invalid selector. */ }
            if (!validAccessoryId(id)) {
              this.#invalidDevices = true;
              continue;
            }
            const key = id.toLowerCase();
            if (devices.has(key)) {
              this.#invalidDevices = true;
              devices.set(key, off);
              continue;
            }
            devices.set(key, Object.freeze({
              playbackSwitch: mode(row, 'playbackSwitch', 'grouped'), volumeSlider: mode(row, 'volumeSlider', 'disabled'), debug: debug(row),
            }));
          }
        }
      }
    } catch {
      invalidCollection = true;
    }
    this.#invalidDevices ||= invalidCollection;
    this.#layout = Object.freeze({
      ...fallback,
      ...(devices.size || invalidCollection || this.#globalDebug ? {
        resolve: (uuid: string) => {
          const match = invalidCollection ? off : devices.get(uuid.toLowerCase());
          return { ...(match ?? fallback), debug: this.#globalDebug || match?.debug === true };
        },
      } : {}),
    });
    try {
      if (!config || typeof config !== 'object' || Array.isArray(config)) {
        return;
      }
      const { username, password } = config as { username?: unknown; password?: unknown };
      if (username === undefined && password === undefined) {
        this.#configuration = 'missing';
      } else if (typeof username === 'string' && /\S/u.test(username) && typeof password === 'string' && password.length > 0) {
        this.#credentials = { username, password }; this.#configuration = 'valid';
      }
    } catch { /* Configuration getters cannot escape or expose values. */ }
  }
  #now(): number {
    const now = (this.#options.now ?? (() => performance.now()))();
    if (!finite(now) || now < this.#lastTime) {
      throw new Error('Invalid runtime clock');
    }
    this.#lastTime = now; return now;
  }
  #notice(key: Notice, channel = key as string): void {
    if (this.#stopped && key !== 'shutdown') {
      return;
    }
    if (this.#lastNotice.get(channel) === key) {
      return;
    }
    this.#lastNotice.set(channel, key);
    // Fixed-size key set; flapping logs need no timer and never include dependency metadata.
    let now = this.#lastTime;
    try {
      now = this.#now();
    } catch { /* Logging must not obstruct shutdown. */ }
    const prior = this.#logged.get(key);
    if (prior !== undefined && now - prior < 60000) {
      return;
    }
    this.#logged.set(key, now);
    if (this.#globalDebug && !['volumeSlider', 'playbackSwitch', 'devices', 'presentation'].includes(key)) {
      quietly(() => {
        let count = '';
        if (key === 'complete' || key === 'partial') {
          const size = this.#coordinator?.getProductionInventory?.().devices.length;
          if (typeof size === 'number' && Number.isInteger(size) && size >= 0 && size <= 100) {
            count = ' Production inventory count ' + size + '.';
          }
        }
        void Promise.resolve(this.#log.info('[Toniebox Debug] Account ' + key + '.' + count)).catch(() => undefined);
      });
    }
    try {
      const returned: unknown = key === 'rotationStarted' || key === 'rotationCompleted'
        ? this.#log.debug?.(messages[key]) : ['starting', 'missing', 'complete', 'connected', 'shutdown'].includes(key)
          ? this.#log.info(messages[key]) : this.#log.warn(messages[key]);
      void Promise.resolve(returned).catch(() => undefined);
    } catch { /* Logger failures do not change runtime ownership. */ }
  }
  #fault(): void {
    if (!this.#stopped) {
      this.#notice('attention'); this.stop();
    }
  }
  #status(raw: CoordinatorStatus): void {
    if (this.#stopped) {
      return;
    }
    try {
      if (raw.discovery !== 'complete' || raw.authority !== 'current') {
        quietly(() => this.#options.staleCatalogue?.());
      }
      const production = raw.connections.find(c => c.lane === 'production');
      const status = production?.status;
      const proactive = status?.replacement === 'proactive' && status.error === undefined;
      if (status?.connected === true && status.phase === 'ready') {
        // A repeated old ready notification cannot complete an in-flight replacement.
        if (this.#rotationSession === undefined || (Number.isSafeInteger(status.session) && status.session! > this.#rotationSession)) {
          const completed = this.#rotationSession !== undefined && proactive;
          this.#rotationSession = undefined;
          this.#readySession = Number.isSafeInteger(status.session) && status.session! > 0 ? status.session : undefined;
          this.#notice(completed ? 'rotationCompleted' : 'connected', completed ? 'rotation' : 'production');
        }
      } else if (status?.phase === 'connecting' && status.connected === false && status.session === undefined
        && proactive && this.#readySession !== undefined && this.#lastNotice.get('production') === 'connected') {
        this.#rotationSession = this.#readySession;
        this.#notice('rotationStarted', 'rotation');
      } else {
        const abandoned = this.#rotationSession !== undefined;
        this.#rotationSession = undefined; this.#readySession = undefined;
        this.#lastNotice.delete('rotation');
        if (status?.phase === 'waiting-retry') {
          this.#notice('reconnecting', 'production');
        } else if (status?.phase === 'attention-required') {
          this.#notice('productionAttention', 'production');
        } else if ((production && this.#lastNotice.has('production')) || abandoned) {
          this.#notice('interrupted', 'production');
        }
      }
      if (this.#stopped) {
        return;
      }
      if (raw.experimentalAdmission === 'resource-limit'
        || raw.connections.some(c => c.lane === 'experimental' && c.status.phase === 'attention-required')) {
        this.#notice('experimentalAttention', 'experimental');
      } else {
        this.#lastNotice.delete('experimental');
      }
      if (!this.#stopped && raw.phase === 'attention-required' && raw.connections.length === 0) {
        this.#notice(raw.reason === 'authentication' ? 'authentication' : 'attention');
      }
    } catch {
      this.#fault();
    }
  }
  launch(): void {
    if (this.#launched || this.#stopped) {
      return;
    }
    this.#launched = true;
    if (this.#invalidDevices) {
      this.#notice('devices');
    }
    for (const key of new Set(this.#invalidControls)) {
      this.#notice(key);
    }
    if (!this.#credentials) {
      this.#notice(this.#configuration === 'missing' ? 'missing' : 'invalid'); return;
    }
    try {
      this.#now(); this.#notice('starting');
      if (this.#stopped) {
        return;
      }
      const coordinator = (this.#options.coordinatorFactory ?? ((onStatus, onProductionChange, enablePlaybackCommands) => createAccountCoordinator({
        onStatus, onProductionChange, enablePlaybackCommands,
        ...(COMMISSIONING_BUILD ? { onCommissioning: event => {
          if (!this.#stopped) {
            try {
              void Promise.resolve(this.#log.info('Toniebox commissioning ' + JSON.stringify(event))).catch(() => undefined);
            } catch { /* Passive diagnostics cannot affect ownership. */ }
          }
        } } : {}),
      })))(s => this.#status(s), () => {
        if (!this.#stopped) {
          quietly(() => {
            void Promise.resolve(this.#presentation?.refresh()).catch(() => undefined);
          });
        }
      }, this.#options.enablePlaybackCommands === true);
      if (this.#stopped) {
        quietly(() => coordinator.stop()); return;
      }
      this.#coordinator = coordinator;
      if (this.#options.presentationFactory) {
        try {
          const presentation = this.#options.presentationFactory(coordinator, this.#options.enablePlaybackCommands === true, this.#layout);
          if (this.#stopped) {
            quietly(() => {
              void Promise.resolve(presentation.stop()).catch(() => undefined);
            }); return;
          }
          this.#presentation = presentation;
        } catch {
          // Presentation failure must not change backend authentication or discovery ownership.
          this.#notice('presentation');
        }
      }
      if (COMMISSIONING_BUILD) {
        try {
          void Promise.resolve(this.#log.info('Toniebox commissioning diagnostics active; bounded output.')).catch(() => undefined);
        } catch { /* No operational consequence. */ }
      }
      if (this.#stopped) {
        return;
      }
      const credentials = this.#credentials; this.#credentials = undefined;
      quietly(() => this.#options.bindCatalogue?.(credentials));
      const supplied = coordinator.setCredentials(credentials);
      if (this.#stopped) {
        return;
      }
      if (supplied?.ok !== true) {
        this.#fault(); return;
      }
      this.#dispatch(true);
    } catch {
      this.#fault();
    } finally {
      this.#credentials = undefined;
    }
  }
  #dispatch(initial = false): void {
    if (this.#stopped || this.#flight || this.#alarm) {
      return;
    }
    const flight: Flight = { controller: new AbortController() }; this.#flight = flight;
    try {
      if (initial && this.#coordinator!.start()?.ok !== true) {
        this.#fault(); return;
      }
      if (this.#stopped || this.#flight !== flight) {
        return;
      }
      // start() installs its run synchronously. Join it now, before yielding or observing status.
      const promise = this.#coordinator!.discover({ signal: flight.controller.signal });
      void Promise.resolve(promise).then(result => {
        if (this.#stopped || this.#flight !== flight) {
          return;
        }
        this.#flight = undefined;
        try {
          this.#settled(result);
        } catch {
          this.#fault();
        }
      }, () => {
        if (!this.#stopped && this.#flight === flight) {
          this.#fault();
        }
      });
    } catch {
      this.#fault();
    }
  }
  #settled(result: CoordinatorResult): void {
    const advice = result?.recovery;
    if (!result || typeof result.ok !== 'boolean' || !advice || !reasons.includes(advice.reason)
      || !['complete', 'partial', 'unknown'].includes(advice.coverage)
      || !['retry', 'attention', 'none'].includes(advice.disposition)) {
      this.#notice('attention'); return;
    }
    if (result.ok) {
      if (advice.disposition !== 'none' || (advice.coverage !== 'complete' && advice.coverage !== 'partial')) {
        this.#notice('attention'); return;
      }
      this.#notice(advice.coverage === 'complete' ? 'complete' : 'partial'); return;
    }
    if (advice.disposition === 'attention') {
      this.#notice(advice.reason === 'authentication' ? 'authentication' : advice.reason === 'permission' ? 'permission' : 'attention');
      return;
    }
    if (advice.disposition !== 'retry') {
      return;
    }
    if (!['transient', 'rate-limited', 'authentication', 'deadline', 'token-expired'].includes(advice.reason)
      || advice.coverage === 'complete' || (advice.minimumRetryDelayMs !== undefined && !finite(advice.minimumRetryDelayMs))) {
      this.#notice('attention'); return;
    }
    const random = (this.#options.jitter ?? Math.random)();
    if (!finite(random) || random > 1) {
      throw new Error('Invalid jitter');
    }
    const base = [30000, 120000, 300000, 900000][this.#retry];
    this.#retry = Math.min(3, this.#retry + 1);
    const duration = Math.ceil(Math.max(base * (1 + random * 0.2), advice.minimumRetryDelayMs ?? 0));
    const start = this.#now();
    this.#notice('retry', 'discovery');
    if (!this.#stopped) {
      this.#arm(start, duration);
    }
  }
  #arm(start: number, duration: number): void {
    if (this.#stopped) {
      return;
    }
    // Relative monotonic deadline avoids unsafe start + duration arithmetic for long server delays.
    const remaining = Math.max(0, duration - (this.#now() - start));
    if (remaining === 0) {
      this.#dispatch(); return;
    }
    const alarm: Alarm = {}; this.#alarm = alarm;
    let scheduling = true;
    const cancel = (this.#options.schedule ?? schedule)(() => {
      if (this.#stopped || this.#alarm !== alarm) {
        return;
      }
      if (scheduling) {
        this.#fault(); return;
      }
      this.#alarm = undefined;
      quietly(() => alarm.cancel?.());
      try {
        this.#arm(start, duration);
      } catch {
        this.#fault();
      }
    }, Math.min(2147483647, remaining));
    scheduling = false;
    if (typeof cancel !== 'function') {
      throw new Error('Invalid scheduler');
    }
    alarm.cancel = cancel;
    if (this.#stopped || this.#alarm !== alarm) {
      quietly(cancel);
    }
  }
  stop(): void {
    if (this.#stopped) {
      return;
    }
    this.#stopped = true;
    this.#rotationSession = undefined; this.#readySession = undefined;
    const alarm = this.#alarm, flight = this.#flight, coordinator = this.#coordinator;
    this.#alarm = undefined; this.#flight = undefined; this.#coordinator = undefined; this.#credentials = undefined;
    const presentation = this.#presentation; this.#presentation = undefined;
    quietly(() => {
      void Promise.resolve(presentation?.stop()).catch(() => undefined);
    });
    quietly(() => alarm?.cancel?.());
    quietly(() => flight?.controller.abort());
    quietly(() => coordinator?.stop());
    this.#notice('shutdown');
  }
}
