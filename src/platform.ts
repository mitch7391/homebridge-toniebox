import { basename } from 'node:path';
import { DeviceCatalogue } from './deviceCatalogue.js';
import { ProductionAccessories } from './productionAccessories.js';
import type { API, DynamicPlatformPlugin, Logging, PlatformConfig } from 'homebridge';
import { PlatformRuntime } from './platformRuntime.js';
import type { PlatformRuntimeOptions } from './platformRuntime.js';

/** Thin lifecycle adapter; production external presentation has separate ownership. */
export class TonieboxPlatform implements DynamicPlatformPlugin {
  constructor(log: Logging, config: PlatformConfig, api: API, options: PlatformRuntimeOptions = {}) {
    let catalogue: DeviceCatalogue | undefined;
    const runtime = new PlatformRuntime(config, log, { ...options,
      bindCatalogue: credentials => {
        try {
          // Homebridge 2.4 removes _bridge inside its IPC child before constructing plugins.
          const fork = process.connected === true && basename(process.argv[1] ?? '') === 'childBridgeFork.js';
          catalogue = new DeviceCatalogue(api.user.storagePath(), api.user.configPath(), { ...credentials, _bridge: config._bridge, fork });
        } catch { /* UI storage is optional, including in non-UI hosts. */ }
      },
      staleCatalogue: () => {
        void catalogue?.update();
      },
      presentationFactory: options.presentationFactory ?? ((reader, enablePlaybackCommands, layout) =>
        new ProductionAccessories(api, reader, message => log.warn(message), {}, {
          enablePlaybackCommands, layout, diagnostic: message => log.info(message),
          catalogue: devices => {
            if (catalogue && 'getStatus' in reader && typeof reader.getStatus === 'function') {
              const status = reader.getStatus();
              void catalogue.update(status.discovery === 'complete' && status.authority === 'current' ? devices : undefined);
            }
          },
        })),
    });
    api.on('didFinishLaunching', () => runtime.launch());
    api.on('shutdown', () => {
      catalogue?.stop();
      runtime.stop();
    });
  }

  configureAccessory(): void {
    // External accessories are rediscovered, not restored through this bridged-cache callback. Leave cached accessories untouched.
  }
}
