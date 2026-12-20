import type { DeviceObservation } from './backendState.js';
import type { VolumeLevel } from './routingTypes.js';

// Outgoing normal-speaker policy only. Neither telemetry nor a permission list.
const normal = [6, 8, 14, 22, 30, 40, 50, 60, 70, 80, 90, 100] as const;

export interface VolumeTarget {
  readonly level: VolumeLevel;
  readonly percentage: number;
}

export function mapVolume(request: number): VolumeTarget | undefined {
  if (!Number.isInteger(request) || request < normal[0] || request > 100) {
    return undefined;
  }
  for (let i = normal.length - 1; i >= 0; i--) {
    if (normal[i] <= request) {
      return { level: (i + 1) as VolumeLevel, percentage: normal[i] };
    }
  }
}

/** C.1 qualifies both fields together and never advances this order for a duplicate. */
export function exactVolume(observation: DeviceObservation, target: VolumeTarget): number | undefined {
  const reading = observation.state.topics['volume/state']?.value;
  return reading?.level === target.level && reading.hardwarePercentage === target.percentage
    ? observation.volume.livePairOrder : undefined;
}
