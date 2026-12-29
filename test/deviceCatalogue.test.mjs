import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { Draft } from '../homebridge-ui/public/draft.mjs';
import { URL } from 'node:url';
import { spawnSync } from 'node:child_process';
import process from 'node:process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile, utimes, readdir, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeviceCatalogue, readCatalogue } from '../dist/deviceCatalogue.js';

const account = { platform: 'Toniebox', username: 'SENSITIVE_USER', password: 'SENSITIVE_PASSWORD' };
const rows = ['Kitchen', 'Bedroom', 'Bedroom'].map((displayName, i) =>
  ({ displayName, accessoryId: '11111111-1111-4111-8111-' + String(i + 1).repeat(12) }));
async function lab(t, blocks = [account], active = account) {
  const root = await mkdtemp(join(tmpdir(), 'toniebox-test-'));
  const file = join(root, 'config.json');
  const dir = join(root, '.homebridge-toniebox');
  const path = join(dir, 'device-catalogue-v1.json');
  const save = platforms => writeFile(file, JSON.stringify({ platforms }));
  await save(blocks);
  const writer = new DeviceCatalogue(root, file, active);
  t.after(async () => {
    writer.stop();
    await writer.update();
    await rm(root, { recursive: true, force: true });
  });
  return { writer, save, file, path, root, dir, read: () => readCatalogue(root, file) };
}

test('D1 private catalogue complete inventory, rename, reorder, removal and offline membership', async t => {
  const f = await lab(t);
  await f.writer.update(rows);
  assert.deepEqual((await f.read()).devices, rows);
  const text = await readFile(f.path, 'utf8');
  assert.doesNotMatch(text, /SENSITIVE|password|username|routeId|accountUuid|household|macAddress/);
  if (process.platform !== 'win32') {
    assert.equal((await stat(f.path)).mode & 0o777, 0o600);
    assert.equal((await stat(f.dir)).mode & 0o777, 0o700);
  }
  const next = [rows[1], { ...rows[0], displayName: 'Dining' }];
  await f.writer.update(next);
  assert.deepEqual((await f.read()).devices, next);
});

test('D1 same length account replacement with restored mtime withholds stale names', async t => {
  const f = await lab(t);
  await f.writer.update(rows);
  assert.equal((await f.read()).devices.length, 3);
  const stamp = await stat(f.file);
  await rename(f.file, join(f.root, 'previous'));
  await f.save([{ ...account, username: 'SENSITIVE_XXXX' }]);
  await utimes(f.file, stamp.atime, stamp.mtime);
  assert.deepEqual((await f.read()).devices, []);
  await f.writer.update(rows.slice(1));
  assert.deepEqual((await f.read()).devices, []);
});

test('D1 in-place password change invalidates the configuration generation', async t => {
  const f = await lab(t);
  await f.writer.update(rows);
  await f.save([{ ...account, password: 'SENSITIVE_PASSWORD2' }]);
  assert.deepEqual((await f.read()).devices, []);
});

const bridge = { ...account, _bridge: { username: '0E:00:00:00:00:01' } };
for (const [name, blocks, active] of [
  ['absent', [], account], ['wrong account', [account], { ...account, username: 'other' }],
  ['wrong password', [account], { ...account, password: 'other' }],
  ['ambiguous', [account, { ...account, platform: 'homebridge-toniebox.Toniebox' }], account],
  ['wrong child', [bridge], account], ['invalid child', [{ ...bridge, _bridge: {} }], bridge],
]) {
  test('D1 catalogue rejects ' + name, async t => {
    const f = await lab(t, blocks, active);
    await f.writer.update(rows);
    await assert.rejects(readFile(f.path), { code: 'ENOENT' });
  });
}

test('D1 matching child context only, separate storage fails closed', async t => {
  const f = await lab(t, [bridge], bridge), other = await lab(t);
  await f.writer.update(rows);
  assert.equal((await f.read()).complete, true);
  assert.deepEqual((await readCatalogue(other.root, f.file)).devices, []);
});

