import { readFile } from 'node:fs/promises';
import { URL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Draft, tabs } from '../homebridge-ui/public/draft.mjs';

const items = ['Kitchen', 'Bedroom', 'Bedroom'].map((displayName, i) =>
  ({ displayName, accessoryId: '11111111-1111-4111-8111-' + String(i + 1).repeat(12) }));
const ids = items.map(d => d.accessoryId);
const hidden = { accessoryId: ids[2], debug: true, volumeSlider: 'disabled' };
function fixture(block = {}, complete = true) {
  const f = { updates: [], enabled: false };
  f.draft = new Draft([{ platform: 'Toniebox', name: 'Lab', ...block }], {
    disableSaveButton() {
      f.enabled = false;
    },
    enableSaveButton() {
      f.enabled = true;
    },
    async updatePluginConfig([draft]) {
      f.updates.push(draft);
      f.saved = draft;
    },
  });
  f.draft.load({ devices: items.slice(0, 2), complete });
  return f;
}

const earlier = { playbackSwitch: 'separate', volumeSlider: 'grouped' };
const builtIn = { playbackSwitch: 'grouped', volumeSlider: 'disabled', debug: false };

test('R3 unrelated saves retain earlier presentation settings at every coverage level', async () => {
  for (const catalogue of [undefined, { devices: items, complete: false }, { devices: items, complete: true }]) {
    const original = { ...earlier, devices: [hidden], _bridge: { name: 'Child' }, extra: 42 };
    const f = fixture(original);
    f.draft.load(catalogue);
    if (catalogue) {
      assert.deepEqual(f.draft.settings(ids[0]), { ...earlier, debug: false });
    }
    assert.equal(f.updates.length, 0);
    await f.draft.changeAccount('debug', true);
    assert.deepEqual(f.saved, { platform: 'Toniebox', name: 'Lab', ...original, debug: true });
  }
});

test('R3 sparse records take built-in defaults and newly observed IDs keep the platform fallback', async () => {
  const first = { accessoryId: ids[0], playbackSwitch: 'disabled' };
  const f = fixture({ ...earlier, devices: [hidden, first] });
  assert.deepEqual(f.draft.settings(ids[0]), { playbackSwitch: 'disabled', volumeSlider: 'disabled', debug: false });
  assert.deepEqual(f.draft.settings(ids[1]), { ...earlier, debug: false });
  await f.draft.changeDevice(ids[0], 'debug', true);
  assert.deepEqual(f.saved.devices, [hidden, { ...first, volumeSlider: 'disabled', debug: true }]);
  const next = fixture(f.saved);
  const fresh = { accessoryId: ids[2].replace('1111-', '2222-'), displayName: 'Bedroom' };
  next.draft.load({ devices: [fresh, ...items], complete: true });
  assert.deepEqual(next.draft.settings(fresh.accessoryId), { ...earlier, debug: false });
  assert.equal(next.draft.settings(ids[2]).volumeSlider, 'disabled');
  assert.equal(next.updates.length, 0);
});

test('R3 fresh settings and newly observed devices use independent built-in defaults', async () => {
  const f = fixture();
  assert.equal(f.draft.account.debug, false);
  assert.deepEqual(f.draft.settings(ids[0]), builtIn);
  await f.draft.changeDevice(ids[1], 'volumeSlider', 'grouped');
  const next = fixture(f.saved);
  next.draft.load({ devices: items, complete: true });
  assert.deepEqual(next.draft.settings(ids[2]), builtIn);
  assert.equal(next.draft.settings(ids[1]).volumeSlider, 'grouped');
  assert.deepEqual(f.saved.devices, [{ ...builtIn, accessoryId: ids[1], volumeSlider: 'grouped' }]);
});

