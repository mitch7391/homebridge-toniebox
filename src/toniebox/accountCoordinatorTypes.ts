import type { PlaybackAction, PlaybackPublishFailure } from './mqttTransportTypes.js';
import type { CommissioningObservation } from './commissioning.js';
import type { AuthClient, AuthCredentials } from './authTypes.js';
import type { DeviceObservation } from './backendState.js';
import type { DiscoveryClient } from './discoveryTypes.js';
import type { MqttLifecycle, MqttLifecycleOptions, MqttLifecycleStatus } from './mqttLifecycleTypes.js';
import type { CompatibilityPolicy, VolumeCapability } from './routingTypes.js';
import type { TokenClock, TokenScheduler } from './tokenManagerTypes.js';

/** Conservative account-wide budget: at most four isolated experiments, plus one production connection.
 * Oversized sets suspend all experiments; never truncate or pick an arbitrary subset. */
export const MAX_EXPERIMENTAL_CONNECTIONS = 4;

export type CoordinatorPhase = 'not-configured' | 'idle' | 'authentication-pending' | 'discovering'
  | 'degraded' | 'connecting' | 'connected' | 'retrying' | 'attention-required' | 'invalidated' | 'stopped';
export type CoordinatorFailure = 'invalid-input' | 'busy' | 'cancelled' | 'not-started' | 'not-configured'
  | 'invalidated' | 'stopped' | 'cooldown' | 'authentication' | 'discovery' | 'dependency' | 'clock-invalid';
/** Advisory metadata for discover() only. Absence never authorises automatic retry. */
export type DiscoveryRecoveryReason = 'complete' | 'incomplete' | 'transient' | 'rate-limited'
  | 'authentication' | 'permission' | 'invalid-response' | 'deadline' | 'token-expired'
  | 'cancelled' | 'invalidated' | 'stopped' | 'clock-invalid' | 'dependency' | 'not-ready';
export type DiscoveryRecovery = {
  readonly coverage: 'complete' | 'partial' | 'unknown';
} & (
  | { readonly disposition: 'retry'; readonly reason: DiscoveryRecoveryReason; readonly minimumRetryDelayMs?: number }
  | { readonly disposition: 'attention' | 'none'; readonly reason: DiscoveryRecoveryReason }
);
export type CoordinatorResult = ({ readonly ok: true } | {
  readonly ok: false; readonly reason: CoordinatorFailure; readonly retryAfterMs?: number;
}) & { readonly recovery?: DiscoveryRecovery };
/** Identifier-free snapshots. Private inventory and observations use separate explicit getters. */
export interface CoordinatorStatus {
  readonly phase: CoordinatorPhase;
  readonly discovery: 'never' | 'running' | 'complete' | 'degraded';
  readonly authority: 'none' | 'current' | 'last-known';
  readonly devices: number;
  /** Independent of production connectivity; cleared when a subsequent plan fits the budget. */
  readonly experimentalAdmission?: 'resource-limit';
  readonly retryAfterMs?: number;
  readonly reason?: CoordinatorFailure;
  readonly connections: readonly { readonly lane: 'production' | 'experimental'; readonly status: MqttLifecycleStatus }[];
}
/** Private integration data, never diagnostic/log data or durable routing permission.
 * Names are last approved plan metadata, not a separately refreshed catalogue. */
export interface ProductionDevice {
  readonly routeId: string;
  readonly macAddress: string;
  readonly displayName?: string;
}
export type ProductionInventory =
  | { readonly authority: 'none'; readonly devices: readonly ProductionDevice[] }
  | { readonly authority: 'current' | 'last-known'; readonly accountUuid: string;
      readonly identitySource: 'uuid'; readonly devices: readonly ProductionDevice[] };
export type ProductionChangeReason = 'inventory' | 'observation' | 'transport' | 'revoked' | 'stopped';
/** Identifier-free refresh hint, not a snapshot or event history. Read current inventory
 * and getDevice() in the callback. Same-turn hints coalesce; obsolete context/session
 * hints are dropped. Accepted unchanged messages still request a refresh.
 * One final stopped hint is permitted; no subsequent notifications are delivered. */
export interface ProductionChange {
  readonly reasons: readonly ProductionChangeReason[];
}