for (const [kind, value] of [['partial', undefined], ['empty', []], ['ambiguous', [rows[0], rows[0]]],
  ['invalid', [{ ...rows[0], displayName: 'bad\n' }]], ['excessive', Array(101).fill(rows[0])]]) {
  test('D1 ' + kind + ' inventory retains historical catalogue rows', async t => {
    const f = await lab(t);
    await f.writer.update(rows);
    await f.writer.update(value);
    const result = await f.read();
    assert.equal(result.complete, false);
    assert.deepEqual(result.devices, rows);
  });
}

test('D1 catalogue missing, damaged, incompatible and oversized', async t => {
  const f = await lab(t);
  assert.deepEqual((await f.read()).devices, []);
  await f.writer.update(rows);
  const data = JSON.parse(await readFile(f.path, 'utf8'));
  for (const text of ['{', 'x'.repeat(65537), JSON.stringify({ ...data, version: 2 }), JSON.stringify({ ...data, extra: true }),
    JSON.stringify({ ...data, devices: [{ ...rows[0], routeId: 'SENSITIVE' }] })]) {
    await writeFile(f.path, text);
    assert.deepEqual((await f.read()).devices, []);
  }
});

test('D1 consistent snapshots during replacement, shutdown cancels obsolete publication', async t => {
  const f = await lab(t);
  await f.writer.update(rows);
  const [answers] = await Promise.all([Promise.all(Array.from({ length: 8 }, f.read)), f.writer.update(rows.slice(1))]);
  for (const answer of answers) {
    assert.ok([2, 3].includes(answer.devices.length));
    assert.deepEqual(answer.devices, rows.slice(3 - answer.devices.length));
  }
  const pending = f.writer.update(rows);
  await f.writer.stop();
  await pending;
  assert.deepEqual((await f.read()).devices, rows.slice(1));
  assert.deepEqual(await readdir(f.dir), ['device-catalogue-v1.json']);
});

test('D1 storage failures remain isolated and do not modify existing unsafe paths', async t => {
  const f = await lab(t);
  await f.writer.update();
  if (process.platform === 'win32') {
    await rm(f.dir, { recursive: true, force: true });
    await writeFile(f.dir, 'sentinel');
  } else {
    await chmod(f.dir, 0o755);
  }
  await f.writer.update(rows);
  assert.deepEqual((await f.read()).devices, []);
});

test('D1 validated platform inventory feeds discovery names independently of command eligibility', async t => {
  const { TonieboxPlatform } = await import('../dist/platform.js');
  const { EventEmitter } = await import('node:events');
  const { createRequire } = await import('node:module');
  const { setTimeout: delay } = await import('node:timers/promises');
  const hap = createRequire(import.meta.url)('@homebridge/hap-nodejs');
  const { PlatformAccessory } = await import('../node_modules/homebridge/dist/platformAccessory.js');
  const f = await lab(t);
  f.writer.stop();
  await f.writer.update();
  const published = [], messages = [];
  const api = Object.assign(new EventEmitter(), { hap, platformAccessory: PlatformAccessory,
    user: { storagePath: () => f.root, configPath: () => f.file },
    publishExternalAccessories: (_, boxes) => published.push(...boxes) });
  let change, status;
  const inventory = { authority: 'current', identitySource: 'uuid', accountUuid: 'SENSITIVE_ACCOUNT',
    devices: rows.map(({ displayName }, i) => ({ routeId: 'PRIVATE' + i, macAddress: 'SYNTHETIC' + i, displayName })) };
  let discovery = 'complete';
  const log = m => messages.push(m);
  new TonieboxPlatform({ info: log, warn: log }, { ...account, debug: true }, api, {
    coordinatorFactory: (notify, refresh, enabled) => {
      assert.equal(enabled, false);
      change = refresh; status = notify;
      return {
        getStatus: () => ({ discovery, authority: 'current' }), getProductionInventory: () => inventory, getDevice: () => undefined,
        setCredentials: () => ({ ok: true }), start: () => ({ ok: true }), stop() {},
        discover() {
          change();
          return { ok: true, recovery: { disposition: 'none', reason: 'complete', coverage: 'complete' } };
        },
      };
    },
  });
  const waitFor = async complete => {
    for (let i = 0; i < 100; i++) {
      const state = await f.read();
      if (state.complete === complete && state.devices.length) {
        return state.devices;
      }
      await delay(10);
    }
    assert.fail('catalogue did not reach expected coverage');
  };
  try {
    api.emit('didFinishLaunching');
    const snapshot = await waitFor(true);
    assert.equal(published.length, 3);
    assert.deepEqual(snapshot.map(d => d.accessoryId), published.map(p => p.UUID));
    assert.ok(published.every(p => !p.getService(hap.Service.Switch) && !p.getService(hap.Service.Lightbulb)));
    assert.ok(messages.some(m => m.includes('Production inventory count 3')));
    assert.doesNotMatch(messages.join(), /PRIVATE|SENSITIVE|SYNTHETIC|Kitchen|Bedroom/);
    discovery = 'degraded';
    inventory.devices.pop();
    status({ discovery, authority: 'current', connections: [] }); change();
    assert.deepEqual(await waitFor(false), snapshot);
  } finally {
    api.emit('shutdown');
  }
});

