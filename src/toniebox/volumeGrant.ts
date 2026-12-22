import type { BackendState } from './backendState.js';
import type { ApprovedRoutePlan, VolumeGrant, VolumeLevel } from './routingTypes.js';
import { normalSpeaker } from './routingPolicy.js';

/** Explicit private construction input. Never read this from Homebridge configuration. */
export type VolumePermission = Pick<VolumeGrant, 'accountUuid' | 'householdId' | 'routeId' | 'macAddress' | 'levels'>;

export function capturePermissions(input: readonly VolumePermission[] | undefined): readonly VolumePermission[] {
  if (input === undefined) {
    return [];
  }
  const rows: readonly VolumePermission[] = structuredClone(input);
  if (!Array.isArray(rows) || rows.length > 100) {
    throw new TypeError();
  }
  const ids = new Set<string>(), macs = new Set<string>();
  for (const row of rows) {
    const { accountUuid, routeId, householdId, macAddress, levels } = row;
    if (Object.keys(row).length !== 5 || [accountUuid, routeId, householdId, macAddress].some(v =>
      typeof v !== 'string' || !v.trim() || v.length > 256)
      || macAddress !== macAddress.toUpperCase() || ids.has(routeId) || macs.has(macAddress)
      || !Array.isArray(levels) || !levels.length || levels.length > 12 || new Set(levels).size !== levels.length
      || [...levels].some(n => !Number.isInteger(n) || n < 1 || n > 12)) {
      throw new TypeError();
    }
    ids.add(routeId);
    macs.add(macAddress);
    Object.freeze(levels);
    Object.freeze(row);
  }
  return Object.freeze(rows);
}

interface Entry {
  readonly grant: VolumeGrant;
  readonly session: number;
  readonly controller: AbortController;
}

/** One private issuer per production backend. Grant object identity is part of the permission. */
export class VolumeAuthority {
  readonly #entries = new Map<string, Entry>();
  readonly #permissions: readonly VolumePermission[];
  readonly #plan: ApprovedRoutePlan;
  readonly #state: BackendState;
  readonly #current: () => boolean;

  constructor(plan: ApprovedRoutePlan, state: BackendState, permissions: readonly VolumePermission[], current: () => boolean) {
    this.#permissions = capturePermissions(permissions);
    this.#plan = plan;
    this.#state = state;
    this.#current = current;
    Object.freeze(this);
  }

  #eligible({ routeId, householdId, accountUuid, macAddress }: VolumePermission): boolean {
    const route = this.#plan.routes.find(r => r.routeId === routeId);
    return this.#current() && this.#plan.lane === 'production'
      && this.#plan.accountUuid === accountUuid && route?.householdId === householdId && route.macAddress === macAddress
      && route.identity.product === normalSpeaker.product && route.identity.generation === normalSpeaker.generation
      && this.#state.getVolumeCapability(routeId) === normalSpeaker;
  }

  /** Installation scope only. Does not confer session, output or level permission. */
  configured(routeId: string): boolean {
    return this.#permissions.some(p => p.routeId === routeId && this.#eligible(p));
  }

  /** Revoke before abort listeners can reenter. Never recycle a grant across sessions or withdrawals. */
  refresh(session?: number): void {
    const retired: AbortController[] = [];
    for (const permission of this.#permissions) {
      const { routeId } = permission;
      const old = this.#entries.get(routeId);
      const eligible = session !== undefined && this.#eligible(permission);
      if (old && (!eligible || old.session !== session)) {
        this.#entries.delete(routeId);
        retired.push(old.controller);
      }
      if (eligible && !this.#entries.has(routeId)) {
        const device = this.#state.getDevice(routeId);
        if (device?.transport.status === 'connected') {
          const grant = Object.freeze({ ...permission, context: this.#plan.context,
            ownerGeneration: device.volume.ownerGeneration, capability: normalSpeaker });
          this.#entries.set(routeId, { grant, session, controller: new AbortController() });
        }
      }
    }
    for (const controller of retired) {
      controller.abort();
    }
  }

  get(routeId: string): VolumeGrant | undefined {
    return this.#current() && this.#state.getVolumeCapability(routeId) === normalSpeaker
      ? this.#entries.get(routeId)?.grant : undefined;
  }

  static signal(owner: VolumeAuthority | undefined, grant: VolumeGrant, level: VolumeLevel, session: number): AbortSignal | undefined {
    if (!owner || !(#entries in owner) || !grant) {
      return undefined;
    }
    const entry = owner.#entries.get(grant.routeId);
    if (entry?.grant === grant && entry.session === session && owner.get(grant.routeId) === grant && grant.levels.includes(level)) {
      return entry.controller.signal;
    }
    return undefined;
  }
}