/** Private identity precondition, never diagnostic data. Copied at request admission. */
/** Ephemeral HAP identities. Neither object is a client ID or a transaction identifier. */
export interface CommandOptions {
  /** Stable only within one logical presentation. Never a permission or a scene origin. */
  readonly volumeOwner?: (recipient: object, action: 'volume' | PlaybackAction) => boolean;
  readonly signal?: AbortSignal;
  readonly accessory?: object;
  readonly connection?: object;
}
export interface PlaybackTarget { readonly accountUuid: string; readonly routeId: string; readonly macAddress: string }
export type PlaybackRequestFailure = PlaybackPublishFailure | 'insufficient-state' | 'busy' | 'invalidated' | 'stopped';
export type PlaybackRequestResult = { readonly ok: true; readonly outcome: 'already-satisfied' | 'confirmed' } | {
  readonly ok: false; readonly reason: PlaybackRequestFailure; readonly delivery: 'not-dispatched' | 'uncertain';
};
/** Broker acceptance is recorded separately on failure. Only confirmed means fresh physical evidence. */
export type VolumeRequestResult = Extract<PlaybackRequestResult, { ok: true }>
  | (Extract<PlaybackRequestResult, { ok: false }> & { readonly acknowledged: boolean });
export interface AccountCoordinatorOptions {
  /** Trusted internal transport authorisation only. Absent in ordinary Homebridge operation. */
  readonly volumePermissions?: readonly import('./volumeGrant.js').VolumePermission[];
  /** Trusted internal integration opt-in only. Normal Homebridge construction remains read-only. */
  readonly enablePlaybackCommands?: boolean;
  /** Deferred passive internal observer. Exceptions/rejections are contained; no timers or I/O. */
  readonly onProductionChange?: (notice: ProductionChange) => void;
  /** Explicit passive opt-in; receives only bounded, identifier-free projections. */
  readonly onCommissioning?: (event: CommissioningObservation) => void;
  readonly authClient?: AuthClient;
  readonly discoveryClient?: DiscoveryClient;
  /** Trusted inert factory; callbacks must not begin until start(). */
  readonly lifecycleFactory?: (options: MqttLifecycleOptions) => MqttLifecycle;
  readonly policy?: CompatibilityPolicy;
  readonly onStatus?: (status: CoordinatorStatus) => void;
  readonly clock?: TokenClock;
  readonly scheduler?: TokenScheduler;
}
export interface AccountCoordinator {
  /** Inert. Identical credentials are a no-op; terminal authentication needs deliberate clear first. */
  setCredentials(credentials: AuthCredentials): CoordinatorResult;
  /** Explicit policy update can revoke existing routes, but never grants from an old snapshot. */
  setPolicy(policy?: CompatibilityPolicy): CoordinatorResult;
  /** Non-blocking, idempotent per context; initiates one discovery. No periodic discovery. */
  start(): CoordinatorResult;
  /** Concurrent callers share a run; caller abort cancels only its own wait. */
  discover(options?: { readonly signal?: AbortSignal }): Promise<CoordinatorResult>;
  getStatus(): CoordinatorStatus;
  /** Undefined outside trusted route scope. A hold is presentation-only, never a command grant. */
  getSpeakerVolumePresentation(routeId: string): {
    readonly current: boolean;
    readonly validForMs: number;
    readonly hold?: { readonly order: number; readonly session: number; readonly remainingMs: number };
  } | undefined;
  /** Private normal-speaker control. Absent without trusted Volume permissions. */
  readonly requestSpeakerVolume?: (target: PlaybackTarget, percentage: number,
    options?: CommandOptions) => Promise<VolumeRequestResult>;
  /** Five-second bounded physical-state confirmation; no command queue or replay. */
  requestPlayback(target: PlaybackTarget, action: PlaybackAction,
    options?: CommandOptions): Promise<PlaybackRequestResult>;
  /** Detached, frozen current production authority only. Empty after revocation; excludes experiments.
   * last-known means existing approval retained by reconciliation, never permission inferred from state. */
  getProductionInventory(): ProductionInventory;
  /** Current reference compatibility only. A physical command needs a separate trusted grant. */
  getVolumeCapability(routeId: string): VolumeCapability | undefined;
  getDevice(routeId: string, lane?: 'production' | 'experimental', nowMs?: number): DeviceObservation | undefined;
  /** Revokes context before clearing tokens; both token and discovery cooldowns survive. */
  clear(): void;
  /** Terminal for current context; deliberate clear + credential supply can reauthorise. */
  invalidate(): void;
  /** Permanent and idempotent. */
  stop(): void;
}