test('D1 stripped IPC child context requires singular matching saved bridge and credentials', async t => {
  const active = { ...account, fork: true };
  for (const [config, expected] of [[bridge, 3], [account, 0], [{ ...bridge, username: 'changed' }, 0]]) {
    const f = await lab(t, [config], active);
    await f.writer.update(rows);
    assert.equal((await f.read()).devices.length, expected);
  }
});

test('R1 identical ordinary notification publishes after recoverable write failure', async t => {
  const f = await lab(t);
  await f.writer.update();
  await mkdir(f.path); // A directory cannot be replaced by the catalogue file.
  await f.writer.update(rows);
  assert.deepEqual(await readdir(f.dir), ['device-catalogue-v1.json']);
  await rm(f.path, { recursive: true });
  await f.writer.update(rows);
  assert.deepEqual((await f.read()).devices, rows);
  const before = await stat(f.path, { bigint: true });
  await f.writer.update(rows);
  assert.equal((await stat(f.path, { bigint: true })).ino, before.ino);
});

test('R1 failed historical publication recovers on identical notification', async t => {
  const f = await lab(t);
  await f.writer.update(rows);
  const backup = join(f.root, 'saved');
  await rename(f.dir, backup);
  await writeFile(f.dir, 'blocked');
  await f.writer.update();
  await rm(f.dir);
  await rename(backup, f.dir);
  await f.writer.update();
  const result = await f.read();
  assert.deepEqual(result.devices, rows);
  assert.equal(result.complete, false);
});

test('R1 normal shutdown retains last-known rows', async t => {
  const f = await lab(t);
  await f.writer.update(rows);
  assert.equal((await f.read()).complete, true);
  await f.writer.stop();
  assert.equal((await f.read()).complete, false);
  assert.deepEqual((await f.read()).devices, rows);
});

