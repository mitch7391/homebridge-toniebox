import { HomebridgePluginUiServer } from '@homebridge/plugin-ui-utils';
import process from 'node:process';
import { readCatalogue } from '../dist/deviceCatalogue.js';

export class TonieboxSettings extends HomebridgePluginUiServer {
  constructor() {
    super();
    this.onRequest('/devices', () => readCatalogue(this.homebridgeStoragePath, this.homebridgeConfigPath));
    this.ready();
  }
}

if (process.send) {
  new TonieboxSettings();
}
