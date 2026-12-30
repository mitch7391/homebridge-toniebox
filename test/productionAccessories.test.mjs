import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import http from 'node:http';
import https from 'node:https';
import timers from 'node:timers';
import test from 'node:test';

const { TextEncoder } = globalThis;
const immediate = timers.setImmediate;
const account = 'SYNTHETIC_ACCOUNT_A', mac = 'AA:BB:CC:DD:EE:01';
const device = (routeId = 'SYNTHETIC_ROUTE', macAddress = mac, displayName = 'Private Device') => ({ routeId, macAddress, displayName });
const inventory = (devices = [device()], accountUuid = account, authority = 'current') => ({ authority, accountUuid, identitySource: 'uuid', devices });
const observation = (playback = 'playing', d = device()) => ({
  playback, state: { identity: { id: d.routeId, macAddress: d.macAddress } },
  transport: { status: 'connected', session: 1 }, freshness: { 'playback/state': 'observed' },
});
async function drain() {
  for (let i = 0; i < 40; i++) {
    await Promise.resolve();
  }
}

test('production external SmartSpeaker (real installed HAP, synthetic offline host)', async t => {
  let forbidden = 0;
  const deny = () => {
    forbidden++; throw new Error('Forbidden network, command or polling attempt');
  };
  for (const [object, name] of [[globalThis, 'fetch'], [net.Socket.prototype, 'connect'], [net.Server.prototype, 'listen'],
    [tls, 'connect'], [dgram, 'createSocket'], [http, 'request'], [https, 'request'], [globalThis, 'setInterval'], [timers, 'setInterval']]) {
    t.mock.method(object, name, deny);
  }
  // HAP itself debounces service configuration. No real timer or socket is started.
  const scheduled = new Map();
  const presentationTimers = new Set();
  let allowPresentationTimers = false;
  const schedule = (fn, ms, ...args) => {
    if (ms !== 1000 && !(allowPresentationTimers && Number.isFinite(ms) && ms > 0 && ms <= 10000)) {
      deny();
    }
    const timer = { unref() {
      return timer;
    } };
    scheduled.set(timer, () => fn(...args));
    if (ms !== 1000) {
      presentationTimers.add(timer);
    }
    return timer;
  };
  for (const object of [globalThis, timers]) {
    t.mock.method(object, 'setTimeout', schedule);
    t.mock.method(object, 'clearTimeout', timer => {
      presentationTimers.delete(timer);
      return scheduled.delete(timer);
    });
  }
  syncBuiltinESMExports();
  const root = dirname(dirname(createRequire(import.meta.url).resolve('homebridge')));
  const require = createRequire(join(root, 'package.json'));
  const hapModule = await import(pathToFileURL(require.resolve('@homebridge/hap-nodejs')).href);
  const hap = hapModule.default ?? hapModule;
  const { PlatformAccessory } = await import(pathToFileURL(join(root, 'dist/platformAccessory.js')).href);
  const { HomebridgeAPI } = await import(pathToFileURL(join(root, 'dist/api.js')).href);
  const { ProductionAccessories, productionAccessoryUuid } = await import('../dist/productionAccessories.js');
  const { TonieboxPlatform } = await import('../dist/platform.js');
  const { PlatformRuntime } = await import('../dist/platformRuntime.js');
  const { createAccountCoordinator } = await import('../dist/toniebox/accountCoordinator.js');
  const { Service: S, Characteristic: C, HAPStatus: H } = hap;
  const managers = [];
  t.after(async () => {
    for (const manager of managers) {
      manager.stop();
    }
    for (const [timer, callback] of scheduled) {
      scheduled.delete(timer); callback();
    }
    await new Promise(resolve => immediate(resolve));
    assert.equal(forbidden, 0); assert.equal(scheduled.size, 0);
    t.mock.restoreAll(); syncBuiltinESMExports();
  });
  const setup = (options = {}) => {
    const f = { inventory: inventory(), observation: observation(), published: [], logs: [], reads: [] };
    const api = new EventEmitter();
    Object.assign(api, { hap, platformAccessory: PlatformAccessory,
      publishExternalAccessories(plugin, accessories) {
        HomebridgeAPI.prototype.publishExternalAccessories.call(api, plugin, accessories);
        f.published.push({ plugin, accessories }); return options.publish?.(f);
      }, registerPlatformAccessories: deny, unregisterPlatformAccessories: deny, updatePlatformAccessories: deny });
    f.api = api;
    f.reader = { getProductionInventory: () => options.inventory?.(f) ?? f.inventory,
      getDevice: (id, lane) => {
        f.reads.push([id, lane]); return options.read?.(f) ?? f.observation;
      }, publish: deny };
    f.time = 0; f.jobs = new Set();
    f.timing = { now: () => f.time, schedule: (fn, ms) => {
      const job = { fn, ms }; f.jobs.add(job); return () => f.jobs.delete(job);
    } };
    f.elapse = async ms => {
      f.time += ms; for (const job of [...f.jobs]) {
        f.jobs.delete(job); job.fn();
      } await drain();
    };
    f.manager = new ProductionAccessories(api, f.reader, message => {
      f.logs.push(message); return options.log?.();
    }, f.timing, { enablePlaybackCommands: options.enablePlaybackCommands, layout: options.layout,
      diagnostic: options.diagnostic, catalogue: options.catalogue });
    managers.push(f.manager);
    f.refresh = async () => {
      f.manager.refresh(); await drain();
    };
    f.accessory = (i = 0) => f.published[i].accessories[0];
    f.current = (i = 0) => f.accessory(i).getService(S.SmartSpeaker).getCharacteristic(C.CurrentMediaState);
    return f;
  };
  const unavailable = characteristic => assert.rejects(characteristic.handleGetRequest(), e => e === H.SERVICE_COMMUNICATION_FAILURE);
  const separate = { playbackSwitch: 'separate', volumeSlider: 'separate' };
  const expanded = options => {
    const f = setup({ enablePlaybackCommands: true, layout: separate, ...options });
    f.reader.requestSpeakerVolume = deny;
    f.reader.getSpeakerVolumePresentation = () => ({ current: true, validForMs: 5000 });
    f.observation.volume = { online: true, speaker: false };
    f.observation.state.topics = { 'online-state': { session: 1, value: { onlineState: 'connected' } } };
    return f;
  };
  await t.test('D1 three speaker layouts keep exact roles through rename, absence and replacement', async () => {
    const a = device(), b = device('second', 'AA:BB:CC:DD:EE:02'), c = device('third', 'AA:BB:CC:DD:EE:03', 'Kitchen');
    const primary = d => productionAccessoryUuid({ hap }, account, d.macAddress);
    const extra = (d, role) => hap.uuid.generate(JSON.stringify(['homebridge-toniebox', role, 1, account, d.macAddress]));
    const records = [
      { accessoryId: primary(b), playbackSwitch: 'separate' },
      { accessoryId: primary(c), playbackSwitch: 'disabled', volumeSlider: 'separate' },
      { accessoryId: primary(a), volumeSlider: 'grouped', debug: true },
      { accessoryId: extra(b, 'external-playback-switch'), volumeSlider: 'grouped' },
    ];
    let layout;
    const runtime = new PlatformRuntime({ username: 'PRIVATE', password: 'PRIVATE', devices: records },
      { info() {}, warn() {} }, { coordinatorFactory: () => ({ setCredentials: () => ({ ok: false }), stop() {} }),
        presentationFactory: (_, __, modes) => {
          layout = modes;
          return { stop() {} };
        } });
    runtime.launch(); runtime.stop();
    const reports = [], snapshots = [];
    const f = expanded({ layout, diagnostic: m => reports.push(m), catalogue: list => snapshots.push(list) });
    const byId = id => f.published.flatMap(p => p.accessories).find(accessory => accessory.UUID === id);
    const eligible = f.reader.getSpeakerVolumePresentation;
    f.reader.getSpeakerVolumePresentation = id => id === 'third' ? undefined : eligible(id);
    f.inventory = inventory([a, b, c]);
    await f.refresh();
    assert.deepEqual(snapshots[0].map(d => d.accessoryId), [a, b, c].map(primary));
    assert.equal(f.published.length, 4);
    assert.ok(byId(primary(a)).getService(S.Lightbulb));
    assert.ok(byId(primary(a)).getService(S.Switch));
    assert.equal(byId(primary(b)).getService(S.Lightbulb), undefined);
    assert.ok(byId(extra(b, 'external-playback-switch')).getService(S.Switch));
    assert.equal(byId(primary(c)).getService(S.Switch), undefined);
    assert.equal(byId(extra(c, 'external-volume-slider')), undefined);
    f.reader.getSpeakerVolumePresentation = eligible;
    await f.refresh();
    assert.ok(byId(extra(c, 'external-volume-slider')).getService(S.Lightbulb));
    const initial = byId(primary(a));
    f.inventory = inventory([c, b]); await f.refresh();
    const replacement = device('new', 'AA:BB:CC:DD:EE:04');
    f.inventory = inventory([replacement, c, b, { ...a, displayName: 'PRIVATE_RENAMED' }]);
    await f.refresh();
    assert.equal(byId(primary(a)), initial);
    assert.ok(byId(primary(replacement)).getService(S.Switch));
    assert.equal(byId(primary(replacement)).getService(S.Lightbulb), undefined);
    assert.equal(f.published.length, 6);
    assert.ok(f.published.every(p => p.accessories[0].getService(S.Battery)));
    assert.equal(snapshots.at(-1).at(-1).displayName, 'PRIVATE_RENAMED');
    assert.equal(layout.resolve(productionAccessoryUuid({ hap }, 'other', a.macAddress)).volumeSlider, 'disabled');
    assert.ok(reports.some(m => m.includes('layout Playback grouped, Volume grouped')));
    assert.ok(reports.every(m => m.startsWith('[Toniebox Debug] Device 1 ')));
    assert.doesNotMatch(reports.join(), /PRIVATE|Private|SYNTHETIC|AA:BB|[a-f0-9]{8}-/);
    const count = reports.length;
    for (let i = 0; i < 30; i++) {
      await f.refresh();
    }
    assert.equal(reports.length, count);
  });
  await t.test('D1 catalogue contents cannot enable commands or alter verified publication', async () => {
    const f = expanded({ enablePlaybackCommands: false,
      layout: { resolve: () => ({ playbackSwitch: 'grouped', volumeSlider: 'grouped', debug: true }) },
      diagnostic() {
        throw Error('PRIVATE');
      }, catalogue: devices => {
        devices[0].accessoryId = 'bogus'; devices.push({ displayName: 'untrusted' });
        return { enablePlaybackCommands: true };
      } });
    await f.refresh();
    assert.equal(f.accessory().getService(S.Switch), undefined, 'catalogue must never grant Playback');
    assert.equal(f.accessory().getService(S.Lightbulb), undefined);
    assert.equal(f.accessory().getService(S.SmartSpeaker).testCharacteristic(C.Volume), false);
    assert.equal(f.accessory().UUID, productionAccessoryUuid(f.api, account, mac));
    assert.equal(f.published.length, 1);
  });
  await t.test('F2 lifetime capacity counts actual roles with no arbitrary subset', async () => {
    const f = expanded();
    const devices = Array.from({ length: 34 }, (_, i) => device('R' + i, 'MAC' + i));
    f.inventory = inventory(devices); await f.refresh();
    assert.equal(f.published.length, 0); assert.equal(f.logs.length, 1);
    f.inventory = inventory(devices.slice(0, 33)); await f.refresh();
    assert.equal(f.published.length, 99);
    f.inventory = inventory(devices.slice(-1)); await f.refresh();
    assert.equal(f.published.length, 99); assert.equal(f.logs.length, 1);
  });
  await t.test('F2 stable roles survive rename and route change and exclude obsolete accounts', async () => {
    const f = expanded(), restart = expanded();
    await f.refresh(); await restart.refresh();
    const ids = host => host.published.map(p => p.accessories[0].UUID);
    assert.deepEqual(ids(f), ids(restart));
    for (const [i, key] of ['external-smartspeaker', 'external-playback-switch', 'external-volume-slider'].entries()) {
      assert.equal(f.accessory(i).UUID, hap.uuid.generate(JSON.stringify(['homebridge-toniebox', key, 1, account, mac])));
    }
    const next = device('NEXT', mac.toLowerCase(), 'OTHER');
    f.inventory = inventory([next]); f.observation.state.identity.id = 'NEXT'; await f.refresh();
    assert.deepEqual(ids(f), ids(restart));
    const on = f.accessory(2).getService(S.Lightbulb).getCharacteristic(C.On);
    assert.equal(await on.handleGetRequest({}), true);
    f.inventory = inventory([next], 'OTHER_ACCOUNT'); await f.refresh();
    assert.equal(new Set(ids(f)).size, 6); await unavailable(on);
    f.inventory = inventory([next]); await f.refresh();
    assert.equal(await on.handleGetRequest({}), true);
    assert.equal(f.published.length, 6);
    f.manager.stop(); await unavailable(on);
    const changed = expanded({ layout: { playbackSwitch: 'grouped', volumeSlider: 'disabled' } });
    await changed.refresh(); assert.deepEqual(ids(changed), ids(f).slice(0, 1));
  });
  for (const role of [1, 2]) {
    await t.test('F2 separate publication rejection isolates role ' + role, async () => {
      const f = expanded({ publish(host) {
        if (host.published.length === role + 1) {
          return Promise.reject(Error('PRIVATE'));
        }
      } });
      await f.refresh(); await f.refresh();
      assert.equal(f.published.length, 3); assert.equal(f.logs.length, 1);
      assert.doesNotMatch(f.logs.join(' '), /PRIVATE/);
      await unavailable(f.accessory(role).getService(role === 1 ? S.Switch : S.Lightbulb).getCharacteristic(C.On));
      assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PLAY);
      assert.equal(await f.accessory(3 - role).getService(role === 1 ? S.Lightbulb : S.Switch).getCharacteristic(C.On).handleGetRequest({}), true);
    });
  }
  await t.test('F2 reentrant refresh between role dispatches reserves each identity once', async () => {
    const f = expanded({ publish(host) {
      host.manager.refresh();
    } });
    await f.refresh(); await f.refresh();
    assert.equal(f.published.length, 3);
    assert.equal(new Set(f.published.map(p => p.accessories[0].UUID)).size, 3);
  });
  await t.test('F2 actual platform forwards startup layout to trusted presentation', async () => {
    const f = expanded(); f.manager.stop();
    const api = Object.assign(new EventEmitter(), { hap, platformAccessory: PlatformAccessory, publishExternalAccessories: f.api.publishExternalAccessories });
    const config = { username: 'SYNTHETIC', password: 'SECRET', playbackSwitch: 'separate', volumeSlider: 'disabled' };
    new TonieboxPlatform({ info() {}, warn() {} }, config, api, {
      enablePlaybackCommands: true, coordinatorFactory: (_, change) => ({
        ...f.reader, getSpeakerVolumePresentation: () => undefined,
        setCredentials: () => ({ ok: true }), start() {
          change({ reasons: ['inventory'] }); return { ok: true };
        }, stop() {},
        discover: async () => ({ ok: true, recovery: { coverage: 'complete', disposition: 'none' } }),
      }),
    });
    api.emit('didFinishLaunching'); await drain();
    assert.equal(f.published.length, 2); assert.ok(f.accessory(1).getService(S.Switch));
    api.emit('shutdown');
  });
  const unknown = async characteristic => {
    assert.equal(await characteristic.handleGetRequest(), 3); assert.equal(characteristic.statusCode, H.SUCCESS);
  };

  const batteryObservation = (value, overrides = {}) => ({
    ...observation(), state: { identity: observation().state.identity, batteryChargingSession: 1,
      topics: { 'online-state': { value: { onlineState: 'connected' }, session: 1, retained: false, receivedAtMs: 1 },
        'metrics/battery': { value, session: 1, retained: false, receivedAtMs: 2 } } }, ...overrides,
  });
  const batteryChars = f => {
    const service = f.accessory().getService(S.Battery);
    return [C.BatteryLevel, C.ChargingState, C.StatusLowBattery].map(type => service.getCharacteristic(type));
  };
  for (const [percent, displayed, low] of [[0, 0, 1], [100, 100, 0], [19.8, 20, 1], [20, 20, 1], [20.4, 20, 1], [20.5, 21, 0]]) {
    await t.test('Battery rounded mapping and low threshold: ' + percent, async () => {
      const f = setup(); f.observation = batteryObservation({ percent, status: 'charging' }); await f.refresh();
      const [level, charging, warning] = batteryChars(f);
      assert.equal(await level.handleGetRequest(), displayed);
      assert.equal(await warning.handleGetRequest(), low);
      assert.equal(await charging.handleGetRequest(), C.ChargingState.CHARGING);
      assert.equal(f.accessory().getService(S.Switch), undefined);
    });
  }
  for (const percent of [undefined, -1, 101, NaN, Infinity, '64']) {
    await t.test('Battery invalid percentage is unavailable: ' + String(percent), async () => {
      const f = setup(); f.observation = batteryObservation({ percent, status: 'discharging' }); await f.refresh();
      const [level, charging, low] = batteryChars(f);
      await unavailable(level); await unavailable(low);
      assert.equal(await charging.handleGetRequest(), C.ChargingState.NOT_CHARGING);
    });
  }
  for (const status of [undefined, 'future', 'CHARGING', 'charged']) {
    await t.test('Battery never infers charging: ' + String(status), async () => {
      const f = setup(); f.observation = batteryObservation({ percent: 100, status, raw: 100, current: 1 }); await f.refresh();
      const [level, charging] = batteryChars(f);
      assert.equal(await level.handleGetRequest(), 100); await unavailable(charging);
    });
  }
  for (const mode of ['retained', 'offline', 'unknown', 'transport', 'session', 'barrier']) {
    await t.test('Battery percentage survives but charging loses authority: ' + mode, async () => {
      const f = setup(); f.observation = batteryObservation({ percent: 15, status: 'charging' });
      const o = f.observation;
      if (mode === 'retained') {
        o.state.topics['metrics/battery'].retained = true;
      }
      if (mode === 'offline' || mode === 'unknown') {
        o.state.topics['online-state'].value.onlineState = mode;
      }
      if (mode === 'transport') {
        o.transport.status = 'disconnected';
      }
      if (mode === 'session') {
        o.transport.session = 2;
      }
      if (mode === 'barrier') {
        o.state.batteryChargingSession = undefined;
      }
      await f.refresh(); const [level, charging, low] = batteryChars(f);
      assert.equal(await level.handleGetRequest(), 15); assert.equal(await low.handleGetRequest(), 1);
      await unavailable(charging);
    });
  }
  await t.test('Battery real-HAP independent same-value recovery, events, linking and lifecycle', async () => {
    const f = setup({ enablePlaybackCommands: true }); await f.refresh();
    const a = f.accessory(), service = a.getService(S.Battery), playback = a.getService(S.Switch);
    assert.equal(service.subtype, 'battery'); assert.ok(playback.linkedServices.includes(service));
    assert.equal(a.getService(S.SmartSpeaker).isPrimaryService, true);
    const chars = batteryChars(f), events = chars.map(() => []);
    chars.forEach((c, i) => c.on('change', e => events[i].push(e.newValue)));
    for (const c of chars) {
      await unavailable(c);
    }
    f.observation = batteryObservation({ percent: 64, status: 'charging' }); await f.refresh();
    assert.deepEqual(events, [[64], [1], [0]]);
    await f.refresh(); assert.deepEqual(events, [[64], [1], [0]]);
    f.observation = batteryObservation({ percent: 64 }); await f.refresh(); await unavailable(chars[1]);
    f.observation = batteryObservation({ percent: 64, status: 'charging' });
    assert.equal(await chars[1].handleGetRequest(), 1); // GET clears status before refresh.
    await f.refresh(); assert.deepEqual(events[1], [1, 1]);
    assert.equal(a.getService(S.Battery), service); assert.equal(playback.linkedServices.length, 1);
    f.inventory = inventory([], account, 'last-known'); await f.refresh();
    for (const c of chars) {
      await unavailable(c);
    }
    f.inventory = inventory(); await f.refresh();
    assert.equal(await chars[0].handleGetRequest(), 64);
    f.manager.stop(); for (const c of chars) {
      await unavailable(c);
    }
  });
  for (const [index, name, expected] of [[0, 'BatteryLevel', 20], [2, 'StatusLowBattery', 1]]) {
    await t.test(name + ' emits exactly one same-value recovery after GET clears status', async () => {
      const f = setup(); await f.refresh();
      const characteristic = batteryChars(f)[index], events = [];
      characteristic.on('change', event => events.push(event.newValue));
      f.observation = batteryObservation({ percent: 20 }); await f.refresh();
      assert.deepEqual(events, [expected]);
      f.observation = batteryObservation({ status: 'discharging' }); await f.refresh();
      await unavailable(characteristic); assert.deepEqual(events, [expected]);
      f.observation = batteryObservation({ percent: 20 });
      assert.equal(await characteristic.handleGetRequest(), expected);
      assert.equal(characteristic.statusCode, H.SUCCESS); assert.deepEqual(events, [expected]);
      await f.refresh(); assert.deepEqual(events, [expected, expected]);
      await f.refresh(); assert.deepEqual(events, [expected, expected]);
    });
  }

  for (const kind of ['ordinary', 'recovery', 'unavailable']) {
    await t.test('Battery ' + kind + ' failure is local and rearms same-value recovery', async () => {
      const f = setup({ enablePlaybackCommands: true });
      f.observation = batteryObservation({ percent: 60, status: 'discharging' }); await f.refresh();
      const [level, charging, low] = batteryChars(f);
      const method = kind === 'recovery' ? 'sendEventNotification' : 'updateValue';
      const events = [];
      level.on('change', event => events.push(event.newValue));
      if (kind === 'recovery') {
        f.observation = batteryObservation({ status: 'discharging' }); await f.refresh();
        await unavailable(level);
      }
      const original = level[method]; let failures = 0;
      level[method] = function (value, ...args) {
        if ((value instanceof Error) === (kind === 'unavailable')) {
          failures++; throw new Error('SYNTHETIC');
        }
        return original.call(this, value, ...args);
      };
      f.observation = batteryObservation(kind === 'unavailable' ? { status: 'charging' } : { percent: 15, status: 'charging' });
      await f.refresh(); level[method] = original;
      assert.equal(failures, 1); assert.deepEqual(events, []);
      assert.equal(charging.value, 1); assert.equal(charging.statusCode, H.SUCCESS);
      if (kind === 'unavailable') {
        assert.equal(low.statusCode, H.SERVICE_COMMUNICATION_FAILURE);
      } else {
        assert.equal(low.value, 1); assert.equal(low.statusCode, H.SUCCESS);
        assert.equal(level.statusCode, H.SERVICE_COMMUNICATION_FAILURE);
      }
      assert.equal(f.current().statusCode, H.SUCCESS);
      f.observation = batteryObservation({ percent: 60, status: 'charging' });
      assert.equal(await level.handleGetRequest(), 60);
      await f.refresh(); assert.deepEqual(events, [60]);
      await f.refresh(); assert.deepEqual(events, [60]);
    });
  }

  await t.test('throwing recovery listener cannot undo reentrant shutdown', async () => {
    const f = setup(); await f.refresh(); const chars = batteryChars(f);
    let calls = 0;
    chars[0].once('change', () => {
      calls++; f.manager.stop(); throw new Error('SYNTHETIC');
    });
    f.observation = batteryObservation({ percent: 20, status: 'charging' }); await f.refresh();
    assert.equal(calls, 1);
    for (const c of chars) {
      assert.equal(c.statusCode, H.SERVICE_COMMUNICATION_FAILURE); await unavailable(c);
    }
  });

  await t.test('Battery identity isolation, account replacement and failed publication', async () => {
    const first = device(), second = device('SECOND', 'OTHER_MAC');
    const f = setup({ read: value => {
      const id = value.reads.at(-1)[0], d = id === first.routeId ? first : second;
      const o = batteryObservation({ percent: id === first.routeId ? 20 : 80, status: 'discharging' });
      o.state.identity = { id: d.routeId, macAddress: d.macAddress }; return o;
    } });
    f.inventory = inventory([first, second]); await f.refresh();
    const levels = [0, 1].map(i => f.accessory(i).getService(S.Battery).getCharacteristic(C.BatteryLevel));
    assert.deepEqual(await Promise.all(levels.map(c => c.handleGetRequest())), [20, 80]);
    f.inventory = inventory([second]); await f.refresh();
    await unavailable(levels[0]); assert.equal(await levels[1].handleGetRequest(), 80);
    f.inventory = inventory([second], 'SECOND_ACCOUNT'); await f.refresh();
    await unavailable(levels[1]); assert.equal(f.published.length, 3);
    assert.notEqual(f.accessory(1).UUID, f.accessory(2).UUID);
    const broken = setup({ publish() {
      throw new Error('SYNTHETIC');
    } });
    broken.observation = batteryObservation({ percent: 50, status: 'charging' }); await broken.refresh();
    for (const c of batteryChars(broken)) {
      await unavailable(c);
    }
  });
  await t.test('Battery recovery notification reentrancy cannot resurrect a stopped accessory', async () => {
    const f = setup(); await f.refresh(); const chars = batteryChars(f);
    chars[0].once('change', () => f.manager.stop());
    f.observation = batteryObservation({ percent: 64, status: 'charging' }); await f.refresh();
    for (const c of chars) {
      await unavailable(c); assert.equal(c.statusCode, H.SERVICE_COMMUNICATION_FAILURE);
    }
  });
  await t.test('construction is inert; publication is coalesced, external, primary and minimal', async () => {
    const before = scheduled.size, f = setup(); assert.equal(scheduled.size, before); assert.equal(f.published.length, 0);
    f.manager.refresh(); f.manager.refresh(); await drain();
    assert.equal(f.published.length, 1); assert.equal(f.published[0].plugin, 'homebridge-toniebox');
    const a = f.accessory(), speaker = a.getService(S.SmartSpeaker);
    assert.equal(a.category, hap.Categories.SPEAKER); assert.equal(speaker.isPrimaryService, true);
    assert.deepEqual(a.services.map(s => s.UUID).sort(), [S.AccessoryInformation.UUID, S.SmartSpeaker.UUID, S.Battery.UUID].sort());
    for (const type of [C.Volume, C.Mute, C.AirPlayEnable, C.On]) {
      assert.equal(speaker.testCharacteristic(type), false);
    }
    for (let i = 0; i < 10; i++) {
      await f.refresh();
    }
    assert.equal(f.published.length, 1); assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PLAY);
  });
  await t.test('identity is account and normalised MAC scoped, deterministic across fresh host instances', async () => {
    const f = setup(), g = setup(); await f.refresh(); await g.refresh();
    assert.equal(f.accessory().UUID, g.accessory().UUID);
    assert.equal(productionAccessoryUuid(f.api, account, mac.toLowerCase()), f.accessory().UUID);
    assert.notEqual(productionAccessoryUuid(f.api, 'OTHER', mac), f.accessory().UUID);
    assert.notEqual(productionAccessoryUuid(f.api, account, 'AA:BB:CC:DD:EE:02'), f.accessory().UUID);
    assert.notEqual(productionAccessoryUuid(f.api, 'a,b', 'c'), productionAccessoryUuid(f.api, 'a', 'b,c'));
  });
  await t.test('multiple distinct production devices publish independently', async () => {
    const f = setup(); const second = device('SECOND', 'AA:BB:CC:DD:EE:02'); f.inventory = inventory([device(), second]);
    await f.refresh(); assert.equal(f.published.length, 2); assert.notEqual(f.accessory().UUID, f.accessory(1).UUID);
    assert.ok(f.reads.every(([, lane]) => lane === 'production'));
  });
  await t.test('route, name and household changes do not change identity or duplicate publication', async () => {
    const f = setup(); await f.refresh(); const uuid = f.accessory().UUID;
    const changed = device('NEW_ROUTE', mac, 'New Private Name'); f.inventory = inventory([changed]); f.observation = observation('paused', changed);
    f.observation.state.identity.household = 'OTHER_HOUSEHOLD'; await f.refresh();
    assert.equal(f.published.length, 1); assert.equal(f.accessory().UUID, uuid);
    const name = f.accessory().getService(S.SmartSpeaker).getCharacteristic(C.ConfiguredName);
    assert.equal(await name.handleGetRequest(), 'New Private Name'); assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PAUSE);
  });
  for (const [label, raw] of [
    ['unverified account', { ...inventory(), identitySource: 'id' }], ['missing account', { ...inventory(), accountUuid: undefined }],
    ['missing MAC', inventory([{ routeId: 'A' }])], ['duplicate MAC', inventory([device(), device('SECOND')])],
    ['duplicate route', inventory([device(), device('SYNTHETIC_ROUTE', 'OTHER')])], ['experimental lane', { ...inventory(), authority: 'experimental' }],
    ['empty authority', { authority: 'none', devices: [] }], ['initial last-known', inventory([device()], account, 'last-known')],
  ]) {
    await t.test(label + ' cannot authorise new publication', async () => {
      const f = setup(); f.inventory = raw; await f.refresh(); assert.equal(f.published.length, 0);
    });
  }
  for (const [state, expected] of [['playing', C.CurrentMediaState.PLAY], ['paused', C.CurrentMediaState.PAUSE], ['empty', C.CurrentMediaState.STOP]]) {
    await t.test('backend ' + state + ' maps to established HAP value with change notification', async () => {
      const f = setup(); await f.refresh(); const changes = []; f.current().on('change', e => changes.push(e.newValue));
      f.observation = observation(state); await f.refresh(); assert.equal(await f.current().handleGetRequest(), expected);
      if (state !== 'playing') {
        assert.ok(changes.includes(expected));
      }
      const n = changes.length; await f.refresh(); assert.equal(changes.length, n);
    });
  }
  for (const mode of ['unknown', 'inactive', 'retained', 'last-known', 'disconnected', 'wrong-device']) {
    await t.test(mode + ' state is unavailable, never fabricated playback', async () => {
      const f = setup(); await f.refresh();
      if (['unknown', 'inactive'].includes(mode)) {
        f.observation.playback = mode;
      }
      if (['retained', 'last-known'].includes(mode)) {
        f.observation.freshness['playback/state'] = mode; f.observation.playback = 'unknown';
      }
      if (mode === 'disconnected') {
        f.observation.transport.status = 'disconnected';
      }
      if (mode === 'wrong-device') {
        f.observation.state.identity.macAddress = 'WRONG';
      }
      await f.refresh();
      if (mode === 'wrong-device') {
        await unavailable(f.current());
      } else if (mode === 'disconnected') {
        assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PLAY);
      } else {
        await unknown(f.current());
      }
    });
  }
  await t.test('unknown initial observation has no successful default Playing read', async () => {
    const f = setup(); f.observation = undefined; await f.refresh(); await unknown(f.current());
  });
  await t.test('reconnect remains unavailable until backend supplies fresh accepted playback', async () => {
    const f = setup(); await f.refresh(); f.observation.transport.status = 'disconnected'; await f.refresh();
    assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PLAY);
    f.observation.transport = { status: 'connected', session: 2 }; f.observation.freshness['playback/state'] = 'retained';
    await f.refresh(); assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PLAY);
    f.observation.freshness['playback/state'] = 'observed'; await f.refresh();
    assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PLAY); assert.equal(f.published.length, 1);
  });
  await t.test('empty inventory and retained authority suspend presentation without deleting identity', async () => {
    const f = setup(); await f.refresh(); const old = f.accessory();
    for (const absent of [{ authority: 'none', devices: [] }, inventory([device()], account, 'last-known')]) {
      f.inventory = absent; await f.refresh(); await unavailable(f.current()); assert.equal(f.published.length, 1);
    }
    f.inventory = inventory(); await f.refresh(); assert.equal(f.accessory(), old);
    assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PLAY);
  });
  await t.test('cross-account transfer never repurposes old pairing, including rapid replacement', async () => {
    const f = setup(); await f.refresh(); const old = f.current();
    f.inventory = { authority: 'none', devices: [] }; f.manager.refresh(); f.inventory = inventory([device()], 'SYNTHETIC_ACCOUNT_B');
    await f.refresh(); assert.equal(f.published.length, 2); assert.notEqual(f.accessory().UUID, f.accessory(1).UUID);
    await unavailable(old); assert.equal(await f.current(1).handleGetRequest(), C.CurrentMediaState.PLAY);
  });
  await t.test('media and name writes reject; desired media state is unknown', async () => {
    const f = setup(); await f.refresh(); const speaker = f.accessory().getService(S.SmartSpeaker);
    const target = speaker.getCharacteristic(C.TargetMediaState); await unavailable(target);
    for (const value of [C.TargetMediaState.PLAY, C.TargetMediaState.PAUSE, C.TargetMediaState.STOP]) {
      await assert.rejects(target.handleSetRequest(value), e => e === H.NOT_ALLOWED_IN_CURRENT_STATE);
    }
    await assert.rejects(speaker.getCharacteristic(C.ConfiguredName).handleSetRequest('changed'), e => e === H.NOT_ALLOWED_IN_CURRENT_STATE);
    assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PLAY);
  });
  await t.test('terminal shutdown suppresses queued and late refresh and prevents cached read resurrection', async () => {
    const f = setup(); await f.refresh(); const reading = f.current().handleGetRequest(); f.manager.stop(); await reading;
    // The already-served read was valid, but its completion cannot clear the later terminal HAP error.
    assert.equal(f.current().statusCode, H.SERVICE_COMMUNICATION_FAILURE); await unavailable(f.current());
    f.manager.refresh(); f.manager.stop(); await drain(); assert.equal(f.published.length, 1);
    const g = setup(); g.manager.refresh(); g.manager.stop(); await drain(); assert.equal(g.published.length, 0);
  });
  await t.test('reentrant publication shutdown and notification cannot publish a second device', async () => {
    const f = setup({ publish: value => {
      value.manager.stop(); value.manager.refresh();
    } });
    f.inventory = inventory([device(), device('SECOND', 'OTHER_MAC')]); await f.refresh();
    assert.equal(f.published.length, 1); await unavailable(f.current());
  });
  await t.test('reentrant state read invalidation rejects the old observation', async () => {
    let invalidate = false;
    const f = setup({ read: value => {
      if (invalidate) {
        value.inventory = { authority: 'none', devices: [] }; value.manager.refresh();
      }
      return value.observation;
    } });
    await f.refresh(); invalidate = true; await unavailable(f.current()); await drain();
    assert.equal(f.published.length, 1);
  });
  for (const mode of ['throw', 'reject']) {
    await t.test('publication ' + mode + ' is contained without unsafe duplicate retry', async () => {
      const f = setup({ publish: () => {
        if (mode === 'throw') {
          throw new Error('PRIVATE_EXCEPTION');
        }
        return Promise.reject(new Error('PRIVATE_EXCEPTION'));
      } });
      await f.refresh(); for (let i = 0; i < 5; i++) {
        await f.refresh();
      }
      assert.equal(f.published.length, 1); await unavailable(f.current()); assert.equal(f.logs.length, 1);
      assert.doesNotMatch(JSON.stringify(f.logs), /PRIVATE|SYNTHETIC|AA:BB/);
    });
  }
  await t.test('throwing inventory, observations and logger cannot destabilise other work', async () => {
    let fault = false;
    const f = setup({ inventory: () => {
      if (fault) {
        throw new Error('PRIVATE');
      }
    }, log: () => Promise.reject(new Error('PRIVATE')) });
    await f.refresh(); fault = true; await f.refresh(); await unavailable(f.current());
    fault = false; await f.refresh(); assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PLAY);
    assert.equal(f.published.length, 1);
  });
  await t.test('one API process cannot gain a second publication owner', async () => {
    const f = setup(); await f.refresh(); const other = new ProductionAccessories(f.api, f.reader, () => {});
    other.refresh(); f.manager.stop(); other.refresh(); await drain(); assert.equal(f.published.length, 1);
  });
  await t.test('historical external registry is bounded without arbitrary truncation', async () => {
    const f = setup(); f.inventory = inventory(Array.from({ length: 100 }, (_, i) => device('R' + i, 'MAC' + i)));
    await f.refresh(); assert.equal(f.published.length, 100);
    f.inventory = inventory([device('R0', 'MAC0'), device('NEW', 'NEW_MAC')]); await f.refresh();
    assert.equal(f.published.length, 100); assert.equal(f.logs.length, 1);
  });
  await t.test('platform runtime attaches presentation before startup and disposes it before backend shutdown', async () => {
    const f = setup(), calls = []; f.manager.stop(); // Use a fresh host for the actual platform owner.
    const api = new EventEmitter(); Object.assign(api, { hap, platformAccessory: PlatformAccessory });
    // A fresh host represents a fresh platform lifetime; use only public API methods.
    api.publishExternalAccessories = f.api.publishExternalAccessories;
    let notice;
    const logger = { info() {}, warn() {} };
    const platform = new TonieboxPlatform(logger, { username: 'SYNTHETIC', password: 'SECRET' }, api, {
      coordinatorFactory: (_status, change) => {
        notice = change; return { ...f.reader, setCredentials: () => ({ ok: true }), start() {
          calls.push('start'); change({ reasons: ['inventory'] }); return { ok: true };
        }, discover() {
          calls.push('discover'); return Promise.resolve({ ok: true });
        }, stop() {
          calls.push('stop'); notice({ reasons: ['stopped'] });
        } };
      },
    });
    platform.configureAccessory(Object.freeze({ context: Object.freeze({}) }));
    assert.deepEqual(calls, []); api.emit('didFinishLaunching'); await drain(); assert.equal(f.published.length, 1);
    api.emit('shutdown'); notice({ reasons: ['observation'] }); await drain();
    await unavailable(f.current()); assert.deepEqual(calls, ['start', 'discover', 'stop']);
  });
  for (const [initial, expected] of [[{ tonie: 'SYNTHETIC_CONTENT', paused: false }, C.CurrentMediaState.PLAY],
    [{ tonie: 'SYNTHETIC_CONTENT', paused: true }, C.CurrentMediaState.PAUSE], [{ tonie: null }, C.CurrentMediaState.STOP]]) {
    await t.test('real coordinator retained startup and repeated recovery: ' + expected, async () => {
      const f = setup(); f.manager.stop(); const jobs = new Set(), lifecycles = []; let manager;
      const ok = value => ({ ok: true, value, diagnostics: {
        rejectedEntries: 0, degradedEntries: 0, duplicateEntries: 0, ambiguousRoutingEntries: 0, continuationDetected: false,
      } });
      const coordinator = createAccountCoordinator({
        clock: { now: () => ({ monotonicMs: 0, wallMs: 0 }) }, scheduler: { schedule(fn, ms) {
          const job = { fn, ms }; jobs.add(job); return () => jobs.delete(job);
        } },
        authClient: { login: async () => ({ ok: true, tokens: {
          accessToken: 'SYNTHETIC_ACCESS', refreshToken: 'SYNTHETIC_REFRESH', expiresInSeconds: 300, tokenType: 'Bearer',
        } }), refresh: deny },
        discoveryClient: { getAccount: async () => ok({ id: account, identitySource: 'uuid' }),
          getHouseholds: async () => ok([{ id: 'SYNTHETIC_HOUSE' }]), getTonieboxes: async () => ok([
            { id: 'SYNTHETIC_ROUTE', macAddress: mac, product: 'tb2', generation: 'tng', features: ['playbackControls'] },
            { id: 'EXPERIMENT', macAddress: 'OTHER_MAC', product: 'unknown', generation: 'unknown', features: ['playbackControls'] },
          ]) },
        policy: { rules: [{ product: 'unknown', generation: 'unknown', family: 'unknown', decision: 'experimental',
          protocol: 'ici-seven-state-topics', evidence: 'SYNTHETIC_APPROVAL' }] },
        lifecycleFactory: options => {
          lifecycles.push(options); return {
            start: () => options.onStatus({ phase: 'ready', connected: true, session: 1 }), stop() {}, getStatus: () => ({ phase: 'idle', connected: false }),
          };
        }, onProductionChange: () => manager?.refresh(),
      });
      const host = new EventEmitter(); Object.assign(host, { hap, platformAccessory: PlatformAccessory,
        publishExternalAccessories: f.api.publishExternalAccessories });
      manager = new ProductionAccessories(host, coordinator, () => {}, f.timing); managers.push(manager);
      try {
        coordinator.setCredentials({ username: 'SYNTHETIC', password: 'SECRET' }); coordinator.start(); await coordinator.discover(); await drain();
        assert.equal(lifecycles.length, 2); assert.equal(f.published.length, 1); await unknown(f.current());
        let session = 1;
        const message = (topic, value, retained = false) => lifecycles[0].onMessage({ routeId: 'SYNTHETIC_ROUTE',
          topic: 'external/toniebox/' + mac + '/' + topic, payload: new TextEncoder().encode(JSON.stringify(value)),
          retained, receivedAtMs: 100, session, duplicate: false, qos: 1 });
        message('online-state', { onlineState: 'connected' }, true);
        message('playback/state', initial, true); await drain();
        assert.equal(await f.current().handleGetRequest(), expected); // No live event or physical interaction.
        assert.equal(coordinator.getDevice('SYNTHETIC_ROUTE').freshness['playback/state'], 'retained');
        message('metrics/battery', { percent: 20, status: 'charging' }, true); await drain();
        const [batteryLevel, batteryCharging, batteryLow] = batteryChars(f);
        assert.equal(await batteryLevel.handleGetRequest(), 20); await unavailable(batteryCharging);
        message('metrics/battery', { percent: 20, status: 'charging' }); await drain();
        assert.equal(await batteryCharging.handleGetRequest(), C.ChargingState.CHARGING);
        message('online-state', { onlineState: 'disconnected' });
        message('online-state', { onlineState: 'connected' });
        message('playback/state', initial);
        await drain(); // Intermediate offline state is deliberately hidden from presentation.
        await unavailable(batteryCharging);
        assert.equal(await batteryLevel.handleGetRequest(), 20); assert.equal(await batteryLow.handleGetRequest(), 1);
        message('metrics/battery', { percent: 20, status: 'charging' }, true); await drain();
        await unavailable(batteryCharging);
        message('metrics/battery', { percent: 20, status: 'charging' }); await drain();
        assert.equal(await batteryCharging.handleGetRequest(), C.ChargingState.CHARGING);
        for (session = 2; session <= 4; session++) {
          lifecycles[0].onStatus({ phase: 'connecting', connected: false }); await drain();
          assert.equal(f.jobs.size, 1); const late = [...f.jobs][0].fn;
          f.time += 2000;
          lifecycles[0].onStatus({ phase: 'ready', connected: true, session }); await drain();
          message('playback/state', initial, true); message('online-state', { onlineState: 'connected' }, true); await drain();
          assert.equal(await f.current().handleGetRequest(), expected); assert.equal(f.jobs.size, 0);
          late(); await drain(); assert.equal(await f.current().handleGetRequest(), expected);
          const current = session; session--; message('playback/state', { tonie: null }); session = current; await drain();
          assert.equal(await f.current().handleGetRequest(), expected);
        }
        session = 4;
        message('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: true }); await drain();
        assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PAUSE);
        message('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false }, true); await drain();
        assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PAUSE);
        message('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false }); await drain();
        assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PLAY);
        message('playback/state', { tonie: null }); await drain();
        assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.STOP);
        message('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false }); await drain();
        assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PLAY);
        message('online-state', { onlineState: 'disconnected' }); await drain();
        assert.equal(await f.current().handleGetRequest(), 3);
        message('online-state', { onlineState: 'connected' }, true); await drain();
        assert.equal(await f.current().handleGetRequest(), 3);
        coordinator.invalidate(); await drain(); await unavailable(f.current()); assert.equal(f.published.length, 1);
      } finally {
        manager.stop(); coordinator.stop();
      }
      assert.equal(jobs.size, 0);
    });
  }
  for (const during of [false, true]) {
    await t.test('degraded discovery without intermediate HAP refresh, intervening battery=' + during, async () => {
      const f = setup(); let degraded = false, lane;
      const ok = value => ({ ok: true, value, diagnostics: {
        rejectedEntries: 0, degradedEntries: 0, duplicateEntries: 0, ambiguousRoutingEntries: 0, continuationDetected: false,
      } });
      const coordinator = createAccountCoordinator({
        clock: { now: () => ({ monotonicMs: 0, wallMs: 0 }) }, scheduler: { schedule: () => () => {} },
        authClient: { login: async () => ({ ok: true, tokens: {
          accessToken: 'SYNTHETIC_ACCESS', refreshToken: 'SYNTHETIC_REFRESH', expiresInSeconds: 300, tokenType: 'Bearer',
        } }), refresh: deny },
        discoveryClient: { getAccount: async () => ok({ id: account, identitySource: 'uuid' }),
          getHouseholds: async () => ok([{ id: 'SYNTHETIC_HOUSE' }]),
          getTonieboxes: async () => degraded ? { ...ok([]), diagnostics: { ...ok([]).diagnostics, rejectedEntries: 1 } }
            : ok([{ ...device(), id: device().routeId, product: 'tb2', generation: 'tng', features: ['playbackControls'] }]) },
        lifecycleFactory: options => {
          lane = options;
          return { start: () => options.onStatus({ phase: 'ready', connected: true, session: 1 }),
            stop() {}, getStatus: () => ({ phase: 'idle', connected: false }) };
        },
      });
      // Deliberately deliver only the final refresh. The backend must remember the authority loss.
      f.reader.getProductionInventory = () => coordinator.getProductionInventory();
      f.reader.getDevice = id => coordinator.getDevice(id);
      const send = (topic, value) => lane.onMessage({ routeId: device().routeId, topic: 'external/toniebox/' + mac + '/' + topic,
        payload: new TextEncoder().encode(JSON.stringify(value)), session: 1, retained: false, receivedAtMs: 1, qos: 1, duplicate: false });
      try {
        coordinator.setCredentials({ username: 'SYNTHETIC', password: 'SECRET' }); coordinator.start(); await coordinator.discover();
        const installed = lane;
        send('online-state', { onlineState: 'connected' }); send('metrics/battery', { percent: 64, status: 'charging' });
        await f.refresh(); const [level, charging, low] = batteryChars(f);
        assert.equal(charging.value, 1); assert.equal(charging.statusCode, H.SUCCESS);
        degraded = true; await coordinator.discover();
        assert.equal(coordinator.getProductionInventory().authority, 'last-known');
        if (during) {
          send('metrics/battery', { percent: 15, status: 'charging' });
        }
        degraded = false; await coordinator.discover(); assert.equal(lane, installed);
        assert.equal(coordinator.getProductionInventory().authority, 'current');
        await f.refresh(); assert.equal(charging.statusCode, H.SERVICE_COMMUNICATION_FAILURE);
        assert.equal(await level.handleGetRequest(), during ? 15 : 64); assert.equal(await low.handleGetRequest(), during ? 1 : 0);
        await unavailable(charging);
        send('metrics/battery', { percent: 64, status: 'charging' }); await f.refresh();
        assert.equal(await charging.handleGetRequest(), 1);
        degraded = true; await coordinator.discover(); await f.refresh();
        for (const characteristic of [level, charging, low]) {
          assert.equal(characteristic.statusCode, H.SERVICE_COMMUNICATION_FAILURE); await unavailable(characteristic);
        }
      } finally {
        coordinator.stop();
      }
    });
  }
  await t.test('HAP reads reread backend state even before a deferred refresh hint is processed', async () => {
    const f = setup(); await f.refresh(); f.observation.playback = 'paused';
    assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PAUSE);
    f.inventory = { authority: 'none', devices: [] };
    await unavailable(f.current()); assert.equal(f.published.length, 1);
  });
  await t.test('reentrant refresh hints during publication coalesce without losing the second device', async () => {
    const f = setup({ publish: value => value.manager.refresh() });
    f.inventory = inventory([device(), device('SECOND', 'OTHER_MAC')]); await f.refresh();
    assert.equal(f.published.length, 2); await f.refresh(); assert.equal(f.published.length, 2);
  });
  await t.test('one failed publication cannot prevent unrelated authorised publication', async () => {
    const f = setup({ publish: value => {
      if (value.published.length === 1) {
        throw new Error('PRIVATE');
      }
    } });
    const second = device('SECOND', 'OTHER_MAC'); f.inventory = inventory([device(), second]); f.observation = observation('paused', second);
    await f.refresh(); assert.equal(f.published.length, 2); await unavailable(f.current());
    assert.equal(await f.current(1).handleGetRequest(), C.CurrentMediaState.PAUSE);
  });
  await t.test('queued creation is cancelled by withdrawal before the flush', async () => {
    const f = setup(); f.manager.refresh(); f.inventory = { authority: 'none', devices: [] }; await drain();
    assert.equal(f.published.length, 0);
  });
  await t.test('shutdown reentered from a characteristic notification remains terminal', async () => {
    const f = setup(); await f.refresh(); f.current().on('change', () => f.manager.stop());
    f.observation.playback = 'paused'; await f.refresh();
    assert.equal(f.current().statusCode, H.SERVICE_COMMUNICATION_FAILURE); await unavailable(f.current());
  });
  for (const mode of ['factory-throw', 'factory-stop', 'observer-throw', 'observer-reject']) {
    await t.test('runtime presentation isolation: ' + mode, async () => {
      const calls = []; let runtime, notify;
      runtime = new PlatformRuntime({ username: 'SYNTHETIC', password: 'SECRET' }, { info() {}, warn() {} }, {
        coordinatorFactory: (_status, change) => {
          notify = change;
          return { setCredentials: () => ({ ok: true }), start() {
            calls.push('start'); change({ reasons: ['inventory'] }); return { ok: true };
          }, discover() {
            calls.push('discover'); return Promise.resolve({ ok: true });
          }, stop() {
            calls.push('backend-stop');
          } };
        },
        presentationFactory: () => {
          if (mode === 'factory-throw') {
            throw new Error('PRIVATE');
          }
          if (mode === 'factory-stop') {
            runtime.stop();
          }
          return { refresh() {
            if (mode === 'observer-throw') {
              throw new Error('PRIVATE');
            }
            return Promise.reject(new Error('PRIVATE'));
          }, stop() {
            calls.push('presentation-stop');
          } };
        },
      });
      runtime.launch(); await drain(); runtime.stop(); notify({ reasons: ['observation'] }); await drain();
      if (mode === 'factory-stop') {
        assert.deepEqual(calls, ['backend-stop', 'presentation-stop']);
      } else {
        assert.deepEqual(calls, ['start', 'discover', ...(mode === 'factory-throw' ? [] : ['presentation-stop']), 'backend-stop']);
      }
    });
  }
  await t.test('approved ConfiguredName is populated before external publication', async () => {
    let checked = false;
    const f = setup({ publish: value => {
      const name = value.accessory().getService(S.SmartSpeaker).getCharacteristic(C.ConfiguredName);
      assert.equal(name.value, 'Private Device'); assert.equal(name.statusCode, H.SUCCESS); checked = true;
    } });
    await f.refresh(); assert.equal(checked, true);
    f.inventory = inventory([device('SYNTHETIC_ROUTE', mac, 'Renamed')]); await f.refresh();
    assert.equal(f.accessory().getService(S.SmartSpeaker).getCharacteristic(C.ConfiguredName).value, 'Renamed');
    assert.equal(f.published.length, 1);
  });
  await t.test('standard Identify acknowledges locally without a physical command or state change', async () => {
    const f = setup(); await f.refresh(); const reads = f.reads.length, publications = f.published.length;
    assert.equal(f.accessory().listenerCount('identify'), 0);
    const identify = f.accessory().getService(S.AccessoryInformation).getCharacteristic(C.Identify);
    await identify.handleSetRequest(true);
    assert.equal(f.reads.length, reads); assert.equal(f.published.length, publications);
    assert.equal(f.observation.playback, 'playing'); assert.deepEqual(f.logs, []);
  });
  await t.test('live physical offline pushes UNKNOWN, while retained or old-session offline does not', async () => {
    const f = setup(); await f.refresh(); const changes = []; f.current().on('change', e => changes.push(e.newValue));
    f.observation.playback = 'unknown';
    f.observation.state.topics = { 'online-state': { value: { onlineState: 'disconnected' }, session: 1, retained: true } };
    f.observation.freshness['online-state'] = 'retained'; await f.refresh(); await unknown(f.current());
    f.observation.state.topics['online-state'].retained = false; f.observation.state.topics['online-state'].session = 0;
    f.observation.freshness['online-state'] = 'observed'; await f.refresh(); await unknown(f.current());
    f.observation.state.topics['online-state'].session = 1; await f.refresh();
    assert.equal(await f.current().handleGetRequest(), 3); assert.ok(changes.includes(3));
    assert.equal(f.observation.playback, 'unknown'); assert.equal(f.jobs.size, 0);
    await unavailable(f.accessory().getService(S.SmartSpeaker).getCharacteristic(C.TargetMediaState));
  });
  await t.test('two-second interruption cancels grace on fresh recovery without a false PAUSE', async () => {
    const f = setup(); await f.refresh(); const changes = []; f.current().on('change', e => changes.push(e.newValue));
    f.observation.transport.status = 'disconnected'; await f.refresh(); await f.refresh(); assert.equal(f.jobs.size, 1);
    await f.elapse(2000); assert.equal(f.jobs.size, 1); assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PLAY);
    f.observation = observation(); await f.refresh(); assert.equal(f.jobs.size, 0);
    assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PLAY); assert.ok(!changes.includes(3));
  });
  await t.test('sustained loss pushes UNKNOWN once and retained reconnect cannot revive PLAY', async () => {
    const f = setup(); await f.refresh(); const changes = []; f.current().on('change', e => changes.push(e.newValue));
    f.observation.transport.status = 'disconnected'; await f.refresh(); await f.elapse(10000);
    assert.equal(await f.current().handleGetRequest(), 3); assert.equal(f.jobs.size, 0);
    f.observation = observation('unknown'); f.observation.freshness['playback/state'] = 'retained';
    await f.refresh(); await f.refresh(); assert.equal(await f.current().handleGetRequest(), 3);
    assert.equal(changes.filter(v => v === 3).length, 1);
    f.observation = observation('playing'); await f.refresh(); assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PLAY);
  });
  await t.test('reconnection awaiting fresh evidence preserves original grace deadline', async () => {
    const f = setup(); await f.refresh(); f.observation.transport.status = 'disconnected'; await f.refresh(); await f.elapse(2000);
    f.observation = observation('unknown'); f.observation.freshness['playback/state'] = 'retained'; await f.refresh();
    await f.elapse(8000); assert.equal(await f.current().handleGetRequest(), 3);
  });
  for (const action of ['revoke', 'mismatch', 'invalid', 'stop']) {
    await t.test('grace cleanup and late timer isolation: ' + action, async () => {
      const f = setup(); await f.refresh(); f.observation.transport.status = 'disconnected'; await f.refresh();
      const late = [...f.jobs][0].fn;
      if (action === 'revoke') {
        f.inventory = { authority: 'none', devices: [] };
      }
      if (action === 'mismatch') {
        f.observation.state.identity.macAddress = 'OTHER';
      }
      if (action === 'invalid') {
        f.inventory = {};
      }
      if (action === 'stop') {
        f.manager.stop();
      }
      await f.refresh(); assert.equal(f.jobs.size, 0); f.time = 10000; late(); await drain(); await unavailable(f.current());
    });
  }
  for (const mode of ['clock', 'scheduler', 'synchronous']) {
    await t.test('grace dependency failure stays unavailable: ' + mode, async () => {
      const f = setup(); await f.refresh(); f.observation.transport.status = 'disconnected';
      if (mode === 'clock') {
        f.timing.now = () => NaN;
      }
      if (mode === 'scheduler') {
        f.timing.schedule = () => {
          throw new Error('PRIVATE');
        };
      }
      if (mode === 'synchronous') {
        f.timing.schedule = fn => {
          fn(); return () => {};
        };
      }
      await f.refresh(); await unknown(f.current()); assert.equal(f.jobs.size, 0);
    });
  }
  await t.test('failed cancellation cannot revive a revoked grace callback', async () => {
    const f = setup(); await f.refresh(); let late;
    f.timing.schedule = fn => {
      late = fn; return () => {
        throw new Error('PRIVATE');
      };
    };
    f.observation.transport.status = 'disconnected'; await f.refresh(); f.manager.stop(); f.time = 10000; late();
    await drain(); await unavailable(f.current());
  });
  await t.test('explicit offline is recognised but unsupported online values are not guessed', async () => {
    const f = setup(); await f.refresh(); f.observation.playback = 'unknown';
    f.observation.state.topics = { 'online-state': { value: { onlineState: 'unsupported' }, session: 1, retained: false } };
    f.observation.freshness['online-state'] = 'observed'; await f.refresh(); await unknown(f.current());
    f.observation.state.topics['online-state'].value.onlineState = 'offline'; await f.refresh();
    assert.equal(await f.current().handleGetRequest(), 3);
  });
  await t.test('instance-local UNKNOWN is accepted, notified and advertised without global changes', async () => {
    const f = setup(); await f.refresh(); const c = f.current(), changes = [];
    c.on('change', e => changes.push(e.newValue)); f.observation = observation('unknown'); await f.refresh();
    await unknown(c); assert.ok(changes.includes(3));
    // Synthetic instance ID supplies the offline serializer prerequisite; no server is published.
    c.iid = 1; const wire = await c.toHAP(undefined, false);
    assert.deepEqual(wire['valid-values'], [0, 1, 2, 3, 4, 5]); assert.equal(wire.value, 3);
    assert.deepEqual(new C.CurrentMediaState().props.validValues, [0, 1, 2, 4, 5]);
    assert.equal(C.CurrentMediaState.UNKNOWN, undefined);
    assert.deepEqual(f.accessory().getService(S.SmartSpeaker).getCharacteristic(C.TargetMediaState).props.validValues, [0, 1, 2]);
  });
  for (const [playback, expected] of [['playing', C.CurrentMediaState.PLAY], ['paused', C.CurrentMediaState.PAUSE], ['empty', C.CurrentMediaState.STOP]]) {
    await t.test('successive sessions restore ' + playback + ' and obsolete timers cannot overwrite it', async () => {
      const f = setup(); await f.refresh();
      for (let session = 2; session <= 5; session++) {
        f.observation.transport.status = 'disconnected'; await f.refresh(); const late = [...f.jobs][0].fn;
        f.observation = observation('unknown'); f.observation.transport.session = session;
        f.observation.freshness['playback/state'] = 'last-known'; await f.refresh();
        await f.elapse(10000); await unknown(f.current());
        f.observation = observation(playback); f.observation.transport.session = session; await f.refresh();
        assert.equal(f.jobs.size, 0); late(); await drain();
        assert.equal(await f.current().handleGetRequest(), expected); assert.equal(f.jobs.size, 0);
      }
    });
  }
  await t.test('session replacement without an intermediate hint still has one bounded grace', async () => {
    const f = setup(); await f.refresh(); f.observation = observation('unknown'); f.observation.transport.session = 2;
    await f.refresh(); assert.equal(f.jobs.size, 1); assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PLAY);
    await f.elapse(10000); await unknown(f.current()); assert.equal(f.jobs.size, 0);
  });
  await t.test('cold disconnected startup never fabricates playback during grace', async () => {
    const f = setup(); f.observation = observation('unknown'); f.observation.transport.status = 'disconnected';
    await f.refresh(); await unknown(f.current()); await f.elapse(10000); await unknown(f.current());
  });

  const controls = async (request, extra = {}) => {
    const f = setup({ enablePlaybackCommands: true, ...extra });
    f.observation.state.topics = { 'online-state': { session: 1, value: { onlineState: 'connected' } } };
    f.commands = [];
    f.reader.requestPlayback = (target, action, options) => {
      f.commands.push({ target, action, options }); return request?.(f, target, action, options);
    };
    await f.refresh();
    f.target = () => f.accessory().getService(S.SmartSpeaker).getCharacteristic(C.TargetMediaState);
    return f;
  };
  const defer = () => {
    let resolve, reject;
    const promise = new Promise((a, b) => {
      resolve = a; reject = b;
    });
    return { promise, resolve, reject };
  };
  const rawWrite = (characteristic, value) => new Promise(resolve => characteristic.emit('set', value, resolve));

  await t.test('command opt-in is strict and disabled presentation cannot invoke coordinator', async () => {
    for (const enablePlaybackCommands of [undefined, false, 'true', 1]) {
      const f = await controls(() => {
        throw new Error('Must not invoke');
      }, { enablePlaybackCommands });
      await assert.rejects(f.target().handleSetRequest(C.TargetMediaState.PAUSE), e => e === H.NOT_ALLOWED_IN_CURRENT_STATE);
      assert.equal(f.commands.length, 0); await unavailable(f.target());
    }
  });
  for (const [value, action] of [[C.TargetMediaState.PLAY, 'play'], [C.TargetMediaState.PAUSE, 'pause']]) {
    await t.test('native ' + action + ' forwards current verified identity and waits for confirmation', async () => {
      const pending = defer(), f = await controls(() => pending.promise);
      const expectedUuid = f.accessory().UUID;
      let settled = false;
      const write = f.target().handleSetRequest(value).then(() => {
        settled = true;
      });
      await drain(); assert.equal(settled, false); assert.equal(f.current().value, C.CurrentMediaState.PLAY);
      assert.deepEqual(f.commands[0].target, { accountUuid: account, routeId: 'SYNTHETIC_ROUTE', macAddress: mac });
      assert.equal(f.commands[0].action, action); assert.ok(f.commands[0].options.signal instanceof globalThis.AbortSignal);
      f.observation.playback = action === 'play' ? 'playing' : 'paused'; await f.refresh();
      assert.equal(settled, false); // An observation alone is not coordinator completion.
      pending.resolve({ ok: true, outcome: 'confirmed' }); await write;
      assert.equal(f.target().value, value); assert.equal(f.current().value, value);
      assert.equal(await f.target().handleGetRequest(), value); assert.equal(f.accessory().UUID, expectedUuid);
      assert.deepEqual(f.accessory().services.map(x => x.UUID).sort(),
        [S.AccessoryInformation.UUID, S.SmartSpeaker.UUID, S.Switch.UUID, S.Battery.UUID].sort());
      assert.equal(f.jobs.size, 0);
    });
  }
  await t.test('already-satisfied coordinator completion succeeds without inventing physical changes', async () => {
    const f = await controls(() => ({ ok: true, outcome: 'already-satisfied' }));
    await f.target().handleSetRequest(C.TargetMediaState.PLAY);
    assert.equal(f.current().value, C.CurrentMediaState.PLAY); assert.equal(f.commands.length, 1);
  });
  await t.test('STOP and malformed values reject without coordinator calls', async () => {
    const f = await controls();
    assert.equal(await rawWrite(f.target(), C.TargetMediaState.STOP), H.NOT_ALLOWED_IN_CURRENT_STATE);
    for (const value of [null, undefined, '0', true, -1, 3, NaN, Infinity, 0.5, {}]) {
      assert.equal(await rawWrite(f.target(), value), H.INVALID_VALUE_IN_REQUEST);
    }
    assert.equal(f.commands.length, 0);
  });
  await t.test('pending and callback-reentrant writes are busy; latest observation wins HAP cache', async () => {
    const pending = defer(), f = await controls(() => pending.promise);
    const first = f.target().handleSetRequest(C.TargetMediaState.PAUSE);
    await assert.rejects(f.target().handleSetRequest(C.TargetMediaState.PLAY), e => e === H.RESOURCE_BUSY);
    let nested;
    f.target().on('change', event => {
      if (event.reason === 'write') {
        nested = rawWrite(f.target(), C.TargetMediaState.PLAY);
      }
    });
    // Confirmation can be followed by an independent physical change before HAP acknowledges.
    f.observation.playback = 'playing'; pending.resolve({ ok: true, outcome: 'confirmed' }); await first;
    assert.equal(await nested, H.RESOURCE_BUSY); assert.equal(f.commands.length, 1);
    assert.equal(f.target().value, C.TargetMediaState.PLAY); assert.equal(f.current().value, C.CurrentMediaState.PLAY);
  });
  for (const [reason, delivery, expected] of [
    ['timeout', 'uncertain', H.SERVICE_COMMUNICATION_FAILURE], ['interrupted', 'uncertain', H.SERVICE_COMMUNICATION_FAILURE],
    ['busy', 'not-dispatched', H.RESOURCE_BUSY], ['capacity', 'not-dispatched', H.RESOURCE_BUSY],
    ['insufficient-state', 'not-dispatched', H.NOT_ALLOWED_IN_CURRENT_STATE],
    ['invalid-input', 'not-dispatched', H.INVALID_VALUE_IN_REQUEST], ['not-authorised', 'not-dispatched', H.SERVICE_COMMUNICATION_FAILURE],
    ['busy', 'uncertain', H.SERVICE_COMMUNICATION_FAILURE],
  ]) {
    await t.test('sanitised native failure: ' + reason + '/' + delivery, async () => {
      const f = await controls(() => ({ ok: false, reason, delivery }));
      await assert.rejects(f.target().handleSetRequest(C.TargetMediaState.PAUSE), e => e === expected);
      assert.equal(f.current().value, C.CurrentMediaState.PLAY); assert.equal(f.commands.length, 1);
      assert.deepEqual(f.logs, []);
    });
  }
  for (const mode of ['throw', 'reject', 'malformed', 'puback']) {
    await t.test('dependency failure never reports success: ' + mode, async () => {
      const f = await controls(() => {
        if (mode === 'throw') {
          throw new Error('PRIVATE');
        }
        if (mode === 'reject') {
          return Promise.reject(new Error('PRIVATE'));
        }
        return mode === 'puback' ? { ok: true, acknowledgement: 'broker' } : null;
      });
      await assert.rejects(f.target().handleSetRequest(C.TargetMediaState.PAUSE), e => e === H.SERVICE_COMMUNICATION_FAILURE);
      assert.deepEqual(f.logs, []); assert.equal(f.commands.length, 1);
    });
  }
  for (const mode of ['shutdown', 'revocation', 'account', 'route', 'last-known']) {
    await t.test('pending write cancelled once on ' + mode + '; late success is inert', async () => {
      const pending = defer(), f = await controls(() => pending.promise); let count = 0, status;
      f.target().emit('set', C.TargetMediaState.PAUSE, error => {
        count++; status = error;
      });
      if (mode === 'shutdown') {
        f.manager.stop();
      } else {
        f.inventory = mode === 'revocation' ? { authority: 'none', devices: [] }
          : mode === 'account' ? inventory([device()], 'OTHER_ACCOUNT')
            : mode === 'route' ? inventory([device('OTHER_ROUTE')]) : inventory([device()], account, 'last-known');
        f.manager.refresh();
      }
      await drain(); assert.equal(count, 1); assert.equal(status, H.SERVICE_COMMUNICATION_FAILURE);
      assert.equal(f.commands[0].options.signal.aborted, true);
      pending.resolve({ ok: true, outcome: 'confirmed' }); await drain(); assert.equal(count, 1);
      await unavailable(f.target()); assert.equal(f.jobs.size, 0);
    });
  }
  await t.test('throwing callback completes once and releases the busy guard', async () => {
    const f = await controls(() => ({ ok: true, outcome: 'confirmed' })); let count = 0;
    f.target().emit('set', C.TargetMediaState.PAUSE, () => {
      count++; throw new Error('PRIVATE');
    });
    await drain(); assert.equal(count, 1);
    await f.target().handleSetRequest(C.TargetMediaState.PLAY); assert.equal(f.commands.length, 2);
  });
  await t.test('transport display grace retains feedback but never grants command authority', async () => {
    const f = await controls(() => ({ ok: false, reason: 'not-ready', delivery: 'not-dispatched' }));
    f.observation.transport.status = 'disconnected'; f.observation.playback = 'unknown'; await f.refresh();
    assert.equal(f.current().value, C.CurrentMediaState.PLAY); assert.equal(await f.target().handleGetRequest(), C.TargetMediaState.PLAY);
    await assert.rejects(f.target().handleSetRequest(C.TargetMediaState.PAUSE), e => e === H.SERVICE_COMMUNICATION_FAILURE);
    assert.equal(f.commands.length, 1); // Coordinator, never the grace display, decides admission.
    f.manager.stop(); assert.equal(f.jobs.size, 0);
  });

  await t.test('abort cleanup revocation cannot turn a completed result into obsolete HAP success', async () => {
    const f = await controls((_f, _target, _action, options) => {
      options.signal.addEventListener('abort', () => {
        f.inventory = { authority: 'none', devices: [] };
      });
      return { ok: true, outcome: 'confirmed' };
    });
    await assert.rejects(f.target().handleSetRequest(C.TargetMediaState.PAUSE), e => e === H.SERVICE_COMMUNICATION_FAILURE);
    await unavailable(f.target());
  });
  await t.test('publication reentrancy cannot dispatch before the accessory is published', async () => {
    let rejected;
    const f = await controls(() => ({ ok: true, outcome: 'confirmed' }), { publish(host) {
      rejected = rawWrite(host.accessory().getService(S.SmartSpeaker).getCharacteristic(C.TargetMediaState), C.TargetMediaState.PLAY);
    } });
    assert.equal(await rejected, H.SERVICE_COMMUNICATION_FAILURE); assert.equal(f.commands.length, 0);
  });
  for (const enabled of [false, true]) {
    await t.test('platform native writes compose with real coordinator, enabled=' + enabled, async subtest => {
      const f = setup(); f.manager.stop(); const jobs = new Set(), calls = [];
      let coordinator, lane, status = { phase: 'idle', connected: false }, now = 0;
      // Use the same controlled clock for the real presentation. Fractional process time can
      // make ceil((now + 10000) - now) exceed the fixture's strict 10000 ms timer ceiling.
      subtest.mock.method(globalThis.performance, 'now', () => now);
      const ok = value => ({ ok: true, value, diagnostics: {
        rejectedEntries: 0, degradedEntries: 0, duplicateEntries: 0, ambiguousRoutingEntries: 0, continuationDetected: false,
      } });
      const host = new EventEmitter(); Object.assign(host, { hap, platformAccessory: PlatformAccessory,
        publishExternalAccessories: f.api.publishExternalAccessories });
      const platform = new TonieboxPlatform({ info(message) {
        f.logs.push(message);
      }, warn(message) {
        f.logs.push(message);
      } },
      { username: 'SYNTHETIC', password: 'SECRET', enablePlaybackCommands: true }, host, {
        enablePlaybackCommands: enabled,
        coordinatorFactory: (onStatus, onProductionChange, permission) => {
          assert.equal(permission, enabled);
          coordinator = createAccountCoordinator({ enablePlaybackCommands: permission, onStatus, onProductionChange,
            clock: { now: () => ({ monotonicMs: now, wallMs: now }) }, scheduler: { schedule(fn, ms) {
              const job = { fn, ms }; jobs.add(job); return () => jobs.delete(job);
            } },
            authClient: { login: async () => ({ ok: true, tokens: {
              accessToken: 'SYNTHETIC_ACCESS', refreshToken: 'SYNTHETIC_REFRESH', expiresInSeconds: 300, tokenType: 'Bearer',
            } }), refresh: deny },
            discoveryClient: { getAccount: async () => ok({ id: account, identitySource: 'uuid' }),
              getHouseholds: async () => ok([{ id: 'SYNTHETIC_HOUSE' }]), getTonieboxes: async () => ok([
                { id: 'SYNTHETIC_ROUTE', macAddress: mac, product: 'tb2', generation: 'tng', features: ['playbackControls'] },
              ]) },
            lifecycleFactory: options => {
              lane = options; return { start() {
                status = { phase: 'ready', connected: true, session: 1 }; options.onStatus(status);
              }, stop() {}, getStatus: () => status,
              publishPlayback(routeId, action, opts) {
                calls.push({ routeId, action, opts }); return Promise.resolve({ ok: true, acknowledgement: 'broker' });
              } };
            },
          }); return coordinator;
        },
      });
      const message = (topic, payload, retained = false) => lane.onMessage({ routeId: 'SYNTHETIC_ROUTE',
        topic: 'external/toniebox/' + mac + '/' + topic, payload: new TextEncoder().encode(JSON.stringify(payload)),
        session: status.session, retained, duplicate: false, qos: 1, receivedAtMs: ++now });
      allowPresentationTimers = enabled;
      try {
        platform.configureAccessory(); host.emit('didFinishLaunching'); await drain(); await coordinator.discover(); await drain();
        message('online-state', { onlineState: 'connected' });
        message('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false }); await drain();
        assert.equal(f.published.length, 1, JSON.stringify({ logs: f.logs, status: coordinator.getStatus(), inventory: coordinator.getProductionInventory() }));
        const target = f.accessory().getService(S.SmartSpeaker).getCharacteristic(C.TargetMediaState);
        if (!enabled) {
          await assert.rejects(target.handleSetRequest(C.TargetMediaState.PAUSE), e => e === H.NOT_ALLOWED_IN_CURRENT_STATE);
          assert.equal(calls.length, 0); assert.deepEqual(lane.playbackRouteIds ?? [], []);
        } else {
          const on = f.accessory().getService(S.Switch).getCharacteristic(C.On);
          message('playback/state', { tonie: null }); await drain();
          assert.equal(coordinator.getDevice('SYNTHETIC_ROUTE').playback, 'empty');
          assert.equal(await on.handleGetRequest(), false);
          for (const [characteristic, value] of [[on, true], [on, false], [target, C.TargetMediaState.PLAY], [target, C.TargetMediaState.PAUSE]]) {
            await assert.rejects(characteristic.handleSetRequest(value), e => e === H.NOT_ALLOWED_IN_CURRENT_STATE);
            assert.equal(calls.length, 0); assert.equal(on.value, false); assert.equal(on.statusCode, H.SUCCESS);
            assert.equal(target.value, C.TargetMediaState.STOP); assert.equal(f.current().value, C.CurrentMediaState.STOP);
          }
          // These flags remain inactive, not empty/Off. The real backend supplies the interpretation.
          for (const flag of ['blocked', 'downloading', 'ended']) {
            message('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false, [flag]: true }); await drain();
            assert.equal(coordinator.getDevice('SYNTHETIC_ROUTE').playback, 'inactive');
            assert.equal(await on.handleGetRequest(), false);
            await unavailable(target);
          }
          message('playback/state', { tonie: null }); await drain();
          status = { phase: 'ready', connected: true, session: 2 }; lane.onStatus(status);
          message('online-state', { onlineState: 'connected' });
          assert.equal(coordinator.getDevice('SYNTHETIC_ROUTE').playback, 'unknown');
          const retainedRead = on.handleGetRequest(); // Last confirmed Off; not new-session command evidence.
          message('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false });
          assert.equal(await retainedRead, false); await drain();
          await target.handleSetRequest(C.TargetMediaState.PLAY); assert.equal(calls.length, 0); // Real no-op admission.
          let settled = false;
          const pause = f.accessory().getService(S.Switch).getCharacteristic(C.On).handleSetRequest(false).then(() => {
            settled = true;
          });
          await drain(); assert.equal(calls.length, 1); assert.equal(settled, false); // PUBACK alone is insufficient.
          // A Battery notification and its fallback may both fail while the real coordinator awaits evidence.
          const [level, charging, low] = batteryChars(f);
          let failures = 0;
          const notify = level.sendEventNotification, update = level.updateValue;
          level.sendEventNotification = level.updateValue = () => {
            failures++; throw new Error('SYNTHETIC');
          };
          message('metrics/battery', { percent: 15, status: 'charging' }); await drain();
          level.sendEventNotification = notify; level.updateValue = update;
          assert.equal(failures, 2); assert.equal(settled, false); assert.equal(calls[0].opts.signal.aborted, false);
          assert.equal(charging.value, 1); assert.equal(low.value, 1);
          for (const characteristic of [f.current(), target, on]) {
            assert.equal(characteristic.statusCode, H.SUCCESS);
          }
          assert.equal(on.value, true); assert.equal(target.value, C.TargetMediaState.PLAY);
          assert.equal(f.current().value, C.CurrentMediaState.PLAY);
          message('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: true }); await pause; await drain();
          assert.equal(f.current().value, C.CurrentMediaState.PAUSE); assert.equal(target.value, C.TargetMediaState.PAUSE);
          const timed = assert.rejects(target.handleSetRequest(C.TargetMediaState.PLAY), e => e === H.SERVICE_COMMUNICATION_FAILURE);
          await drain(); now += 5000;
          for (const job of [...jobs]) {
            if (job.ms <= 5000) {
              job.fn();
            }
          }
          await timed; assert.equal(calls.length, 2);
          const interrupted = assert.rejects(f.accessory().getService(S.Switch).getCharacteristic(C.On).handleSetRequest(true),
            e => e === H.SERVICE_COMMUNICATION_FAILURE);
          await drain(); coordinator.setCredentials({ username: 'SYNTHETIC_REPLACEMENT', password: 'OTHER_SECRET' });
          await interrupted; assert.equal(calls.length, 3);
          await assert.rejects(target.handleSetRequest(C.TargetMediaState.PLAY), e => e === H.SERVICE_COMMUNICATION_FAILURE);
          assert.equal(calls.length, 3); // No replay across credential replacement.
        }
      } finally {
        allowPresentationTimers = false;
        host.emit('shutdown'); coordinator?.stop();
      }
      assert.equal(presentationTimers.size, 0);
      assert.equal(jobs.size, 0);
    });
  }

  await t.test('reentrant request getter revokes dispatch and immediate callback errors are contained', async () => {
    const f = await controls(); let dispatched = 0, count = 0;
    Object.defineProperty(f.reader, 'requestPlayback', { get() {
      f.manager.stop(); return () => {
        dispatched++; return { ok: true, outcome: 'confirmed' };
      };
    } });
    assert.doesNotThrow(() => f.target().emit('set', C.TargetMediaState.PLAY, status => {
      count++; assert.equal(status, H.SERVICE_COMMUNICATION_FAILURE); throw new Error('PRIVATE');
    }));
    await drain(); assert.equal(count, 1); assert.equal(dispatched, 0);
    assert.doesNotThrow(() => f.target().emit('set', C.TargetMediaState.STOP, () => {
      throw new Error('PRIVATE');
    }));
  });

  const switchOn = f => f.accessory().getService(S.Switch).getCharacteristic(C.On);
  await t.test('Playback Switch identity is stable and disabled composition remains unchanged', async () => {
    const f = await controls(), uuid = f.accessory().UUID, service = f.accessory().getService(S.Switch);
    assert.equal(service.displayName, 'Playback'); assert.equal(service.subtype, 'playback');
    for (let i = 0; i < 5; i++) {
      await f.refresh();
    }
    assert.equal(f.published.length, 1); assert.equal(f.accessory().UUID, uuid);
    assert.equal(f.accessory().getService(S.Switch), service); assert.equal(f.accessory().getService(S.SmartSpeaker).isPrimaryService, true);
    const disabled = setup(); await disabled.refresh(); assert.equal(disabled.accessory().getService(S.Switch), undefined);
  });
  for (const state of ['playing', 'paused', 'empty', 'unknown', 'inactive']) {
    await t.test('Switch authoritative read: ' + state, async () => {
      const f = await controls(); f.observation.playback = state; await f.refresh();
      if (['playing', 'paused', 'empty', 'inactive'].includes(state)) {
        assert.equal(await switchOn(f).handleGetRequest(), state === 'playing');
      } else {
        await unavailable(switchOn(f));
      }
      assert.equal(f.commands.length, 0);
    });
  }
  for (const viaSwitch of [true, false]) {
    await t.test('shared pending ownership and callback reconciliation, switch first=' + viaSwitch, async () => {
      const pending = defer(), f = await controls(() => pending.promise), on = switchOn(f);
      const first = viaSwitch ? on : f.target(), other = viaSwitch ? f.target() : on;
      const write = first.handleSetRequest(viaSwitch ? false : C.TargetMediaState.PAUSE);
      await assert.rejects(other.handleSetRequest(viaSwitch ? C.TargetMediaState.PLAY : true), e => e === H.RESOURCE_BUSY);
      assert.equal(on.value, true); assert.equal(f.commands.length, 1); assert.equal(f.commands[0].action, 'pause');
      let nested;
      first.on('change', event => {
        if (event.reason === 'write') {
          nested = rawWrite(other, viaSwitch ? C.TargetMediaState.PLAY : true);
        }
      });
      f.observation.playback = 'paused'; await f.refresh(); assert.equal(on.value, false);
      f.observation.playback = 'playing'; pending.resolve({ ok: true, outcome: 'confirmed' }); await write;
      assert.equal(await nested, H.RESOURCE_BUSY); assert.equal(on.value, true); assert.equal(f.target().value, C.TargetMediaState.PLAY);
    });
  }
  for (const mode of ['shutdown', 'revoked', 'account', 'last-known', 'offline']) {
    await t.test('Switch authority failure: ' + mode, async () => {
      const pending = defer(), f = await controls(() => pending.promise), on = switchOn(f);
      const failure = assert.rejects(on.handleSetRequest(false), e => e === H.SERVICE_COMMUNICATION_FAILURE);
      if (mode === 'shutdown') {
        f.manager.stop();
      } else if (mode === 'offline') {
        f.observation.transport.status = 'disconnected'; pending.resolve({ ok: false, reason: 'interrupted', delivery: 'uncertain' });
      } else {
        f.inventory = mode === 'revoked' ? { authority: 'none', devices: [] } : inventory([device()], mode === 'account' ? 'OTHER' : account,
          mode === 'last-known' ? 'last-known' : 'current');
      }
      await f.refresh(); await failure; pending.resolve({ ok: true, outcome: 'confirmed' }); await drain();
      if (mode === 'offline') {
        assert.equal(await on.handleGetRequest(), true);
        await f.elapse(10000);
        await unavailable(on);
      } else {
        await unavailable(on);
      }
      assert.equal(f.commands.length, 1); f.manager.stop(); assert.equal(f.jobs.size, 0);
    });
  }
  await t.test('Switch rejects malformed inputs and maps true to play with exact identity', async () => {
    const f = await controls(() => ({ ok: true, outcome: 'already-satisfied' }));
    for (const value of [0, 1, 'true', null, undefined, {}]) {
      assert.equal(await rawWrite(switchOn(f), value), H.INVALID_VALUE_IN_REQUEST);
    }
    assert.equal(f.commands.length, 0); await switchOn(f).handleSetRequest(true);
    assert.equal(f.commands[0].action, 'play'); assert.deepEqual(f.commands[0].target, { accountUuid: account, routeId: 'SYNTHETIC_ROUTE', macAddress: mac });
  });

  for (const [reason, delivery, expected] of [
    ['busy', 'not-dispatched', H.RESOURCE_BUSY], ['not-ready', 'not-dispatched', H.SERVICE_COMMUNICATION_FAILURE],
    ['insufficient-state', 'not-dispatched', H.NOT_ALLOWED_IN_CURRENT_STATE], ['timeout', 'uncertain', H.SERVICE_COMMUNICATION_FAILURE],
  ]) {
    await t.test('Switch failure reconciliation: ' + reason, async () => {
      const f = await controls(() => ({ ok: false, reason, delivery }));
      await assert.rejects(switchOn(f).handleSetRequest(false), e => e === expected);
      assert.equal(switchOn(f).value, true); assert.equal(f.current().value, C.CurrentMediaState.PLAY);
      assert.equal(f.commands.length, 1);
    });
  }
  for (const blocked of [true, false]) {
    const name = blocked ? 'unresolved publications reject independent writes once' : 'independent device guards cancel once at shutdown';
    await t.test(name, async () => {
      const pending = defer(), publication = defer();
      const f = await controls(() => pending.promise, { publish: () => blocked ? publication.promise : undefined });
      const second = device('SECOND', 'SECOND_MAC'); f.inventory = inventory([device(), second]);
      f.reader.getDevice = id => {
        const result = observation('playing', id === 'SECOND' ? second : device());
        result.state.topics = { 'online-state': { session: 1, value: { onlineState: 'connected' } } }; return result;
      };
      await f.refresh(); const other = f.accessory(1).getService(S.Switch).getCharacteristic(C.On);
      let firstCount = 0, secondCount = 0;
      switchOn(f).emit('set', false, status => {
        firstCount++; assert.equal(status, H.SERVICE_COMMUNICATION_FAILURE);
      });
      other.emit('set', false, status => {
        secondCount++; assert.equal(status, H.SERVICE_COMMUNICATION_FAILURE);
      });
      assert.equal(f.commands.length, blocked ? 0 : 2);
      if (blocked) {
        assert.equal(firstCount, 1); assert.equal(secondCount, 1);
        publication.reject(new Error('PRIVATE'));
      } else {
        assert.equal(firstCount, 0); assert.equal(secondCount, 0);
        f.manager.stop();
      }
      await drain(); assert.equal(firstCount, 1); assert.equal(secondCount, 1);
      pending.resolve({ ok: true, outcome: 'confirmed' }); await drain();
      assert.equal(firstCount, 1); assert.equal(secondCount, 1); await unavailable(switchOn(f)); await unavailable(other);
    });
  }

  // Actual Characteristic -> Service -> Accessory filtering, with only the server dispatch
  // sink substituted. No socket, subscription delivery or Apple Home rendering is simulated.
  const notificationSink = accessory => {
    const on = accessory.getService(S.Switch).getCharacteristic(C.On), events = [], changes = [];
    const real = accessory._associatedHAPAccessory; real.aid = 1; on.iid = 100;
    real._server = { sendEventNotifications(aid, iid, value, originator, immediateDelivery) {
      assert.equal(aid, 1); assert.equal(iid, 100); assert.ok(value === 0 || value === 1); // HAP formats BOOL as an integer for dispatch.
      events.push({ value, originator, immediateDelivery });
    } };
    on.on('change', event => changes.push(event));
    return { events, changes, values: () => events.map(e => e.value === 1), clear() {
      events.length = 0; changes.length = 0;
    } };
  };
  for (const value of [true, false]) {
    await t.test('real HAP filters ordinary same-Boolean recovery but dispatches explicit recovery: ' + value, async () => {
      const f = await controls(), on = switchOn(f); on.updateValue(value);
      const sink = notificationSink(f.accessory());
      on.updateValue(new hap.HapStatusError(H.SERVICE_COMMUNICATION_FAILURE));
      assert.equal(on.value, value); assert.equal(on.statusCode, H.SERVICE_COMMUNICATION_FAILURE);
      assert.equal(sink.changes.length, 0); assert.deepEqual(sink.values(), []);
      on.updateValue(value); assert.equal(on.statusCode, H.SUCCESS);
      assert.equal(sink.changes.length, 1); assert.equal(sink.changes[0].reason, 'update'); assert.deepEqual(sink.values(), []);
      on.sendEventNotification(value);
      assert.deepEqual(sink.values(), [value]); assert.equal(sink.changes[1].reason, 'event');
    });
  }
  await t.test('Playing, Paused and empty use ordinary Boolean notifications and preserve SmartSpeaker STOP', async () => {
    const f = await controls(), on = switchOn(f), sink = notificationSink(f.accessory());
    for (const [state, value, media] of [
      ['empty', false, C.CurrentMediaState.STOP], ['playing', true, C.CurrentMediaState.PLAY],
      ['paused', false, C.CurrentMediaState.PAUSE], ['empty', false, C.CurrentMediaState.STOP],
      ['paused', false, C.CurrentMediaState.PAUSE], ['playing', true, C.CurrentMediaState.PLAY],
    ]) {
      f.observation.playback = state; await f.refresh();
      assert.equal(on.value, value); assert.equal(on.statusCode, H.SUCCESS);
      assert.equal(f.current().value, media); assert.equal(f.target().value, media);
    }
    assert.deepEqual(sink.values(), [false, true, false, true]);
    assert.ok(sink.changes.every(e => e.reason === 'update'));
    await f.refresh(); assert.equal(sink.events.length, 4); assert.equal(f.commands.length, 0);
  });
  for (const start of ['playing', 'paused']) {
    for (const end of ['playing', 'paused', 'empty']) {
      for (const getFirst of [false, true]) {
        await t.test('Switch recovery ' + start + ' -> unavailable -> ' + end + ', GET first=' + getFirst, async () => {
          const f = await controls(), on = switchOn(f);
          f.observation.playback = start; await f.refresh(); const sink = notificationSink(f.accessory());
          f.observation.playback = 'unknown'; await f.refresh(); await f.refresh();
          assert.equal(on.value, start === 'playing'); assert.equal(on.statusCode, H.SERVICE_COMMUNICATION_FAILURE);
          assert.deepEqual(sink.values(), []); assert.equal(sink.changes.length, 0);
          f.observation.playback = end;
          if (getFirst) {
            assert.equal(await on.handleGetRequest(), end === 'playing'); assert.equal(on.statusCode, H.SUCCESS);
            // A different-value GET can notify other clients, but the reader is excluded.
            // Recovery still needs one explicit broadcast, including the original reader.
            sink.clear();
          }
          await f.refresh();
          assert.deepEqual(sink.values(), [end === 'playing']); assert.equal(on.statusCode, H.SUCCESS);
          assert.equal(sink.changes.length, 1); assert.equal(sink.changes[0].reason, 'event');
          assert.equal(sink.events[0].originator, undefined);
          for (let i = 0; i < 3; i++) {
            await on.handleGetRequest(); await f.refresh();
          }
          assert.equal(sink.events.length, 1); assert.equal(sink.changes.length, 1); assert.equal(f.commands.length, 0);
        });
      }
    }
  }
  await t.test('GET-only unavailability is remembered even when a later GET clears HAP status before refresh', async () => {
    const f = await controls(), on = switchOn(f), sink = notificationSink(f.accessory());
    f.observation.playback = 'unknown'; await unavailable(on); // No presentation refresh yet.
    f.observation.playback = 'playing'; assert.equal(await on.handleGetRequest(), true);
    assert.equal(on.statusCode, H.SUCCESS); assert.deepEqual(sink.values(), []);
    await f.refresh(); assert.deepEqual(sink.values(), [true]); await f.refresh(); assert.equal(sink.events.length, 1);
  });
  for (const state of ['playing', 'paused', 'empty']) {
    await t.test('initial publication and later usable acquisition notify once: ' + state, async () => {
      let sink;
      const f = await controls(undefined, { read(host) {
        return { ...host.observation, playback: state };
      }, publish(host) {
        sink = notificationSink(host.accessory());
      } });
      assert.deepEqual(sink.values(), [state === 'playing']); await f.refresh(); assert.equal(sink.events.length, 1);
      let other;
      const g = await controls(undefined, { publish(host) {
        host.observation.playback = 'unknown'; other = notificationSink(host.accessory());
      } });
      assert.deepEqual(other.values(), []); assert.equal(switchOn(g).statusCode, H.SERVICE_COMMUNICATION_FAILURE);
      g.observation.playback = state; await g.refresh(); assert.deepEqual(other.values(), [state === 'playing']);
    });
  }
  await t.test('Production Switch availability: bounded holds, session replacement and offline rejection', async () => {
    let f;

    try {
      f = await controls();
      const on = switchOn(f);

      const report = (onlineState, retained = false, session = 1) => {
        f.observation.state.topics['online-state'] = {
          value: { onlineState }, retained, session, receivedAtMs: f.time,
        };
        f.observation.freshness['online-state'] =
          retained ? 'retained' : 'observed';
        f.observation.playback = 'unknown';
        f.observation.state.playbackNeedsLiveUpdate = true;
      };

      const playing = () => {
        f.observation.playback = 'playing';
        f.observation.state.playbackNeedsLiveUpdate = false;
      };

      const disconnect = () => {
        f.observation.transport.status = 'disconnected';
        f.observation.playback = 'unknown';
      };

      const connect = session => {
        f.observation.transport.status = 'connected';
        f.observation.transport.session = session;
      };

      assert.equal(await on.handleGetRequest(), true);

      // Arbitrary unknown state is still an error.
      report('connected');
      await f.refresh();
      await unavailable(on);

      // Normal power cycle.
      report('offline');
      await f.refresh();
      assert.equal(await on.handleGetRequest(), false);
      await unknown(f.current());
      await unavailable(f.target());

      // Known offline writes are rejected without entering the coordinator.
      await assert.rejects(
        on.handleSetRequest(true),
        e => e === H.NOT_ALLOWED_IN_CURRENT_STATE,
      );
      assert.equal(f.commands.length, 0);
      assert.equal(await on.handleGetRequest(), false);

      report('connected');
      await f.refresh();
      assert.equal(await on.handleGetRequest(), false);

      f.time += 1700;
      await f.refresh();
      assert.equal(await on.handleGetRequest(), false);

      playing();
      await f.refresh();
      assert.equal(await on.handleGetRequest(), true);
      assert.equal(on.statusCode, H.SUCCESS);
      assert.equal(f.jobs.size, 0);

      // Brief transport interruption while playing.
      disconnect();
      await f.refresh();
      assert.equal(await on.handleGetRequest(), true);

      f.time += 2000;
      connect(2);
      await f.refresh();
      assert.equal(await on.handleGetRequest(), true);

      report('connected', true, 2);
      await f.refresh();
      assert.equal(await on.handleGetRequest(), true);

      playing();
      await f.refresh();
      assert.equal(await on.handleGetRequest(), true);
      assert.equal(f.jobs.size, 0);

      // Offline presentation survives MQTT session replacement.
      report('offline', false, 2);
      await f.refresh();
      assert.equal(await on.handleGetRequest(), false);

      disconnect();
      await f.refresh();
      assert.equal(await on.handleGetRequest(), false);

      f.time += 2000;
      connect(3);
      await f.refresh();
      assert.equal(await on.handleGetRequest(), false);

      report('offline', true, 3);
      await f.refresh();
      assert.equal(await on.handleGetRequest(), false);

      await assert.rejects(
        on.handleSetRequest(true),
        e => e === H.NOT_ALLOWED_IN_CURRENT_STATE,
      );
      assert.equal(f.commands.length, 0);

      // Wake following a retained current-session offline report.
      report('connected', false, 3);
      await f.refresh();
      assert.equal(await on.handleGetRequest(), false);

      f.time += 1700;
      playing();
      await f.refresh();
      assert.equal(await on.handleGetRequest(), true);
      assert.equal(f.jobs.size, 0);

      // Stalled normal startup expires at five seconds.
      report('offline', false, 3);
      await f.refresh();

      report('connected', false, 3);
      await f.refresh();
      assert.equal(await on.handleGetRequest(), false);

      f.time += 4999;
      await f.refresh();
      assert.equal(await on.handleGetRequest(), false);

      await f.elapse(1);
      await unavailable(on);

      playing();
      await f.refresh();
      assert.equal(await on.handleGetRequest(), true);

      // Repeated disconnects and sessions cannot extend transport grace.
      disconnect();
      await f.refresh();
      assert.equal(await on.handleGetRequest(), true);

      f.time += 4000;
      connect(4);
      report('connected', true, 4);
      await f.refresh();
      assert.equal(await on.handleGetRequest(), true);

      f.time += 4000;
      disconnect();
      await f.refresh();
      assert.equal(await on.handleGetRequest(), true);

      connect(5);
      report('connected', true, 5);
      await f.refresh();

      f.time += 1999;
      await f.refresh();
      assert.equal(await on.handleGetRequest(), true);

      await f.elapse(1);
      await unavailable(on);
      assert.equal(f.jobs.size, 0);

      // Repeated refresh does not resurrect an expired hold.
      await f.refresh();
      await unavailable(on);

      // Backend-confirmed inactive remains Off.
      report('connected', false, 5);
      f.observation.playback = 'inactive';
      await f.refresh();
      assert.equal(await on.handleGetRequest(), false);

      // Invalid identity cannot inherit presentation authority.
      f.observation.state.identity.id = 'WRONG_DEVICE';
      await f.refresh();
      await unavailable(on);

      f.observation.state.identity.id = 'SYNTHETIC_ROUTE';
      report('offline', false, 4);
      await f.refresh();
      await unavailable(on);

      // Revocation cancels all presentation holds.
      report('offline', true, 5);
      await f.refresh();
      assert.equal(await on.handleGetRequest(), false);

      disconnect();
      await f.refresh();

      const obsolete = [...f.jobs].map(job => job.fn);

      f.inventory = { authority: 'none', devices: [] };
      await f.refresh();
      await unavailable(on);

      for (const callback of obsolete) {
        callback();
      }

      await f.refresh();
      await unavailable(on);

      assert.equal(f.commands.length, 0);
    } finally {
      f?.manager.stop();
    }
  });

  await t.test('Production target availability: bounded target grace and genuine-error recovery', async () => {
    let f;

    try {
      f = await controls(() => ({
        ok: false,
        reason: 'not-ready',
        delivery: 'not-dispatched',
      }));

      const target = f.target();
      const on = switchOn(f);
      const T = C.TargetMediaState;

      const report = (onlineState, session, retained = false) => {
        f.observation.state.topics['online-state'] = {
          value: { onlineState },
          retained,
          session,
          receivedAtMs: f.time,
        };

        f.observation.freshness['online-state'] =
          retained ? 'retained' : 'observed';

        f.observation.playback = 'unknown';
        f.observation.state.playbackNeedsLiveUpdate = true;
      };

      const confirmed = state => {
        f.observation.playback = state;
        f.observation.state.playbackNeedsLiveUpdate = false;
      };

      const disconnect = () => {
        f.observation.transport.status = 'disconnected';
        f.observation.playback = 'unknown';
      };

      const connect = session => {
        f.observation.transport.status = 'connected';
        f.observation.transport.session = session;
      };

      const events = [];

      target.on('change', change => {
        if (change.reason === 'event') {
          events.push(change.newValue);
        }
      });

      // Establish all three presentation values.
      assert.equal(await target.handleGetRequest(), T.PLAY);
      assert.equal(await on.handleGetRequest(), true);
      assert.equal(await f.current().handleGetRequest(), C.CurrentMediaState.PLAY);

      // Ordinary interruption does not poison the target.
      disconnect();
      await f.refresh();

      assert.equal(await target.handleGetRequest(), T.PLAY);
      assert.equal(await on.handleGetRequest(), true);
      assert.equal(target.statusCode, H.SUCCESS);

      // Presentation grace does not acknowledge an unavailable command.
      await assert.rejects(
        target.handleSetRequest(T.PAUSE),
        e => e === H.SERVICE_COMMUNICATION_FAILURE,
      );

      assert.equal(f.commands.length, 1);
      assert.equal(f.commands[0].action, 'pause');
      assert.equal(await target.handleGetRequest(), T.PLAY);

      // Exercise an early timer callback.
      await f.elapse(1000);
      assert.equal(await target.handleGetRequest(), T.PLAY);

      f.time += 1000;
      connect(2);
      await f.refresh();

      assert.equal(await target.handleGetRequest(), T.PLAY);

      report('connected', 2, true);
      await f.refresh();

      assert.equal(await target.handleGetRequest(), T.PLAY);

      confirmed('playing');
      await f.refresh();

      assert.equal(await target.handleGetRequest(), T.PLAY);
      assert.equal(await on.handleGetRequest(), true);
      assert.equal(f.jobs.size, 0);

      // Retain PAUSE as well as PLAY.
      confirmed('paused');
      await f.refresh();

      assert.equal(await target.handleGetRequest(), T.PAUSE);

      disconnect();
      await f.refresh();

      assert.equal(await target.handleGetRequest(), T.PAUSE);

      // Repeated transport/session changes must not extend grace.
      f.time += 4000;
      connect(3);
      report('connected', 3, true);
      await f.refresh();

      assert.equal(await target.handleGetRequest(), T.PAUSE);

      f.time += 4000;
      disconnect();
      await f.refresh();

      connect(4);
      report('connected', 4, true);
      await f.refresh();

      f.time += 1999;
      await f.refresh();

      assert.equal(await target.handleGetRequest(), T.PAUSE);

      await f.elapse(1);
      await unavailable(target);

      await f.refresh();
      await unavailable(target);

      // Genuine error recovery with the same numeric value must notify.
      const eventCount = events.length;

      confirmed('paused');
      await f.refresh();

      assert.equal(await target.handleGetRequest(), T.PAUSE);
      assert.equal(target.statusCode, H.SUCCESS);
      assert.equal(events.length, eventCount + 1);
      assert.equal(events.at(-1), T.PAUSE);

      await f.refresh();
      await f.refresh();

      assert.equal(events.length, eventCount + 1);
      assert.equal(f.jobs.size, 0);

      // Known empty state preserves the original STOP projection.
      confirmed('empty');
      await f.refresh();

      assert.equal(await target.handleGetRequest(), T.STOP);

      disconnect();
      await f.refresh();

      assert.equal(await target.handleGetRequest(), T.STOP);

      // Explicit offline evidence immediately overrides transport grace.
      connect(5);
      report('offline', 5, true);
      await f.refresh();

      await unavailable(target);
      assert.equal(await on.handleGetRequest(), false);

      // Normal device startup is deliberately unchanged for the target.
      report('connected', 5);
      await f.refresh();

      await unavailable(target);
      assert.equal(await on.handleGetRequest(), false);

      confirmed('playing');
      await f.refresh();

      assert.equal(await target.handleGetRequest(), T.PLAY);
      assert.equal(await on.handleGetRequest(), true);

      // An unrelated unknown state cannot inherit a transport hold.
      report('connected', 5);
      await f.refresh();

      await unavailable(target);

      confirmed('playing');
      await f.refresh();

      // Revocation must immediately clear all presentation authority.
      disconnect();
      await f.refresh();

      const obsolete = [...f.jobs].map(job => job.fn);

      f.inventory = { authority: 'none', devices: [] };
      await f.refresh();

      await unavailable(target);

      for (const callback of obsolete) {
        callback();
      }

      await f.refresh();
      await unavailable(target);

      // Only the deliberately rejected SET entered the synthetic
      // coordinator boundary. No read or recovery dispatched a SET.
      assert.equal(f.commands.length, 1);
      assert.equal(f.jobs.size, 0);
    } finally {
      f?.manager.stop();
    }
  });

  await t.test('verified offline rejection owns the shared guard through reader and callback reentrancy', async () => {
    const f = await controls(() => {
      throw new Error('Offline must not enter the coordinator');
    });
    const on = switchOn(f);
    const T = C.TargetMediaState;

    f.observation.state.topics['online-state'] = {
      session: 1, retained: false,
      value: { onlineState: 'offline' },
    };
    f.observation.freshness['online-state'] = 'observed';
    f.observation.playback = 'unknown';
    await f.refresh();

    const originalRead = f.reader.getDevice;
    let readNested, callbackNested, entered = false;

    f.reader.getDevice = (...args) => {
      if (!entered) {
        entered = true;
        readNested = rawWrite(f.target(), T.PLAY);
      }
      return originalRead(...args);
    };

    const result = await new Promise(resolve => {
      on.emit('set', true, status => {
        callbackNested = rawWrite(f.target(), T.PLAY);
        resolve(status);
      });
    });

    assert.equal(result, H.NOT_ALLOWED_IN_CURRENT_STATE);
    assert.equal(await readNested, H.RESOURCE_BUSY);
    assert.equal(await callbackNested, H.RESOURCE_BUSY);
    assert.equal(f.commands.length, 0);
    assert.equal(await on.handleGetRequest(), false);

    // A subsequent rejection proves that the reservation was released.
    assert.equal(await rawWrite(on, true), H.NOT_ALLOWED_IN_CURRENT_STATE);
    assert.equal(f.commands.length, 0);
  });

  for (const surface of ['target', 'switch']) {
    await t.test('GET enforces elapsed grace without waiting for timer delivery: ' + surface, async () => {
      const f = await controls();
      const characteristic = surface === 'target' ? f.target() : switchOn(f);
      const expected = surface === 'target' ? C.TargetMediaState.PLAY : true;

      f.observation.transport.status = 'disconnected';
      f.observation.playback = 'unknown';

      assert.equal(await characteristic.handleGetRequest(), expected);
      const obsolete = [...f.jobs].map(job => job.fn);

      f.time += 9999;
      assert.equal(await characteristic.handleGetRequest(), expected);

      f.time += 1;
      await unavailable(characteristic);
      await unavailable(characteristic);

      for (const callback of obsolete) {
        callback();
      }

      await drain();
      await unavailable(characteristic);
      assert.equal(f.commands.length, 0);

      f.manager.stop();
      assert.equal(f.jobs.size, 0);
    });

    await t.test('scheduler installation reentered by shutdown cannot retain obsolete feedback: ' + surface, async () => {
      const f = await controls();
      const characteristic = surface === 'target' ? f.target() : switchOn(f);
      const schedule = f.timing.schedule;
      let installations = 0;

      f.timing.schedule = (fn, ms) => {
        installations++;
        const cancel = schedule(fn, ms);
        f.manager.stop();
        return cancel;
      };

      f.observation.transport.status = 'disconnected';
      f.observation.playback = 'unknown';

      await unavailable(characteristic);
      await drain();
      await unavailable(characteristic);

      assert.equal(installations, 1);
      assert.equal(f.jobs.size, 0);
      assert.equal(f.commands.length, 0);
    });

    await t.test('cancellation reentered by authority revocation cannot install fresh feedback: ' + surface, async () => {
      const f = await controls();
      const characteristic = surface === 'target' ? f.target() : switchOn(f);
      const expected = surface === 'target' ? C.TargetMediaState.PLAY : true;
      const schedule = f.timing.schedule;
      let cancellations = 0;

      f.timing.schedule = (fn, ms) => {
        const cancel = schedule(fn, ms);
        return () => {
          cancel();
          cancellations++;
          f.inventory = { authority: 'none', devices: [] };
          f.manager.refresh();
        };
      };

      f.observation.transport.status = 'disconnected';
      f.observation.playback = 'unknown';

      assert.equal(await characteristic.handleGetRequest(), expected);

      f.observation.transport.status = 'connected';
      f.observation.playback = 'playing';

      await unavailable(characteristic);
      await drain();
      await unavailable(characteristic);

      assert.equal(cancellations, 1);
      assert.equal(f.jobs.size, 0);
      assert.equal(f.commands.length, 0);
    });
  }

  for (const state of ['playing', 'paused', 'empty']) {
    await t.test('initial target recovery notification occurs once: ' + state, async () => {
      const events = [];
      const f = await controls(undefined, {
        publish(host) {
          host.observation.playback = state;
          const target = host.accessory().getService(S.SmartSpeaker)
            .getCharacteristic(C.TargetMediaState);
          target.on('change', change => {
            if (change.reason === 'event') {
              events.push(change.newValue);
            }
          });
        },
      });

      const T = C.TargetMediaState;
      const expected = state === 'playing' ? T.PLAY : state === 'paused' ? T.PAUSE : T.STOP;

      assert.deepEqual(events, [expected]);
      assert.equal(await f.target().handleGetRequest(), expected);

      await f.refresh();
      await f.refresh();

      assert.deepEqual(events, [expected]);
      assert.equal(f.commands.length, 0);
    });

    await t.test('target GET-only error history survives successful GET before refresh: ' + state, async () => {
      const f = await controls();
      const target = f.target();
      const T = C.TargetMediaState;
      const expected = state === 'playing' ? T.PLAY : state === 'paused' ? T.PAUSE : T.STOP;

      f.observation.playback = state;
      await f.refresh();

      const events = [];
      target.on('change', change => {
        if (change.reason === 'event') {
          events.push(change.newValue);
        }
      });

      f.observation.playback = 'unknown';
      await unavailable(target);

      f.observation.playback = state;
      assert.equal(await target.handleGetRequest(), expected);
      assert.equal(target.statusCode, H.SUCCESS);
      assert.deepEqual(events, []);

      await f.refresh();
      assert.deepEqual(events, [expected]);

      await f.refresh();
      assert.deepEqual(events, [expected]);
      assert.equal(f.commands.length, 0);
    });
  }

  await t.test('cold disconnected control startup never invents playback feedback', async () => {
    const f = await controls(undefined, {
      publish(host) {
        host.observation.transport.status = 'disconnected';
        host.observation.playback = 'unknown';
      },
    });

    await unavailable(f.target());
    await unavailable(switchOn(f));

    await f.elapse(10000);

    await unavailable(f.target());
    await unavailable(switchOn(f));
    assert.equal(f.commands.length, 0);
    assert.equal(f.jobs.size, 0);
  });

  await t.test('offline shortcut cannot bypass current pending ownership', async () => {
    const pending = defer();
    const f = await controls(() => pending.promise);
    const on = switchOn(f);
    const T = C.TargetMediaState;

    const command = assert.rejects(
      f.target().handleSetRequest(T.PAUSE),
      e => e === H.SERVICE_COMMUNICATION_FAILURE,
    );

    f.observation.state.topics['online-state'] = {
      session: 1, retained: true,
      value: { onlineState: 'offline' },
    };
    f.observation.freshness['online-state'] = 'retained';
    f.observation.playback = 'unknown';
    await f.refresh();

    assert.equal(await on.handleGetRequest(), false);
    assert.equal(await rawWrite(on, true), H.RESOURCE_BUSY);

    pending.resolve({
      ok: false, reason: 'interrupted', delivery: 'uncertain',
    });
    await command;

    assert.equal(await rawWrite(on, true), H.NOT_ALLOWED_IN_CURRENT_STATE);
    assert.equal(f.commands.length, 1);
    assert.equal(await on.handleGetRequest(), false);
  });

  for (const mode of ['unknown', 'offline', 'revoked', 'missing', 'last-known', 'identity']) {
    await t.test('unusable authority never becomes Off or a recovery event: ' + mode, async () => {
      const f = await controls(), on = switchOn(f), sink = notificationSink(f.accessory());
      f.observation.playback = 'empty';
      if (mode === 'unknown') {
        f.observation.playback = mode;
      } else if (mode === 'offline') {
        // Missing freshness/provenance must not establish verified offline.
        f.observation.state.topics['online-state'].value.onlineState = 'offline';
      } else if (mode === 'revoked') {
        f.inventory = { authority: 'none', devices: [] };
      } else if (mode === 'missing') {
        f.inventory = inventory([]);
      } else if (mode === 'last-known') {
        f.inventory = inventory([device()], account, 'last-known');
      } else {
        f.observation.state.identity.macAddress = 'OTHER';
      }
      await f.refresh(); await unavailable(on); await f.refresh();
      assert.equal(on.value, true); assert.deepEqual(sink.values(), []); assert.equal(f.commands.length, 0);
      f.manager.stop(); assert.equal(f.jobs.size, 0);
    });
  }
  for (const mode of ['shutdown', 'revoked', 'account', 'publication']) {
    await t.test('obsolete ownership cannot emit queued recovery: ' + mode, async () => {
      const publication = defer(), f = await controls(undefined, { publish: () => publication.promise });
      const on = switchOn(f), sink = notificationSink(f.accessory());
      f.observation.playback = 'unknown'; await f.refresh();
      if (mode === 'publication') {
        publication.reject(new Error('PRIVATE')); await drain();
      }
      f.observation.playback = 'playing'; f.manager.refresh();
      if (mode === 'shutdown') {
        f.manager.stop();
      } else if (mode === 'revoked') {
        f.inventory = { authority: 'none', devices: [] }; f.manager.refresh();
      } else if (mode === 'account') {
        f.inventory = inventory([device()], 'OTHER_ACCOUNT'); f.manager.refresh();
      }
      await drain(); await unavailable(on); assert.deepEqual(sink.values(), []);
      assert.ok(f.logs.every(message => !message.includes('PRIVATE')));
    });
  }
  await t.test('recovery dispatch is reentrant-safe and shutdown during notification stays unavailable', async () => {
    const f = await controls(), on = switchOn(f), sink = notificationSink(f.accessory());
    f.observation.playback = 'unknown'; await f.refresh();
    on.on('change', event => {
      if (event.reason === 'event') {
        f.manager.refresh(); f.manager.stop();
      }
    });
    f.observation.playback = 'playing'; await f.refresh();
    assert.deepEqual(sink.values(), [true]); await unavailable(on);
    await f.refresh(); assert.equal(sink.events.length, 1);
  });
  await t.test('revocation during preceding SmartSpeaker notification prevents Switch recovery', async () => {
    const f = await controls(), sink = notificationSink(f.accessory());
    f.observation.playback = 'unknown'; await f.refresh();
    f.current().on('change', () => {
      f.inventory = { authority: 'none', devices: [] }; f.manager.refresh();
    });
    f.observation.playback = 'playing'; await f.refresh();
    await unavailable(switchOn(f)); assert.deepEqual(sink.values(), []);
  });
  await t.test('recovery history is isolated between devices', async () => {
    const f = await controls(), second = device('SECOND', 'SECOND_MAC');
    const otherObservation = observation('paused', second);
    otherObservation.state.topics = { 'online-state': { session: 1, value: { onlineState: 'connected' } } };
    f.inventory = inventory([device(), second]); f.reader.getDevice = id => id === second.routeId ? otherObservation : f.observation;
    await f.refresh(); const a = notificationSink(f.accessory()), b = notificationSink(f.accessory(1));
    f.observation.playback = 'unknown'; await f.refresh();
    otherObservation.playback = 'empty'; await f.refresh(); assert.deepEqual(b.values(), []);
    f.observation.playback = 'playing'; await f.refresh(); assert.deepEqual(a.values(), [true]); assert.deepEqual(b.values(), []);
  });
  for (const action of ['play', 'pause']) {
    await t.test('recovery preserves pending ' + action + ', truthful GET and callback-time shared ownership', async () => {
      const pending = defer(), f = await controls(() => pending.promise), on = switchOn(f);
      f.observation.playback = action === 'play' ? 'paused' : 'playing'; await f.refresh();
      const sink = notificationSink(f.accessory()); let settled = false, nested;
      const write = on.handleSetRequest(action === 'play').then(() => {
        settled = true;
      });
      void write.catch(() => undefined); // Also contain rejection if an earlier assertion aborts the test.
      assert.equal(await on.handleGetRequest(), action !== 'play'); await f.refresh();
      assert.deepEqual(sink.values(), []); assert.equal(settled, false);
      f.observation.playback = 'unknown'; await f.refresh();
      on.on('change', event => {
        if (event.reason === 'event' || event.reason === 'write') {
          nested = rawWrite(f.target(), C.TargetMediaState.PLAY);
        }
      });
      f.observation.playback = action === 'play' ? 'playing' : 'paused'; await f.refresh();
      assert.equal(await nested, H.RESOURCE_BUSY); assert.equal(settled, false);
      assert.deepEqual(sink.values(), [action === 'play']);
      pending.resolve({ ok: true, outcome: 'confirmed' }); await write;
      assert.equal(await nested, H.RESOURCE_BUSY); assert.equal(on.value, action === 'play');
      assert.equal(sink.changes.filter(e => e.reason === 'event').length, 1); assert.equal(f.commands.length, 1);
      await f.refresh(); assert.equal(sink.changes.filter(e => e.reason === 'event').length, 1);
    });
  }

  await t.test('refresh reentrancy cannot duplicate recovery, including a GET during notification', async () => {
    const f = await controls(), on = switchOn(f), sink = notificationSink(f.accessory());
    f.observation.playback = 'unknown'; await f.refresh(); let read;
    on.on('change', event => {
      if (event.reason === 'event') {
        read = on.handleGetRequest(); f.manager.refresh();
      }
    });
    f.observation.playback = 'playing'; await f.refresh();
    assert.equal(await read, true); assert.deepEqual(sink.values(), [true]);
    assert.equal(sink.changes.length, 1); assert.equal(on.statusCode, H.SUCCESS);
  });
  await t.test('notification failure is contained and does not consume the owed recovery', async () => {
    const f = await controls(), on = switchOn(f), sink = notificationSink(f.accessory());
    f.observation.playback = 'unknown'; await f.refresh();
    const notify = on.sendEventNotification;
    on.sendEventNotification = () => {
      throw new Error('PRIVATE');
    };
    f.observation.playback = 'playing'; await f.refresh();
    assert.equal(on.statusCode, H.SERVICE_COMMUNICATION_FAILURE); assert.deepEqual(sink.values(), []);
    on.sendEventNotification = notify;
    assert.equal(await on.handleGetRequest(), true); await f.refresh();
    assert.deepEqual(sink.values(), [true]); assert.deepEqual(f.logs, []);
    await f.refresh(); assert.equal(sink.events.length, 1);
  });

});