test('R1 interrupted writer leaves historical rows until fresh startup discovery', async t => {
  const f = await lab(t);
  f.writer.stop(); await f.writer.update();
  const script = `import { DeviceCatalogue } from '${new URL('../dist/deviceCatalogue.js', import.meta.url).href}';
    await new DeviceCatalogue(...JSON.parse(process.argv[1])).update(JSON.parse(process.argv[2]));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify([f.root, f.file, account]), JSON.stringify(rows)]);
  assert.equal(result.status, 0);
  const interrupted = await f.read();
  assert.deepEqual(interrupted.devices, rows);
  assert.equal(interrupted.complete, false);
  const fresh = new DeviceCatalogue(f.root, f.file, account);
  await fresh.update();
  assert.equal((await f.read()).complete, false);
  await fresh.update(rows);
  assert.equal((await f.read()).complete, true);
  await fresh.stop();
});

test('R1 only previously verified configured IDs from this generation remain attributable', async t => {
  const config = { ...account, devices: [{ accessoryId: rows[1].accessoryId.toUpperCase() },
    { accessoryId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa' }] };
  const f = await lab(t, [config]);
  await f.writer.update(rows);
  await f.writer.update([rows[0]]);
  assert.deepEqual((await f.read()).unavailable, [rows[1]]);
  await f.writer.update([rows[2], rows[0]]);
  assert.deepEqual((await f.read()).unavailable, [rows[1]]);
  await f.writer.update(rows);
  assert.deepEqual((await f.read()).unavailable, []);
  await f.writer.update([rows[0]]);
  await f.save([{ ...config, username: 'other' }]);
  const result = await f.read();
  assert.deepEqual(result.devices, []);
  assert.equal(result.unavailable?.length ?? 0, 0);
});

test('R1 overlapping publications coalesce and a later shutdown supersedes complete work', async t => {
  const f = await lab(t);
  const first = f.writer.update(rows);
  assert.equal(first, f.writer.update(rows));
  const last = f.writer.update(rows.slice(1));
  assert.equal(last, f.writer.update(rows.slice(1)));
  await Promise.all([first, last]);
  assert.deepEqual((await f.read()).devices, rows.slice(1));
  const obsolete = f.writer.update(rows);
  await Promise.all([obsolete, f.writer.stop()]);
  await f.writer.update(rows);
  const after = await f.read();
  assert.equal(after.complete, false);
  assert.deepEqual(after.devices, rows.slice(1));
  assert.deepEqual(await readdir(f.dir), ['device-catalogue-v1.json']);
});

test('R1 legacy snapshots give history only and invalid writer or conflicting historical IDs fail closed', async t => {
  const f = await lab(t);
  await f.writer.update(rows);
  const data = JSON.parse(await readFile(f.path, 'utf8'));
  const { version, generation, observedAt, complete, devices } = data;
  await writeFile(f.path, JSON.stringify({ version, generation, observedAt, complete, devices }));
  assert.equal((await f.read()).complete, false);
  assert.deepEqual((await f.read()).devices, rows);
  for (const change of [{ writer: -1 }, { writer: 0 }, { writer: '1' }, { unavailable: [rows[0]] }]) {
    await writeFile(f.path, JSON.stringify({ ...data, ...change }));
    assert.deepEqual((await f.read()).devices, []);
  }
});

test('R3 readable complete snapshot after failed historical rename cannot retire earlier layouts', async t => {
  const block = { ...bridge, name: 'Lab', volumeSlider: 'grouped', playbackSwitch: 'separate', extra: 42,
    devices: [{ accessoryId: rows[1].accessoryId, debug: true, volumeSlider: 'disabled' }] };
  const f = await lab(t, [block], block);
  await f.writer.update(rows);
  const before = await readFile(f.path);
  assert.equal(JSON.parse(before).writer, process.pid);
  let saved;
  const draft = new Draft([block], {
    disableSaveButton() {}, enableSaveButton() {}, updatePluginConfig([value]) {
      saved = value;
    },
  });
  draft.load(await f.read());
  const renameFile = fs.renameSync;
  let denied = 0;
  const mock = t.mock.method(fs, 'renameSync', (source, dest) => {
    if (dest === f.path && source.endsWith('.tmp') && JSON.parse(fs.readFileSync(source)).complete === false) {
      denied++;
      throw Object.assign(new Error('fixture'), { code: 'EACCES' });
    }
    return renameFile(source, dest);
  });
  syncBuiltinESMExports();
  try {
    await f.writer.update();
    assert.equal(denied, 1);
    assert.deepEqual(await readFile(f.path), before);
    const window = await f.read();
    assert.equal(window.complete, true);
    assert.deepEqual(window.devices, rows);
    assert.equal('convert' in draft, false);
    await draft.changeAccount('debug', true);
    assert.deepEqual(saved, { ...block, debug: true });
    draft.load(window);
    await draft.changeDevice(rows[0].accessoryId, 'debug', true);
    assert.deepEqual(saved, { ...block, debug: true, devices: [...block.devices,
      { accessoryId: rows[0].accessoryId, playbackSwitch: 'separate', volumeSlider: 'grouped', debug: true }] });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  await f.writer.update();
  assert.equal((await f.read()).complete, false);
  await f.writer.update(rows);
  assert.equal((await f.read()).complete, true);
});