test('R3 single edits preserve every other effective setting on save and reopen', async () => {
  for (const [field, value] of [['debug', true], ['volumeSlider', 'disabled'], ['playbackSwitch', 'grouped']]) {
    const f = fixture({ ...earlier, debug: true, devices: [hidden] });
    await f.draft.changeDevice(ids[0], field, value);
    const expected = { ...earlier, debug: false, [field]: value };
    assert.deepEqual(f.saved.devices, [hidden, { accessoryId: ids[0], ...expected }]);
    const next = fixture(f.saved);
    assert.deepEqual(next.draft.settings(ids[0]), expected);
    assert.deepEqual(next.draft.settings(ids[1]), { ...earlier, debug: false });
    assert.equal(next.draft.account.debug, true);
  }
});

test('R3 no conversion operation or writable platform layout remains in the form', async () => {
  const f = fixture(earlier);
  for (const method of ['convert', 'legacy', 'canConvert']) {
    assert.equal(method in f.draft, false);
  }
  for (const field of Object.keys(earlier)) {
    assert.throws(() => f.draft.changeAccount(field, 'disabled'));
  }
  const read = filename => readFile(new URL('../homebridge-ui/public/' + filename, import.meta.url), 'utf8');
  const app = await read('app.mjs');
  assert.doesNotMatch(app + await read('index.html'), /convert|migration|canConvert|verified/i);
  assert.equal(app.match(/api\.request\(/g)?.length, 1);
  assert.equal(f.updates.length, 0);
});

test('D1 hidden records survive edits to discovered devices and unrelated fields', async () => {
  const extra = { _bridge: { name: 'Test' }, future: { sentinel: true } };
  const f = fixture({ devices: [hidden], ...extra });
  await f.draft.changeDevice(ids[0], 'volumeSlider', 'separate');
  assert.deepEqual(f.saved.devices[0], hidden);
  assert.deepEqual(f.saved._bridge, extra._bridge);
  assert.deepEqual(f.saved.future, extra.future);
  assert.equal(f.saved.devices[1].accessoryId, ids[0]);
  assert.equal(Object.hasOwn(f.saved, 'playbackSwitch'), false);
  assert.equal(Object.hasOwn(f.saved, 'volumeSlider'), false);
});

test('D1 changing Global Debug preserves individual preferences', async () => {
  const f = fixture({ devices: [hidden] });
  await f.draft.changeDevice(ids[1], 'debug', true);
  await f.draft.changeAccount('debug', true);
  await f.draft.changeAccount('debug', false);
  assert.equal(f.saved.debug, false);
  assert.deepEqual(f.saved.devices.map(d => d.debug), [true, true]);
});

for (const field of ['username', 'password']) {
  test('D1 editing ' + field + ' invalidates even a late catalogue response', async () => {
    const f = fixture({ devices: [hidden] });
    await f.draft.changeAccount(field, 'SYNTHETIC');
    assert.deepEqual(f.draft.load({ devices: items, complete: true }), []);
    assert.throws(() => f.draft.changeDevice(ids[1], 'debug', true));
    assert.deepEqual(f.saved.devices, [hidden]);
  });
}

test('D1 duplicate device names have deterministic distinguishing suffixes', () => {
  const rows = items.map(d => ({ ...d, accessoryId: d.accessoryId.slice(0, -4) + 'aaaa' }));
  const titles = tabs(rows);
  assert.equal(titles[0].title, 'Kitchen');
  assert.equal(titles[1].title, 'Bedroom · 2aaaa');
  assert.equal(titles[2].title, 'Bedroom · 3aaaa');
  assert.deepEqual(tabs(rows.reverse()), titles.reverse());
});

test('D1 missing or ambiguous configuration never reconstructs records from tabs', async () => {
  assert.throws(() => new Draft([{}, {}], {}));
  const f = fixture({ devices: [hidden, hidden] });
  assert.deepEqual(f.draft.load({ devices: items, complete: true }), []);
  await f.draft.changeAccount('name', 'Test');
  assert.deepEqual(f.saved.devices, [hidden, hidden]);
  assert.equal(f.enabled, true);
});

test('D1 failed host draft updates leave Save disabled', async () => {
  let saved = false;
  const draft = new Draft([], {
    disableSaveButton() {}, enableSaveButton() {
      saved = true;
    },
    updatePluginConfig() {
      throw new Error('PRIVATE');
    },
  });
  await assert.rejects(draft.changeAccount('debug', true), /^Error: Draft update failed$/);
  assert.equal(saved, false);
});

test('R1 unavailable settings editable by verified ID only, removal deliberate and final array explicit', async () => {
  const f = fixture({ devices: [hidden], _bridge: { name: 'bridge' }, future: 42, volumeSlider: 'grouped' });
  const choices = f.draft.load({ devices: items.slice(0, 2), complete: true, unavailable: [items[2]] });
  assert.equal(choices.length, 3);
  assert.equal(choices[2].unavailable, true);
  assert.notEqual(choices[1].title, choices[2].title);
  assert.equal(f.draft.settings(ids[2]).debug, true);
  await f.draft.changeDevice(ids[2], 'playbackSwitch', 'separate');
  assert.deepEqual(f.saved.devices, [{ ...hidden, playbackSwitch: 'separate' }]);
  assert.equal(f.draft.settings(ids[1]).playbackSwitch, 'grouped');
  assert.throws(() => f.draft.remove(ids[1]));
  await f.draft.remove(ids[2]);
  assert.deepEqual(f.saved.devices, []);
  assert.equal(f.saved.future, 42);
  assert.equal(f.saved._bridge.name, 'bridge');
  assert.equal(f.saved.volumeSlider, 'grouped');
  assert.throws(() => f.draft.settings(ids[2]));
  const next = fixture(f.saved);
  next.draft.load({ devices: items, complete: true });
  assert.deepEqual(next.draft.settings(ids[2]), { ...builtIn, volumeSlider: 'grouped' });
  assert.deepEqual(f.saved.devices, []);
});

test('R1 unverified records stay hidden and account edits revoke removal', async () => {
  const f = fixture({ devices: [hidden, { accessoryId: ids[1], debug: true }] });
  const incoming = { complete: false, devices: items.slice(0, 1), unavailable: [items[2]] };
  const devices = f.draft.load(incoming);
  assert.deepEqual(devices.map(d => d.accessoryId), [ids[0], ids[2]]);
  assert.throws(() => f.draft.settings(ids[1]));
  await f.draft.changeAccount('password', 'SYNTHETIC');
  assert.throws(() => f.draft.remove(ids[2]));
  assert.deepEqual(f.draft.load(incoming), []);
  assert.deepEqual(f.saved.devices, [hidden, { accessoryId: ids[1], debug: true }]);
});

test('R1 duplicate names do not transfer unavailable preferences to a replacement or revive deleted rows', async () => {
  const f = fixture({ devices: [hidden], debug: true });
  const incoming = { complete: true, devices: [items[1]], unavailable: [items[2]] };
  f.draft.load(incoming);
  assert.equal(f.draft.settings(ids[1]).debug, false);
  await f.draft.remove(ids[2]);
  assert.deepEqual(f.draft.load(incoming), tabs([items[1]]));
  assert.equal(f.saved.debug, true);
  assert.deepEqual(f.saved.devices, []);
});

test('R1 saved last-known device remains manageable during an outage with fallback preserved', async () => {
  const f = fixture({ devices: [hidden], volumeSlider: 'grouped' });
  const [d] = f.draft.load({ complete: false, devices: [items[2]] });
  assert.ok(d.historical);
  await f.draft.changeDevice(ids[2], 'debug', false);
  assert.equal(f.saved.devices[0].debug, false);
  await f.draft.remove(ids[2]);
  assert.deepEqual(f.saved.devices, []);
  assert.equal(f.saved.volumeSlider, 'grouped');
});
