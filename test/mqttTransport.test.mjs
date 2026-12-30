import assert from 'node:assert/strict';
import { EventEmitter, getEventListeners } from 'node:events';
import net from 'node:net';
import https from 'node:https';
import { Duplex } from 'node:stream';
import { MqttClient } from 'mqtt';
import { createRequire } from 'node:module';
import { after, afterEach, before, beforeEach, mock, test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { formatWithOptions, inspect } from 'node:util';
import { createWebSocketStream, Receiver } from 'ws';
import mqttPacket from 'mqtt-packet';

const { Buffer, AbortController, queueMicrotask } = globalThis;
let createMqttTransport;
let createPacketGuard;
let totalAttempts = 0;
let testAttempts = 0;
const require = createRequire(import.meta.url);
const debug = require('debug');
const credentials = { uuid: 'SYNTHETIC_UUID', accessToken: 'SYNTHETIC_TOKEN' };
const routes = [{ routeId: 'SYNTHETIC_ROUTE', macAddress: 'SYNTHETIC-MAC' }];
const topic = 'external/toniebox/SYNTHETIC-MAC/volume/state';
const packet = { retain: true, qos: 1, dup: false };
before(async () => {
  const forbidden = () => {
    totalAttempts++; testAttempts++; throw new Error('Forbidden network');
  };
  mock.method(net.Socket.prototype, 'connect', forbidden);
  mock.method(globalThis, 'fetch', forbidden);
  ({ createMqttTransport, createPacketGuard } = await import('../dist/toniebox/mqttTransport.js'));
});
beforeEach(() => {
  testAttempts = 0;
});
afterEach(async () => {
  await nextTurn(); assert.equal(testAttempts, 0);
});
after(async () => {
  try {
    await nextTurn(); assert.equal(totalAttempts, 0);
  } finally {
    mock.restoreAll();
  }
});
function fixture(t, extras = {}) {
  let mono = 0;
  let client;
  const jobs = new Set();
  const messages = [];
  const statuses = [];
  const context = new AbortController();
  class Fake extends EventEmitter {
    constructor(options) {
      super(); this.options = options; this.connects = 0; this.ends = 0;
    }
    connect() {
      this.connects++; return this;
    }
    subscribe(request, callback) {
      this.request = request; this.ack = callback; return this;
    }
    end() {
      this.ends++; return this;
    }
  }
  const transport = createMqttTransport({
    onMessage: m => messages.push(m), onStatus: s => statuses.push(s),
    clock: { now: () => ({ monotonicMs: mono, wallMs: 1800000000000 + mono }) },
    scheduler: { schedule(callback, ms) {
      const j = { callback, at: mono + ms }; jobs.add(j); return () => jobs.delete(j);
    } },
    clientFactory: (_builder, options) => {
      client = new Fake(options); return client;
    },
    ...extras,
  });
  t.after(() => {
    transport.close();
    assert.equal(jobs.size, 0);
    assert.equal(getEventListeners(context.signal, 'abort').length, 0);
    if (client) {
      for (const name of ['connect', 'message', 'close', 'disconnect']) {
        assert.equal(client.listenerCount(name), 0);
      }
    }
  });
  return {
    transport, messages, statuses, jobs, context,
    get client() {
      return client;
    },
    start: (c = credentials, r = routes) => transport.connect(c, r, { signal: context.signal }),
    connected: () => client.emit('connect', { reasonCode: 0, sessionPresent: false }),
    ack: () => client.ack(null, Object.keys(client.request).map(topic => ({ topic, qos: 1 }))),
    emit: (body = 'x', meta = packet, name = topic) => client.emit('message', name, Buffer.from(body), meta),
    advance(ms, run = true) {
      mono += ms;
      if (run) {
        for (const j of [...jobs]) {
          if (j.at <= mono && jobs.delete(j)) {
            j.callback();
          }
        }
      }
    },
  };
}
test('construction is inert and exposes only guarded Playback and Volume publishing APIs', t => {
  const f = fixture(t);
  assert.deepEqual(Object.keys(f.transport).sort(), ['close', 'connect', 'getStatus', 'publishPlayback', 'publishVolume']);
  assert.equal(f.client, undefined);
  assert.equal(f.jobs.size, 0);
});
test('explicit v5 options disable automatic recovery and use private non-identifying credentials', async t => {
  const f = fixture(t); const p = f.start();
  const o = f.client.options;
  assert.equal(o.protocolVersion, 5); assert.equal(o.reconnectPeriod, 0);
  assert.equal(o.resubscribe, false); assert.equal(o.queueQoSZero, false);
  assert.equal(o.reconnectOnConnackError, false); assert.equal(o.clean, true);
  assert.equal(o.properties.sessionExpiryInterval, 0); assert.equal(o.properties.maximumPacketSize, 131072);
  assert.equal(o.username, credentials.uuid); assert.equal(o.password, credentials.accessToken);
  assert.match(o.clientId, /^hb-[0-9a-f-]+$/); assert.equal(o.will, undefined);
  f.connected(); assert.equal(Object.keys(f.client.request).length, 7);
  for (const v of Object.values(f.client.request)) {
    assert.deepEqual(v, { qos: 1, rap: false, rh: 0 });
  }
  f.ack(); assert.deepEqual(await p, { ok: true });
});
const invalidRoutes = [
  [], null, [{ routeId: 'a' }], [{ routeId: 'a', macAddress: '' }],
  ...['a/b', 'a\\b', 'a+b', 'a#b', 'a b', 'a\n', '\0a'].map(macAddress => [{ routeId: 'a', macAddress }]),
  [{ routeId: 'a', macAddress: 'ONE' }, { routeId: 'a', macAddress: 'TWO' }],
  [{ routeId: 'a', macAddress: 'one' }, { routeId: 'b', macAddress: 'ONE' }],
  Array.from({ length: 101 }, (_, i) => ({ routeId: 'r' + i, macAddress: 'm' + i })),
  Array.from({ length: 100 }, (_, i) => ({ routeId: 'r' + i, macAddress: 'x'.repeat(250) + i })),
];
for (const [i, value] of invalidRoutes.entries()) {
  test('invalid route plan rejected before dispatch ' + i, async t => {
    const f = fixture(t); assert.equal((await f.start(credentials, value)).error.kind, 'invalid-input');
    assert.equal(f.client, undefined); assert.equal(f.jobs.size, 0);
  });
}
for (const value of [null, {}, { uuid: '', accessToken: 'x' }, { uuid: 'x', accessToken: 'bad token' }]) {
  test('invalid credentials are inert: ' + inspect(value), async t => {
    const f = fixture(t); assert.equal((await f.start(value)).error.kind, 'invalid-input'); assert.equal(f.client, undefined);
  });
}
test('two routes get fourteen exact subscriptions and unknown topics are ignored', async t => {
  const f = fixture(t); const p = f.start(credentials, [...routes, { routeId: 'second', macAddress: 'other' }]);
  f.connected(); assert.equal(Object.keys(f.client.request).length, 14); f.ack(); await p;
  f.emit('x', packet, 'external/toniebox/UNAPPROVED/volume/state'); assert.equal(f.messages.length, 0);
  f.emit('x', packet, 'external/toniebox/OTHER/volume/state'); assert.equal(f.messages[0].routeId, 'second');
});
test('early messages preserve FIFO, receipt time, flags and payload ownership', async t => {
  const f = fixture(t); const p = f.start(); f.connected();
  const body = Buffer.from('original');
  f.client.emit('message', topic, body, packet); body.fill(0);
  f.advance(20); f.emit('second', { retain: false, qos: 0, dup: true });
  assert.equal(f.messages.length, 0); f.ack(); assert.equal((await p).ok, true);
  assert.equal(Buffer.from(f.messages[0].payload).toString(), 'original');
  assert.equal(f.messages[0].receivedAtMs, 1800000000000);
  assert.equal(f.messages[1].receivedAtMs, 1800000000020);
  assert.equal(f.messages[1].duplicate, true); assert.equal(f.messages[1].retained, false);
  assert.equal(f.messages[1].qos, 0); assert.equal('session' in f.messages[0], false);
});
for (const mode of ['missing', 'downgrade', 'duplicate', 'refused', 'wrong-topic']) {
  test('invalid SUBACK: ' + mode, async t => {
    const f = fixture(t); const p = f.start(); f.connected(); f.emit();
    const grants = Object.keys(f.client.request).map(topic => ({ topic, qos: 1 }));
    if (mode === 'missing') {
      grants.pop();
    }
    if (mode === 'downgrade') {
      grants[0].qos = 0;
    }
    if (mode === 'duplicate') {
      grants[0] = grants[1];
    }
    if (mode === 'refused') {
      grants[0].qos = 128;
    }
    if (mode === 'wrong-topic') {
      grants[0].topic = 'unknown';
    }
    f.client.ack(null, grants);
    assert.equal((await p).error.kind, 'subscription-refused'); assert.equal(f.messages.length, 0);
  });
}
for (const phase of ['before', 'connect', 'subscribe', 'ready']) {
  test('cancellation and late events during ' + phase, async t => {
    const f = fixture(t);
    if (phase === 'before') {
      f.context.abort();
    }
    const p = f.start();
    if (phase === 'subscribe' || phase === 'ready') {
      f.connected();
    }
    if (phase === 'ready') {
      f.ack(); await p;
    }
    f.context.abort('SYNTHETIC_SECRET');
    if (phase !== 'ready') {
      assert.equal((await p).error.kind, 'cancelled');
    }
    if (f.client) {
      f.client.emit('error', new Error('SYNTHETIC_SECRET')); f.emit(); f.client.emit('connect', {});
    }
    assert.equal(f.transport.getStatus().phase, 'closed'); assert.equal(f.messages.length, 0);
    assert.equal(inspect(f.statuses).includes('SYNTHETIC_SECRET'), false);
  });
}
for (const phase of ['connect', 'subscribe', 'late']) {
  test('bounded deadline: ' + phase, async t => {
    const f = fixture(t); const p = f.start();
    if (phase === 'subscribe') {
      f.advance(19000); f.connected(); f.advance(10000);
    } else {
      f.advance(20000, phase !== 'late'); if (phase === 'late') {
        f.connected();
      }
    }
    assert.equal((await p).error.kind, 'timeout');
  });
}
test('duplicate connect closes safely and disposal is permanent', async t => {
  const f = fixture(t); const p = f.start(); f.connected(); f.connected();
  assert.equal((await p).error.kind, 'protocol'); f.transport.close(); f.transport.close();
  assert.equal((await f.start()).error.kind, 'closed'); assert.equal(f.client.connects, 1);
});
for (const code of [134, 135, 137, undefined]) {
  test('safe broker/transport failure ' + code, async t => {
    const f = fixture(t); const p = f.start();
    f.client.emit('error', { code, message: credentials.accessToken, cause: credentials });
    const r = await p; assert.equal(r.ok, false);
    assert.equal(inspect(r).includes(credentials.accessToken), false);
    assert.equal(r.error.kind, code === 134 || code === 135 ? 'authentication-refused' : 'transport');
  });
}
for (const mode of ['payload', 'bytes', 'count']) {
  test('resource bound: ' + mode, async t => {
    const f = fixture(t); const p = f.start(); f.connected();
    if (mode === 'payload') {
      f.emit(Buffer.alloc(65537));
    } else if (mode === 'bytes') {
      for (let i = 0; i < 17; i++) {
        f.emit(Buffer.alloc(65536));
      }
    } else {
      for (let i = 0; i < 1025; i++) {
        f.emit('');
      }
    }
    assert.equal((await p).error.kind, 'resource-limit'); assert.equal(f.messages.length, 0);
  });
}
test('exact application and early-buffer limits are accepted', async t => {
  const f = fixture(t); const p = f.start(); f.connected();
  for (let i = 0; i < 16; i++) {
    f.emit(Buffer.alloc(65536));
  }
  f.ack(); assert.equal((await p).ok, true); assert.equal(f.messages.length, 16);
});
test('callback cancellation while draining never publishes remaining buffered messages', async t => {
  let f;
  f = fixture(t, { onMessage: m => {
    f.messages.push(m); f.context.abort();
  } });
  const p = f.start(); f.connected(); f.emit('a'); f.emit('b'); f.ack();
  assert.equal((await p).error.kind, 'cancelled'); assert.equal(f.messages.length, 1);
});
test('reentrant message delivery during draining preserves FIFO', async t => {
  let f;
  f = fixture(t, { onMessage: m => {
    f.messages.push(m); if (f.messages.length === 1) {
      f.emit('c');
    }
  } });
  const p = f.start(); f.connected(); f.emit('a'); f.emit('b'); f.ack(); await p;
  assert.deepEqual(f.messages.map(m => Buffer.from(m.payload).toString()), ['a', 'b', 'c']);
});
async function guarded(chunks, end = true) {
  const g = createPacketGuard(); const output = []; const errors = [];
  g.on('data', b => output.push(Buffer.from(b))); g.on('error', e => errors.push(e.message));
  for (const b of chunks) {
    if (!g.destroyed) {
      g.write(b);
    }
  }
  if (end) {
    g.end();
  } else {
    g.destroy();
  }
  await nextTurn();
  assert.equal(g.destroyed, true);
  return { output: Buffer.concat(output), errors };
}
function publish(size) {
  return mqttPacket.generate({ cmd: 'publish', topic: 'x', payload: Buffer.alloc(size), qos: 0, retain: false }, { protocolVersion: 5 });
}
test('guard preserves consecutive valid packets and arbitrary fragmentation', async () => {
  const original = Buffer.concat([Buffer.from([0xd0, 0]), publish(400), Buffer.from([0xd0, 0])]);
  for (const width of [1, 2, 3, 16, original.length]) {
    const chunks = []; for (let i = 0; i < original.length; i += width) {
      chunks.push(original.subarray(i, i + width));
    }
    const r = await guarded(chunks); assert.deepEqual(r.output, original); assert.deepEqual(r.errors, []);
  }
});
test('guard accepts exactly 128 KiB and rejects one byte over before forwarding the header', async () => {
  const exact = publish(131064); assert.equal(exact.length, 131072);
  const a = await guarded([exact]); assert.deepEqual(a.output, exact); assert.deepEqual(a.errors, []);
  const b = await guarded([publish(131065)]); assert.equal(b.output.length, 0); assert.deepEqual(b.errors, ['resource-limit']);
});
for (const bytes of [[0x30,128,128,128,128], [0x30,128,0], [0x30,129,128,0]]) {
  test('guard rejects malformed/overlong length ' + bytes.join('-'), async () => {
    const r = await guarded(bytes.map(b => Buffer.from([b])));
    assert.deepEqual(r.errors, ['protocol']); assert.equal(r.output.length, 0);
  });
}
for (const bytes of [[0x30], [0x30,128], [0x30,3,0]]) {
  test('incomplete close ' + bytes.join('-'), async () => {
    assert.deepEqual((await guarded([Buffer.from(bytes)])).errors, ['protocol']);
    assert.deepEqual((await guarded([Buffer.from(bytes)], false)).errors, []);
  });
}
test('16 MiB declaration rejects before fragmented 2 MiB body is forwarded', async () => {
  const chunks = [Buffer.from([0x30,128,128,128,8]), ...Array.from({ length: 128 }, () => Buffer.alloc(16384))];
  const r = await guarded(chunks); assert.equal(r.output.length, 0); assert.deepEqual(r.errors, ['resource-limit']);
});
for (const type of [0x10, 0x20, 0x30, 0x90, 0xe0]) {
  test('all inbound packet types bounded: ' + type, async () => {
    assert.deepEqual((await guarded([Buffer.from([type,128,128,128,8])])).errors, ['resource-limit']);
  });
}
test('packet debug tracing is detected without altering shared settings', async t => {
  const saved = debug.disable();
  try {
    debug.enable('mqtt-packet:*');
    const f = fixture(t); const r = await f.start();
    assert.equal(r.error.kind, 'unsafe-tracing'); assert.equal(f.client, undefined);
    assert.equal(debug.enabled('mqtt-packet:parser'), true);
    const g = await guarded([Buffer.from([0xd0, 0])]);
    assert.deepEqual(g.errors, ['unsafe-tracing']); assert.equal(g.output.length, 0);
  } finally {
    debug.enable(saved);
  }
});
test('actual packet writer can trace synthetic secrets despite no MQTT client logger', () => {
  const saved = debug.disable(); const oldLog = debug.log; const lines = [];
  try {
    debug.log = (...args) => lines.push(formatWithOptions(debug.inspectOpts, ...args));
    debug.enable('mqtt-packet:writeToStream');
    mqttPacket.generate({ cmd: 'connect', protocolVersion: 5, protocolId: 'MQTT', clean: true,
      clientId: 'synthetic', keepalive: 0, username: credentials.uuid, password: credentials.accessToken });
    assert.equal(lines.some(s => s.includes(credentials.accessToken)), true);
  } finally {
    debug.log = oldLog; debug.enable(saved);
  }
});
class SyntheticSocket extends EventEmitter {
  constructor() {
    super(); this.CONNECTING = 0; this.OPEN = 1; this.CLOSED = 3; this.readyState = 1;
    this.isPaused = false; this.sent = []; this.parser = mqttPacket.parser({ protocolVersion: 5 });
    this.parser.on('error', () => assert.fail('Invalid outbound MQTT'));
    this.parser.on('packet', p => {
      this.sent.push(p); this.respond?.(p);
    });
  }
  send(bytes, done) {
    this.parser.parse(bytes); done?.();
  }
  pause() {
    this.isPaused = true;
  }
  resume() {
    this.isPaused = false;
  }
  terminate() {
    if (this.readyState !== 3) {
      this.readyState = 3; this.emit('close');
    }
  }
  receive(packet) {
    this.emit('message', mqttPacket.generate(packet, { protocolVersion: 5 }), true);
  }
}
async function flush() {
  for (let i = 0; i < 8; i++) {
    await nextTurn();
  }
}
test('real ws stream, guard and MQTT.js process CONNECT, early PUBLISH, SUBACK and PUBACK', async t => {
  const socket = new SyntheticSocket(); const messages = [];
  const stream = createWebSocketStream(socket);
  const transport = createMqttTransport({ streamFactory: () => stream, onMessage: m => messages.push(m) });
  t.after(() => transport.close());
  socket.respond = p => {
    if (p.cmd === 'connect') {
      queueMicrotask(() => socket.receive({ cmd: 'connack', reasonCode: 0, sessionPresent: false }));
    }
    if (p.cmd === 'subscribe') {
      queueMicrotask(() => {
        socket.receive({ cmd: 'publish', topic, payload: Buffer.from('state'), qos: 1, messageId: 42, retain: true, dup: false });
        socket.receive({ cmd: 'suback', messageId: p.messageId, granted: p.subscriptions.map(() => 1) });
      });
    }
  };
  assert.equal((await transport.connect(credentials, routes)).ok, true);
  await flush();
  assert.equal(messages.length, 1); assert.equal(messages[0].retained, true);
  assert.equal(socket.sent.filter(p => p.cmd === 'subscribe').length, 1);
  assert.equal(socket.sent.some(p => p.cmd === 'puback' && p.messageId === 42), true);
  transport.close(); await flush(); assert.equal(stream.destroyed, true); assert.equal(socket.readyState, 3);
});
test('actual guarded ws-stream path rejects oversized declaration and cannot deliver later data', async t => {
  const socket = new SyntheticSocket(); const stream = createWebSocketStream(socket); const messages = [];
  const transport = createMqttTransport({ streamFactory: () => stream, onMessage: m => messages.push(m) });
  t.after(() => transport.close());
  const p = transport.connect(credentials, routes);
  socket.receive({ cmd: 'connack', reasonCode: 0, sessionPresent: false });
  await flush();
  socket.emit('message', Buffer.from([0x30,128,128,128,8]), true);
  for (let i = 0; i < 128 && !stream.destroyed; i++) {
    socket.emit('message', Buffer.alloc(16384), true);
  }
  assert.equal((await p).error.kind, 'resource-limit');
  await flush(); assert.equal(messages.length, 0); assert.equal(stream.destroyed, true); assert.equal(socket.readyState, 3);
});
test('actual WebSocket receiver independently rejects a frame declaring more than 1 MiB', async () => {
  const receiver = new Receiver({ isServer: false, maxPayload: 1048576 });
  const errors = []; receiver.on('error', e => errors.push(e.code));
  const frame = Buffer.alloc(10); frame[0] = 0x82; frame[1] = 127; frame.writeBigUInt64BE(1048577n, 2);
  receiver.write(frame); await nextTurn();
  assert.deepEqual(errors, ['WS_ERR_UNSUPPORTED_MESSAGE_LENGTH']); receiver.destroy();
});
test('independent attempt counters detect assertions sanitised by the adapter', async t => {
  let forbidden = 0;
  const f = fixture(t, { clientFactory: () => {
    forbidden++; throw new Error('secret');
  } });
  assert.equal((await f.start()).error.kind, 'dependency'); assert.equal(forbidden, 1);
});

for (const timing of ['before-receive', 'after-receive']) {
  const title = timing === 'after-receive'
    ? 'KNOWN LIMITATION: runtime tracing exposes synthetic buffered payload'
    : 'runtime tracing before receive is rejected';
  test(title, async t => {
    const socket = new SyntheticSocket();
    const stream = createWebSocketStream(socket);
    const messages = [];
    const transport = createMqttTransport({ streamFactory: () => stream, onMessage: m => messages.push(m) });
    t.after(() => transport.close());
    socket.respond = p => {
      if (p.cmd === 'connect') {
        queueMicrotask(() => socket.receive({ cmd: 'connack', reasonCode: 0, sessionPresent: false }));
      }
      if (p.cmd === 'subscribe') {
        queueMicrotask(() => socket.receive({ cmd: 'suback', messageId: p.messageId, granted: p.subscriptions.map(() => 1) }));
      }
    };
    assert.equal((await transport.connect(credentials, routes)).ok, true);
    await flush();
    const encoded = mqttPacket.generate({
      cmd: 'publish', topic, payload: Buffer.from('SYNTHETIC_PRIVATE_PAYLOAD'), qos: 0, retain: false,
    }, { protocolVersion: 5 });
    const saved = debug.disable();
    const oldLog = debug.log;
    const lines = [];
    try {
      debug.log = (...args) => lines.push(formatWithOptions(debug.inspectOpts, ...args));
      if (timing === 'before-receive') {
        debug.enable('mqtt-packet:*');
      }
      socket.emit('message', encoded, true);
      if (timing === 'after-receive') {
        debug.enable('mqtt-packet:*');
      }
      await flush();
      const payloadExposed = lines.some(line => line.includes('SYNTHETIC_PRIVATE_PAYLOAD'));
      const topicExposed = lines.some(line => line.includes(topic));
      // Characterisation, NOT a confidentiality guarantee. A dependency fix must change this result.
      assert.equal(payloadExposed, timing === 'after-receive', 'Review the accepted runtime-tracing limitation if this changes');
      assert.equal(topicExposed, timing === 'after-receive');
      if (timing === 'before-receive') {
        assert.equal(transport.getStatus().error.kind, 'unsafe-tracing');
        assert.equal(messages.length, 0);
      }
    } finally {
      try {
        transport.close();
        await flush();
      } finally {
        debug.log = oldLog;
        debug.enable(saved);
      }
    }
  });
}

test('invalid constructor dependencies fail with a fixed safe error', () => {
  for (const options of [null, {}, { onMessage() {}, clock: null }, { onMessage() {}, scheduler: null }]) {
    assert.throws(() => createMqttTransport(options), { name: 'TypeError', message: 'Invalid MQTT transport options' });
  }
});

test('route plans and public status snapshots are independently owned', async t => {
  const f = fixture(t);
  const plan = [{ ...routes[0] }];
  const p = f.start(credentials, plan);
  plan[0].macAddress = 'CHANGED';
  plan.push({ routeId: 'new', macAddress: 'NEW' });
  f.connected();
  assert.equal(Object.keys(f.client.request).length, 7);
  assert.ok(f.client.request[topic]);
  f.ack();
  await p;
  f.transport.getStatus().phase = 'closed';
  assert.equal(f.transport.getStatus().phase, 'ready');
  f.context.abort();
  f.transport.getStatus().error.kind = 'invalid-input';
  assert.equal(f.transport.getStatus().error.kind, 'cancelled');
  assert.equal(f.client.options.username, undefined);
  assert.equal(f.client.options.password, undefined);
});

test('a second connect cannot replace or cancel the first attempt', async t => {
  const f = fixture(t);
  const first = f.start();
  assert.equal((await f.start()).error.kind, 'closed');
  f.connected();
  f.ack();
  assert.equal((await first).ok, true);
  assert.equal(f.client.connects, 1);
});

for (const [index, connack] of [null, {}, { reasonCode: 0, sessionPresent: true }, { reasonCode: 1, sessionPresent: false }].entries()) {
  test('malformed or incompatible CONNACK ' + index, async t => {
    const f = fixture(t);
    const p = f.start();
    f.client.emit('connect', connack);
    assert.equal((await p).error.kind, 'protocol');
    assert.equal(f.client.request, undefined);
  });
}

for (const mode of ['error', 'null-grants', 'null-entry']) {
  test('malformed SUBACK callback ' + mode, async t => {
    const f = fixture(t);
    const p = f.start();
    f.connected();
    const grants = Object.keys(f.client.request).map(topic => ({ topic, qos: 1 }));
    if (mode === 'null-entry') {
      grants[0] = null;
    }
    f.client.ack(mode === 'error' ? new Error('SYNTHETIC_PRIVATE_ERROR') : null, mode === 'null-grants' ? null : grants);
    assert.equal((await p).error.kind, 'subscription-refused');
    assert.equal(inspect(f.statuses).includes('SYNTHETIC_PRIVATE_ERROR'), false);
  });
}

test('duplicate and abandoned SUBACK callbacks cannot redeliver data', async t => {
  const f = fixture(t);
  const p = f.start();
  f.connected();
  f.emit();
  f.ack();
  await p;
  f.ack();
  assert.equal(f.messages.length, 1);
  f.context.abort();
  f.ack();
  f.emit();
  assert.equal(f.messages.length, 1);
  assert.equal(f.jobs.size, 0);
});

test('cancelled deadline callbacks cannot terminate a ready connection or restart a closed one', async t => {
  const f = fixture(t);
  const p = f.start();
  const connectTimer = [...f.jobs][0];
  f.connected();
  const subscribeTimer = [...f.jobs][0];
  f.ack();
  await p;
  f.advance(60000);
  connectTimer.callback();
  subscribeTimer.callback();
  assert.equal(f.transport.getStatus().phase, 'ready');
  f.transport.close();
  connectTimer.callback();
  subscribeTimer.callback();
  assert.equal(f.jobs.size, 0);
  assert.equal(f.client.connects, 1);
});

test('client returned after reentrant cancellation is disposed without connecting', async t => {
  let f;
  let returned;
  f = fixture(t, { clientFactory: (_builder, options) => {
    returned = new EventEmitter();
    returned.options = options;
    returned.ends = 0;
    returned.connect = () => assert.fail('Cancelled client must not connect');
    returned.end = () => {
      returned.ends++;
    };
    f.context.abort();
    return returned;
  } });
  assert.equal((await f.start()).error.kind, 'cancelled');
  assert.equal(returned.ends, 1);
  assert.equal(returned.options.password, undefined);
  returned.emit('error', new Error('SYNTHETIC_PRIVATE_ERROR'));
  assert.equal(returned.listenerCount('connect'), 0);
});

test('stream returned after reentrant cancellation is destroyed', async t => {
  const controller = new AbortController();
  const raw = new Duplex({ read() {}, write(_chunk, _encoding, done) {
    done();
  } });
  const adapter = createMqttTransport({
    onMessage() {},
    streamFactory() {
      controller.abort(); return raw;
    },
  });
  t.after(() => adapter.close());
  const result = await adapter.connect(credentials, routes, { signal: controller.signal });
  assert.equal(result.error.kind, 'cancelled');
  await flush();
  assert.equal(raw.destroyed, true);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  raw.emit('error', new Error('SYNTHETIC_PRIVATE_ERROR'));
});

test('an injected end exception does not prevent settlement or cleanup', async t => {
  const f = fixture(t);
  const p = f.start();
  f.client.end = () => {
    throw new Error('SYNTHETIC_PRIVATE_ERROR');
  };
  f.context.abort();
  assert.equal((await p).error.kind, 'cancelled');
  assert.equal(f.jobs.size, 0);
  assert.equal(inspect(f.statuses).includes('SYNTHETIC_PRIVATE_ERROR'), false);
});

for (const extras of [
  { clock: { now() {
    throw new Error('SYNTHETIC_PRIVATE_ERROR');
  } } },
  { clock: { now: () => ({ monotonicMs: NaN, wallMs: 0 }) } },
  { scheduler: { schedule() {
    throw new Error('SYNTHETIC_PRIVATE_ERROR');
  } } },
]) {
  test('invalid clock or scheduler settles safely', async t => {
    const f = fixture(t, extras);
    assert.equal((await f.start()).error.kind, 'dependency');
    assert.equal(inspect(f.statuses).includes('SYNTHETIC_PRIVATE_ERROR'), false);
  });
}

test('delivery callback exceptions are sanitised and stop further deliveries', async t => {
  const f = fixture(t, { onMessage() {
    throw new Error('SYNTHETIC_PRIVATE_ERROR');
  } });
  const p = f.start();
  f.connected();
  f.emit();
  f.emit();
  f.ack();
  assert.equal((await p).error.kind, 'dependency');
  assert.equal(inspect(f.statuses).includes('SYNTHETIC_PRIVATE_ERROR'), false);
});

test('production WebSocket configuration fixes origin, TLS, redirects and limits without dispatch', async t => {
  let captured;
  const requestMock = mock.method(https, 'request', options => {
    captured = options;
    throw new Error('SYNTHETIC_REQUEST_INTERCEPTED');
  });
  try {
    const adapter = createMqttTransport({ onMessage() {} });
    t.after(() => adapter.close());
    const result = await adapter.connect(credentials, routes);
    assert.equal(result.error.kind, 'dependency');
    assert.equal(requestMock.mock.calls.length, 1);
    assert.equal(captured.host, 'ici.tonie.cloud');
    assert.equal(captured.port, 443);
    assert.equal(captured.path, '/');
    assert.equal(captured.rejectUnauthorized, true);
    assert.equal(captured.followRedirects, false);
    assert.equal(captured.maxPayload, 1048576);
    assert.equal(captured.perMessageDeflate, false);
    assert.equal(captured.headers['Sec-WebSocket-Protocol'], 'mqtt');
    assert.equal(inspect(captured).includes(credentials.accessToken), false);
  } finally {
    requestMock.mock.restore();
  }
});

test('tracing enabled after construction but before connect is rejected without changing namespaces', async t => {
  const f = fixture(t);
  const saved = debug.disable();
  const previousLog = debug.log;
  const lines = [];
  try {
    debug.log = (...args) => lines.push(formatWithOptions(debug.inspectOpts, ...args));
    debug.enable('other-plugin:*,mqtt-packet:parser');
    assert.equal((await f.start()).error.kind, 'unsafe-tracing');
    assert.equal(f.client, undefined);
    assert.equal(debug.enabled('other-plugin:example'), true);
    assert.equal(lines.length, 0);
  } finally {
    debug.log = previousLog;
    debug.enable(saved);
  }
});

function realFixture(t, response, extras = {}) {
  const socket = new SyntheticSocket();
  const raw = createWebSocketStream(socket);
  const messages = [];
  const controller = new AbortController();
  let builtClient;
  const adapter = createMqttTransport({
    ...extras,
    onMessage: m => messages.push(m),
    streamFactory: () => raw,
    clientFactory: (builder, options) => {
      builtClient = new MqttClient(builder, options);
      return builtClient;
    },
  });
  socket.respond = p => {
    if (p.cmd === 'connect') {
      queueMicrotask(() => socket.receive({ cmd: 'connack', reasonCode: 0, sessionPresent: false }));
    }
    if (p.cmd === 'subscribe') {
      response?.(socket, p);
    }
  };
  t.after(async () => {
    adapter.close();
    await flush();
    assert.equal(raw.destroyed, true);
    assert.equal(socket.readyState, 3);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.equal(raw.listeners('error').some(fn => fn.name === 'onError'), false);
    assert.equal(builtClient.listenerCount('message'), 0);
    assert.equal(builtClient.listenerCount('disconnect'), 0);
  });
  return { socket, raw, messages, adapter, controller,
    get client() {
      return builtClient;
    },
    start: (options = {}) => adapter.connect(credentials, routes, { signal: controller.signal, ...options }),
  };
}
const acceptSubscriptions = (socket, p) => queueMicrotask(() => socket.receive({
  cmd: 'suback', messageId: p.messageId, granted: p.subscriptions.map(() => 1),
}));

test('real receive path preserves split headers, many chunks and consecutive packets', async t => {
  const f = realFixture(t, acceptSubscriptions);
  assert.equal((await f.start()).ok, true);
  const a = mqttPacket.generate({ cmd: 'publish', topic, payload: Buffer.alloc(200, 97), qos: 0, retain: false },
    { protocolVersion: 5 });
  for (const byte of a) {
    f.socket.emit('message', Buffer.from([byte]), true);
  }
  const b = mqttPacket.generate({ cmd: 'publish', topic, payload: Buffer.from('b'), qos: 0, retain: true },
    { protocolVersion: 5 });
  f.socket.emit('message', Buffer.concat([b, b]), true);
  await flush();
  assert.equal(f.messages.length, 3);
  assert.deepEqual(Buffer.from(f.messages[0].payload), Buffer.alloc(200, 97));
  assert.deepEqual(f.messages.slice(1).map(m => [Buffer.from(m.payload).toString(), m.retained]), [['b', true], ['b', true]]);
  assert.deepEqual(f.socket.sent.map(p => p.cmd), ['connect', 'subscribe']);
});

test('real parser sees a packet exactly at 128 KiB but never one byte over', async t => {
  const f = realFixture(t, acceptSubscriptions);
  await f.start();
  let received = 0;
  f.client.on('packetreceive', p => {
    if (p.cmd === 'publish') {
      received++;
    }
  });
  // Unapproved topic avoids the separate, smaller application-payload delivery limit.
  const exact = publish(131064);
  f.socket.emit('message', exact, true);
  await flush();
  assert.equal(received, 1);
  assert.equal(f.adapter.getStatus().phase, 'ready');
  f.socket.emit('message', publish(131065), true);
  await flush();
  assert.equal(received, 1);
  assert.equal(f.adapter.getStatus().error.kind, 'resource-limit');
  assert.equal(f.messages.length, 0);
});

for (const mode of ['abrupt-close', 'cancel', 'dispose']) {
  test('real incomplete packet cleanup: ' + mode, async t => {
    const f = realFixture(t);
    const p = f.start();
    await flush();
    f.socket.emit('message', Buffer.from([0x30, 127, 0]), true);
    await flush();
    if (mode === 'abrupt-close') {
      f.socket.terminate();
    } else if (mode === 'cancel') {
      f.controller.abort();
    } else {
      f.adapter.close();
    }
    const result = await p;
    assert.equal(result.ok, false);
    if (mode === 'cancel') {
      assert.equal(result.error.kind, 'cancelled');
    }
    if (mode === 'dispose') {
      assert.equal(result.error.kind, 'closed');
    }
    await flush();
    f.socket.emit('message', publish(10), true);
    f.client.emit('error', new Error('SYNTHETIC_PRIVATE_ERROR'));
    await flush();
    assert.equal(f.messages.length, 0);
    assert.equal(f.socket.sent.filter(p => p.cmd === 'connect').length, 1);
  });
}

for (const grants of [[1, 1, 1, 1, 1, 1, 0], [1, 1, 1, 1, 1, 1, 128], [1, 1]]) {
  test('actual MQTT.js subscription result fails all-or-nothing readiness: ' + grants.join(','), async t => {
    const f = realFixture(t, (socket, p) => queueMicrotask(() => {
      socket.receive({ cmd: 'suback', messageId: p.messageId, granted: grants });
    }));
    assert.equal((await f.start()).ok, false);
    assert.equal(f.adapter.getStatus().phase, 'closed');
    assert.equal(f.messages.length, 0);
  });
}

test('real guarded path forwards zero oversized packet bytes in the fragmented 16 MiB reproduction', async t => {
  const f = realFixture(t);
  const p = f.start();
  await flush();
  let forwarded = 0;
  const observe = chunk => {
    forwarded += chunk.length;
  };
  f.client.stream.on('data', observe);
  try {
    for (const byte of [0x30, 128, 128, 128, 8]) {
      f.socket.emit('message', Buffer.from([byte]), true);
    }
    for (let i = 0; i < 128; i++) {
      f.socket.emit('message', Buffer.alloc(16384), true);
    }
    assert.equal((await p).error.kind, 'resource-limit');
    await flush();
    assert.equal(forwarded, 0);
    assert.equal(f.messages.length, 0);
    assert.equal(f.raw.destroyed, true);
    assert.equal(f.client.stream.destroyed, true);
    assert.deepEqual(f.socket.sent.map(p => p.cmd), ['connect', 'subscribe']);
  } finally {
    f.client.stream.removeListener('data', observe);
  }
});

for (const reasonCode of [134, 135]) {
  test('real broker authentication refusal is terminal: ' + reasonCode, async t => {
    const f = realFixture(t);
    f.socket.respond = p => {
      if (p.cmd === 'connect') {
        queueMicrotask(() => f.socket.receive({ cmd: 'connack', reasonCode, sessionPresent: false }));
      }
    };
    const result = await f.start();
    assert.deepEqual(result, { ok: false, error: { kind: 'authentication-refused', reasonCode, origin: 'error' } });
    await flush();
    assert.deepEqual(f.socket.sent.map(p => p.cmd), ['connect']);
    assert.equal((await f.start()).error.kind, 'closed');
  });
}

test('default establishment timer is unreferenced and cancelled on disposal', async () => {
  const handles = new Set();
  let unrefCount = 0;
  const timerMock = mock.method(globalThis, 'setTimeout', () => {
    const handle = { unref() {
      unrefCount++;
    } };
    handles.add(handle);
    return handle;
  });
  const clearMock = mock.method(globalThis, 'clearTimeout', handle => handles.delete(handle));
  let adapter;
  try {
    adapter = createMqttTransport({
      onMessage() {},
      clientFactory: (_builder, options) => {
        const client = new EventEmitter();
        client.options = options;
        client.connect = () => client;
        client.end = () => client;
        return client;
      },
    });
    const p = adapter.connect(credentials, routes);
    assert.equal(handles.size, 1);
    assert.equal(unrefCount, 1);
    adapter.close();
    assert.equal((await p).error.kind, 'closed');
    assert.equal(handles.size, 0);
  } finally {
    adapter?.close();
    timerMock.mock.restore();
    clearMock.mock.restore();
  }
});


for (const reasonCode of [134, 135]) {
  test('real parser refusal provenance for DISCONNECT ' + reasonCode, async t => {
    const f = realFixture(t, acceptSubscriptions); assert.equal((await f.start()).ok, true);
    f.socket.receive({ cmd: 'disconnect', reasonCode }); await flush();
    // mqtt-packet rejects 134 as an invalid DISCONNECT reason before emitting a packet.
    assert.deepEqual(f.adapter.getStatus().error, reasonCode === 135
      ? { kind: 'authentication-refused', reasonCode, origin: 'disconnect' } : { kind: 'transport' });
    assert.deepEqual(f.socket.sent.map(p => p.cmd), ['connect', 'subscribe']);
  });
}

test('generic MQTT error 135 never claims broker DISCONNECT provenance', async t => {
  const f = fixture(t); const p = f.start(); f.connected(); f.ack(); await p;
  f.client.emit('error', { code: 135, message: 'SYNTHETIC_SECRET' });
  assert.deepEqual(f.transport.getStatus().error, { kind: 'authentication-refused', reasonCode: 135, origin: 'error' });
});


test('real manager + lifecycle + guarded MQTT.js/ws sustain rotation and bounded broker recovery', async t => {
  const { createTokenManager } = await import('../dist/toniebox/tokenManager.js');
  const { createMqttLifecycle } = await import('../dist/toniebox/mqttLifecycle.js');
  let mono = 0, logins = 0, refreshes = 0, serial = 0;
  const jobs = new Set(), sessions = [], messages = [];
  const scheduler = { schedule(callback, ms) {
    const job = { callback, at: mono + ms }; jobs.add(job); return () => jobs.delete(job);
  } };
  const clock = { now: () => ({ monotonicMs: mono, wallMs: 1800000000000 + mono }) };
  const grant = () => ({ ok: true, tokens: { accessToken: 'SYNTHETIC_ACCESS_' + (++serial),
    refreshToken: 'SYNTHETIC_REFRESH_' + serial, tokenType: 'Bearer', expiresInSeconds: 300 } });
  const manager = createTokenManager({ clock, scheduler, authClient: {
    login: async () => {
      logins++; return grant();
    }, refresh: async () => {
      refreshes++; return grant();
    },
  } });
  manager.setCredentials({ username: 'SYNTHETIC_USER', password: 'SYNTHETIC_PASSWORD' });
  const context = new AbortController();
  const lifecycle = createMqttLifecycle({ tokenProvider: manager, contextSignal: context.signal, accountUuid: credentials.uuid,
    routes, onMessage: m => messages.push(m), clock: { now: () => mono }, scheduler, jitter: () => 0.5,
    transportFactory: callbacks => {
      assert.ok(sessions.every(s => s.adapter.getStatus().phase === 'closed'), 'Close before constructing a replacement');
      const socket = new SyntheticSocket(), stream = createWebSocketStream(socket);
      const adapter = createMqttTransport({ ...callbacks, clock, scheduler, streamFactory: () => stream });
      socket.respond = p => {
        if (p.cmd === 'connect') {
          queueMicrotask(() => socket.receive({ cmd: 'connack', reasonCode: 0, sessionPresent: false }));
        }
        if (p.cmd === 'subscribe') {
          queueMicrotask(() => {
            socket.receive({ cmd: 'publish', topic: 'external/toniebox/SYNTHETIC-MAC/online-state',
              payload: Buffer.from('{"onlineState":"disconnected"}'), qos: 0, retain: true });
            socket.receive({ cmd: 'suback', messageId: p.messageId, granted: p.subscriptions.map(() => 1) });
          });
        }
      };
      sessions.push({ socket, stream, adapter }); return adapter;
    },
  });
  const advance = async ms => {
    mono += ms;
    for (const j of [...jobs]) {
      if (j.at <= mono && jobs.delete(j)) {
        j.callback();
      }
    }
    await flush();
  };
  t.after(async () => {
    lifecycle.stop(); manager.stop(); context.abort(); await flush();
    assert.equal(jobs.size, 0); assert.ok(sessions.every(s => s.stream.destroyed && s.socket.readyState === 3));
    assert.equal(getEventListeners(context.signal, 'abort').length, 0);
  });
  lifecycle.start(); await flush();
  for (let n = 2; n <= 4; n++) {
    await advance(240000); assert.equal(lifecycle.getStatus().session, n);
    assert.equal(messages.at(-1).session, n); assert.equal(messages.at(-1).retained, true);
  }
  sessions.at(-1).socket.receive({ cmd: 'disconnect', reasonCode: 135 }); await flush();
  await advance(10000); assert.equal(sessions.length, 4);
  await advance(230000); assert.equal(sessions.length, 5); assert.equal(lifecycle.getStatus().replacement, 'recovery');
  await advance(240000); assert.equal(sessions.length, 6); assert.equal(lifecycle.getStatus().replacement, 'proactive');
  assert.equal(logins, 1); assert.equal(refreshes, 5); assert.equal(messages.length, 6);
  assert.deepEqual(sessions.map(s => s.socket.sent.filter(p => p.cmd === 'connect').length), [1,1,1,1,1,1]);
  assert.equal(new Set(sessions.map(s => s.socket.sent.find(p => p.cmd === 'connect').password.toString())).size, 6);
  for (const s of sessions) {
    assert.equal(s.socket.sent.filter(p => p.cmd === 'subscribe').length, 1);
    assert.equal(s.socket.sent.find(p => p.cmd === 'subscribe').subscriptions.length, 7);
    assert.equal(s.socket.sent.some(p => p.cmd === 'publish'), false);
  }
});

// Playback tests use explicit transport permission; existing connection callers remain receive-only.
async function playbackFixture(t, permission = [routes[0].routeId], extras = {}) {
  const f = fixture(t, extras);
  const starting = f.transport.connect(credentials, routes, { playbackRouteIds: permission });
  f.connected(); f.client.connected = true; f.ack(); assert.equal((await starting).ok, true);
  const sent = [], removed = [];
  let id = 100;
  f.client.publish = (name, payload, options, callback) => {
    const packet = { cmd: 'publish', topic: name, payload, ...options, messageId: id++ };
    const operation = { packet, callback }; sent.push(operation);
    f.client.emit('packetsend', packet);
    return f.client;
  };
  f.client.removeOutgoingMessage = messageId => {
    removed.push(messageId);
    sent.find(o => o.packet.messageId === messageId)?.callback(new Error('SYNTHETIC_PRIVATE'));
    return f.client;
  };
  t.after(() => {
    for (const event of ['packetsend', 'packetreceive']) {
      assert.equal(f.client.listenerCount(event), 0);
    }
  });
  return { ...f, client: f.client, sent, removed,
    publish: (action = 'play', options) => f.transport.publishPlayback(routes[0].routeId, action, options),
    ackPublish(code = 0, index = sent.length - 1) {
      const o = sent[index];
      f.client.emit('packetreceive', { cmd: 'puback', messageId: o.packet.messageId, reasonCode: code });
      o.callback(code > 0 && code !== 16 ? new Error('SYNTHETIC_PRIVATE') : null, o.packet);
    },
  };
}
const publishFailed = (reason, delivery = 'not-dispatched') => ({ ok: false, reason, delivery });
const brokerAccepted = { ok: true, acknowledgement: 'broker' };

test('playback disabled by default; authorised subscription is not command permission', async t => {
  const g = await playbackFixture(t, []);
  assert.deepEqual(await g.publish(), publishFailed('not-authorised'));
  assert.equal(g.sent.length, 0);
  const h = fixture(t); const start = h.start(); h.connected(); h.client.connected = true; h.ack(); await start;
  assert.deepEqual(await h.transport.publishPlayback(routes[0].routeId, 'play'), publishFailed('not-authorised'));
});
for (const permission of [null, {}, 'SYNTHETIC_ROUTE', ['UNKNOWN'], ['SYNTHETIC_ROUTE', 'SYNTHETIC_ROUTE'], [3], ['']]) {
  test('invalid playback permission fails before creating a client: ' + JSON.stringify(permission), async t => {
    const f = fixture(t);
    assert.equal((await f.transport.connect(credentials, routes, { playbackRouteIds: permission })).error.kind, 'invalid-input');
    assert.equal(f.client, undefined);
  });
}
test('throwing permission and request properties are contained without private errors', async t => {
  const f = fixture(t);
  assert.equal((await f.transport.connect(credentials, routes, { get playbackRouteIds() {
    throw new Error('SYNTHETIC_PRIVATE');
  } })).ok, false);
  const g = await playbackFixture(t);
  assert.deepEqual(await g.publish('play', { get signal() {
    throw new Error('SYNTHETIC_PRIVATE');
  } }), publishFailed('invalid-input'));
  assert.equal(g.sent.length, 0);
});
test('invalid playback actions, routes and signals cannot publish', async t => {
  const f = await playbackFixture(t);
  for (const action of ['stop', '', 0, true, null, {}, 'SYNTHETIC_PRIVATE']) {
    assert.deepEqual(await f.publish(action), publishFailed('invalid-input'));
  }
  for (const options of [null, [], false, { signal: {} }, { signal: false }]) {
    assert.deepEqual(await f.publish('play', options), publishFailed('invalid-input'));
  }
  assert.deepEqual(await f.transport.publishPlayback('UNKNOWN', 'play'), publishFailed('not-authorised'));
  assert.equal(f.sent.length, 0);
});
test('idle, connecting, disconnected-client and closed publishing reject', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.transport.publishPlayback(routes[0].routeId, 'play'), publishFailed('not-ready'));
  const start = f.start();
  assert.deepEqual(await f.transport.publishPlayback(routes[0].routeId, 'play'), publishFailed('not-ready'));
  f.transport.close(); await start;
  assert.deepEqual(await f.transport.publishPlayback(routes[0].routeId, 'play'), publishFailed('closed'));
  const g = await playbackFixture(t); g.client.connected = false;
  assert.deepEqual(await g.publish(), publishFailed('not-ready')); assert.equal(g.sent.length, 0);
});
for (const action of ['play', 'pause']) {
  test('exact guarded wire request: ' + action, async t => {
    const f = await playbackFixture(t); const result = f.publish(action);
    assert.deepEqual(f.sent[0].packet, { cmd: 'publish', topic: 'external/toniebox/SYNTHETIC-MAC/app-control/playback',
      payload: action === 'play' ? '{"action":"start"}' : '{"action":"pause"}', qos: 1, retain: false, messageId: 100,
      properties: { messageExpiryInterval: 3 } });
    assert.equal(Object.keys(f.client.request).length, 7);
    f.ackPublish(); assert.deepEqual(await result, brokerAccepted); assert.equal(f.jobs.size, 0);
  });
}
test('connection inputs and permission arrays are detached before asynchronous admission', async t => {
  const f = fixture(t), r = [{ ...routes[0] }], permissions = [r[0].routeId];
  const start = f.transport.connect(credentials, r, { playbackRouteIds: permissions });
  r[0].macAddress = 'OTHER'; r[0].routeId = 'OTHER'; permissions[0] = 'OTHER';
  f.connected(); f.client.connected = true; f.ack(); await start;
  let sent;
  f.client.publish = (name, payload, options, cb) => {
    sent = name; f.client.emit('packetsend', { cmd: 'publish', topic: name, payload, ...options, messageId: 20 });
    f.client.emit('packetreceive', { cmd: 'puback', messageId: 20 }); cb(null); return f.client;
  };
  assert.deepEqual(await f.transport.publishPlayback(routes[0].routeId, 'play'), brokerAccepted);
  assert.equal(sent, 'external/toniebox/SYNTHETIC-MAC/app-control/playback');
  assert.deepEqual(await f.transport.publishPlayback('OTHER', 'play'), publishFailed('not-authorised'));
});
for (const [code, reason] of [[0, undefined], [16, undefined], ...[128, 131, 135, 144, 145, 151, 153].map(code => [code, 'broker-refused'])]) {
  test('PUBACK classification ' + code, async t => {
    const f = await playbackFixture(t), p = f.publish(); f.ackPublish(code);
    assert.deepEqual(await p, reason ? publishFailed(reason, 'uncertain') : brokerAccepted);
    assert.equal(f.transport.getStatus().phase, 'ready');
  });
}
for (const reasonCode of [1, 255, -1, NaN, 0.5, '0', null]) {
  test('malformed PUBACK reason rejected: ' + String(reasonCode), async t => {
    const f = await playbackFixture(t), p = f.publish();
    f.client.emit('packetreceive', { cmd: 'puback', messageId: 100, reasonCode });
    assert.deepEqual(await p, publishFailed('invalid-acknowledgement', 'uncertain'));
    assert.equal(f.jobs.size, 0);
  });
}
for (const order of ['ack-first', 'callback-first']) {
  for (const failed of [false, true]) {
    test('PUBACK 16 requires successful callback: ' + order + ', failed=' + failed, async t => {
      const f = await playbackFixture(t), p = f.publish(); let settled = false; void p.then(() => {
        settled = true;
      });
      const ack = () => f.client.emit('packetreceive', { cmd: 'puback', messageId: 100, reasonCode: 16 });
      const callback = () => f.sent[0].callback(failed ? new Error('SYNTHETIC_PRIVATE') : null);
      if (order === 'ack-first') {
        ack();
      } else {
        callback();
      }
      await nextTurn(); assert.equal(settled, order === 'callback-first' && failed);
      if (order === 'ack-first') {
        callback();
      } else {
        ack();
      }
      assert.deepEqual(await p, failed ? publishFailed('publish-error', 'uncertain') : brokerAccepted);
      assert.equal(f.jobs.size, 0); assert.equal(f.sent.length, 1);
    });
  }
}
test('PUBACK 16 without callback remains bounded by the acknowledgement deadline', async t => {
  const f = await playbackFixture(t), p = f.publish();
  f.client.emit('packetreceive', { cmd: 'puback', messageId: 100, reasonCode: 16 });
  f.advance(3000); assert.deepEqual(await p, publishFailed('timeout', 'uncertain'));
  f.sent[0].callback(null); assert.equal(f.jobs.size, 0); assert.equal(f.sent.length, 1);
});

test('callback alone and wrong-id ACK cannot claim acceptance; missing ACK times out', async t => {
  const f = await playbackFixture(t), p = f.publish(); let settled = false; void p.then(() => {
    settled = true;
  });
  f.sent[0].callback(null); f.client.emit('packetreceive', { cmd: 'puback', messageId: 101, reasonCode: 0 });
  await nextTurn(); assert.equal(settled, false); f.advance(2999); await nextTurn(); assert.equal(settled, false);
  f.advance(1); assert.deepEqual(await p, publishFailed('timeout', 'uncertain')); assert.deepEqual(f.removed, [100]);
});
test('callback before matching ACK waits; duplicate ACK/callback cannot settle twice', async t => {
  const f = await playbackFixture(t), p = f.publish(); let count = 0; void p.then(() => {
    count++;
  });
  f.sent[0].callback(null); f.ackPublish(); f.ackPublish(135); f.sent[0].callback(new Error('PRIVATE'));
  assert.deepEqual(await p, brokerAccepted); await nextTurn(); assert.equal(count, 1);
});
test('PUBACK without callback is bounded, and callback errors are sanitised', async t => {
  const f = await playbackFixture(t), p = f.publish();
  f.client.emit('packetreceive', { cmd: 'puback', messageId: 100, reasonCode: 0 });
  f.advance(3000); assert.deepEqual(await p, publishFailed('timeout', 'uncertain'));
  const q = f.publish(); f.sent[1].callback(new Error('SYNTHETIC_PRIVATE'));
  assert.deepEqual(await q, publishFailed('publish-error', 'uncertain'));
});
test('pre-abort prevents publishing; post-dispatch abort removes waiting and suppresses late results', async t => {
  const f = await playbackFixture(t), a = new AbortController(); a.abort();
  assert.deepEqual(await f.publish('play', { signal: a.signal }), publishFailed('cancelled')); assert.equal(f.sent.length, 0);
  const b = new AbortController(), p = f.publish('pause', { signal: b.signal }); b.abort();
  assert.deepEqual(await p, publishFailed('cancelled', 'uncertain'));
  assert.equal(getEventListeners(b.signal, 'abort').length, 0); assert.deepEqual(f.removed, [100]);
  f.ackPublish(); assert.equal(f.jobs.size, 0); assert.equal(f.sent.length, 1);
});
for (const mode of ['close', 'disconnect', 'error']) {
  test('pending publish settles on ' + mode, async t => {
    const f = await playbackFixture(t), p = f.publish();
    if (mode === 'close') {
      f.transport.close();
    } else {
      f.client.emit(mode, { reasonCode: 135 });
    }
    assert.deepEqual(await p, publishFailed(mode === 'close' ? 'closed' : 'interrupted', 'uncertain'));
    f.ackPublish(); f.advance(3000); assert.equal(f.jobs.size, 0); assert.equal(f.sent.length, 1);
    assert.equal(f.client.connects, 1);
  });
}
test('one pending publication bounds capacity without queuing another request', async t => {
  const f = await playbackFixture(t), p = f.publish();
  assert.deepEqual(await f.publish('pause'), publishFailed('capacity')); assert.equal(f.sent.length, 1);
  f.ackPublish(); await p; const q = f.publish('pause'); f.ackPublish(); assert.deepEqual(await q, brokerAccepted);
});
test('late expired ACK cannot finish the next operation, and packet IDs cannot be reused', async t => {
  const f = await playbackFixture(t), p = f.publish(); f.advance(3000); await p;
  const q = f.publish(); f.ackPublish(0, 0); let settled = false; void q.then(() => {
    settled = true;
  });
  await nextTurn(); assert.equal(settled, false); f.ackPublish(); await q;
  f.client.publish = (name, payload, options) => {
    f.client.emit('packetsend', { cmd: 'publish', topic: name, payload, ...options, messageId: 100 }); return f.client;
  };
  assert.deepEqual(await f.publish(), publishFailed('dependency', 'uncertain'));
  assert.equal(f.transport.getStatus().phase, 'closed');
});
test('reentrant closure inside publish revokes authority before callbacks', async t => {
  const f = await playbackFixture(t); const original = f.client.publish;
  f.client.publish = (...args) => {
    original(...args); f.transport.close(); f.ackPublish(); return f.client;
  };
  assert.deepEqual(await f.publish(), publishFailed('closed', 'uncertain')); assert.equal(f.jobs.size, 0);
});
test('publish throw or library queue is uncertain and cannot become a later dispatch', async t => {
  for (const throwing of [true, false]) {
    const f = await playbackFixture(t);
    f.client.publish = () => {
      if (throwing) {
        throw new Error('SYNTHETIC_PRIVATE');
      } return f.client;
    };
    assert.deepEqual(await f.publish(), publishFailed('dependency', 'uncertain'));
    assert.equal(f.transport.getStatus().phase, 'closed');
  }
});
test('scheduler throw and synchronous callback fail before publishing', async t => {
  for (const synchronous of [false, true]) {
    let command = false;
    const f = await playbackFixture(t, [routes[0].routeId], { scheduler: { schedule(cb) {
      if (command) {
        if (synchronous) {
          cb(); return () => {};
        } throw new Error('SYNTHETIC_PRIVATE');
      }
      return () => {};
    } } }); command = true;
    assert.deepEqual(await f.publish(), publishFailed('dependency')); assert.equal(f.sent.length, 0);
  }
});
test('unsafe packet tracing blocks command dispatch and exposes no command data', async t => {
  const f = await playbackFixture(t), saved = debug.disable();
  try {
    debug.enable('mqtt-packet:writeToStream');
    assert.deepEqual(await f.publish(), publishFailed('unsafe-tracing')); assert.equal(f.sent.length, 0);
  } finally {
    debug.enable(saved);
  }
});

async function realPlaybackFixture(t) {
  let now = 0;
  const jobs = new Set();
  const f = realFixture(t, acceptSubscriptions, {
    clock: { now: () => ({ monotonicMs: now, wallMs: 1800000000000 + now }) },
    scheduler: { schedule(callback, delay) {
      const j = { callback, deadline: now + delay }; jobs.add(j); return () => jobs.delete(j);
    } },
  });
  assert.equal((await f.start({ playbackRouteIds: [routes[0].routeId] })).ok, true);
  const removed = [], remove = f.client.removeOutgoingMessage.bind(f.client);
  f.client.removeOutgoingMessage = id => {
    removed.push(id); return remove(id);
  };
  t.after(() => {
    assert.equal(jobs.size, 0);
    assert.equal(f.client.listenerCount('packetsend'), 0);
    assert.equal(f.client.listenerCount('packetreceive'), 0);
  });
  return { ...f, client: f.client, jobs, removed,
    publish: (action = 'play', signal) => f.adapter.publishPlayback(routes[0].routeId, action, { signal }),
    commands: () => f.socket.sent.filter(p => p.cmd === 'publish'),
    advance(ms) {
      now += ms;
      for (const j of [...jobs]) {
        if (j.deadline <= now && jobs.delete(j)) {
          j.callback();
        }
      }
    },
  };
}
for (const action of ['play', 'pause']) {
  for (const [code, reason] of [[0, undefined], [16, undefined], [128, 'broker-refused'], [135, 'broker-refused'], [151, 'broker-refused']]) {
    test('real MQTT.js expiring ' + action + ' QoS-1 PUBACK classification ' + code, async t => {
      const f = await realPlaybackFixture(t);
      const respond = f.socket.respond;
      f.socket.respond = p => {
        respond(p);
        if (p.cmd === 'publish') {
          queueMicrotask(() => f.socket.receive({ cmd: 'puback', messageId: p.messageId, reasonCode: code }));
        }
      };
      const result = await f.publish(action);
      assert.deepEqual(result, reason ? publishFailed(reason, 'uncertain') : brokerAccepted);
      const [p] = f.commands();
      assert.equal(p.topic, 'external/toniebox/SYNTHETIC-MAC/app-control/playback');
      assert.equal(p.payload.toString(), action === 'play' ? '{"action":"start"}' : '{"action":"pause"}');
      assert.deepEqual(p.properties, { messageExpiryInterval: 3 }); assert.equal(p.qos, 1); assert.equal(p.retain, false);
      assert.equal(p.dup, false); assert.equal(f.socket.sent.filter(p => p.cmd === 'subscribe').length, 1);
      assert.equal(f.client.options.reconnectPeriod, 0); assert.equal(f.client.options.resubscribe, false);
      assert.equal(f.client.options.clean, true); assert.equal(f.client.options.properties.sessionExpiryInterval, 0);
      assert.equal(f.adapter.getStatus().phase, 'ready'); assert.equal(f.jobs.size, 0);
      f.socket.receive({ cmd: 'publish', topic, payload: Buffer.from('still receiving'), qos: 1, messageId: 500, retain: false, dup: false });
      await flush(); assert.equal(f.messages.at(-1).payload.length, 15);
      assert.ok(f.socket.sent.some(p => p.cmd === 'puback' && p.messageId === 500));
    });
  }
}
for (const mode of ['timeout', 'abort', 'close', 'disconnect']) {
  test('real pending publish ' + mode + ' removes authority and never replays', async t => {
    const f = await realPlaybackFixture(t), controller = new AbortController();
    const p = f.publish('pause', controller.signal); await flush(); const id = f.commands()[0].messageId;
    if (mode === 'timeout') {
      f.advance(3000);
    }
    if (mode === 'abort') {
      controller.abort();
    }
    if (mode === 'close') {
      f.adapter.close();
    }
    if (mode === 'disconnect') {
      f.socket.receive({ cmd: 'disconnect', reasonCode: 0 });
    }
    const result = await p;
    const reason = mode === 'abort' ? 'cancelled' : mode === 'disconnect' ? 'interrupted' : mode === 'close' ? 'closed' : mode;
    assert.deepEqual(result, publishFailed(reason, 'uncertain'));
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.deepEqual(f.removed, [id]);
    if (mode === 'timeout' || mode === 'abort') {
      f.socket.receive({ cmd: 'puback', messageId: id, reasonCode: 0 }); await flush();
      const q = f.publish('play'); await flush(); const next = f.commands().at(-1).messageId;
      assert.notEqual(next, id);
      f.socket.receive({ cmd: 'puback', messageId: id, reasonCode: 0 });
      f.socket.receive({ cmd: 'puback', messageId: next, reasonCode: 0 });
      assert.deepEqual(await q, brokerAccepted); assert.equal(f.commands().length, 2);
    } else {
      assert.deepEqual(await f.publish(), publishFailed('closed')); assert.equal(f.commands().length, 1);
    }
    assert.equal(f.socket.sent.filter(p => p.cmd === 'connect').length, 1);
    assert.equal(f.socket.sent.filter(p => p.cmd === 'subscribe').length, 1);
  });
}
test('real wrong-id and duplicate PUBACK cannot establish a different publication', async t => {
  const f = await realPlaybackFixture(t), p = f.publish(); await flush(); const id = f.commands()[0].messageId;
  let done = false; void p.then(() => {
    done = true;
  });
  f.socket.receive({ cmd: 'puback', messageId: id + 1, reasonCode: 0 }); await flush(); assert.equal(done, false);
  f.socket.receive({ cmd: 'puback', messageId: id, reasonCode: 0 }); assert.deepEqual(await p, brokerAccepted);
  f.socket.receive({ cmd: 'puback', messageId: id, reasonCode: 135 }); await flush();
  assert.equal(f.adapter.getStatus().phase, 'ready'); assert.equal(f.commands().length, 1);
});
test('real parser rejects malformed PUBACK before packetreceive and interrupts the command', async t => {
  const f = await realPlaybackFixture(t), p = f.publish(); await flush(); const id = f.commands()[0].messageId;
  f.socket.receive({ cmd: 'puback', messageId: id, reasonCode: 1 });
  assert.deepEqual(await p, publishFailed('interrupted', 'uncertain'));
  assert.equal(f.adapter.getStatus().phase, 'closed');
});
test('real cancellation at packetsend remains uncertain and never retries transmitted command', async t => {
  const f = await realPlaybackFixture(t), controller = new AbortController();
  f.client.once('packetsend', packet => {
    if (packet.cmd === 'publish') {
      controller.abort();
    }
  });
  assert.deepEqual(await f.publish('play', controller.signal), publishFailed('cancelled', 'uncertain'));
  await flush(); assert.equal(f.commands().length, 1); // Cancellation cannot retract a library write already entered.
  f.advance(5000); assert.equal(f.commands().length, 1); assert.equal(f.jobs.size, 0);
});
test('real lost connection before library dispatch never queues a command for reconnection', async t => {
  const f = await realPlaybackFixture(t); const publish = f.client.publish.bind(f.client);
  f.client.publish = (...args) => {
    f.client.connected = false; return publish(...args);
  };
  assert.deepEqual(await f.publish(), publishFailed('dependency', 'uncertain'));
  await flush(); assert.equal(f.commands().length, 0); assert.equal(f.adapter.getStatus().phase, 'closed');
});
test('early, repeated and cancellation-failed deadline callbacks cannot extend or duplicate command ownership', async t => {
  let mono = 0; const callbacks = []; let command = false;
  const f = await playbackFixture(t, [routes[0].routeId], {
    clock: { now: () => ({ monotonicMs: mono, wallMs: 1800000000000 + mono }) },
    scheduler: { schedule(cb) {
      if (command) {
        callbacks.push(cb); return () => {
          throw new Error('PRIVATE');
        };
      }
      return () => {};
    } },
  }); command = true;
  const p = f.publish(); const first = callbacks[0]; mono = 1; first(); first(); assert.equal(callbacks.length, 2);
  mono = 3000; callbacks[1](); assert.deepEqual(await p, publishFailed('timeout', 'uncertain'));
  callbacks[1](); first(); assert.equal(callbacks.length, 2); assert.equal(f.sent.length, 1);
});
test('clock invalidation and scheduler reentrant shutdown settle without leaked command signals', async t => {
  for (const mode of ['clock', 'scheduler']) {
    let command = false, f;
    f = await playbackFixture(t, [routes[0].routeId], {
      clock: { now: () => {
        if (command && mode === 'clock') {
          f.transport.close();
        }
        return { monotonicMs: 0, wallMs: 1800000000000 };
      } },
      scheduler: { schedule() {
        if (command && mode === 'scheduler') {
          f.transport.close();
        }
        return () => {};
      } },
    }); command = true; const controller = new AbortController();
    assert.deepEqual(await f.publish('play', { signal: controller.signal }), publishFailed('closed'));
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0); assert.equal(f.sent.length, 0);
  }
});
test('ACK at an elapsed deadline fails even before the scheduled callback runs', async t => {
  const f = await playbackFixture(t), p = f.publish(); f.advance(3000, false); f.ackPublish();
  assert.deepEqual(await p, publishFailed('timeout', 'uncertain')); assert.equal(f.jobs.size, 0);
});

test('multiple approved routes require individual explicit permission and cannot redirect destinations', async t => {
  const f = fixture(t), r = [...routes, { routeId: 'SECOND', macAddress: 'SECOND-MAC' }];
  const start = f.transport.connect(credentials, r, { playbackRouteIds: ['SECOND'] });
  f.connected(); f.client.connected = true; f.ack(); await start;
  assert.equal(Object.keys(f.client.request).length, 14);
  assert.deepEqual(await f.transport.publishPlayback(routes[0].routeId, 'play'), publishFailed('not-authorised'));
  let sent;
  f.client.publish = (topic, payload, options, cb) => {
    sent = topic; f.client.emit('packetsend', { cmd: 'publish', topic, payload, ...options, messageId: 2 });
    f.client.emit('packetreceive', { cmd: 'puback', messageId: 2, reasonCode: 0 }); cb(null); return f.client;
  };
  assert.deepEqual(await f.transport.publishPlayback('SECOND', 'pause'), brokerAccepted);
  assert.equal(sent, 'external/toniebox/SECOND-MAC/app-control/playback');
});
test('permission getter reentrant close cannot resurrect a transport', async t => {
  const f = fixture(t);
  const result = await f.transport.connect(credentials, routes, { get playbackRouteIds() {
    f.transport.close(); return [routes[0].routeId];
  } });
  assert.equal(result.error.kind, 'closed'); assert.equal(f.client, undefined); assert.equal(f.transport.getStatus().phase, 'closed');
});
test('reentrant abort-listener installation is cleaned even when added after close', async t => {
  const f = await playbackFixture(t), controller = new AbortController();
  const add = controller.signal.addEventListener.bind(controller.signal);
  controller.signal.addEventListener = (...args) => {
    f.transport.close(); return add(...args);
  };
  assert.deepEqual(await f.publish('play', { signal: controller.signal }), publishFailed('closed'));
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0); assert.equal(f.sent.length, 0);
});
test('public packet observer exceptions are contained and results never expose private values', async t => {
  const f = await playbackFixture(t), p = f.publish();
  f.client.emit('packetreceive', { get cmd() {
    throw new Error('SYNTHETIC_PRIVATE');
  } });
  const result = await p;
  assert.deepEqual(result, publishFailed('invalid-acknowledgement', 'uncertain'));
  assert.doesNotMatch(JSON.stringify([result, f.transport.getStatus()]), /SYNTHETIC|external\/|action|token|password/i);
});
test('public outgoing cleanup failure closes safely without leaking a pending operation', async t => {
  const f = await playbackFixture(t), p = f.publish();
  f.client.removeOutgoingMessage = () => {
    throw new Error('SYNTHETIC_PRIVATE');
  };
  f.advance(3000); assert.deepEqual(await p, publishFailed('timeout', 'uncertain'));
  assert.equal(f.transport.getStatus().phase, 'closed'); assert.equal(f.jobs.size, 0);
});

test('reentrant permission getter cannot replace the admitted route plan or create a second connection', async t => {
  const f = fixture(t); let nested;
  const p = f.transport.connect(credentials, routes, { get playbackRouteIds() {
    nested = f.transport.connect(credentials, [{ routeId: 'OTHER', macAddress: 'OTHER-MAC' }], { playbackRouteIds: ['OTHER'] });
    return [routes[0].routeId];
  } });
  assert.equal((await nested).error.kind, 'closed');
  f.connected(); f.client.connected = true; f.ack(); assert.equal((await p).ok, true);
  assert.equal(f.client.connects, 1); assert.equal(Object.keys(f.client.request).length, 7);
  assert.ok(Object.keys(f.client.request).every(topic => topic.startsWith('external/toniebox/SYNTHETIC-MAC/')));
  assert.deepEqual(await f.transport.publishPlayback('OTHER', 'play'), publishFailed('not-authorised'));
});
test('duplicate permissions fail even within the approved route-count bound', async t => {
  const f = fixture(t);
  const result = await f.transport.connect(credentials, [...routes, { routeId: 'SECOND', macAddress: 'SECOND-MAC' }],
    { playbackRouteIds: [routes[0].routeId, routes[0].routeId] });
  assert.equal(result.error.kind, 'invalid-input'); assert.equal(f.client, undefined);
});

for (const properties of [undefined, null, false, 'SYNTHETIC_PRIVATE', [], {},
  { messageExpiryInterval: undefined }, { messageExpiryInterval: 0 }, { messageExpiryInterval: 2 },
  { messageExpiryInterval: 5 }, { messageExpiryInterval: '3' }, { messageExpiryInterval: NaN }]) {
  test('missing or malformed playback expiry fails closed: ' + JSON.stringify(properties), async t => {
    const f = await playbackFixture(t);
    f.client.publish = (topic, payload, options, callback) => {
      assert.deepEqual(options.properties, { messageExpiryInterval: 3 });
      f.client.emit('packetsend', { cmd: 'publish', topic, payload, ...options, properties, messageId: 100 });
      f.client.emit('packetreceive', { cmd: 'puback', messageId: 100, reasonCode: 0 }); callback(null);
      return f.client;
    };
    const result = await f.publish();
    assert.deepEqual(result, publishFailed('dependency', 'uncertain'));
    assert.equal(f.transport.getStatus().phase, 'closed'); assert.equal(f.jobs.size, 0);
    assert.deepEqual(await f.publish(), publishFailed('closed'));
    assert.doesNotMatch(JSON.stringify([result, f.transport.getStatus()]), /SYNTHETIC|external\/|action|token|password/i);
  });
}
for (const mode of ['properties-throw', 'expiry-throw', 'expiry-close', 'read-once']) {
  test('expiry packet getters are contained and cannot restore authority: ' + mode, async t => {
    const f = await playbackFixture(t); let propertyReads = 0, expiryReads = 0;
    f.client.publish = (topic, payload, options, callback) => {
      const packet = { cmd: 'publish', topic, payload, ...options, messageId: 100,
        get properties() {
          propertyReads++;
          if (mode === 'properties-throw') {
            throw new Error('SYNTHETIC_PRIVATE');
          }
          return { get messageExpiryInterval() {
            expiryReads++;
            if (mode === 'expiry-throw') {
              throw new Error('SYNTHETIC_PRIVATE');
            }
            if (mode === 'expiry-close') {
              f.transport.close();
            }
            return expiryReads === 1 ? 3 : 999;
          } };
        },
      };
      f.client.emit('packetsend', packet);
      f.client.emit('packetreceive', { cmd: 'puback', messageId: 100, reasonCode: 0 }); callback(null);
      return f.client;
    };
    const result = await f.publish();
    assert.deepEqual(result, mode === 'read-once' ? brokerAccepted : publishFailed(mode === 'expiry-close' ? 'closed' : 'dependency', 'uncertain'));
    assert.equal(propertyReads, 1); assert.equal(expiryReads, mode === 'properties-throw' ? 0 : 1);
    assert.equal(f.jobs.size, 0);
    assert.doesNotMatch(JSON.stringify([result, f.transport.getStatus()]), /SYNTHETIC|external\/|action|token|password/i);
  });
}

// C.2 exercises the actual account, token, lifecycle, transport and MQTT.js boundaries.
// Only discovery, credentials, time and the remote end of the Duplex are synthetic.
const permission = (patch = {}) => ({
  ...routes[0], accountUuid: credentials.uuid, householdId: 'SYNTHETIC_HOUSE', levels: [4, 6], ...patch,
});
const second = permission({ routeId: 'SYNTHETIC_OTHER', macAddress: 'SYNTHETIC-OTHER', levels: [1, 12] });
async function volumeFixture(t, { permissions = [permission()], playback = false, policy, mutate, both = false, onProductionChange } = {}) {
  const { createAccountCoordinator } = await import('../dist/toniebox/accountCoordinator.js');
  const { createMqttLifecycle } = await import('../dist/toniebox/mqttLifecycle.js');
  const { createTokenManager } = await import('../dist/toniebox/tokenManager.js');
  const prototype = Object.getPrototypeOf(createTokenManager({ authClient: { login() {}, refresh() {} } }));
  let subscriptions = 0;
  const observe = prototype.observeCredentials;
  t.mock.method(prototype, 'observeCredentials', function (...args) {
    subscriptions++;
    return observe.apply(this, args);
  });
  let time = 0, scheduled, refreshFailure = false, renewalOffline = false, step = 0, phase = 0;
  const jobs = new Set(), wires = [], lanes = [], calls = [];
  const clock = { now() {
    const sample = { monotonicMs: time, wallMs: 1800000000000 + (phase || step ? Math.floor(time + phase) : time) };
    time += step;
    return sample;
  } };
  const scheduler = { schedule(callback, delay) {
    const job = { callback, at: time + delay }; jobs.add(job);
    const hook = scheduled; scheduled = undefined; hook?.();
    return () => jobs.delete(job);
  } };
  const ok = value => ({ ok: true, value, diagnostics: { rejectedEntries: 0, degradedEntries: 0,
    duplicateEntries: 0, ambiguousRoutingEntries: 0, continuationDetected: false } });
  const tokens = accessToken => ({ ok: true, tokens: {
    accessToken, tokenType: 'Bearer', expiresInSeconds: 300, refreshToken: 'SYNTHETIC_REFRESH',
  } });
  const box = p => ({ id: p.routeId, macAddress: p.macAddress, product: 'tb2', generation: 'tng', features: ['playbackControls'] });
  const boxes = [box(permission())];
  if (both) {
    boxes.push(box(second));
  }
  const c = createAccountCoordinator({
    volumePermissions: permissions, enablePlaybackCommands: playback, policy, clock, scheduler, onProductionChange,
    authClient: {
      login: async () => renewalOffline ? { ok: false, error: { kind: 'transport' } } : tokens('SYNTHETIC_A'),
      refresh: async () => renewalOffline ? { ok: false, error: { kind: 'transport' } } : refreshFailure
        ? { ok: false, error: { kind: 'http', status: 429 } } : tokens('SYNTHETIC_B'),
    },
    discoveryClient: {
      getAccount: async () => {
        calls.push('account'); return ok({ id: credentials.uuid, identitySource: 'uuid' });
      },
      getHouseholds: async () => {
        calls.push('houses'); return ok([{ id: permission().householdId }]);
      },
      getTonieboxes: async () => {
        calls.push('boxes'); return ok(boxes);
      },
    },
    lifecycleFactory: options => {
      const lifecycle = createMqttLifecycle({ ...options, jitter: () => 0.5, transportFactory: callbacks => {
        const socket = new SyntheticSocket();
        const wire = { socket, commands: () => socket.sent.filter(p => p.cmd === 'publish') };
        wires.push(wire);
        socket.respond = p => {
          if (p.cmd === 'connect') {
            queueMicrotask(() => socket.receive({ cmd: 'connack', reasonCode: 0, sessionPresent: false }));
          } else if (p.cmd === 'subscribe') {
            acceptSubscriptions(socket, p);
          }
        };
        wire.transport = createMqttTransport({ clock, scheduler, ...callbacks, streamFactory: () => createWebSocketStream(socket),
          clientFactory: (builder, config) => {
            wire.client = new MqttClient(builder, config); return wire.client;
          } });
        return wire.transport;
      } });
      lanes.push({ options, lifecycle });
      return lifecycle;
    },
  });
  const presentations = [];
  t.after(async () => {
    // Match PlatformRuntime.stop. The display owns its expiry timers independently of MQTT.
    for (const presentation of presentations) {
      presentation.stop();
    }
    c.stop(); await flush();
    assert.equal(jobs.size, 0);
    assert.ok(wires.every(wire => wire.socket.readyState === 3));
  });
  mutate?.();
  assert.equal(c.setCredentials({ username: 'SYNTHETIC_USER', password: 'SYNTHETIC_PASS' }).ok, true);
  c.start(); await c.discover(); await flush();
  const lane = () => lanes.at(-1).lifecycle;
  const grant = (id = routes[0].routeId) => lanes.at(-1).options.volume?.get(id);
  const session = () => lane().getStatus().session;
  assert.equal(session(), 1);
  return {
    presentations, presentationTiming: { now: () => time, schedule: scheduler.schedule },
    c, wires, lanes, jobs, calls, boxes, subscriptions, grant, session, lane,
    wire: () => wires.at(-1),
    volume: (level = 4, g = grant(), options = {}) => lane().publishVolume(g, level, { session: session(), deadline: time + 5000, ...options }),
    playback: () => lane().publishPlayback(routes[0].routeId, 'play', { session: session() }),
    ack(code = 0, wire = wires.at(-1), id = wire.commands().at(-1).messageId) {
      wire.socket.receive({ cmd: 'puback', messageId: id, reasonCode: code });
    },
    onSchedule(fn) {
      scheduled = fn;
    },
    offlineRenewal() {
      renewalOffline = true;
    },
    tick(interval, wallPhase) {
      step = interval; phase = wallPhase;
    },
    failRefresh() {
      refreshFailure = true;
    },
    advance(ms, fire = true) {
      time += ms;
      for (const job of [...jobs]) {
        if (fire && job.at <= time && jobs.delete(job)) {
          job.callback();
        }
      }
    },
  };
}

test('C2 malformed permissions fail at trusted construction', async () => {
  const { createAccountCoordinator } = await import('../dist/toniebox/accountCoordinator.js');
  const bad = [null, {}, [permission(), permission()], [permission({ profile: 'other' })],
    [permission({ accountUuid: '' })], [permission({ macAddress: 'lower' })],
    ...[[], [4, 4], [0], [13], [4.2], [NaN], [Infinity], ['4'], {}, Object.assign(Array(3), { 0: 4, 2: 6 })].map(levels => [permission({ levels })])];
  for (const volumePermissions of bad) {
    assert.throws(() => createAccountCoordinator({ volumePermissions }), /Invalid account coordinator options/);
  }
});

for (const [volume, playback] of [[true, false], [true, true], [false, true], [false, false]]) {
  test('C2 credential observers and isolated permissions volume=' + volume + ' playback=' + playback, async t => {
    const f = await volumeFixture(t, { permissions: volume ? [permission()] : [], playback });
    assert.equal(f.subscriptions, volume || playback ? 2 : 1);
    assert.equal(!!f.grant(), volume);
    assert.equal(f.c.requestVolume, undefined);
    assert.equal(f.c.publishVolume, undefined);
    assert.equal(f.wires.length, 1);
    assert.deepEqual(f.calls, ['account', 'houses', 'boxes']);
    if (!volume) {
      assert.deepEqual(await f.volume(4, permission()), publishFailed('not-authorised'));
    }
    if (!playback) {
      assert.deepEqual(await f.playback(), publishFailed('not-authorised'));
    }
    assert.equal(f.wire().commands().length, 0);
  });
}

test('C2 immutable captured levels, owner identity, profile and grant provenance', async t => {
  const row = permission(), permissions = [row];
  const f = await volumeFixture(t, { permissions, mutate() {
    row.levels[0] = 9; row.macAddress = 'OTHER'; permissions.length = 0;
  } });
  const grant = f.grant();
  assert.ok(Object.isFrozen(grant) && Object.isFrozen(grant.levels) && Object.isFrozen(grant.capability));
  assert.deepEqual(grant.levels, [4, 6]);
  assert.equal(grant.ownerGeneration, f.c.getDevice(grant.routeId).volume.ownerGeneration);
  assert.equal(grant.capability, f.c.getVolumeCapability(grant.routeId));
  assert.throws(() => {
    grant.capability.profile = 'other';
  }, TypeError);
  assert.throws(() => grant.levels.push(5), TypeError);
  for (const patch of [{}, { accountUuid: 'OTHER' }, { routeId: 'OTHER' }, { householdId: 'OTHER' }, { macAddress: 'OTHER' },
    { ownerGeneration: grant.ownerGeneration + 1 }, { context: Symbol() }, { capability: { ...grant.capability, product: 'other' } }]) {
    assert.deepEqual(await f.volume(4, Object.freeze({ ...grant, ...patch })), publishFailed('not-authorised'));
  }
  for (const level of [null, 0, 13, Infinity, NaN, 4.1, '4', { level: 4 }]) {
    assert.deepEqual(await f.volume(level), publishFailed('invalid-input'));
  }
  for (const level of [1, 5, 9, 12]) {
    assert.deepEqual(await f.volume(level), publishFailed('not-authorised'));
  }
  assert.deepEqual(await f.volume(4, grant, { session: 99 }), publishFailed('not-authorised'));
  const forged = Object.freeze({ grant, session: 1, level: 4, deadline: 5000, signal: new AbortController().signal });
  assert.deepEqual(await f.wire().transport.publishVolume(forged), publishFailed('not-authorised'));
  assert.equal(f.wire().commands().length, 0);
});

for (const key of ['routeId', 'macAddress', 'householdId', 'accountUuid']) {
  test('C2 current route must independently match permission ' + key, async t => {
    const f = await volumeFixture(t, { permissions: [permission({ [key]: 'OTHER' })] });
    assert.equal(f.grant(), undefined);
    assert.deepEqual(await f.volume(4, permission()), publishFailed('not-authorised'));
    assert.equal(f.wire().commands().length, 0);
  });
}

for (const [level, code] of [[4, 0], [6, 16], [4, 135]]) {
  test('C2 actual MQTT.js Volume packet and broker result ' + code, async t => {
    const f = await volumeFixture(t), wire = f.wire();
    const result = f.volume(level, f.grant(), { topic: 'WRONG', payload: 'WRONG' });
    await flush();
    assert.equal(wire.commands().length, 1);
    const [p] = wire.commands();
    assert.equal(p.topic, 'external/toniebox/SYNTHETIC-MAC/app-control/volume');
    assert.equal(p.payload.toString(), JSON.stringify({ level }));
    assert.equal(p.qos, 1); assert.equal(p.retain, false); assert.equal(p.dup, false);
    assert.deepEqual(p.properties, { messageExpiryInterval: 3 });
    assert.equal(wire.client.options.reconnectPeriod, 0);
    assert.equal(wire.socket.sent.filter(p => p.cmd === 'subscribe').length, 1);
    assert.equal(wire.socket.sent.find(p => p.cmd === 'subscribe').subscriptions.length, 7);
    f.ack(code);
    assert.deepEqual(await result, code === 135 ? publishFailed('broker-refused', 'uncertain') : brokerAccepted);
    assert.equal(wire.commands().length, 1);
    assert.equal(f.c.getDevice(routes[0].routeId).volume.livePairOrder, undefined);
  });
}

test('C2 shared account capacity, exact target subset, reentrant completion and late ownership', async t => {
  const f = await volumeFixture(t, { playback: true, both: true, permissions: [permission(), second] });
  const first = f.volume(), other = f.grant(second.routeId);
  assert.deepEqual(await f.playback(), publishFailed('capacity'));
  assert.deepEqual(await f.volume(1, other), publishFailed('capacity'));
  assert.deepEqual(await f.volume(4, other), publishFailed('not-authorised'));
  const next = first.then(() => f.playback());
  await flush();
  const oldId = f.wire().commands()[0].messageId;
  f.ack(); assert.deepEqual(await first, brokerAccepted); await flush();
  f.ack(0, f.wire(), oldId); await flush();
  assert.deepEqual(await f.volume(), publishFailed('capacity'));
  f.ack(); assert.deepEqual(await next, brokerAccepted);
  for (const level of [1, 12]) {
    const command = f.volume(level, other);
    await flush();
    const packet = f.wire().commands().at(-1);
    assert.equal(packet.topic, 'external/toniebox/SYNTHETIC-OTHER/app-control/volume');
    assert.equal(packet.payload.toString(), JSON.stringify({ level }));
    f.ack(); assert.deepEqual(await command, brokerAccepted);
  }
  assert.equal(f.wires.length, 1);
  assert.equal(f.wire().commands().length, 4);
});

test('C2 invalid absolute deadlines and expiry during scheduler installation never invoke publish', async t => {
  const f = await volumeFixture(t);
  for (const deadline of [undefined, NaN, Infinity, '5', -1, 5001, 0]) {
    const result = await f.volume(4, f.grant(), { deadline });
    assert.equal(result.delivery, 'not-dispatched');
  }
  f.onSchedule(() => f.advance(30, false));
  assert.deepEqual(await f.volume(4, f.grant(), { deadline: 30 }), publishFailed('timeout'));
  assert.equal(f.wire().commands().length, 0);
  const ok = f.volume(); await flush(); f.ack(); assert.deepEqual(await ok, brokerAccepted);
});

for (const budget of [27, 5000]) {
  test('C2 missing and wrong PUBACK bounded by remaining budget ' + budget, async t => {
    const f = await volumeFixture(t);
    const p = f.volume(4, f.grant(), { deadline: budget });
    const limit = Math.min(3000, budget);
    const timer = [...f.jobs].find(j => j.at === limit);
    assert.ok(timer);
    await flush();
    const id = f.wire().commands()[0].messageId;
    f.ack(0, f.wire(), id === 1 ? 2 : 1); await flush();
    f.advance(limit - 1);
    assert.deepEqual(await f.volume(), publishFailed('capacity'));
    f.advance(1);
    assert.deepEqual(await p, publishFailed('timeout', 'uncertain'));
    const q = f.volume(6); await flush();
    timer.callback(); f.ack(0, f.wire(), id); await flush();
    assert.deepEqual(await f.volume(), publishFailed('capacity'));
    f.ack(); assert.deepEqual(await q, brokerAccepted);
    assert.equal(f.wire().commands().length, 2);
  });
}

test('C2 PUBACK at exact deadline cannot succeed ahead of timer delivery', async t => {
  const f = await volumeFixture(t), p = f.volume(4, f.grant(), { deadline: 50 });
  await flush(); f.advance(50, false); f.ack();
  assert.deepEqual(await p, publishFailed('timeout', 'uncertain'));
  assert.equal(f.wire().commands().length, 1);
});

for (const mode of ['throw', 'callback-error', 'bad-dup', 'contradiction', 'late-callback', 'duplicates', 'no-packet']) {
  test('C2 client boundary ' + mode, async t => {
    const f = await volumeFixture(t), client = f.wire().client;
    let invocations = 0, completions = 0, done;
    client.publish = (topic, payload, options, callback) => {
      invocations++; done = callback;
      if (mode === 'throw') {
        throw new Error('synthetic');
      }
      if (mode === 'no-packet') {
        return client;
      }
      const messageId = 124;
      client.emit('packetsend', { cmd: 'publish', messageId, topic, payload, ...options, dup: mode === 'bad-dup' });
      const ack = reasonCode => client.emit('packetreceive', { cmd: 'puback', messageId, reasonCode });
      ack(16);
      if (mode === 'contradiction') {
        ack(135);
      }
      if (mode !== 'late-callback') {
        callback(mode === 'callback-error' ? new Error('synthetic') : null);
      }
      if (mode === 'duplicates') {
        callback(null); ack(16);
      }
      return client;
    };
    const p = f.volume().then(value => {
      completions++; return value;
    });
    if (mode === 'late-callback') {
      f.advance(3001, false); done(null);
    }
    const result = await p;
    if (mode === 'duplicates') {
      assert.deepEqual(result, brokerAccepted);
    } else {
      assert.equal(result.delivery, 'uncertain');
      assert.equal(result.ok, false);
    }
    done(null); await flush();
    assert.equal(completions, 1); assert.equal(invocations, 1);
    assert.equal(f.wire().commands().length, 0);
  });
}

for (const action of ['credentials', 'withdraw', 'stop', 'abort']) {
  for (const before of [true, false]) {
    test('C2 ' + action + ' ' + (before ? 'before invocation' : 'after invocation'), async t => {
      const f = await volumeFixture(t), wire = f.wire(), controller = new AbortController();
      const original = f.grant();
      const revoke = () => {
        if (action === 'credentials') {
          f.c.setCredentials({ username: 'NEXT_USER', password: 'OTHER' });
        } else if (action === 'withdraw') {
          f.c.setPolicy({ rules: [] });
        } else if (action === 'abort') {
          controller.abort();
        } else {
          f.c.stop();
        }
      };
      if (before) {
        f.onSchedule(revoke);
      }
      const p = f.volume(4, original, { signal: controller.signal });
      if (!before) {
        await flush(); revoke();
      }
      const result = await p;
      assert.equal(result.delivery, before ? 'not-dispatched' : 'uncertain');
      assert.equal(wire.commands().length, before ? 0 : 1);
      if (!before) {
        wire.client.emit('packetreceive', { cmd: 'puback', messageId: wire.commands()[0].messageId, reasonCode: 0 });
      }
      if (action === 'withdraw') {
        assert.equal(f.grant(), undefined);
        await f.c.discover(); await flush();
        assert.equal(f.wires.length, 1);
        assert.notEqual(f.grant(), original);
        assert.deepEqual(await f.volume(4, original), publishFailed('not-authorised'));
      }
      if (action === 'withdraw' || action === 'abort') {
        const next = f.volume(6); await flush(); f.ack(); assert.deepEqual(await next, brokerAccepted);
      }
    });
  }
}

test('C2 capability withdrawal despite current legacy routing invalidates the old grant', async t => {
  const policy = { rules: [{ product: 'tb2', generation: 'tng', family: 'toniebox-2', decision: 'validated',
    protocol: 'ici-seven-state-topics', evidence: 'SYNTHETIC', requiredFeatures: ['stateOnly'] }] };
  const f = await volumeFixture(t, { policy, playback: true }), old = f.grant();
  const p = f.volume(); await flush();
  f.boxes[0].features.push('stateOnly'); await f.c.discover();
  assert.equal((await p).delivery, 'uncertain');
  assert.equal(f.c.getProductionInventory().authority, 'current');
  assert.equal(f.grant(), undefined);
  assert.deepEqual(await f.volume(4, old), publishFailed('not-authorised'));
  f.boxes[0].features.pop(); await f.c.discover();
  assert.ok(f.grant()); assert.notEqual(f.grant(), old);
  f.boxes[0].generation = undefined; await f.c.discover();
  assert.equal(f.c.getProductionInventory().authority, 'last-known');
  assert.equal(f.grant(), undefined);
  assert.equal(f.wires.length, 1);
  assert.equal(f.wire().commands().length, 1);
});

test('C2 owner replacement cannot transfer a grant even if the new session number is reused', async t => {
  const f = await volumeFixture(t), original = f.grant(), first = f.wire();
  const p = f.volume(); await flush();
  f.boxes.push({ id: second.routeId, macAddress: second.macAddress, product: 'tb2', generation: 'tng', features: ['playbackControls'] });
  await f.c.discover(); await flush();
  assert.equal((await p).delivery, 'uncertain');
  assert.equal(f.session(), 1);
  assert.notEqual(f.grant().ownerGeneration, original.ownerGeneration);
  assert.deepEqual(await f.volume(4, original), publishFailed('not-authorised'));
  assert.equal(first.commands().length, 1);
  assert.equal(f.wire().commands().length, 0);
});

for (const fail of [false, true]) {
  test('C2 Volume-only credential rotation or terminal denial, failed=' + fail, async t => {
    const f = await volumeFixture(t), first = f.wire(), original = f.grant();
    f.advance(239999);
    const p = f.volume(); await flush();
    if (fail) {
      f.failRefresh();
    }
    f.advance(1); await flush();
    assert.equal((await p).delivery, 'uncertain');
    first.client.emit('packetreceive', { cmd: 'puback', messageId: first.commands()[0].messageId, reasonCode: 0 });
    assert.deepEqual(await f.volume(4, original), publishFailed('not-authorised'));
    assert.equal(first.commands().length, 1);
    if (fail) {
      assert.equal(f.wires.length, 1);
      assert.equal(f.grant(), undefined);
    } else {
      assert.equal(f.session(), 2);
      assert.equal(f.wires.length, 2);
      assert.equal(f.wire().commands().length, 0);
      const next = f.volume(); await flush(); f.ack(); assert.deepEqual(await next, brokerAccepted);
    }
  });
}

test('C2 transport loss retires capacity and cannot replay into a new session', async t => {
  const f = await volumeFixture(t), wire = f.wire(), grant = f.grant();
  const pending = f.volume(); await flush();
  const id = wire.commands()[0].messageId;
  wire.client.emit('close'); await flush();
  assert.equal((await pending).delivery, 'uncertain');
  assert.equal(f.grant(), undefined);
  assert.equal(f.lane().getStatus().phase, 'waiting-retry');
  f.advance(10000); await flush();
  assert.equal(f.session(), 2); assert.equal(f.wires.length, 2);
  assert.deepEqual(await f.volume(4, grant), publishFailed('not-authorised'));
  assert.equal(f.wire().commands().length, 0);
  const next = f.volume(6); await flush();
  wire.client.emit('packetreceive', { cmd: 'puback', messageId: id, reasonCode: 0 });
  assert.deepEqual(await f.volume(), publishFailed('capacity'));
  f.ack(); assert.deepEqual(await next, brokerAccepted);
  assert.equal(f.wire().commands().length, 1);
});

test('C2 reentrant permission loss in the MQTT publish getter prevents invocation', async t => {
  const f = await volumeFixture(t);
  let called = 0;
  Object.defineProperty(f.wire().client, 'publish', { get() {
    f.c.setPolicy();
    return () => {
      called++;
    };
  } });
  assert.equal((await f.volume()).delivery, 'not-dispatched');
  assert.equal(called, 0);
  assert.equal(f.wire().commands().length, 0);
});

test('C2 cancellation in MQTT.js packetsend cannot claim retraction', async t => {
  const f = await volumeFixture(t), wire = f.wire(), controller = new AbortController();
  wire.client.once('packetsend', () => controller.abort());
  const pending = f.volume(4, f.grant(), { signal: controller.signal });
  assert.deepEqual(await pending, publishFailed('cancelled', 'uncertain'));
  await flush(); assert.equal(wire.commands().length, 1);
  f.advance(5000); await flush(); assert.equal(wire.commands().length, 1);
});

test('C2 permission denied on unsupported generation despite a supplied state-topic rule', async t => {
  const f = await volumeFixture(t, { policy: { rules: [{ product: 'tb2', generation: 'other', family: 'toniebox-2',
    decision: 'validated', protocol: 'ici-seven-state-topics', evidence: 'SYNTHETIC' }] } });
  const previous = f.grant();
  f.boxes[0].generation = 'other'; await f.c.discover(); await flush();
  assert.equal(f.grant(), undefined);
  assert.equal(f.c.getProductionInventory().authority, 'current');
  assert.deepEqual(await f.volume(4, previous), publishFailed('not-authorised'));
  assert.ok(f.wires.every(wire => wire.commands().length === 0));
});

test('C2 caller cannot reuse a captured transport handoff after settlement', async t => {
  const f = await volumeFixture(t), wire = f.wire();
  let captured;
  const send = wire.transport.publishVolume;
  wire.transport.publishVolume = request => {
    captured = request; return send(request);
  };
  const first = f.volume(); await flush(); f.ack(); assert.deepEqual(await first, brokerAccepted);
  assert.ok(Object.isFrozen(captured)); assert.ok(captured.signal.aborted);
  assert.equal((await send(captured)).delivery, 'not-dispatched');
  assert.equal((await send(Object.freeze({ ...captured, signal: new AbortController().signal }))).delivery, 'not-dispatched');
  assert.equal(wire.commands().length, 1);
});

test('C2 synchronous credential check blocks publication before the deferred observer runs', async t => {
  const f = await volumeFixture(t), wire = f.wire();
  const provider = f.lanes[0].options.tokenProvider;
  assert.equal(provider.isCurrentRevision(1), true);
  f.onSchedule(() => f.advance(300000, false));
  assert.equal((await f.volume()).delivery, 'not-dispatched');
  assert.equal(provider.isCurrentRevision(1), false);
  assert.equal(wire.commands().length, 0);
});

for (const [mode, start, phase] of [['elapsed', 299999, 0], ['wall', 299998.5, 0.5], ['valid', 299990, 0]]) {
  test('C2 IR01 elapsed time at final publication check: ' + mode, async t => {
    const f = await volumeFixture(t), wire = f.wire(), provider = f.lanes[0].options.tokenProvider;
    f.offlineRenewal();
    f.advance(240000); await flush(); // Refresh fails, access still valid.
    f.advance(30000); await flush(); // Recovery login fails, retry beyond expiry.
    f.tick(0, phase);
    f.advance(start - 270000); await flush();
    assert.equal(provider.getStatus().renewal, 'backoff');
    assert.equal(provider.getStatus().access, 'expiring');
    assert.equal(provider.isCurrentRevision(1), true);
    assert.equal(f.lane().getStatus().phase, 'ready');
    assert.equal(f.session(), 1);
    const checks = t.mock.method(provider, 'isCurrentRevision');
    const publish = t.mock.method(wire.client, 'publish');
    // Eight samples through the original final authority check, then the
    // transport deadline sample. No timer, observer or application hook runs.
    f.tick(0.125, phase);
    const pending = f.volume();
    const revisions = checks.mock.calls.map(call => call.result);
    await flush();
    if (mode === 'valid') {
      assert.equal(publish.mock.callCount(), 1);
      assert.equal(wire.commands().length, 1);
      f.ack();
      assert.deepEqual(await pending, brokerAccepted);
      return;
    }
    const result = await pending;
    t.diagnostic(JSON.stringify({ mode, revisions, calls: publish.mock.callCount(), packets: wire.commands().length, result }));
    assert.equal(provider.getStatus().access, 'expired');
    assert.equal(publish.mock.callCount(), 0);
    assert.equal(wire.commands().length, 0);
    assert.equal(result.delivery, 'not-dispatched');
  });
}

test('C2 IR01 preserves the final deadline check with valid credentials', async t => {
  const f = await volumeFixture(t), wire = f.wire();
  const publish = t.mock.method(wire.client, 'publish');
  f.tick(0.125, 0);
  const result = await f.volume(4, f.grant(), { deadline: 1 });
  await flush();
  t.diagnostic(JSON.stringify({ calls: publish.mock.callCount(), packets: wire.commands().length, result }));
  assert.equal(publish.mock.callCount(), 0);
  assert.equal(wire.commands().length, 0);
  assert.deepEqual(result, publishFailed('timeout'));
});

// D1 uses the C2 fixture and real production path. Most receipts enter at MQTT.js's
// synchronous message event so several observations can precede the next microtask.
const speaker = { speaker: { output: true }, connected: [] };
const lowPair = { level: 4, hardwarePercentage: 22 };
const highPair = { level: 6, hardwarePercentage: 40 };
const main = permission();
const other = { ...second, levels: [4, 6] };
const bothSpeakers = { both: true, permissions: [main, other] };
const confirmed = { ok: true, outcome: 'confirmed' };
const satisfied = { ok: true, outcome: 'already-satisfied' };
const denied = (reason, delivery = 'not-dispatched', acknowledged = false) => ({ ok: false, reason, delivery, acknowledged });
async function speakerFixture(t, options, initialise = true) {
  const f = await volumeFixture(t, options);
  const send = (suffix, value, flags = {}, route = main, wire = f.wire()) => {
    wire.client.emit('message', 'external/toniebox/' + route.macAddress + '/' + suffix,
      Buffer.from(JSON.stringify(value)), { qos: 1, retain: false, dup: false, ...flags });
  };
  const online = (onlineState = 'connected', flags, route) => send('online-state', { onlineState }, flags, route);
  const output = (value = speaker, flags, route) => send('metrics/headphones', value, flags, route);
  const read = (value = lowPair, flags, route) => send('volume/state', value, flags, route);
  const ready = (route = main, flags) => {
    online('connected', flags, route); output(speaker, flags, route);
  };
  if (initialise) {
    ready();
  }
  const request = (percentage = 25, opts, target = main) => f.c.requestSpeakerVolume(target, percentage, opts);
  const ack = async (code = 16) => {
    await flush(); f.ack(code); await flush();
  };
  return { ...f, send, online, output, read, ready, request, accept: ack };
}

test('D1 all discrete speaker targets, floor intervals and invalid inputs', async () => {
  const { mapVolume } = await import('../dist/toniebox/volumeCommand.js');
  const values = [6, 8, 14, 22, 30, 40, 50, 60, 70, 80, 90, 100];
  for (let p = 6; p <= 100; p++) {
    const level = values.filter(v => v <= p).length;
    assert.deepEqual(mapVolume(p), { level, percentage: values[level - 1] });
  }
  for (const bad of [-1, 0, 1, 2, 3, 4, 5, 6.01, 99.99, 101, Infinity, -Infinity, NaN, true, null, undefined, '22', {}, [40]]) {
    assert.equal(mapVolume(bad), undefined);
  }
});

test('D1 internal opt-in absent under Playback-only construction', async t => {
  const f = await volumeFixture(t, { playback: true, permissions: [] });
  assert.equal(f.c.requestSpeakerVolume, undefined);
  assert.equal(f.wire().commands().length, 0);
});

test('D1 validates target, signal and percentage then checks permission without substitution', async t => {
  const f = await speakerFixture(t);
  for (const v of [null, '25', NaN, Infinity, -1, 0, 5, 25.1, 101]) {
    assert.deepEqual(await f.request(v), denied('invalid-input'));
  }
  assert.deepEqual(await f.request(25, { signal: {} }), denied('invalid-input'));
  assert.deepEqual(await f.request(25, { signal: globalThis.AbortSignal.abort() }), denied('cancelled'));
  for (const field of ['accountUuid', 'routeId', 'macAddress']) {
    assert.deepEqual(await f.request(25, {}, { ...main, [field]: 'OTHER' }), denied('not-authorised'));
  }
  f.read({ level: 5, hardwarePercentage: 30 });
  for (const v of [6, 21, 30, 39, 50, 70, 99, 100]) {
    assert.deepEqual(await f.request(v), denied('not-authorised'));
  }
  assert.equal(f.wire().commands().length, 0);
});

test('D1 genuine MQTT ingress, absolute request without previous reading, mapped packet, ACK then physical evidence', async t => {
  const f = await speakerFixture(t, {}, false);
  f.ready(main, { retain: true });
  const wire = f.wire();
  let settled = false;
  const p = f.request(29).then(result => {
    settled = true; return result;
  });
  await f.accept();
  assert.equal(settled, false);
  assert.equal(wire.commands().length, 1);
  const [sent] = wire.commands();
  assert.equal(sent.topic, 'external/toniebox/SYNTHETIC-MAC/app-control/volume');
  assert.equal(sent.payload.toString(), '{"level":4}');
  assert.deepEqual([sent.qos, sent.retain, sent.dup, sent.properties.messageExpiryInterval], [1, false, false, 3]);
  wire.socket.receive({ cmd: 'publish', topic, payload: Buffer.from(JSON.stringify(lowPair)), qos: 1, messageId: 91, retain: false, dup: false });
  await flush();
  assert.deepEqual(await p, confirmed);
  assert.deepEqual(await f.request(25), satisfied);
  assert.equal(wire.commands().length, 1);
});

test('D1 eligible live pair before ACK is provisional and duplicate receipts do not renew it', async t => {
  const f = await speakerFixture(t);
  const p = f.request(40);
  f.read(highPair);
  const order = f.c.getDevice(main.routeId).volume.livePairOrder;
  f.read(highPair, { dup: true });
  assert.equal(f.c.getDevice(main.routeId).volume.livePairOrder, order);
  await flush(); assert.deepEqual(await f.request(40), denied('busy'));
  assert.equal(f.wire().commands()[0].payload.toString(), '{"level":6}');
  await f.accept(0); assert.deepEqual(await p, confirmed);
});

test('D1 partial, unknown, contradictory and headphone output fail closed', async t => {
  const f = await speakerFixture(t, {}, false);
  assert.deepEqual(await f.request(), denied('insufficient-state'));
  f.online();
  assert.deepEqual(await f.request(), denied('insufficient-state'));
  for (const value of [{ speaker: { output: true } }, { connected: [] }, { ...speaker, connected: [{}] },
    { speaker: { output: false }, connected: [] }, {}]) {
    f.output(value); assert.deepEqual(await f.request(), denied('insufficient-state'));
  }
  f.output(); f.online('unknown');
  assert.deepEqual(await f.request(), denied('insufficient-state'));
  assert.equal(f.wire().commands().length, 0);
});

test('D1 shutdown rejects retained wake and duplicate output, live output may precede connected', async t => {
  const f = await speakerFixture(t);
  f.read(); f.online('offline'); f.online();
  f.output(speaker, { retain: true }); f.output(speaker, { dup: true });
  assert.deepEqual(await f.request(), denied('insufficient-state'));
  f.online('offline'); f.output();
  assert.deepEqual(await f.request(), denied('insufficient-state'));
  f.online();
  const p = f.request();
  await f.accept(); f.read(); assert.deepEqual(await p, confirmed);
});

for (const scenario of ['retained', 'partial', 'level-only', 'fraction', 'unexpected level', 'malformed', 'pre-context', 'duplicate']) {
  test('D1 no stale or manufactured suppression: ' + scenario, async t => {
    const f = await speakerFixture(t, {}, false);
    if (scenario === 'pre-context') {
      f.read();
    }
    f.ready();
    if (scenario === 'retained') {
      f.read(lowPair, { retain: true });
    } else if (scenario === 'partial') {
      f.read(); f.read({ hardwarePercentage: 22 });
    } else if (scenario === 'level-only') {
      f.read(); f.read({ level: 4 });
    } else if (scenario === 'fraction') {
      f.read({ ...lowPair, hardwarePercentage: 22.1 });
      assert.equal(f.c.getDevice(main.routeId).volume.percentage, 22.1);
    } else if (scenario === 'unexpected level') {
      f.read({ level: 9, hardwarePercentage: 71 });
      assert.equal(f.c.getDevice(main.routeId).volume.percentage, 71);
      f.read({ level: 5, hardwarePercentage: 22 });
    } else if (scenario === 'malformed') {
      f.read(); f.read({});
    } else if (scenario === 'duplicate') {
      f.read(lowPair, { dup: true });
    }
    const p = f.request();
    await f.accept(); assert.equal(f.wire().commands().length, 1);
    f.read(); assert.deepEqual(await p, confirmed);
  });
}

for (const scenario of ['opposing', 'percentage-only', 'level-only', 'unexpected percentage', 'malformed', 'contradictory DUP',
  'headphones', 'offline', 'output malformed', 'partial before pair', 'repeat malformed']) {
  test('D1 no rescue after synchronous invalidation: ' + scenario, async t => {
    const f = await speakerFixture(t);
    if (scenario === 'repeat malformed') {
      f.read({});
    }
    const p = f.request();
    await flush();
    const wire = f.wire(), id = wire.commands()[0].messageId;
    if (!['partial before pair', 'repeat malformed'].includes(scenario)) {
      f.read();
    }
    switch (scenario) {
    case 'opposing': f.read(highPair); break;
    case 'level-only': f.read({ level: 4 }); break;
    case 'unexpected percentage': f.read({ ...lowPair, hardwarePercentage: 23 }); break;
    case 'malformed':
    case 'repeat malformed': f.read({}); break;
    case 'contradictory DUP': f.read(highPair, { dup: true }); break;
    case 'headphones': f.output({ ...speaker, connected: [{}] }); break;
    case 'offline': f.online('offline'); break;
    case 'output malformed': f.output({}); break;
    default: f.read({ hardwarePercentage: 22 });
    }
    f.ready(); f.read();
    assert.deepEqual(await p, denied('invalidated', 'uncertain'));
    f.ack(16, wire, id); await flush(); f.advance(10000);
    assert.equal(wire.commands().length, 1);
    assert.deepEqual(await f.request(), satisfied);
  });
}

test('D1 device held through feedback, shared publisher released at broker completion', async t => {
  const f = await speakerFixture(t, { ...bothSpeakers, playback: true });
  f.ready(other);
  f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: true });
  const first = f.request();
  assert.deepEqual(await f.request(40), denied('busy'));
  assert.deepEqual(await f.request(40, {}, other), denied('busy'));
  assert.deepEqual(await f.c.requestPlayback(main, 'play'), publishFailed('busy'));
  await f.accept();
  assert.deepEqual(await f.c.requestPlayback(main, 'play'), publishFailed('busy'));
  const next = f.request(40, {}, other);
  await f.accept();
  f.read(highPair, {}, other);
  assert.deepEqual(await next, confirmed);
  assert.deepEqual(await f.request(), denied('busy'));
  f.read(); assert.deepEqual(await first, confirmed);
  const play = f.c.requestPlayback(main, 'play');
  await f.accept();
  assert.deepEqual(await f.request(), denied('busy'));
  f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false });
  assert.deepEqual(await play, confirmed);
  assert.equal(f.wire().commands().length, 3);
});

test('D1 retained, duplicate, pre-invocation and unrelated receipts cannot confirm', async t => {
  const f = await speakerFixture(t, bothSpeakers);
  f.ready(other);
  // Install matching state during preparation, before the lifecycle marks MQTT invocation.
  f.onSchedule(() => f.read());
  const p = f.request();
  await f.accept();
  f.read(lowPair, { dup: true });
  f.read(lowPair, { retain: true });
  f.read(lowPair, {}, other);
  f.send('metrics/battery', { percent: 20, status: 'charging' });
  assert.deepEqual(await f.request(), denied('busy'));
  f.read(); assert.deepEqual(await p, confirmed);
});

test('D1 accepted retained pair during confirmation cannot confirm an unknown baseline', async t => {
  const f = await speakerFixture(t);
  const p = f.request();
  f.read(lowPair, { retain: true }); await f.accept();
  assert.equal(f.c.getDevice(main.routeId).volume.livePairOrder, undefined);
  assert.deepEqual(await f.request(), denied('busy'));
  f.read(); assert.deepEqual(await p, confirmed);
});

test('D1 uncertainty blocks old evidence through non-dispatch, fresh independent evidence resolves it', async t => {
  const f = await speakerFixture(t, bothSpeakers);
  f.ready(other); f.read();
  const first = f.request(40);
  await f.accept(135);
  assert.deepEqual(await first, denied('broker-refused', 'uncertain'));
  f.read(lowPair, { dup: true });
  const blocker = f.request(40, {}, other);
  assert.deepEqual(await f.request(22), denied('busy'));
  await f.accept(); f.read(highPair, {}, other);
  assert.deepEqual(await blocker, confirmed);
  const retryByUser = f.request(22);
  await flush();
  assert.equal(f.wire().commands().length, 3);
  await f.accept(135);
  assert.deepEqual(await retryByUser, denied('broker-refused', 'uncertain'));
  f.read(); assert.deepEqual(await f.request(), satisfied);
  assert.equal(f.wire().commands().length, 3);
});

test('D1 capacity denial alone does not taint live suppression on another device', async t => {
  const f = await speakerFixture(t, bothSpeakers);
  f.ready(other); f.read();
  const first = f.request(40, {}, other);
  assert.deepEqual(await f.request(40), denied('busy'));
  assert.deepEqual(await f.request(), satisfied);
  await f.accept(); f.read(highPair, {}, other); assert.deepEqual(await first, confirmed);
  assert.equal(f.wire().commands().length, 1);
});

test('D1 provisional match cannot suppress after missing broker acknowledgement', async t => {
  const f = await speakerFixture(t);
  const p = f.request(); f.read(); await flush();
  const old = f.wire().commands()[0].messageId;
  f.advance(3000);
  assert.deepEqual(await p, denied('timeout', 'uncertain'));
  const next = f.request(); await flush();
  f.ack(16, f.wire(), old); await flush();
  assert.equal(f.wire().commands().length, 2);
  f.read(); assert.deepEqual(await f.request(), denied('busy'));
  await f.accept(); assert.deepEqual(await next, confirmed);
  assert.deepEqual(await f.request(), satisfied);
});

test('D1 absolute budget includes validation, ACK and physical confirmation', async t => {
  const f = await speakerFixture(t);
  const target = { ...main, get routeId() {
    f.advance(2500, false); return main.routeId;
  } };
  const publish = t.mock.method(f.lane(), 'publishVolume');
  const p = f.request(25, {}, target);
  assert.equal(publish.mock.calls[0].arguments[2].deadline, 5000);
  assert.equal([...f.jobs].filter(j => j.at === 5000).length, 2);
  f.advance(2499, false);
  await f.accept();
  f.advance(1, false); f.read();
  assert.deepEqual(await p, denied('timeout', 'uncertain', true));
  assert.equal(f.wire().commands().length, 1);
});

test('D1 deadline before handoff, timer expiry and late feedback cannot resurrect a result', async t => {
  const f = await speakerFixture(t);
  f.onSchedule(() => f.advance(5000, false));
  assert.deepEqual(await f.request(), denied('timeout'));
  assert.equal(f.wire().commands().length, 0);
  const p = f.request(); await f.accept();
  f.advance(5000);
  assert.deepEqual(await p, denied('timeout', 'uncertain', true));
  f.read(); await flush(); f.advance(10000);
  assert.equal(f.wire().commands().length, 1);
  assert.deepEqual(await f.request(), satisfied);
});

test('D1 before invocation cancellation is definitive and cleanup blocks reentrant admission', async t => {
  const f = await speakerFixture(t);
  const controller = new AbortController();
  let nested;
  f.onSchedule(() => {
    nested = f.request(); controller.abort();
  });
  assert.deepEqual(await f.request(25, { signal: controller.signal }), denied('cancelled'));
  assert.deepEqual(await nested, denied('busy'));
  assert.equal(f.wire().commands().length, 0);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  const p = f.request(); await f.accept(); f.read(); assert.deepEqual(await p, confirmed);
});

test('D1 synchronous packetsend cancellation sees invocation, earlier completion cannot release a newer owner', async t => {
  const f = await speakerFixture(t);
  f.read();
  const controller = new AbortController();
  f.wire().client.once('packetsend', () => controller.abort());
  const p = f.request(40, { signal: controller.signal });
  const q = f.request();
  assert.deepEqual(await p, denied('cancelled', 'uncertain'));
  await flush();
  assert.equal(f.wire().commands().length, 2);
  assert.deepEqual(await f.request(), denied('busy'));
  await f.accept(); f.read(); assert.deepEqual(await q, confirmed);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('D1 obsolete timer, abort and rejection cannot erase newer uncertainty', async t => {
  const f = await speakerFixture(t);
  const controller = new AbortController();
  f.read();
  const p = f.request(40, { signal: controller.signal });
  const obsolete = [...f.jobs].find(j => j.at === 5000);
  await f.accept(); controller.abort();
  assert.deepEqual(await p, denied('cancelled', 'uncertain', true));
  const q = f.request(22);
  obsolete.callback(); await f.accept(135);
  assert.deepEqual(await q, denied('broker-refused', 'uncertain'));
  obsolete.callback();
  const last = f.request();
  await f.accept(); f.read(); assert.deepEqual(await last, confirmed);
  assert.equal(f.wire().commands().length, 3);
});

test('D1 revoke and replace the same numbered backend while awaiting feedback', async t => {
  const f = await speakerFixture(t);
  const old = f.lanes[0], p = f.request(); await f.accept();
  f.boxes.push({ id: other.routeId, macAddress: other.macAddress, product: 'tb2', generation: 'tng', features: ['playbackControls'] });
  await f.c.discover(); await flush();
  assert.equal(f.wires.length, 2);
  assert.notEqual(f.lanes.at(-1), old);
  assert.deepEqual(await p, denied('invalidated', 'uncertain', true));
  assert.equal(f.session(), 1);
  assert.deepEqual(await f.request(), denied('insufficient-state'));
  f.ready();
  const next = f.request(); await f.accept();
  const message = { session: 1, routeId: main.routeId, topic, payload: Buffer.from(JSON.stringify(lowPair)),
    receivedAtMs: 0, retained: false, qos: 1, duplicate: false };
  old.options.onMessage(message);
  f.lanes.at(-1).options.onMessage({ ...message, session: 2 });
  assert.deepEqual(await f.request(), denied('busy'));
  f.read(); assert.deepEqual(await next, confirmed);
});

test('D1 missed wake across replacement preserves shutdown until live output', async t => {
  const f = await speakerFixture(t);
  f.online('offline');
  f.advance(240000); await flush(); assert.equal(f.session(), 2);
  f.ready(main, { retain: true });
  assert.deepEqual(await f.request(), denied('insufficient-state'));
  f.output();
  const p = f.request(); await f.accept(); f.read(); assert.deepEqual(await p, confirmed);
});

test('D1 current compatibility withdrawal despite retained routing, recovery requires new speaker context', async t => {
  const f = await speakerFixture(t, { playback: true });
  const p = f.request(); await f.accept();
  f.boxes[0].generation = undefined; await f.c.discover(); await flush();
  assert.deepEqual(await p, denied('invalidated', 'uncertain', true));
  assert.equal(f.grant(), undefined);
  assert.deepEqual(await f.request(), denied('not-authorised'));
  f.boxes[0].generation = 'tng'; await f.c.discover(); await flush();
  assert.deepEqual(await f.request(), denied('insufficient-state'));
  f.ready(); f.read();
  assert.deepEqual(await f.request(), satisfied);
});

for (const mode of ['rotate', 'denied', 'disconnect', 'clear', 'stop', 'owner', 'policy']) {
  test('D1 no post-ACK success after ' + mode, async t => {
    const f = await speakerFixture(t);
    if (mode === 'rotate' || mode === 'denied') {
      f.advance(239999);
    }
    const p = f.request(); await f.accept();
    switch (mode) {
    case 'rotate': f.advance(1); break;
    case 'denied': f.failRefresh(); f.advance(1); break;
    case 'disconnect': f.wire().client.emit('close'); break;
    case 'clear': f.c.clear(); break;
    case 'stop': f.c.stop(); break;
    case 'owner': f.c.setCredentials({ username: 'REPLACEMENT', password: 'SYNTHETIC' }); break;
    case 'policy': f.c.setPolicy(); break;
    }
    await flush();
    const result = await p;
    assert.equal(result.ok, false);
    assert.equal(result.acknowledged, true);
    assert.equal(result.delivery, 'uncertain');
    assert.equal(f.wires.reduce((sum, w) => sum + w.commands().length, 0), 1);
  });
}

test('D1 credential expiry with timers deferred blocks confirmation and exact suppression', async t => {
  const f = await speakerFixture(t);
  f.offlineRenewal(); f.advance(240000); await flush(); f.advance(30000); await flush();
  f.advance(29999); await flush();
  const p = f.request(); await f.accept(); f.advance(1, false);
  f.read();
  assert.deepEqual(await p, denied('invalidated', 'uncertain', true));
  assert.deepEqual(await f.request(), denied('invalidated'));
  assert.equal(f.wire().commands().length, 1);
});

test('D1 independent compatibility excludes state-only routes even with Playback permission', async t => {
  const policy = { rules: [{ product: 'tb2', generation: 'tng', family: 'toniebox-2',
    decision: 'validated', protocol: 'ici-seven-state-topics', evidence: 'SYNTHETIC' }] };
  const f = await speakerFixture(t, { playback: true, policy });
  f.read();
  assert.equal(f.c.getVolumeCapability(main.routeId), undefined);
  assert.deepEqual(await f.request(), denied('not-authorised'));
  assert.equal(f.wire().commands().length, 0);
});

test('D1 actual final transport preparation cannot contribute confirmation evidence', async t => {
  const f = await speakerFixture(t);
  // The command timer is followed by the C2 ACK timer. A reading already accepted
  // by that boundary must not be mistaken for feedback from a later publication.
  f.onSchedule(() => f.onSchedule(() => f.read()));
  const p = f.request(); await f.accept();
  assert.ok(f.c.getDevice(main.routeId).volume.livePairOrder);
  f.advance(5000);
  assert.deepEqual(await p, denied('timeout', 'uncertain', true));
  assert.equal(f.wire().commands().length, 1);
});

test('D1 explicit cancellation before transport invocation preserves a preceding live pair', async t => {
  const f = await speakerFixture(t);
  f.read();
  const controller = new AbortController();
  f.onSchedule(() => f.onSchedule(() => controller.abort()));
  assert.deepEqual(await f.request(40, { signal: controller.signal }), denied('cancelled'));
  assert.deepEqual(await f.request(), satisfied);
  assert.equal(f.wire().commands().length, 0);
});

test('D1 late ACK after the remaining budget cannot rescue provisional feedback', async t => {
  const f = await speakerFixture(t);
  f.onSchedule(() => f.advance(3500, false));
  const p = f.request();
  await flush(); f.read();
  f.advance(1500, false); await f.accept();
  assert.deepEqual(await p, denied('timeout', 'uncertain'));
  assert.equal(f.wire().commands().length, 1);
});

test('D1 cleanup and callback reentry preserve exactly one new generation', async t => {
  const f = await speakerFixture(t);
  const count = f.jobs.size;
  const controller = new AbortController();
  let completions = 0;
  const first = f.request(25, { signal: controller.signal });
  const secondRequest = first.then(result => {
    completions++;
    assert.deepEqual(result, confirmed);
    return f.request(40);
  });
  await f.accept();
  f.read(); await flush(); controller.abort();
  assert.deepEqual(await f.request(), denied('busy'));
  await f.accept(); f.read(highPair);
  assert.deepEqual(await secondRequest, confirmed);
  assert.equal(f.jobs.size, count);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(completions, 1);
  assert.equal(f.wire().commands().length, 2);
});

test('D1 unavailable output before invocation prevents dispatch even after immediate recovery', async t => {
  const f = await speakerFixture(t);
  f.onSchedule(() => {
    f.output({ connected: [{}] });
    f.output();
  });
  assert.deepEqual(await f.request(), denied('invalidated'));
  assert.equal(f.wire().commands().length, 0);
});

test('D1 empty and paused playback do not veto an authorised speaker request', async t => {
  const f = await speakerFixture(t);
  f.send('playback/state', { tonie: null });
  assert.equal(f.c.getDevice(main.routeId).playback, 'empty');
  const p = f.request(); await f.accept(); f.read(); assert.deepEqual(await p, confirmed);
  f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: true });
  const q = f.request(40); await f.accept(); f.read(highPair); assert.deepEqual(await q, confirmed);
  assert.equal(f.c.getDevice(main.routeId).playback, 'paused');
  assert.equal(f.wire().commands().length, 2);
});

test('D1 natural credential expiry during admission cannot return an old exact match', async t => {
  const f = await speakerFixture(t);
  f.read();
  f.offlineRenewal(); f.advance(240000); await flush(); f.advance(30000); await flush();
  f.advance(29999); await flush();
  assert.equal(f.lanes[0].options.tokenProvider.isCurrentRevision(1), true);
  // Deadline origin, operation time and final credential validation straddle expiry.
  f.tick(0.5, 0);
  assert.deepEqual(await f.request(), denied('invalidated'));
  assert.equal(f.wire().commands().length, 0);
});

test('D1 exact state cannot be reused from a retired transport session', async t => {
  const f = await speakerFixture(t);
  f.read(); assert.deepEqual(await f.request(), satisfied);
  f.advance(240000); await flush();
  assert.equal(f.session(), 2);
  f.ready(main, { retain: true });
  f.read(lowPair, { retain: true });
  const p = f.request(); await f.accept();
  assert.equal(f.wire().commands().length, 1);
  f.read(); assert.deepEqual(await p, confirmed);
});

test('D1 deadline timer ownership and caller listeners retire on failed confirmation', async t => {
  const f = await speakerFixture(t);
  const controller = new AbortController(), baseline = f.jobs.size;
  const p = f.request(25, { signal: controller.signal });
  await f.accept();
  f.read(highPair); f.read();
  assert.deepEqual(await p, denied('invalidated', 'uncertain', true));
  assert.equal(f.jobs.size, baseline);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  controller.abort(); f.advance(6000);
  assert.equal(f.wire().commands().length, 1);
});

// D2 uses real MQTT.js and the same D1 transport and clock. No HAP server is published.
async function combinedFixture(t, options = {}) {
  const f = await speakerFixture(t, { playback: true, ...options });
  const media = (paused, route = main, flags = {}) => f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused }, flags, route);
  media(true);
  const play = (opts, route = main) => f.c.requestPlayback(route, 'play', opts);
  const pause = (opts, route = main) => f.c.requestPlayback(route, 'pause', opts);
  const pair = (value = 25, opts = {}) => {
    const context = { accessory: {}, connection: {}, ...opts };
    return { play: play(context), volume: f.request(value, context) };
  };
  const sent = () => f.wires.flatMap(w => w.commands().map(p => JSON.parse(p.payload.toString())));
  return { ...f, play, pause, media, pair, sent };
}
const setLow = { level: 4 }, startPlay = { action: 'start' }, pauseNow = { action: 'pause' };

async function nativeHost(t, f, enabled = true, layout, diagnostic) {
  const { ProductionAccessories } = await import('../dist/productionAccessories.js');
  const { PlatformAccessory } = await import('../node_modules/homebridge/dist/platformAccessory.js');
  const hap = require('@homebridge/hap-nodejs');
  const accessories = [];
  const api = { hap, platformAccessory: PlatformAccessory, publishExternalAccessories(_plugin, list) {
    accessories.push(...list);
    return f.publication?.(list[0], hap);
  } };
  const manager = new ProductionAccessories(api, f.c, f.notice ?? assert.fail, f.presentationTiming, { enablePlaybackCommands: enabled, layout, diagnostic });
  f.presentations.push(manager);
  f.observePresentation?.(() => manager.refresh());
  const refresh = async () => {
    manager.refresh(); await flush();
  };
  await refresh();
  return { hap, manager, accessories, refresh };
}

const groupedLayout = { playbackSwitch: 'grouped', volumeSlider: 'grouped' };
async function dispatchFixture(t, f, layout) {
  const host = await nativeHost(t, f, true, layout);
  const { hap, accessories: [accessory] } = host;
  const { Service: S, Characteristic: C } = hap;
  const server = accessory._associatedHAPAccessory;
  server.aid = 1;
  const speakerService = accessory.getService(S.SmartSpeaker);
  assert.equal(speakerService.testCharacteristic(C.Volume), true);
  const target = speakerService.getCharacteristic(C.TargetMediaState);
  const playbackBox = host.accessories.find(a => a.getService(S.Switch));
  const control = playbackBox.getService(S.Switch).getCharacteristic(C.On);
  const volume = speakerService.getCharacteristic(C.Volume);
  const calls = [], callbacks = [], cache = [], afterSet = [];
  const lightBox = host.accessories.find(a => a.getService(S.Lightbulb));
  const light = lightBox?.getServiceById(S.Lightbulb, 'volume-slider');
  const brightness = light?.getCharacteristic(C.Brightness), on = light?.getCharacteristic(C.On);
  for (const [i, ch] of [target, volume, control, brightness, on].entries()) {
    if (!ch) {
      continue;
    }
    ch.iid = i + 2;
    const [handler] = ch.listeners('set');
    assert.equal(typeof handler, 'function');
    ch.removeListener('set', handler);
    ch.on('set', (value, done, context, connection) => {
      if (ch === volume) {
        calls.push(value);
      }
      handler(value, status => {
        callbacks.push(ch.iid);
        done(status);
        afterSet.shift()?.(ch.iid, status);
        if (ch === volume) {
          cache.push(ch.value);
        }
      }, context, connection);
    });
  }
  const dispatch = (rows, connection) => new Promise(resolve => {
    // A real PUT is scoped to one HAP server, even when two test requests share a connection object.
    const hosts = new Set(rows.map(([iid]) => iid === 4 ? playbackBox : iid >= 5 ? lightBox : accessory));
    assert.equal(hosts.size, 1);
    const [box] = hosts, hapServer = box._associatedHAPAccessory;
    hapServer.aid = 1;
    hapServer.handleSetCharacteristics(connection, { characteristics: rows.map(([iid, value]) => ({ aid: 1, iid, value })) },
      (error, response) => resolve(error ?? Object.fromEntries(response.characteristics.map(c => [c.iid, c.status]))));
  });
  return { ...host, accessory, speakerService, dispatch, calls, callbacks, volume, cache, target, control, brightness, on, afterSet };
}
for (const order of ['Volume first', 'Play first', 'Switch first']) {
  test('D2 actual HAP ordered ' + order, async t => {
    const f = await combinedFixture(t), h = await dispatchFixture(t, f);
    const action = order === 'Switch first' ? [4, true] : [2, 0];
    const result = h.dispatch(order === 'Volume first' ? [[3, 25], action] : [action, [3, 25]], {});
    assert.deepEqual(h.calls, [25]); assert.deepEqual(f.sent(), []);
    await flush(); assert.deepEqual(f.sent(), [setLow]);
    f.read(); await flush(); assert.deepEqual(f.sent(), [setLow]); assert.deepEqual(h.callbacks, []);
    await f.accept(); assert.deepEqual(f.sent(), [setLow, startPlay]);
    assert.deepEqual(h.callbacks, [3]); assert.deepEqual(h.cache, [25]); assert.equal(h.volume.value, 22);
    f.media(false); await f.accept();
    assert.deepEqual(await result, { [action[0]]: 0, 3: 0 });
    assert.deepEqual(h.callbacks, [3, action[0]]);
  });
}

for (const value of [0, 5, 39]) {
  test('D2 actual HAP visible invalid ' + value, async t => {
    const f = await combinedFixture(t), h = await dispatchFixture(t, f);
    const pending = h.dispatch([[2, 0], [3, value]], {});
    await flush(); assert.deepEqual(f.sent(), []);
    const res = await pending;
    assert.deepEqual(h.calls, [value]); assert.notEqual(res[2], 0); assert.notEqual(res[3], 0);
    assert.deepEqual(h.callbacks.sort(), [2, 3]); assert.deepEqual(f.sent(), []);
  });
}
test('D2 actual HAP prevalidation hides an invalid write and duplicate IID rejects whole request', async t => {
  const f = await combinedFixture(t), h = await dispatchFixture(t, f);
  assert.equal((await h.dispatch([[3, 25], [3, 40]], {})).httpCode, 422);
  const pending = h.dispatch([[3, 101], [2, 0]], {});
  await flush(); assert.deepEqual(h.calls, []); assert.deepEqual(f.sent(), [startPlay]);
  await f.accept(); f.media(false);
  assert.deepEqual(await pending, { 2: 0, 3: -70410 }); assert.deepEqual(h.callbacks, [2]);
});
test('D2 actual HAP competing Volume handlers poison collection', async t => {
  const f = await combinedFixture(t), h = await dispatchFixture(t, f, groupedLayout);
  const result = await h.dispatch([[3, 22], [5, 40], [2, 0]], {});
  assert.ok(Object.values(result).every(v => v !== 0));
  assert.deepEqual(h.callbacks.sort(), [2, 3, 5]); assert.deepEqual(f.sent(), []);
});
for (const mode of ['connections', 'servers', 'undefined', 'turns']) {
  test('D2 actual HAP independent ' + mode, async t => {
    const f = await combinedFixture(t), h = await dispatchFixture(t, f), connection = mode === 'undefined' ? undefined : {};
    const second = mode === 'servers' ? await dispatchFixture(t, f) : h;
    const play = h.dispatch([[2, 0]], connection);
    if (mode === 'turns') {
      await Promise.resolve();
    }
    const write = second.dispatch([[3, 25]], mode === 'connections' ? {} : connection);
    await flush(); assert.deepEqual(f.sent(), [startPlay]);
    assert.notEqual((await write)[3], 0);
    await f.accept(); f.media(false);
    assert.deepEqual(await play, { 2: 0 }); assert.deepEqual(f.sent(), [startPlay]);
  });
}
test('D2 actual HAP reentrant adjustment after Volume callback fails only dependent Play', async t => {
  const f = await combinedFixture(t), h = await dispatchFixture(t, f);
  f.read();
  h.volume.once('change', () => {
    f.read(highPair); f.read();
  });
  const result = await h.dispatch([[2, 0], [3, 25]], {});
  assert.equal(result[3], 0); assert.notEqual(result[2], 0);
  assert.deepEqual(h.callbacks, [3, 2]); assert.deepEqual(f.sent(), []);
});

for (const value of [0, 5, -1, 6.5, 101, '25', 39, 70]) {
  test('D2 invalid Volume first blocks Play ' + typeof value + ' ' + value, async t => {
    const f = await combinedFixture(t), key = { accessory: {}, connection: {} };
    const volume = f.request(value, key), play = f.play(key);
    assert.equal((await volume).ok, false); assert.equal((await play).delivery, 'not-dispatched');
    assert.deepEqual(f.sent(), []);
  });
}

test('D2 busy duplicates and late commands cannot join or replace active work', async t => {
  const f = await combinedFixture(t), key = { accessory: {}, connection: {} };
  const a = f.play(key), b = f.play(key);
  assert.deepEqual(await b, publishFailed('busy')); assert.deepEqual(await a, publishFailed('busy'));
  const p = f.pair(25, key);
  await flush();
  assert.deepEqual(await f.play(key), publishFailed('busy'));
  assert.deepEqual(await f.request(40, key), denied('busy'));
  await f.accept(); f.read(); await flush();
  assert.deepEqual(await p.volume, confirmed); assert.deepEqual(await f.request(25, key), denied('busy'));
  await f.accept(); f.media(false); assert.deepEqual(await p.play, confirmed);
  assert.deepEqual(f.sent(), [setLow, startPlay]);
});

test('D2 exact Volume and already playing suppress both, changed target still operates', async t => {
  const f = await combinedFixture(t);
  f.media(false); f.read();
  const p = f.pair();
  assert.deepEqual(await p.volume, satisfied); assert.deepEqual(await p.play, satisfied);
  const q = f.pair(40);
  await f.accept(); f.read(highPair);
  assert.deepEqual(await q.volume, confirmed); assert.deepEqual(await q.play, satisfied);
  assert.deepEqual(f.sent(), [{ level: 6 }]);
});

for (const mode of ['missing', 'unsafe', 'capacity', 'no ACK', 'no observation', 'retained', 'duplicate',
  'partial', 'contradiction', 'malformed', 'output', 'offline', 'cancel publication', 'cancel collection', 'cancel confirmation']) {
  test('D2 withhold Play after ' + mode, async t => {
    const f = await combinedFixture(t, bothSpeakers);
    const controller = new AbortController();
    let competing;
    if (mode === 'missing') {
      f.boxes[0].generation = undefined; await f.c.discover(); await flush();
    } else if (mode === 'unsafe') {
      f.output({ speaker: { output: false }, connected: [] });
    } else if (mode === 'capacity') {
      f.ready(other); competing = f.request(40, {}, other);
    }
    const p = f.pair(25, { signal: controller.signal });
    if (mode === 'cancel collection') {
      controller.abort();
    }
    await flush();
    switch (mode) {
    case 'missing': case 'unsafe': case 'cancel collection': break;
    case 'capacity': await f.accept(); f.read(highPair, {}, other); assert.deepEqual(await competing, confirmed); break;
    case 'no ACK': f.read(); f.advance(3000); break;
    case 'no observation': await f.accept(); f.advance(5000); break;
    case 'retained': case 'duplicate':
      f.read(lowPair, mode === 'retained' ? { retain: true } : { dup: true }); await f.accept(); f.advance(5000); break;
    case 'cancel publication': controller.abort(); break;
    case 'cancel confirmation': await f.accept(); controller.abort(); break;
    default:
      f.read();
      if (mode === 'offline') {
        f.online('offline');
      } else if (mode === 'output') {
        f.output({ connected: [] });
      } else {
        f.read(mode === 'partial' ? { level: 4 } : mode === 'malformed' ? { level: -1 } : highPair);
      }
      f.read(); await f.accept();
    }
    const result = await p.volume;
    assert.equal(result.ok, false);
    const prevented = ['missing', 'unsafe', 'capacity', 'cancel collection'].includes(mode);
    assert.equal(result.delivery, prevented ? 'not-dispatched' : 'uncertain');
    assert.equal((await p.play).delivery, 'not-dispatched');
    assert.deepEqual(f.sent(), mode === 'capacity' ? [{ level: 6 }] : prevented ? [] : [setLow]);
  });
}

for (const delay of [4000, 4000.01, 5000]) {
  test('D2 shared deadline ' + delay, async t => {
    const f = await combinedFixture(t), ctx = { accessory: {}, connection: {} };
    const play = f.play(ctx);
    f.advance(100);
    const volume = f.request(25, ctx);
    await f.accept();
    f.advance(delay - 100, false); f.read(); await flush();
    assert.equal((await volume).ok, delay < 5000);
    if (delay === 4000) {
      assert.deepEqual(f.sent(), [setLow, startPlay]);
      f.advance(1000, false); f.media(false); await f.accept();
      assert.deepEqual(await play, publishFailed('timeout', 'uncertain'));
    } else {
      assert.deepEqual(f.sent(), [setLow]); assert.equal((await play).delivery, 'not-dispatched');
    }
  });
}
for (const delay of [4001, 5000]) {
  test('D2 recheck margin after transport scheduling ' + delay, async t => {
    const f = await combinedFixture(t);
    f.read();
    f.onSchedule(() => f.onSchedule(() => f.advance(delay, false)));
    const p = f.pair();
    assert.deepEqual(await p.volume, satisfied); assert.equal((await p.play).delivery, 'not-dispatched');
    assert.deepEqual(f.sent(), []);
  });
}

for (const mode of ['offline', 'malformed', 'replacement', 'owner', 'expiry', 'stop', 'abort Play', 'rotate', 'capability']) {
  test('D2 invalidation in successful Volume continuation ' + mode, async t => {
    const f = await combinedFixture(t, bothSpeakers);
    if (mode === 'rotate') {
      f.advance(239999);
    } else if (mode === 'expiry') {
      f.offlineRenewal(); f.advance(240000); await flush(); f.advance(30000); await flush(); f.advance(29999); await flush();
    }
    const ctx = { accessory: {}, connection: {} }, controller = new AbortController();
    const play = f.play({ ...ctx, signal: controller.signal }), volume = f.request(25, ctx);
    await f.accept();
    const publication = mode === 'rotate' && t.mock.method(f.wire().client, 'publish');
    if (mode === 'replacement') {
      f.boxes.pop(); await f.c.discover();
    } else if (mode === 'capability') {
      f.boxes[0].generation = undefined; await f.c.discover();
    } else {
      f.read();
      assert.deepEqual(await volume, confirmed);
      switch (mode) {
      case 'abort Play': controller.abort(); break;
      case 'offline': f.online('offline'); f.ready(); f.read(); break;
      case 'malformed': f.read({ level: -1 }); f.read(); break;
      case 'rotate': f.advance(1); break;
      case 'expiry': f.advance(1, false); break;
      case 'stop': f.c.stop(); break;
      case 'owner': f.c.setCredentials({ username: 'REPLACEMENT', password: 'SYNTHETIC' }); break;
      }
    }
    if (mode === 'replacement' || mode === 'capability') {
      assert.equal((await volume).ok, false);
    }
    await flush();
    if (mode === 'rotate') {
      // Starting async renewal does not retire the still-current credential. Dispatch precedes adoption.
      assert.equal(f.session(), 2); assert.equal((await play).delivery, 'uncertain');
      assert.equal(publication.mock.callCount(), 1);
      assert.deepEqual(JSON.parse(publication.mock.calls[0].arguments[1]), startPlay);
      // The retiring synthetic socket closes before the asynchronous stream write.
      assert.deepEqual(f.sent(), [setLow]);
      return;
    }
    assert.equal((await play).delivery, 'not-dispatched');
    assert.deepEqual(f.sent(), [setLow]);
    if (mode === 'capability') {
      f.boxes[0].generation = 'tng'; await f.c.discover(); await flush();
      f.ready(); f.read(); assert.deepEqual(await f.request(), satisfied);
    }
  });
}

for (const when of ['collection', 'before publication', 'before ACK', 'confirming', 'after Volume']) {
  test('D2 priority prevents Play during ' + when, async t => {
    const f = await combinedFixture(t);
    let pause;
    if (when === 'before publication') {
      f.onSchedule(() => {
        pause = f.pause();
      });
    }
    const p = f.pair();
    if (when === 'collection') {
      pause = f.pause();
    }
    await flush();
    if (when === 'before ACK') {
      pause = f.pause();
    }
    await f.accept();
    if (when === 'confirming') {
      pause = f.pause();
    }
    f.read(); assert.deepEqual(await p.volume, confirmed);
    if (when === 'after Volume') {
      pause = f.pause();
    }
    assert.deepEqual(await pause, satisfied);
    assert.deepEqual(await p.play, publishFailed('cancelled')); assert.deepEqual(f.sent(), [setLow]);
  });
}

test('D2 priority stale paused evidence cannot suppress after possible Play invocation', async t => {
  const f = await combinedFixture(t);
  f.read();
  const p = f.pair(); await flush(); assert.deepEqual(await p.volume, satisfied);
  assert.deepEqual(f.sent(), [startPlay]);
  const old = [...f.jobs].filter(j => j.at <= 5000);
  const pause = f.pause(); await flush();
  assert.deepEqual(await p.play, publishFailed('cancelled', 'uncertain'));
  assert.deepEqual(f.sent(), [startPlay, pauseNow]);
  assert.deepEqual(await f.pause(), publishFailed('busy'));
  for (const j of old) {
    j.callback();
  }
  f.ack(16, f.wire(), f.wire().commands()[0].messageId);
  await flush();
  f.media(false); await f.accept();
  assert.deepEqual(await f.play(), publishFailed('busy'));
  f.media(true); assert.deepEqual(await pause, confirmed);
  assert.deepEqual(await f.pause(), satisfied); assert.deepEqual(f.sent(), [startPlay, pauseNow]);
});

test('D2 priority during real HAP pending Playback crosses Switch adapter exactly once', async t => {
  const f = await combinedFixture(t), h = await dispatchFixture(t, f);
  const p = h.dispatch([[2, 0]], {});
  await f.accept();
  const q = h.dispatch([[4, false]], {});
  await flush(); assert.deepEqual(f.sent(), [startPlay, pauseNow]);
  assert.notEqual((await p)[2], 0); await f.accept(); f.media(true);
  assert.deepEqual(await q, { 4: 0 }); assert.deepEqual(h.callbacks, [2, 4]);
});

test('D2 earlier uncertain fence survives non-dispatch and duplicate feedback until independent observation', async t => {
  const f = await combinedFixture(t);
  const play = f.play(); await flush(); f.advance(3000); await flush();
  assert.equal((await play).delivery, 'uncertain');
  const cancel = new AbortController();
  f.onSchedule(() => cancel.abort());
  assert.deepEqual(await f.pause({ signal: cancel.signal }), publishFailed('cancelled'));
  f.media(true, main, { dup: true });
  const second = f.pause(); await flush();
  assert.deepEqual(f.sent(), [startPlay, pauseNow]);
  f.advance(3000); await flush(); assert.equal((await second).delivery, 'uncertain');
  f.media(true); assert.deepEqual(await f.pause(), satisfied);
  assert.deepEqual(f.sent(), [startPlay, pauseNow]);
});

test('D2 opposing fence survives verified owner continuity and clears only on fresh live feedback', async t => {
  const f = await combinedFixture(t, bothSpeakers);
  const play = f.play(); await f.accept();
  f.boxes.pop(); await f.c.discover(); await flush();
  assert.equal((await play).delivery, 'uncertain');
  f.ready(); f.media(true, main, { dup: true });
  const pause = f.pause();
  await flush(); assert.deepEqual(f.sent(), [startPlay, pauseNow]);
  await f.accept(); f.media(true);
  assert.deepEqual(await pause, confirmed);
});

test('D2 priority reserves released capacity before reentrant ordinary admission, independent of Volume outcome', async t => {
  const f = await combinedFixture(t, bothSpeakers);
  f.ready(other); f.media(false);
  const p = f.pair(); await flush();
  const priority = f.pause();
  assert.deepEqual(await f.pause(), publishFailed('busy'));
  assert.deepEqual(await f.request(40, {}, other), denied('busy'));
  const nested = p.volume.then(() => f.request(40, {}, other));
  f.read(highPair); await flush();
  assert.equal((await p.volume).delivery, 'uncertain');
  assert.equal((await p.play).ok, false); assert.deepEqual(await nested, denied('busy'));
  assert.deepEqual(f.sent(), [setLow, pauseNow]);
  await f.accept(); f.media(true);
  assert.deepEqual(await priority, confirmed);
});

test('D2 priority uses next publication without waiting for unrelated feedback and keeps own clock', async t => {
  const f = await combinedFixture(t, bothSpeakers);
  f.ready(other); f.media(false, other);
  const p = f.request(); await flush(); f.advance(2000);
  const q = f.pause({}, other);
  await flush(); assert.deepEqual(f.sent(), [setLow]);
  await f.accept(); assert.deepEqual(f.sent(), [setLow, pauseNow]); await f.accept();
  f.advance(3000); assert.deepEqual(await p, denied('timeout', 'uncertain', true));
  f.advance(1999); f.media(true, other);
  assert.deepEqual(await q, confirmed);
});

test('D2 cancelled reserved Pause never executes when capacity returns', async t => {
  const f = await combinedFixture(t, bothSpeakers);
  f.ready(other); f.media(false, other);
  const p = f.request(); await flush();
  const controller = new AbortController(), q = f.pause({ signal: controller.signal }, other);
  controller.abort(); assert.deepEqual(await q, publishFailed('cancelled'));
  await f.accept(); f.read(); assert.deepEqual(await p, confirmed);
  assert.deepEqual(f.sent(), [setLow]);
});

test('D2 Volume confirmation and explicit Pause proceed independently on same device', async t => {
  const f = await combinedFixture(t);
  f.media(false);
  const pair = f.pair(); await f.accept();
  const pause = f.pause(); await f.accept(); f.media(true);
  assert.deepEqual(await pause, confirmed);
  f.read(); assert.deepEqual(await pair.volume, confirmed);
  assert.deepEqual(await pair.play, publishFailed('cancelled')); assert.deepEqual(f.sent(), [setLow, pauseNow]);
});

test('D2 independent account owners never share a turn or publication reservation', async t => {
  const f = await combinedFixture(t), g = await combinedFixture(t);
  const context = { accessory: {}, connection: {} };
  const play = f.play(context), volume = g.request(25, context);
  await flush(); assert.deepEqual(f.sent(), [startPlay]); assert.deepEqual(g.sent(), [setLow]);
  await f.accept(); await g.accept(); f.media(false); g.read();
  assert.deepEqual(await play, confirmed); assert.deepEqual(await volume, confirmed);
});

test('D2 adopted replacement during Volume wait revokes dependent Play without replay', async t => {
  const f = await combinedFixture(t);
  f.advance(239999);
  const pair = f.pair();
  await f.accept(); f.advance(1); await flush();
  assert.equal(f.session(), 2);
  f.ready(); f.read(); f.media(true);
  assert.deepEqual(await pair.volume, denied('invalidated', 'uncertain', true));
  assert.equal((await pair.play).delivery, 'not-dispatched'); assert.deepEqual(f.sent(), [setLow]);
});

test('D2 cancellation at guarded Play handoff and late exact state cannot rescue', async t => {
  const f = await combinedFixture(t), controller = new AbortController();
  f.read(); f.onSchedule(() => f.onSchedule(() => controller.abort()));
  const p = f.pair(25, { signal: controller.signal });
  assert.deepEqual(await p.volume, satisfied);
  assert.deepEqual(await p.play, publishFailed('cancelled')); assert.deepEqual(f.sent(), []);
  f.read(); f.media(false); await flush(); assert.deepEqual(f.sent(), []);
});

test('D2 callback cannot spend a fresh five seconds after Volume', async t => {
  const f = await combinedFixture(t);
  const pair = f.pair();
  await f.accept(); f.advance(3900); f.read(); assert.deepEqual(await pair.volume, confirmed);
  f.advance(101, false);
  assert.deepEqual(await pair.play, publishFailed('timeout')); assert.deepEqual(f.sent(), [setLow]);
});

test('D2 definitive non-dispatch cannot generate a spurious opposing fence', async t => {
  const f = await combinedFixture(t), controller = new AbortController();
  f.onSchedule(() => f.onSchedule(() => controller.abort()));
  const play = f.play({ signal: controller.signal });
  assert.deepEqual(await play, publishFailed('cancelled'));
  assert.deepEqual(await f.pause(), satisfied); assert.deepEqual(f.sent(), []);
});

test('D2 reentrant priority before Play invocation takes a bounded handoff', async t => {
  const f = await combinedFixture(t);
  let pause;
  f.onSchedule(() => f.onSchedule(() => {
    f.media(false);
    pause = f.pause();
  }));
  const play = f.play();
  assert.deepEqual(await play, publishFailed('cancelled'));
  await flush(); assert.deepEqual(f.sent(), [pauseNow]);
  await f.accept(); f.media(true); assert.deepEqual(await pause, confirmed);
});

test('D2 uncertainty from failed Volume blocks exact old target in a later pair', async t => {
  const f = await combinedFixture(t);
  f.read();
  const first = f.pair(40);
  await flush(); f.advance(3000); await flush();
  assert.equal((await first.volume).delivery, 'uncertain');
  assert.equal((await first.play).delivery, 'not-dispatched');
  const second = f.pair();
  await flush(); assert.deepEqual(f.sent(), [{ level: 6 }, setLow]);
  await f.accept(); f.read(); assert.deepEqual(await second.volume, confirmed);
  await f.accept(); f.media(false); assert.deepEqual(await second.play, confirmed);
});

test('D2 independent callback outcomes when Play lacks content', async t => {
  const f = await combinedFixture(t);
  f.send('playback/state', { tonie: null, paused: true });
  const p = f.pair();
  await f.accept(); f.read();
  assert.deepEqual(await p.volume, confirmed); assert.deepEqual(await p.play, publishFailed('insufficient-state'));
  assert.deepEqual(f.sent(), [setLow]);
});

test('D2 independent Play cancellation during Volume does not await or cancel feedback', async t => {
  const f = await combinedFixture(t), controller = new AbortController(), ctx = { accessory: {}, connection: {} };
  const play = f.play({ ...ctx, signal: controller.signal }), volume = f.request(25, ctx);
  await flush(); controller.abort();
  assert.deepEqual(await play, publishFailed('cancelled'));
  await f.accept(); f.read(); assert.deepEqual(await volume, confirmed);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0); assert.deepEqual(f.sent(), [setLow]);
});

test('D2 simultaneous different devices share capacity only until acknowledgement', async t => {
  const f = await combinedFixture(t, bothSpeakers);
  f.ready(other); f.media(true, other);
  const p = f.pair();
  await f.accept();
  const peer = f.play({}, other);
  await f.accept();
  f.read(); await f.accept(); f.media(false);
  assert.deepEqual(await p.play, confirmed); assert.deepEqual(await p.volume, confirmed);
  f.media(false, other); assert.deepEqual(await peer, confirmed);
  assert.deepEqual(f.sent(), [setLow, startPlay, startPlay]);
});

test('D2 bounded priority is exclusive and expires without waiting for blocked callbacks', async t => {
  const f = await combinedFixture(t, bothSpeakers);
  f.ready(other); f.media(false, other); f.media(false);
  const p = f.request(); await flush();
  const q = f.pause({}, other);
  assert.deepEqual(await f.pause(), publishFailed('busy'));
  f.advance(5000, false); f.ack(); await flush();
  assert.equal((await p).delivery, 'uncertain');
  assert.deepEqual(await q, publishFailed('timeout')); assert.deepEqual(f.sent(), [setLow]);
});

// Native SmartSpeaker tests use production SET/GET and production coordinator notices.
async function nativeFixture(t, options = {}) {
  let observer;
  const f = await combinedFixture(t, { ...options, onProductionChange: () => observer?.() });
  f.observePresentation = refresh => {
    observer = refresh;
  };
  const h = await dispatchFixture(t, f, options.layout);
  const write = value => h.dispatch([[3, value]], {});
  const scene = (value = 25, first = false) => h.dispatch(first ? [[3, value], [2, 0]] : [[2, 0], [3, value]], {});
  const unavailable = async () => {
    await flush();
    assert.equal(h.volume.statusCode, h.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    await assert.rejects(h.volume.handleGetRequest({}), error => error === h.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  };
  return { ...f, ...h, write, scene, unavailable };
}

test('E disabled commands omit Volume even when the coordinator has route permission', async t => {
  const f = await combinedFixture(t);
  const { hap, accessories: [box] } = await nativeHost(t, f, false);
  const service = box.getService(hap.Service.SmartSpeaker);
  assert.equal(service.testCharacteristic(hap.Characteristic.Volume), false);
  assert.ok(box.getService(hap.Service.Battery)); assert.equal(box.getService(hap.Service.Switch), undefined);
  assert.deepEqual(f.sent(), []);
});

for (const mode of ['playback only', 'no playback authorisation', 'different route', 'state only', 'conflict']) {
  test('E fail closed registration ' + mode, async t => {
    const options = {};
    if (mode === 'playback only') {
      options.permissions = [];
    } else if (mode === 'no playback authorisation') {
      options.playback = false;
    } else if (mode === 'different route') {
      options.permissions = [other];
    } else if (mode === 'state only') {
      options.policy = { rules: [{ product: 'tb2', generation: 'tng', family: 'toniebox-2',
        decision: 'validated', protocol: 'ici-seven-state-topics', evidence: 'SYNTHETIC' }] };
    }
    const f = await combinedFixture(t, options);
    if (mode === 'conflict') {
      f.boxes[0].generation = undefined;
      await f.c.discover(); await flush();
    }
    const { hap, accessories, refresh } = await nativeHost(t, f);
    if (mode === 'conflict') {
      assert.equal(f.c.getProductionInventory().authority, 'last-known');
      assert.equal(accessories.length, 0);
      f.boxes[0].generation = 'tng'; await f.c.discover(); await refresh();
    }
    const speaker = accessories[0].getService(hap.Service.SmartSpeaker);
    assert.equal(speaker.testCharacteristic(hap.Characteristic.Volume), mode === 'conflict');
    assert.deepEqual(f.sent(), []);
  });
}

test('E native properties, stable service and UUID, repeated refresh and independent Battery', async t => {
  const f = await combinedFixture(t);
  const { hap, accessories, refresh } = await nativeHost(t, f);
  const { Service: S, Characteristic: C } = hap;
  const [box] = accessories, speaker = box.getService(S.SmartSpeaker), volume = speaker.getCharacteristic(C.Volume);
  const { productionAccessoryUuid } = await import('../dist/productionAccessories.js');
  assert.equal(box.UUID, productionAccessoryUuid({ hap }, main.accountUuid, main.macAddress));
  assert.equal(speaker.isPrimaryService, true);
  assert.equal(volume.props.format, 'uint8'); assert.equal(volume.props.unit, 'percentage');
  assert.deepEqual([volume.props.minValue, volume.props.maxValue, volume.props.minStep], [0, 100, 1]);
  assert.deepEqual([...volume.props.perms].sort(), ['ev', 'pr', 'pw']);
  assert.equal(speaker.testCharacteristic(C.Mute), false);
  assert.equal(speaker.testCharacteristic(C.VolumeSelector), false);
  f.send('metrics/battery', { percent: 42, status: 'charging' }); f.read(); await refresh(); await refresh();
  assert.equal(accessories.length, 1); assert.equal(box.getService(S.SmartSpeaker), speaker);
  assert.equal(speaker.characteristics.filter(ch => ch.UUID === C.Volume.UUID).length, 1);
  assert.equal(volume.listenerCount('set'), 1); assert.equal(volume.listenerCount('get'), 1);
  assert.equal(box.services.length, 4);
  const battery = box.getService(S.Battery);
  assert.ok(box.getServiceById(S.Switch, 'playback').linkedServices.includes(battery));
  assert.equal(await battery.getCharacteristic(C.BatteryLevel).handleGetRequest(), 42);
  assert.equal(await battery.getCharacteristic(C.ChargingState).handleGetRequest(), C.ChargingState.CHARGING);
  assert.equal(await volume.handleGetRequest({}), 22);
});

test('E absent, percentage-only, zero, fractional, nonstandard, level-only and actual recovery', async t => {
  const f = await nativeFixture(t);
  await f.unavailable();
  for (const [payload, expected] of [
    [{ hardwarePercentage: 0 }, 0], [{ hardwarePercentage: 14.49 }, 14], [{ hardwarePercentage: 14.5 }, 15],
    [{ hardwarePercentage: 71, level: 9 }, 71], [{ hardwarePercentage: 100 }, 100],
  ]) {
    f.read(payload); await flush(); assert.equal(f.volume.value, expected);
    assert.equal(await f.volume.handleGetRequest({}), expected);
    assert.equal(f.c.getDevice(main.routeId).volume.percentage, payload.hardwarePercentage);
  }
  f.read({ level: 9 }); await f.unavailable();
  f.read(); await flush(); assert.equal(f.volume.value, 22); assert.equal(f.volume.statusCode, 0);
  assert.deepEqual(f.sent(), []);
});

for (const mode of ['malformed', 'contradictory duplicate', 'headphones', 'unsafe', 'partial output', 'invalid output', 'shutdown']) {
  test('E immediate authority loss and same-value recovery ' + mode, async t => {
    const f = await nativeFixture(t);
    f.read(); await flush();
    const events = [];
    f.volume.on('change', event => events.push(event.newValue));
    switch (mode) {
    case 'malformed': f.read({ hardwarePercentage: 101 }); break;
    case 'contradictory duplicate': f.read(highPair, { dup: true }); break;
    case 'headphones': f.output({ ...speaker, connected: [{}] }); break;
    case 'unsafe': f.output({ speaker: { output: false }, connected: [] }); break;
    case 'partial output': f.output({ connected: [] }); break;
    case 'invalid output': f.output({ speaker: 'bad' }); break;
    case 'shutdown': f.online('offline'); break;
    }
    await f.unavailable();
    if (mode === 'shutdown') {
      f.online(); f.output(speaker, { retain: true }); f.read(); await f.unavailable();
    }
    f.output(); f.read(); await flush();
    assert.equal(f.volume.value, 22); assert.equal(f.volume.statusCode, 0); assert.deepEqual(events, [22]);
    f.read(); await flush(); assert.deepEqual(events, [22]); assert.deepEqual(f.sent(), []);
  });
}

for (const mode of ['expiry', 'offline', 'invalid output', 'invalid Volume', 'headphones', 'level only', 'changed', 'same', 'disconnected']) {
  test('E proactive presentation hold ' + mode, async t => {
    const f = await nativeFixture(t);
    f.read(); await flush(); assert.equal(f.volume.value, 22);
    f.advance(240000); await flush(); assert.equal(f.session(), 2);
    assert.equal(await f.volume.handleGetRequest({}), 22);
    assert.notEqual((await f.write(40))[3], 0); assert.deepEqual(f.sent(), []);
    f.advance(9999); assert.equal(await f.volume.handleGetRequest({}), 22);
    switch (mode) {
    case 'expiry': f.advance(1); break;
    case 'offline': f.online('offline'); break;
    case 'invalid output': f.output({ speaker: 'bad' }); break;
    case 'invalid Volume': f.read({ hardwarePercentage: -1 }); break;
    case 'level only': f.read({ level: 9 }); break;
    case 'headphones': f.output({ ...speaker, connected: [{}] }); break;
    case 'disconnected': f.wire().client.emit('close'); break;
    default:
      f.ready(main, { retain: true }); f.read(mode === 'changed' ? highPair : lowPair, { retain: true });
      await flush(); f.advance(1); await flush();
      assert.equal(await f.volume.handleGetRequest({}), mode === 'changed' ? 40 : 22);
      return;
    }
    await f.unavailable();
  });
}

test('E credentials expiring without replacement cannot keep an authoritative read', async t => {
  const f = await nativeFixture(t);
  f.read(); f.offlineRenewal(); f.advance(240000); await flush(); f.advance(30000); await flush();
  f.advance(29999); await flush(); assert.equal(await f.volume.handleGetRequest({}), 22);
  f.advance(1); await f.unavailable();
  assert.notEqual((await f.write(40))[3], 0); assert.deepEqual(f.sent(), []);
});

test('E retained route with capability withdrawal and same-owner recovery preserves characteristic', async t => {
  const f = await nativeFixture(t);
  f.read(); await flush(); f.boxes[0].generation = undefined; await f.c.discover();
  await f.unavailable();
  const scene = await f.scene();
  assert.notEqual(scene[2], 0); assert.notEqual(scene[3], 0); assert.deepEqual(f.sent(), []);
  f.boxes[0].generation = 'tng'; await f.c.discover(); await f.unavailable();
  f.ready(); f.read(); await flush();
  assert.equal(f.speakerService.getCharacteristic(f.hap.Characteristic.Volume), f.volume);
  assert.equal(f.volume.statusCode, 0); assert.equal(f.volume.value, 22);
});

// All-level permissions below exist solely in the synthetic fixture.
const nominal = [6, 8, 14, 22, 30, 40, 50, 60, 70, 80, 90, 100];
const syntheticLevels = { permissions: [permission({ levels: nominal.map((_, i) => i + 1) })] };
for (const [index, percentage] of nominal.entries()) {
  test('E synthetic nominal level ' + (index + 1), async t => {
    const f = await nativeFixture(t, syntheticLevels);
    const result = f.write(percentage);
    await flush(); assert.deepEqual(f.sent(), [{ level: index + 1 }]);
    await f.accept(); assert.deepEqual(f.callbacks, []);
    f.read({ level: index + 1, hardwarePercentage: percentage });
    assert.deepEqual(await result, { 3: 0 });
    assert.deepEqual(f.callbacks, [3]); assert.equal(f.volume.value, percentage); assert.equal(f.sent().length, 1);
  });
}

test('E quantised callback caches 35 before authoritative 30 with no recursive SET', async t => {
  const f = await nativeFixture(t, syntheticLevels);
  const result = f.write(35);
  await flush(); assert.deepEqual(f.sent(), [{ level: 5 }]);
  f.read({ level: 5, hardwarePercentage: 30 }); await flush(); assert.deepEqual(f.callbacks, []);
  await f.accept(); assert.deepEqual(await result, { 3: 0 });
  assert.deepEqual(f.cache, [35]); assert.equal(f.volume.value, 30);
  assert.deepEqual(await f.write(35), { 3: 0 });
  assert.equal(f.volume.value, 30); assert.deepEqual(f.callbacks, [3, 3]);
  assert.deepEqual(f.calls, [35, 35]); assert.deepEqual(f.sent(), [{ level: 5 }]);
});

test('E exact suppression still reconciles after HAP caching', async t => {
  const f = await nativeFixture(t);
  f.read(); await flush();
  assert.deepEqual(await f.write(29), { 3: 0 });
  assert.deepEqual(f.cache, [29]); assert.equal(f.volume.value, 22);
  assert.deepEqual(f.sent(), []); assert.deepEqual(f.callbacks, [3]);
});

for (const value of [0, 1, 2, 3, 4, 5, 22.5, 30, 35, 70, 100]) {
  test('E rejected target ' + value + ' cannot substitute an allowed level', async t => {
    const f = await nativeFixture(t);
    f.read(); await flush();
    const result = await f.write(value);
    assert.notEqual(result[3], 0); assert.deepEqual(f.calls, [value]); assert.deepEqual(f.callbacks, [3]);
    assert.equal(f.volume.value, 22); assert.deepEqual(f.sent(), []);
  });
}

test('E retained exact state requires publication and broker alone leaves both callbacks pending', async t => {
  const f = await nativeFixture(t);
  f.read(lowPair, { retain: true }); await flush(); assert.equal(f.volume.value, 22);
  const p = f.scene(); await f.accept();
  assert.deepEqual(f.sent(), [setLow]); assert.deepEqual(f.callbacks, []);
  f.read(lowPair, { retain: true }); await flush(); assert.deepEqual(f.callbacks, []);
  f.advance(5000); const response = await p;
  assert.notEqual(response[3], 0); assert.notEqual(response[2], 0);
  assert.equal(f.volume.value, 22); assert.deepEqual(f.callbacks.sort(), [2, 3]); assert.deepEqual(f.sent(), [setLow]);
});

for (const mode of ['contradiction', 'partial', 'malformed', 'headphones', 'disconnect', 'cancel', 'replace', 'missing ACK', 'expire']) {
  test('E native combined failure ' + mode, async t => {
    const f = await nativeFixture(t);
    f.read(highPair); await flush();
    const p = f.scene(); await flush(); f.read();
    switch (mode) {
    case 'contradiction': f.read(highPair); break;
    case 'partial': f.read({ hardwarePercentage: 31 }); break;
    case 'malformed': f.read({ hardwarePercentage: -1 }); break;
    case 'headphones': f.output({ ...speaker, connected: [{}] }); break;
    case 'disconnect': f.wire().client.emit('close'); break;
    case 'cancel': f.manager.stop(); break;
    case 'replace': f.c.setCredentials({ username: 'SYNTHETIC_NEXT', password: 'SYNTHETIC' }); break;
    case 'missing ACK': f.advance(3000); break;
    case 'expire': f.advance(5000, false); f.ack(); break;
    }
    const result = await p;
    assert.notEqual(result[2], 0); assert.notEqual(result[3], 0);
    if (mode === 'contradiction' || mode === 'partial') {
      assert.equal(f.volume.value, mode === 'partial' ? 31 : 40);
    }
    if (mode !== 'replace' && mode !== 'disconnect') {
      f.read(); await flush();
    }
    assert.deepEqual(f.callbacks.sort(), [2, 3]); assert.deepEqual(f.sent(), [setLow]);
  });
}

for (const first of [false, true]) {
  test('E production batch ordered ' + (first ? 'Volume first' : 'Play first'), async t => {
    const f = await nativeFixture(t);
    const result = f.scene(29, first);
    await flush(); assert.deepEqual(f.sent(), [setLow]); assert.deepEqual(f.callbacks, []);
    await f.accept(); assert.deepEqual(f.sent(), [setLow]); assert.deepEqual(f.callbacks, []);
    f.read(); await flush(); assert.deepEqual(f.sent(), [setLow, startPlay]);
    assert.deepEqual(f.callbacks, [3]); assert.equal(f.volume.value, 22);
    await f.accept(); f.media(false); assert.deepEqual(await result, { 2: 0, 3: 0 });
    assert.deepEqual(f.callbacks, [3, 2]);
  });
}

for (const elapsed of [4000, 4001]) {
  test('E native shared deadline ' + elapsed, async t => {
    const f = await nativeFixture(t);
    const p = f.scene(); await f.accept(); f.advance(elapsed); f.read(); await flush();
    if (elapsed === 4000) {
      assert.deepEqual(f.sent(), [setLow, startPlay]); await f.accept(); f.advance(1000);
    } else {
      assert.deepEqual(f.sent(), [setLow]);
    }
    const response = await p;
    assert.equal(response[3], 0); assert.notEqual(response[2], 0);
    assert.deepEqual(f.callbacks, [3, 2]); assert.equal(f.volume.value, 22);
  });
}

for (const mode of ['offline', 'newer', 'session', 'nested write', 'pause']) {
  test('E callback reentrancy ' + mode, async t => {
    const f = await nativeFixture(t);
    f.read(); await flush();
    let nested;
    f.volume.once('change', event => {
      assert.equal(event.newValue, 29);
      if (mode === 'offline') {
        f.online('offline');
      } else if (mode === 'newer') {
        f.read(highPair);
      } else if (mode === 'session') {
        f.wire().client.emit('close');
      } else if (mode === 'pause') {
        nested = f.dispatch([[4, false]], {});
      } else {
        nested = f.write(40);
      }
    });
    const result = mode === 'nested write' ? await f.write(29) : await f.scene(29);
    assert.equal(result[3], 0);
    if (mode === 'nested write') {
      await f.accept(); f.read(highPair);
      assert.equal((await nested)[3], 0);
      assert.deepEqual(f.callbacks, [3, 3]); assert.equal(f.volume.value, 40);
      assert.deepEqual(f.sent(), [{ level: 6 }]); return;
    } else {
      assert.notEqual(result[2], 0);
      if (mode === 'pause') {
        assert.equal((await nested)[4], 0); assert.equal(f.volume.value, 22);
      } else if (mode === 'newer') {
        assert.equal(f.volume.value, 40);
      } else {
        await f.unavailable();
      }
    }
    assert.deepEqual(f.sent(), []);
  });
}

test('E competing native writes within one connection invalidate associated Play', async t => {
  const f = await nativeFixture(t), connection = {};
  const a = f.dispatch([[2, 0], [3, 22]], connection);
  const b = f.dispatch([[3, 40]], connection);
  await flush(); assert.deepEqual(f.sent(), []);
  assert.notEqual((await b)[3], 0); const result = await a;
  assert.notEqual(result[2], 0); assert.notEqual(result[3], 0); assert.deepEqual(f.callbacks.sort(), [2, 3, 3]);
});

test('E two native accessories keep separate feedback and release transport after broker success', async t => {
  const f = await combinedFixture(t, bothSpeakers);
  f.ready(other);
  const { hap, accessories, refresh } = await nativeHost(t, f);
  assert.equal(accessories.length, 2);
  const { productionAccessoryUuid } = await import('../dist/productionAccessories.js');
  const [a, b] = [main, other].map(route => accessories.find(box =>
    box.UUID === productionAccessoryUuid({ hap }, route.accountUuid, route.macAddress))
    .getService(hap.Service.SmartSpeaker).getCharacteristic(hap.Characteristic.Volume));
  const first = a.handleSetRequest(29, {}); await flush();
  await assert.rejects(b.handleSetRequest(40, {}), err => err === hap.HAPStatus.RESOURCE_BUSY);
  await f.accept(); const second = b.handleSetRequest(40, {}); await f.accept();
  f.read(highPair, {}, other); await second; f.read(); await first; await refresh();
  assert.equal(a.value, 22); assert.equal(b.value, 40); assert.deepEqual(f.sent(), [setLow, { level: 6 }]);
});

test('E direct native read after a session change cannot confer stale suppression', async t => {
  const f = await nativeFixture(t);
  f.read(); await flush(); f.advance(240000); await flush();
  assert.equal(await f.volume.handleGetRequest({}), 22);
  f.ready(main, { retain: true }); await flush();
  const p = f.write(22); await flush();
  assert.deepEqual(f.sent(), [setLow]); await f.accept(); f.read();
  assert.equal((await p)[3], 0);
});

test('E grace cannot bridge sibling-triggered backend replacement', async t => {
  const f = await combinedFixture(t, bothSpeakers);
  const { accessories, hap, refresh } = await nativeHost(t, f);
  f.read(); await refresh();
  const ch = accessories.map(a => a.getService(hap.Service.SmartSpeaker).getCharacteristic(hap.Characteristic.Volume))
    .find(characteristic => characteristic.value === 22);
  assert.ok(ch);
  f.advance(240000); await flush(); assert.equal(await ch.handleGetRequest({}), 22);
  f.boxes.pop(); await f.c.discover(); await refresh();
  await assert.rejects(ch.handleGetRequest({}), e => e === hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  f.ready(); f.read(highPair); await refresh(); assert.equal(ch.value, 40);
});

test('E an interrupted scene can recover from a fresh report without automatic Play', async t => {
  const f = await nativeFixture(t);
  f.advance(239999);
  const result = f.scene(); await f.accept();
  f.advance(1); await flush();
  const response = await result;
  assert.notEqual(response[3], 0); assert.notEqual(response[2], 0);
  f.ready(); f.read(); f.media(true); await flush();
  assert.equal(f.volume.value, 22); assert.deepEqual(f.callbacks.sort(), [2, 3]);
  assert.deepEqual(f.sent(), [setLow]);
});

test('E HAP already playing avoids a redundant Play but preserves native Volume confirmation', async t => {
  const f = await nativeFixture(t);
  f.media(false);
  const result = f.scene(); await f.accept(); f.read();
  assert.deepEqual(await result, { 2: 0, 3: 0 }); assert.deepEqual(f.sent(), [setLow]);
});

test('E real HAP priority Pause after native Volume cannot use pre-Play paused evidence', async t => {
  const f = await nativeFixture(t);
  const result = f.scene(); await f.accept(); f.read(); await f.accept();
  assert.deepEqual(f.sent(), [setLow, startPlay]);
  const pause = f.dispatch([[4, false]], {});
  await flush(); assert.deepEqual(f.sent(), [setLow, startPlay, pauseNow]);
  const response = await result;
  assert.equal(response[3], 0); assert.notEqual(response[2], 0);
  await f.accept(); f.media(true);
  assert.deepEqual(await pause, { 4: 0 }); assert.deepEqual(f.callbacks, [3, 2, 4]);
});

test('E callback-time disposal cannot leave the requested value available', async t => {
  const f = await nativeFixture(t);
  f.send('metrics/battery', { percent: 10, status: 'charging' }); f.read(); await flush();
  f.volume.once('change', () => f.manager.stop());
  assert.equal((await f.write(29))[3], 0);
  await f.unavailable(); assert.deepEqual(f.callbacks, [3]);
  assert.deepEqual(f.sent(), []);
});

// F2 uses real production handlers. No service is published on a network.
const sliderFixture = (t, options = {}) => nativeFixture(t, { layout: groupedLayout, ...options });
const bothSeparate = { playbackSwitch: 'separate', volumeSlider: 'separate' };
const modesF = ['disabled', 'grouped', 'separate'];
for (const enabled of [false, true]) {
  for (const playbackSwitch of modesF) {
    for (const volumeSlider of modesF) {
      test('F2 layout ' + [enabled, playbackSwitch, volumeSlider].join(' '), async t => {
        const f = await combinedFixture(t);
        const { accessories, hap, refresh } = await nativeHost(t, f, enabled, { playbackSwitch, volumeSlider });
        const { Service: S, Characteristic: C, Categories } = hap;
        await refresh(); await refresh();
        assert.equal(accessories.length, 1 + (enabled ? [playbackSwitch, volumeSlider].filter(m => m === 'separate').length : 0));
        const [box] = accessories;
        assert.equal(box.getService(S.SmartSpeaker).testCharacteristic(C.Volume), enabled);
        for (const [mode, type, sub, category] of [
          [playbackSwitch, S.Switch, 'playback', Categories.SWITCH], [volumeSlider, S.Lightbulb, 'volume-slider', Categories.LIGHTBULB],
        ]) {
          const hosts = accessories.filter(a => a.getService(type));
          assert.equal(hosts.length, Number(enabled && mode !== 'disabled'), sub + ' permission');
          if (hosts.length) {
            const [host] = hosts, service = host.getServiceById(type, sub);
            assert.equal(host === box, mode === 'grouped');
            assert.equal(host.services.filter(s => s.UUID === type.UUID).length, 1);
            assert.ok(service.linkedServices.includes(host.getServiceById(S.Battery, 'battery')));
            if (mode === 'separate') {
              assert.equal(service.isPrimaryService, true); assert.equal(host.category, category);
            }
            if (type === S.Lightbulb) {
              const brightness = service.getCharacteristic(C.Brightness);
              assert.equal(service.displayName, 'Volume');
              assert.deepEqual([brightness.props.format, brightness.props.minValue, brightness.props.maxValue, brightness.props.minStep],
                ['int', 0, 100, 1]);
              assert.deepEqual([...brightness.props.perms].sort(), ['ev', 'pr', 'pw']);
              assert.equal(service.testCharacteristic(C.Hue), false);
              assert.equal(brightness.listenerCount('set'), 1);
            }
          }
        }
        for (const a of accessories) {
          assert.equal(a.services.filter(s => s.UUID === S.Battery.UUID).length, 1);
          assert.equal(a.getService(S.AccessoryInformation).getCharacteristic(C.SerialNumber).value, a.UUID);
        }
        assert.deepEqual(f.sent(), []);
      });
    }
  }
}

test('F2 playback only cannot manufacture slider permission', async t => {
  const f = await combinedFixture(t, { permissions: [] });
  const { accessories, hap } = await nativeHost(t, f, true, groupedLayout);
  assert.ok(accessories[0].getService(hap.Service.Switch));
  assert.equal(accessories[0].getService(hap.Service.Lightbulb), undefined);
  assert.equal(accessories[0].getService(hap.Service.SmartSpeaker).testCharacteristic(hap.Characteristic.Volume), false);
});

test('F2 three Battery recipients isolate a notification failure and recover', async t => {
  const f = await sliderFixture(t, { layout: bothSeparate });
  const { Characteristic: C, Service: S } = f.hap;
  const batteries = f.accessories.map(a => a.getService(S.Battery));
  const levels = batteries.map(b => b.getCharacteristic(C.BatteryLevel));
  const original = levels[1].sendEventNotification;
  levels[1].sendEventNotification = () => {
    throw Error('synthetic host failure');
  };
  f.send('metrics/battery', { percent: 20, status: 'charging' }); await flush();
  assert.deepEqual(levels.map(c => c.statusCode === 0), [true, false, true]);
  levels[1].sendEventNotification = original;
  await f.refresh();
  for (const b of batteries) {
    assert.equal(b.getCharacteristic(C.BatteryLevel).value, 20);
    assert.equal(b.getCharacteristic(C.StatusLowBattery).value, C.StatusLowBattery.BATTERY_LEVEL_LOW);
    assert.equal(b.getCharacteristic(C.ChargingState).value, C.ChargingState.CHARGING);
  }
  f.online('offline'); await flush();
  for (const b of batteries) {
    assert.notEqual(b.getCharacteristic(C.ChargingState).statusCode, 0);
    assert.equal(await b.getCharacteristic(C.BatteryLevel).handleGetRequest(), 20);
  }
  f.online(); f.send('metrics/battery', { percent: 21, status: 'discharging' }); await flush();
  for (const b of batteries) {
    assert.equal(b.getCharacteristic(C.StatusLowBattery).value, C.StatusLowBattery.BATTERY_LEVEL_NORMAL);
    assert.equal(b.getCharacteristic(C.ChargingState).value, C.ChargingState.NOT_CHARGING);
  }
});

test('F2 shared projection and independent same-value recovery', async t => {
  const f = await sliderFixture(t);
  const values = [f.volume, f.brightness];
  for (const payload of [{ hardwarePercentage: 0 }, { hardwarePercentage: 21.5 }, { level: 9, hardwarePercentage: 71 }]) {
    f.read(payload); await flush();
    for (const ch of values) {
      assert.equal(ch.value, Math.round(payload.hardwarePercentage));
      assert.equal(await ch.handleGetRequest({}), Math.round(payload.hardwarePercentage));
    }
  }
  for (const failed of values) {
    f.read({ level: 9 }); await flush();
    assert.ok(values.every(c => c.statusCode !== 0));
    const saved = failed.sendEventNotification;
    failed.sendEventNotification = () => {
      throw Error('host');
    };
    f.read({ level: 9, hardwarePercentage: 71 }); await flush();
    assert.notEqual(failed.statusCode, 0);
    assert.equal(values.find(c => c !== failed).statusCode, 0);
    failed.sendEventNotification = saved;
    const recovered = [];
    failed.on('change', e => recovered.push(e.newValue));
    await f.refresh(); await f.refresh(); assert.deepEqual(recovered, [71]);
  }
  assert.deepEqual(f.sent(), []);
});

for (const mode of ['headphones', 'unknown output', 'empty', 'playing', 'paused']) {
  test('F2 availability ' + mode, async t => {
    const f = await sliderFixture(t);
    if (mode === 'headphones') {
      f.output({ ...speaker, connected: [{}] });
    } else if (mode === 'unknown output') {
      f.output({ connected: [] });
    } else if (mode === 'empty') {
      f.send('playback/state', { tonie: null });
    } else {
      f.media(mode === 'paused');
    }
    await flush();
    assert.equal(f.on.statusCode, 0, 'online remains available without speaker eligibility');
    assert.equal(await f.on.handleGetRequest({}), true, 'online remains On');
    assert.notEqual(f.brightness.statusCode, 0);
    for (const value of [true, false]) {
      assert.deepEqual(await f.dispatch([[6, value]], {}), { 6: 0 });
      assert.equal(f.on.value, true);
    }
    if (mode === 'headphones' || mode === 'unknown output') {
      f.read(); await flush(); assert.notEqual(f.brightness.statusCode, 0);
      assert.notEqual((await f.dispatch([[5, 25]], {}))[5], 0);
    }
    assert.deepEqual(f.sent(), []);
  });
}

test('F2 offline and unknown are distinct with truthful local On writes', async t => {
  const f = await sliderFixture(t);
  f.online('offline'); await flush();
  for (const v of [false, true]) {
    assert.equal((await f.dispatch([[6, v]], {}))[6], 0);
    assert.equal(f.on.value, false);
  }
  f.online(); f.output(speaker, { retain: true }); f.read(); await flush();
  assert.equal(f.on.value, true); assert.notEqual(f.brightness.statusCode, 0);
  f.output(); f.read(); await flush(); assert.equal(f.brightness.value, 22);
  f.wire().client.emit('close'); await flush();
  assert.equal((await f.dispatch([[6, false]], {}))[6], f.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  assert.notEqual(f.on.statusCode, 0); assert.deepEqual(f.sent(), []);
});

test('F2 expiry with headphones faults On without a Brightness timer', async t => {
  const f = await sliderFixture(t);
  f.output({ ...speaker, connected: [{}] }); await flush();
  f.offlineRenewal(); f.advance(240000); await flush(); f.advance(30000); await flush();
  f.advance(29999); await flush();
  assert.equal(f.on.statusCode, 0); assert.equal(f.on.value, true);
  assert.notEqual(f.brightness.statusCode, 0);
  f.advance(1); await flush(); assert.notEqual(f.on.statusCode, 0);
  assert.deepEqual(f.sent(), []);
});

test('F2 numeric grace shares expiry while availability requires current evidence', async t => {
  const f = await sliderFixture(t);
  f.read(); await flush(); f.advance(240000); await flush();
  assert.notEqual(f.on.statusCode, 0);
  f.advance(9999); await flush();
  for (const c of [f.volume, f.brightness]) {
    assert.equal(await c.handleGetRequest({}), 22);
  }
  f.advance(1); await flush();
  assert.ok([f.volume, f.brightness].every(c => c.statusCode !== 0));
  const events = [];
  f.on.on('change', e => events.push(e.newValue));
  f.ready(); f.read(); await flush(); assert.deepEqual(events, [true]);
  assert.ok([f.volume, f.brightness].every(c => c.value === 22 && c.statusCode === 0));
});

for (const [index, percentage] of nominal.entries()) {
  test('F2 synthetic Brightness mapping ' + (index + 1), async t => {
    const f = await sliderFixture(t, syntheticLevels);
    const p = f.dispatch([[5, percentage]], {});
    await flush(); assert.deepEqual(f.sent(), [{ level: index + 1 }]);
    await f.accept(); assert.deepEqual(f.callbacks, []);
    f.read({ level: index + 1, hardwarePercentage: percentage });
    assert.deepEqual(await p, { 5: 0 });
    assert.deepEqual([f.volume.value, f.brightness.value], [percentage, percentage]);
    assert.deepEqual(f.callbacks, [5]);
  });
}

test('F2 quantised Brightness callback restores 22 after 25', async t => {
  const f = await sliderFixture(t);
  const events = [];
  f.brightness.on('change', e => events.push(e.newValue));
  const p = f.dispatch([[5, 25]], {});
  await f.accept(); assert.deepEqual(f.callbacks, []);
  f.read(); assert.deepEqual(await p, { 5: 0 });
  assert.equal(f.brightness.value, 22, 'Brightness cache must reconcile 25 to 22');
  assert.ok(events.includes(25)); assert.equal(f.volume.value, 22);
  // Drain the telemetry refresh. An exact live pair now suppresses a second publication,
  // so no unrelated notification can repair a missing post-callback reconciliation.
  await flush();
  assert.deepEqual(await f.dispatch([[5, 25]], {}), { 5: 0 });
  assert.equal(f.brightness.value, 22, 'Brightness cache must reconcile 25 to 22');
  assert.deepEqual(await f.dispatch([[5, 29]], {}), { 5: 0 });
  assert.equal(f.brightness.value, 22);
  const high = f.write(49); await f.accept(); f.read(highPair);
  assert.deepEqual(await high, { 3: 0 });
  assert.deepEqual([f.brightness.value, f.volume.value], [40, 40]);
  assert.deepEqual(f.sent(), [setLow, { level: 6 }]);
});

for (const first of [true, false]) {
  test('F2 On false alongside Brightness ' + first, async t => {
    const f = await sliderFixture(t);
    const rows = [[6, false], [5, 25]];
    const result = f.dispatch(first ? rows : rows.reverse(), {});
    await flush(); assert.deepEqual(f.sent(), [setLow], 'On false must not block Brightness');
    assert.deepEqual(f.callbacks, [6]); assert.equal(f.on.value, true);
    f.read(); await flush(); assert.deepEqual(f.callbacks, [6]);
    await f.accept(); assert.deepEqual(await result, { 5: 0, 6: 0 });
    assert.deepEqual(f.callbacks, [6, 5]); assert.equal(f.brightness.value, 22); assert.equal(f.on.value, true);
    const denied = await f.dispatch([[6, false], [5, 35]], {});
    assert.equal(denied[6], 0); assert.notEqual(denied[5], 0); assert.deepEqual(f.sent(), [setLow]);
  });
  for (const play of [[2, 0], [4, true]]) {
    test('F2 grouped Play ' + play[0] + ' Brightness first ' + first, async t => {
      const f = await sliderFixture(t);
      const rows = [[5, 25], play, [6, false]];
      const p = f.dispatch(first ? rows : rows.reverse(), {});
      await flush(); assert.deepEqual(f.sent(), [setLow]);
      await f.accept(); assert.deepEqual(f.sent(), [setLow]);
      f.read(); await flush(); assert.deepEqual(f.sent(), [setLow, startPlay]);
      assert.deepEqual(f.callbacks, [6, 5]);
      await f.accept(); f.media(false);
      assert.deepEqual(await p, { 6: 0, 5: 0, [play[0]]: 0 });
    });
  }
  test('F2 competing surfaces invalidate dependent Play ' + first, async t => {
    const f = await sliderFixture(t);
    const rows = [[3, 25], [5, 40], [2, 0]];
    const p = f.dispatch(first ? rows : rows.reverse(), {});
    await flush(); assert.deepEqual(f.sent(), [], 'ambiguous Volume must not publish');
    assert.ok(Object.values(await p).every(v => v !== 0));
    assert.deepEqual(f.callbacks.sort(), [2, 3, 5]);
  });
  test('D2 rapid latest writes ' + first, async t => {
    const f = await sliderFixture(t);
    const [a, b] = first ? [5, 3] : [3, 5];
    const p = f.dispatch([[a, 25]], {});
    await f.accept();
    const firstHigh = f.dispatch([[b, 40]], {}); await flush();
    const secondHigh = f.dispatch([[a, 40]], {}); await flush();
    const last = f.dispatch([[b, 40]], {}); await flush();
    assert.deepEqual(f.callbacks, [b, a]);
    assert.equal((await firstHigh)[b], f.hap.HAPStatus.RESOURCE_BUSY);
    assert.equal((await secondHigh)[a], f.hap.HAPStatus.RESOURCE_BUSY);
    assert.deepEqual(f.sent(), [setLow]);
    f.read(); assert.equal((await p)[a], 0); await flush();
    assert.deepEqual(f.sent(), [setLow, { level: 6 }]);
    assert.equal(f.brightness.value, 22); assert.equal(f.volume.value, 22);
    if (first) {
      f.read(highPair); await flush(); assert.equal(f.callbacks.length, 3); await f.accept();
    } else {
      await f.accept(); assert.equal(f.callbacks.length, 3); f.read(highPair);
    }
    assert.equal((await last)[b], 0);
    assert.deepEqual(f.callbacks, [b, a, a, b]);
    assert.deepEqual([f.volume.value, f.brightness.value], [40, 40]);
  });
}

test('F2 restricted and invalid visible Brightness withholds Play', async t => {
  const f = await sliderFixture(t);
  for (const value of [0, 1, 2, 3, 4, 5, 22.5, 21, 30, 39, 50, 70, 100]) {
    const p = f.dispatch([[2, 0], [5, value]], {});
    await flush(); assert.deepEqual(f.sent(), []);
    const r = await p; assert.notEqual(r[2], 0); assert.notEqual(r[5], 0);
  }
  const hidden = f.dispatch([[5, 101], [2, 0]], {});
  await flush(); assert.deepEqual(f.sent(), [startPlay]); await f.accept(); f.media(false);
  assert.deepEqual(await hidden, { 5: -70410, 2: 0 });
});

for (const mode of ['slider', 'playback', 'different', 'undefined', 'later']) {
  test('F2 independent origin ' + mode, async t => {
    const layout = mode === 'slider' ? { ...groupedLayout, volumeSlider: 'separate' }
      : mode === 'playback' ? { ...groupedLayout, playbackSwitch: 'separate' } : groupedLayout;
    const f = await sliderFixture(t, { layout }), connection = mode === 'undefined' ? undefined : {};
    const play = mode === 'playback' ? [4, true] : [2, 0];
    const p = f.dispatch([play], connection);
    if (mode === 'later') {
      await Promise.resolve();
    }
    const v = f.dispatch([[5, 25]], mode === 'different' ? {} : connection);
    await flush();
    assert.deepEqual(f.sent(), [startPlay], 'independent requests must not manufacture association');
    assert.notEqual((await v)[5], 0);
    await f.accept(); f.media(false); assert.equal((await p)[play[0]], 0);
    assert.deepEqual(f.sent(), [startPlay]);
  });
}

for (const mode of ['partial', 'malformed', 'contradiction', 'disconnect', 'offline', 'headphones', 'dispose', 'ack timeout', 'broker only']) {
  test('F2 confirmation failure ' + mode, async t => {
    const f = await sliderFixture(t);
    f.read(lowPair, { retain: true }); await flush();
    const p = f.dispatch([[5, 25], [2, 0]], {});
    await flush(); assert.deepEqual(f.sent(), [setLow]);
    if (mode === 'broker only') {
      await f.accept(); assert.deepEqual(f.callbacks, []); f.advance(5000);
    } else {
      f.read(); await flush(); assert.deepEqual(f.callbacks, []);
      switch (mode) {
      case 'partial': f.read({ hardwarePercentage: 22 }); break;
      case 'malformed': f.read({ hardwarePercentage: -1 }); break;
      case 'contradiction': f.read(highPair); break;
      case 'disconnect': f.wire().client.emit('close'); break;
      case 'offline': f.online('offline'); break;
      case 'headphones': f.output({ ...speaker, connected: [{}] }); break;
      case 'dispose': f.manager.stop(); break;
      case 'ack timeout': f.advance(3000); break;
      }
    }
    const result = await p;
    assert.notEqual(result[5], 0); assert.notEqual(result[2], 0);
    if (mode !== 'disconnect') {
      f.read(); await flush();
    }
    assert.deepEqual(f.sent(), [setLow]); assert.deepEqual(f.callbacks.sort(), [2, 5]);
  });
}

for (const delay of [4000, 4001]) {
  test('F2 grouped shared deadline ' + delay, async t => {
    const f = await sliderFixture(t);
    const p = f.dispatch([[5, 25], [2, 0]], {});
    await f.accept(); f.advance(delay); f.read(); await flush();
    assert.deepEqual(f.sent(), delay === 4000 ? [setLow, startPlay] : [setLow]);
    if (delay === 4000) {
      await f.accept(); f.advance(1000);
    }
    const r = await p; assert.equal(r[5], 0); assert.notEqual(r[2], 0);
  });
}

test('F2 priority Pause from separate switch after grouped Play invocation', async t => {
  const f = await sliderFixture(t, { layout: { ...groupedLayout, playbackSwitch: 'separate' } });
  const p = f.dispatch([[5, 25], [2, 0]], {});
  await f.accept(); f.read(); await f.accept();
  const pause = f.dispatch([[4, false]], {});
  await flush(); assert.deepEqual(f.sent(), [setLow, startPlay, pauseNow]);
  const result = await p; assert.equal(result[5], 0); assert.notEqual(result[2], 0);
  await f.accept(); f.media(true); assert.deepEqual(await pause, { 4: 0 });
});

for (const mode of ['external', 'nested', 'shutdown', 'pause']) {
  test('F2 reentrant Brightness completion ' + mode, async t => {
    const f = await sliderFixture(t);
    f.read(); await flush();
    let nested;
    f.brightness.once('change', e => {
      assert.equal(e.newValue, 29);
      switch (mode) {
      case 'external': f.read(highPair); break;
      case 'nested': nested = f.write(40); break;
      case 'shutdown': f.online('offline'); break;
      case 'pause': nested = f.dispatch([[4, false]], {}); break;
      }
    });
    const p = await f.dispatch(mode === 'nested' ? [[5, 29]] : [[5, 29], [2, 0]], {});
    assert.equal(p[5], 0);
    if (mode === 'nested') {
      await f.accept(); f.read(highPair);
      assert.equal((await nested)[3], 0);
      assert.deepEqual([f.brightness.value, f.volume.value], [40, 40]);
      assert.deepEqual(f.sent(), [{ level: 6 }]); return;
    } else {
      assert.notEqual(p[2], 0);
    }
    if (mode === 'pause') {
      assert.deepEqual(await nested, { 4: 0 });
    }
    for (const c of [f.volume, f.brightness]) {
      if (mode === 'shutdown') {
        assert.notEqual(c.statusCode, 0);
      } else {
        assert.equal(c.value, mode === 'external' ? 40 : 22);
      }
    }
    assert.deepEqual(f.sent(), []);
  });
}

test('F2 separate slider capability withdrawal and restoration preserve recipient', async t => {
  const f = await sliderFixture(t, { layout: bothSeparate });
  f.read(); await flush(); f.boxes[0].generation = undefined; await f.c.discover(); await flush();
  assert.ok([f.on, f.volume, f.brightness].every(ch => ch.statusCode !== 0));
  assert.notEqual((await f.dispatch([[5, 25]], {}))[5], 0);
  f.boxes[0].generation = 'tng'; await f.c.discover(); f.ready(); f.read(highPair); await flush();
  assert.equal(f.accessories.length, 3);
  assert.equal(f.brightness.value, 40); assert.equal(f.on.value, true);
  assert.equal(f.brightness.statusCode, 0); assert.deepEqual(f.sent(), []);
});

test('F2 On callback rechecks offline evidence without taking command ownership', async t => {
  const f = await sliderFixture(t);
  f.on.once('change', () => f.online('offline'));
  assert.deepEqual(await f.dispatch([[6, false]], {}), { 6: 0 });
  assert.equal(f.on.value, false); assert.equal(f.on.statusCode, 0);
  f.online(); await flush(); assert.equal(f.on.value, true);
  assert.deepEqual(f.sent(), []);
});

test('F2 separate control failures and shutdown cannot leak across recipients', async t => {
  const f = await sliderFixture(t, { layout: bothSeparate });
  const original = f.control.updateValue;
  f.control.updateValue = () => {
    throw Error('synthetic Switch update failure');
  };
  f.media(false); f.read(highPair); await flush();
  assert.equal(f.brightness.value, 40); assert.equal(f.volume.value, 40);
  f.control.updateValue = original; await f.refresh();
  assert.equal(f.control.value, true);
  const p = f.dispatch([[5, 25]], {});
  await f.accept(); f.manager.stop(); f.read(); await flush();
  assert.notEqual((await p)[5], 0);
  assert.ok([f.on, f.brightness, f.volume, f.control].every(c => c.statusCode !== 0));
  assert.deepEqual(f.callbacks, [5]); assert.deepEqual(f.sent(), [setLow]);
});

test('F2 second device retains independent slider evidence under shared capacity', async t => {
  const f = await combinedFixture(t, bothSpeakers);
  f.ready(other);
  const h = await nativeHost(t, f, true, groupedLayout);
  const { productionAccessoryUuid } = await import('../dist/productionAccessories.js');
  const [a, b] = [main, other].map(route => h.accessories.find(box =>
    box.UUID === productionAccessoryUuid({ hap: h.hap }, route.accountUuid, route.macAddress))
    .getService(h.hap.Service.Lightbulb).getCharacteristic(h.hap.Characteristic.Brightness));
  const p = a.handleSetRequest(25, {}); await flush();
  await assert.rejects(b.handleSetRequest(40, {}), err => err === h.hap.HAPStatus.RESOURCE_BUSY);
  await f.accept(); const second = b.handleSetRequest(40, {}); await f.accept();
  f.read(highPair, {}, other); await second; f.read(); await p; await h.refresh();
  assert.deepEqual([a.value, b.value], [22, 40]); assert.deepEqual(f.sent(), [setLow, { level: 6 }]);
});

test('D1 mixed restricted authority never follows another speaker layout or Debug preference', async t => {
  const f = await combinedFixture(t, { both: true, permissions: [main] });
  f.ready(other);
  const { productionAccessoryUuid } = await import('../dist/productionAccessories.js');
  const hap = require('@homebridge/hap-nodejs');
  const id = route => productionAccessoryUuid({ hap }, route.accountUuid, route.macAddress);
  const events = [];
  const h = await nativeHost(t, f, true, { resolve: uuid => uuid === id(main) ? { ...groupedLayout, debug: true }
    : { playbackSwitch: 'separate', volumeSlider: 'separate', debug: false } }, m => events.push(m));
  const [a, b] = [main, other].map(route => h.accessories.find(box => box.UUID === id(route)));
  const { Service: S, Characteristic: C } = hap;
  assert.equal(h.accessories.length, 3);
  assert.equal(b.getService(S.SmartSpeaker).testCharacteristic(C.Volume), false);
  assert.ok(h.accessories.find(box => box !== a && box !== b).getService(S.Switch));
  assert.equal(h.accessories.filter(box => box.getService(S.Lightbulb)).length, 1);
  assert.ok(h.accessories.every(box => box.getService(S.Battery)));
  assert.deepEqual(f.sent(), []);
  const brightness = a.getService(S.Lightbulb).getCharacteristic(C.Brightness);
  const operation = brightness.handleSetRequest(25, {});
  await f.accept(); f.read(); await operation; await h.refresh();
  assert.equal(brightness.value, 22);
  assert.deepEqual(f.sent(), [setLow]);
  assert.ok(events.some(m => m.endsWith('Volume confirmed')));
  const ordinal = h.accessories.filter(box => box.getService(S.SmartSpeaker)).indexOf(a) + 1;
  assert.ok(events.every(m => m.startsWith('[Toniebox Debug] Device ' + ordinal + ' ')));
  assert.ok(events.some(m => m.endsWith('layout Playback grouped, Volume grouped')));
  assert.doesNotMatch(events.join(), /SYNTHETIC|PRIVATE|22%|25%/);
});


// Rapid standalone admission uses real HAP above and below. These internal options additionally
// expose the exact coordinator result, absolute clock and cancellation boundary.
function rapidOrigin() {
  const accessory = {};
  const volumeOwner = recipient => recipient === accessory;
  return { accessory, volumeOwner, connection: {}, signal: new AbortController().signal };
}

for (const remaining of [3001, 3000, 2999, 1, 0]) {
  test('RV14 original budget remaining ' + remaining, async t => {
    const f = await combinedFixture(t), key = rapidOrigin();
    const publish = t.mock.method(f.lane(), 'publishVolume');
    const active = f.request(25, key);
    await f.accept();
    const last = f.request(remaining <= 1 ? 25 : 40, key);
    await flush();
    f.advance(5000 - Math.max(remaining, 1), false); f.read();
    assert.deepEqual(await active, confirmed);
    if (remaining === 0) {
      f.advance(1, false);
    }
    await flush();
    if (remaining >= 3000) {
      assert.equal(publish.mock.calls[1].arguments[2].deadline, 5000);
      await f.accept(); f.read(highPair);
      assert.deepEqual(await last, confirmed);
    } else {
      assert.equal(publish.mock.callCount(), 1);
      assert.deepEqual(await last, remaining === 1 ? satisfied : denied('timeout'));
      assert.deepEqual(f.sent(), [setLow]);
    }
  });
}

test('RV14 promotion validation time counts before handoff', async t => {
  const f = await combinedFixture(t), key = rapidOrigin();
  const active = f.request(25, key); await f.accept();
  const last = f.request(40, key); await flush();
  f.advance(2000); f.read(); await active;
  f.onSchedule(() => f.advance(1, false));
  assert.deepEqual(await last, denied('timeout'));
  assert.deepEqual(f.sent(), [setLow]);
});

for (const value of [22, 25, 29, 30, 0]) {
  test('RV06 latest return or rejected intent ' + value, async t => {
    const f = await sliderFixture(t);
    const active = f.write(25); await f.accept();
    const stale = f.dispatch([[5, 40]], {}); await flush();
    const latest = f.write(value); await flush();
    assert.equal(f.callbacks[0], 5);
    assert.equal((await stale)[5], f.hap.HAPStatus.RESOURCE_BUSY);
    f.read(); assert.equal((await active)[3], 0);
    assert.equal((await latest)[3] === 0, value >= 22 && value < 30);
    await flush(); assert.deepEqual(f.sent(), [setLow]); assert.equal(f.callbacks.length, 3);
  });
}

test('RV08 separate Brightness shares the native pending slot', async t => {
  const f = await sliderFixture(t, { layout: bothSeparate });
  const active = f.dispatch([[5, 25]], {}); await f.accept();
  const last = f.write(40); await flush(); f.read(); await active; await f.accept(); f.read(highPair);
  assert.equal((await last)[3], 0); assert.deepEqual(f.sent(), [setLow, { level: 6 }]);
  assert.deepEqual([f.volume.value, f.brightness.value], [40, 40]);
});

for (const failure of ['missing ACK', 'no feedback', 'mismatch', 'refused', 'headphones', 'offline', 'close',
  'capability', 'replacement', 'credentials', 'rotation', 'stop', 'retire']) {
  test('RV13 pending discarded on ' + failure, async t => {
    const f = await sliderFixture(t);
    if (failure === 'rotation') {
      f.advance(239999);
    }
    const active = f.write(25); await flush();
    const later = f.dispatch([[5, 40]], {}); await flush();
    if (failure !== 'missing ACK' && failure !== 'refused') {
      await f.accept();
    }
    switch (failure) {
    case 'missing ACK': f.read(); f.advance(3000); break;
    case 'no feedback': f.advance(5000); break;
    case 'mismatch': f.read(highPair); break;
    case 'refused': await f.accept(128); break;
    case 'offline': f.online('offline'); f.ready(); break;
    case 'headphones': f.output({ ...speaker, connected: [{}] }); f.output(); break;
    case 'close': f.wire().client.emit('close'); break;
    case 'capability': f.boxes[0].generation = undefined; await f.c.discover(); break;
    case 'replacement':
      f.boxes.push({ id: other.routeId, macAddress: other.macAddress, product: 'tb2', generation: 'tng', features: ['playbackControls'] });
      await f.c.discover(); break;
    case 'credentials': f.c.setCredentials({ username: 'REPLACEMENT', password: 'SYNTHETIC' }); break;
    case 'rotation': f.advance(1); break;
    case 'retire': f.manager.stop(); break;
    case 'stop': f.c.stop(); break;
    }
    await flush();
    assert.deepEqual(f.sent(), [setLow]);
    assert.deepEqual(f.callbacks.sort(), [3, 5]);
    assert.notEqual((await active)[3], 0); assert.notEqual((await later)[5], 0);
    f.advance(6000); await flush(); assert.deepEqual(f.sent(), [setLow]);
  });
}

for (const mode of ['abort active', 'abort pending', 'revoked after success']) {
  test('RV15 cancellation ' + mode, async t => {
    const f = await combinedFixture(t), key = rapidOrigin(), controller = new AbortController();
    const cancel = { ...key, signal: controller.signal };
    const p = f.request(25, mode === 'abort active' ? cancel : key); await f.accept();
    const last = f.request(40, mode === 'abort pending' ? cancel : key); await flush();
    if (mode === 'revoked after success') {
      f.read(); assert.deepEqual(await p, confirmed);
      f.c.setCredentials({ username: 'OTHER', password: 'SYNTHETIC' });
    } else {
      controller.abort(); f.read();
      assert.equal((await p).ok, mode === 'abort pending');
    }
    await flush(); assert.deepEqual(f.sent(), [setLow]);
    assert.equal((await last).delivery, 'not-dispatched');
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });
}

for (const first of [true, false]) {
  test('RV20 competing scene cannot replace pending standalone ' + first, async t => {
    const f = await sliderFixture(t);
    const p = f.write(25); await f.accept();
    const last = f.write(40); await flush();
    const rows = [[5, 25], [2, 0]];
    const scene = f.dispatch(first ? rows : rows.reverse(), {}); await flush();
    assert.deepEqual(f.callbacks.slice().sort(), [2, 5]);
    assert.ok(Object.values(await scene).every(x => x !== 0));
    assert.notEqual((await f.dispatch([[2, 0]], {}))[2], 0);
    assert.ok(Object.values(await f.dispatch([[3, 22], [5, 40]], {})).every(x => x !== 0));
    f.read(); await p; await flush(); assert.deepEqual(f.sent(), [setLow, { level: 6 }]);
    await f.accept(); f.read(highPair);
    assert.equal((await last)[3], 0); assert.deepEqual(f.sent(), [setLow, { level: 6 }]);
  });
}

test('RV20 active scene rejects standalone adjustment and preserves dependent Play', async t => {
  const f = await sliderFixture(t);
  const scene = f.scene(); await f.accept();
  assert.equal((await f.dispatch([[5, 40]], {}))[5], f.hap.HAPStatus.RESOURCE_BUSY);
  f.read(); await f.accept(); f.media(false);
  assert.deepEqual(await scene, { 2: 0, 3: 0 }); assert.deepEqual(f.sent(), [setLow, startPlay]);
});

test('RV21 authorised priority Pause cancels only the undispatched target', async t => {
  const f = await sliderFixture(t, { layout: bothSeparate });
  f.media(false);
  const active = f.write(25); await flush();
  const later = f.dispatch([[5, 40]], {}); await flush();
  const pause = f.dispatch([[4, false]], {}); await flush();
  assert.notEqual((await later)[5], 0);
  await f.accept(); assert.deepEqual(f.sent(), [setLow, pauseNow]);
  f.read(); await f.accept(); f.media(true);
  assert.equal((await pause)[4], 0); assert.equal((await active)[3], 0);
  assert.deepEqual(f.sent(), [setLow, pauseNow]);
});

test('RV18 invalid origin and unauthorised Pause cannot withdraw a pending intention', async t => {
  const f = await combinedFixture(t), key = rapidOrigin();
  const active = f.request(25, key); await f.accept();
  const last = f.request(40, key); await flush();
  const aborted = new AbortController(); aborted.abort();
  for (const bad of [{ ...key, accessory: {} }, { ...key, connection: undefined }, rapidOrigin(), { ...key, signal: aborted.signal }]) {
    assert.equal((await f.request(30, bad)).ok, false);
    assert.equal((await f.pause(bad)).ok, false);
  }
  assert.equal((await f.pause(key, other)).ok, false);
  assert.equal((await f.request(25, key, other)).ok, false);
  f.read(); await active; await flush();
  assert.deepEqual(f.sent(), [setLow, { level: 6 }]); await f.accept(); f.read(highPair);
  assert.deepEqual(await last, confirmed);
});

test('RV18 a different presentation and missing connection cannot supersede a genuine write', async t => {
  const f = await sliderFixture(t), foreign = await dispatchFixture(t, f, groupedLayout);
  const active = f.write(25); await f.accept();
  const last = f.write(40); await flush();
  const bad = foreign.dispatch([[5, 25]], {}); await flush();
  assert.equal(f.callbacks.length, 0); assert.notEqual((await bad)[5], 0);
  assert.notEqual((await foreign.dispatch([[4, false]], {}))[4], 0);
  assert.notEqual((await f.dispatch([[5, 25]], undefined))[5], 0);
  f.read(); await active; await f.accept(); f.read(highPair);
  assert.equal((await last)[3], 0); assert.deepEqual(f.sent(), [setLow, { level: 6 }]);
});

test('RV23 no retry on promotion capacity denial', async t => {
  const f = await combinedFixture(t, bothSpeakers), key = rapidOrigin();
  f.ready(other);
  const active = f.request(25, key); await f.accept();
  const last = f.request(40, key); await flush();
  const independent = f.request(25, {}, other); await flush();
  f.read(); await active; await flush(); assert.deepEqual(await last, denied('busy'));
  await f.accept(); f.read(lowPair, {}, other); await independent;
  assert.deepEqual(f.sent(), [setLow, setLow]);
});

test('RV24 sustained burst retains one listener and no extra deadline timers', async t => {
  const f = await combinedFixture(t), key = rapidOrigin();
  const active = f.request(25, key); await f.accept();
  const jobs = f.jobs.size;
  let latest;
  for (let i = 0; i < 250; i++) {
    const previous = latest;
    latest = f.request(i % 2 ? 40 : 25, key); await Promise.resolve();
    if (previous) {
      assert.deepEqual(await previous, denied('busy'));
    }
    assert.equal(f.jobs.size, jobs);
    assert.equal(getEventListeners(key.signal, 'abort').length, 2);
  }
  assert.deepEqual(f.sent(), [setLow]); f.read(); await active; await f.accept(); f.read(highPair);
  assert.deepEqual(await latest, confirmed);
  assert.equal(getEventListeners(key.signal, 'abort').length, 0);
  assert.deepEqual(f.sent(), [setLow, { level: 6 }]);
});

for (const mode of ['active', 'superseded', 'chain']) {
  test('RV22 reentrant replacement during ' + mode, async t => {
    const f = await sliderFixture(t);
    const p = f.write(25); await f.accept();
    const old = f.dispatch([[5, 40]], {}); await flush();
    let latest, second;
    const events = [];
    f.afterSet.push((iid, code) => {
      events.push([iid, code]);
      if (mode === 'chain') {
        f.afterSet.push((otherIid, otherCode) => {
          events.push([otherIid, otherCode]);
          latest = f.write(25);
        });
        second = f.dispatch([[5, 40]], {});
      } else {
        latest = f.write(25);
      }
    });
    if (mode === 'superseded') {
      second = f.dispatch([[5, 40]], {}); await flush();
    }
    f.read(); await flush();
    const busy = f.hap.HAPStatus.RESOURCE_BUSY;
    assert.deepEqual(f.sent(), [setLow]);
    assert.equal((await p)[3], 0);
    assert.equal((await old)[5], busy);
    if (second) {
      assert.equal((await second)[5], busy);
    }
    assert.equal((await latest)[3], 0);
    assert.deepEqual(events, mode === 'chain' ? [[3, null], [5, busy]] : [mode === 'active' ? [3, null] : [5, busy]]);
    assert.deepEqual(f.callbacks.sort(), second ? [3, 3, 5, 5] : [3, 3, 5]);
    assert.deepEqual([f.volume.value, f.brightness.value], [22, 22]);
  });
}

for (const first of [true, false]) {
  test('RV20 a busy Playback callback cannot turn an overlapping scene into a standalone write ' + first, async t => {
    const f = await sliderFixture(t);
    const active = f.write(25); await f.accept();
    const keep = f.write(40); await flush();
    let scene;
    f.afterSet.push(() => {
      scene = f.scene(25, first);
    });
    const play = f.dispatch([[2, 0]], {}); await flush();
    assert.notEqual((await play)[2], 0);
    f.read(); await flush();
    assert.deepEqual(f.sent(), [setLow, { level: 6 }]);
    assert.ok(Object.values(await scene).every(x => x !== 0));
    await f.accept(); f.read(highPair);
    assert.equal((await active)[3], 0); assert.equal((await keep)[3], 0);
  });
}

test('RV03 separate slider first request dispatches immediately', async t => {
  const f = await sliderFixture(t, { layout: bothSeparate });
  const p = f.dispatch([[5, 40]], {}); await flush();
  assert.deepEqual(f.sent(), [{ level: 6 }]);
  f.read(highPair); await f.accept(); assert.equal((await p)[5], 0);
  assert.deepEqual([f.brightness.value, f.volume.value], [40, 40]);
});

test('RV16 level permission withdrawn at promotion prevents lifecycle handoff', async t => {
  const { VolumeAuthority } = await import('../dist/toniebox/volumeGrant.js');
  const f = await combinedFixture(t), key = rapidOrigin();
  const publish = t.mock.method(f.lane(), 'publishVolume');
  const active = f.request(25, key); await f.accept();
  const last = f.request(40, key); await flush();
  f.read(); assert.deepEqual(await active, confirmed);
  t.mock.method(VolumeAuthority, 'signal', () => undefined);
  await flush(); assert.equal(publish.mock.callCount(), 1);
  assert.deepEqual(await last, denied('not-authorised')); assert.deepEqual(f.sent(), [setLow]);
});

test('RV21 missing Playback authority cannot cancel a retained target', async t => {
  const f = await speakerFixture(t), key = rapidOrigin();
  const active = f.request(25, key); await f.accept();
  const last = f.request(40, key); await flush();
  assert.deepEqual(await f.c.requestPlayback(main, 'pause', key), publishFailed('not-authorised'));
  f.read(); await active; await f.accept(); f.read(highPair);
  assert.deepEqual(await last, confirmed);
});

test('RV24 HAP burst settles every displaced SET once across both surfaces', async t => {
  const f = await sliderFixture(t);
  const active = f.write(25); await f.accept();
  let last;
  for (let i = 0; i < 100; i++) {
    const previous = last, iid = i % 2 ? 3 : 5;
    last = f.dispatch([[iid, i % 2 ? 40 : 25]], {}); await flush();
    if (previous) {
      assert.equal((await previous)[8 - iid], f.hap.HAPStatus.RESOURCE_BUSY);
    }
    assert.equal(f.callbacks.length, i);
  }
  f.read(); await active; await f.accept(); f.read(highPair);
  assert.equal((await last)[3], 0);
  assert.equal(f.callbacks.length, 101);
  assert.deepEqual(f.sent(), [setLow, { level: 6 }]);
});

// Retain the R1 collection controls. Recipient retirement below uses installed HAP SET dispatch.
test('R2 aborted before retention leaves the older valid recipient alone', async t => {
  const f = await combinedFixture(t), key = rapidOrigin(), ac = new AbortController();
  const a = f.request(25, key); await f.accept();
  const b = f.request(40, key); await flush();
  const x = f.request(30, { ...key, signal: ac.signal }); ac.abort();
  assert.equal((await x).ok, false); f.read(); await a; await f.accept(); f.read(highPair);
  assert.deepEqual(await b, confirmed); assert.deepEqual(f.sent(), [setLow, { level: 6 }]);
});
test('R2 expiry before retention also expires both predecessors', async t => {
  const f = await combinedFixture(t), key = rapidOrigin();
  const a = f.request(25, key); await f.accept();
  const b = f.request(40, key); await flush();
  const x = f.request(25, key); f.advance(5000, false); await flush(); f.advance(0);
  assert.deepEqual(await x, denied('timeout')); assert.deepEqual(await b, denied('busy'));
  assert.deepEqual(await a, denied('timeout', 'uncertain', true)); assert.deepEqual(f.sent(), [setLow]);
});
for (const cause of ['output', 'session', 'grant']) {
  test('R2 ownership revoked during collection ' + cause, async t => {
    const f = await combinedFixture(t), key = rapidOrigin();
    const p = f.request(25, key); await f.accept();
    const q = f.request(40, key); await flush();
    const x = f.request(25, key);
    if (cause === 'output') {
      f.output({ ...speaker, connected: [{}] }); f.output();
    } else if (cause === 'session') {
      f.wire().client.emit('close');
    } else {
      f.c.setCredentials({ username: 'OTHER', password: 'SYNTHETIC' });
    }
    await flush(); f.advance(5000);
    const results = await Promise.all([p, q, x]);
    assert.ok(results.every(r => !r.ok)); assert.deepEqual(f.sent(), [setLow]);
  });
}

async function publicationHost(t, roles, layout = bothSeparate) {
  const f = await combinedFixture(t), notices = [], publications = [];
  const gates = Object.fromEntries(roles.map(role => [role, Promise.withResolvers()]));
  f.notice = (...args) => notices.push(args);
  f.publication = (box, { Service: S }) => {
    const role = box.getService(S.SmartSpeaker) ? 'primary' : box.getService(S.Lightbulb) ? 'slider' : 'playback';
    publications.push(role);
    if (gates.throw && role === 'slider') {
      throw Error('synthetic');
    }
    return gates[role]?.promise;
  };
  const h = await dispatchFixture(t, f, layout);
  const set = (id, value) => h.dispatch([[id, value]], {}).then(result => result[id]);
  const blocked = async (id, value) => {
    const before = h.callbacks.length;
    const response = set(id, value);
    assert.deepEqual(h.callbacks.slice(before), [id]);
    assert.equal(await response, h.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  };
  return { ...f, ...h, notices, publications, gates, set, blocked };
}

test('R2 P01 void primary is eligible synchronously before the next publication returns', async t => {
  const f = await combinedFixture(t);
  let primary, response;
  f.publication = (box, { Service: S, Characteristic: C }) => {
    if (box.getService(S.SmartSpeaker)) {
      primary = box;
    } else if (!response) {
      const server = primary._associatedHAPAccessory;
      server.aid = 1;
      primary.getService(S.SmartSpeaker).getCharacteristic(C.Volume).iid = 3;
      response = new Promise(resolve => server.handleSetCharacteristics({}, { characteristics: [{ aid: 1, iid: 3, value: 25 }] },
        (error, result) => resolve(error ?? result.characteristics[0].status)));
    }
  };
  await nativeHost(t, f, true, bothSeparate);
  assert.deepEqual(f.sent(), [setLow]); await f.accept(); f.read(); assert.equal(await response, 0);
});

for (const layout of [groupedLayout, bothSeparate]) {
  test('R2 P02 P04 P12 P14 primary controls all surfaces ' + layout.playbackSwitch, async t => {
    const f = await publicationHost(t, ['primary'], layout);
    await f.blocked(3, 25); await f.blocked(5, 40); await f.blocked(4, true); await f.blocked(2, 0);
    f.gates.primary.resolve(); await flush(); assert.deepEqual(f.sent(), []);
    const active = f.set(5, 25); await f.accept(); f.read(); assert.equal(await active, 0);
    assert.equal(await f.set(3, 25), 0);
    const play = f.set(4, true); await f.accept(); f.media(false); assert.equal(await play, 0);
    assert.deepEqual(f.sent(), [setLow, startPlay]);
    assert.equal(f.brightness.value, 22); assert.equal(f.volume.value, 22);
  });
}

test('R2 P03 P05 P14 P15 no retry, waiting commands or extra timers for pending slider', async t => {
  const f = await publicationHost(t, ['slider']);
  f.read(); await flush();
  await f.refresh(); // Arm existing presentation expiry timers before counting command work.
  const submissions = t.mock.method(f.c, 'requestSpeakerVolume');
  const count = f.jobs.size;
  for (let i = 0; i < 32; i++) {
    await f.blocked(5, 40); await f.refresh();
  }
  assert.equal(f.brightness.value, 22); assert.equal(f.volume.value, 22);
  assert.equal(f.publications.length, 3); assert.equal(f.jobs.size, count);
  f.gates.slider.resolve(); await flush(); assert.deepEqual(f.sent(), []);
  assert.equal(submissions.mock.callCount(), 0);
  const active = f.set(5, 40); await f.accept(); f.read(highPair);
  assert.equal(await active, 0); assert.deepEqual(f.sent(), [{ level: 6 }]);
  assert.equal(f.brightness.value, 40); assert.equal(f.volume.value, 40);
});

test('R2 P06 P09 late child fulfilment after primary rejection cannot restore ownership', async t => {
  const f = await publicationHost(t, ['primary', 'slider']);
  f.gates.primary.reject(Error('synthetic')); await flush();
  assert.equal(f.notices.length, 1); assert.notEqual(f.volume.statusCode, 0);
  f.gates.slider.resolve(); await f.refresh();
  await f.blocked(5, 40); await f.blocked(3, 25); await f.blocked(4, true);
  assert.deepEqual(f.sent(), []); assert.equal(f.publications.length, 3);
});

for (const phase of ['independent', 'collection']) {
  test('R2 P07 supplementary rejection preserves primary ' + phase, async t => {
    const f = await publicationHost(t, ['slider']);
    const active = f.set(3, 25); await f.accept();
    const waiting = f.set(3, 40); await flush();
    f.gates.slider.reject(Error('synthetic'));
    if (phase === 'collection') {
      await f.blocked(5, 25);
    }
    await flush(); f.read(); await flush();
    assert.deepEqual(f.sent(), [setLow, { level: 6 }]); await f.accept(); f.read(highPair);
    assert.equal(await active, 0); assert.equal(await waiting, 0);
    await f.blocked(5, 40); assert.equal(f.notices.length, 1);
    assert.equal(f.callbacks.length, phase === 'collection' ? 4 : 3);
  });
}

test('R2 P08 separate publication rejection inside active primary callback', async t => {
  const f = await publicationHost(t, ['slider']);
  const pub = t.mock.method(f.wire().client, 'publish');
  const active = f.set(3, 25); await f.accept();
  const submissions = t.mock.method(f.c, 'requestSpeakerVolume');
  const waiting = f.set(5, 40); await flush();
  const beforeFeedback = [...f.callbacks];
  f.afterSet.push(() => f.gates.slider.reject(Error('synthetic')));
  const handoff = t.mock.method(f.lane(), 'publishVolume');
  f.read(); await flush();
  t.diagnostic(JSON.stringify({ calls: pub.mock.callCount(), sent: f.sent(), callbacks: f.callbacks, beforeFeedback }));
  assert.equal(await active, 0); assert.equal(f.notices.length, 1);
  assert.equal(handoff.mock.callCount(), 0); assert.equal(pub.mock.callCount(), 1);
  assert.deepEqual(f.sent(), [setLow]); assert.deepEqual(beforeFeedback, [5]);
  assert.equal(await waiting, f.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  assert.deepEqual(f.callbacks, [5, 3]); assert.equal(submissions.mock.callCount(), 0);
});

for (const phase of ['collection', 'retained', 'callback', 'active slider', 'stop', 'replace']) {
  test('R2 retirement of eligible HAP writes ' + phase, async t => {
    const f = await publicationHost(t, []);
    const active = f.set(phase === 'active slider' ? 5 : 3, 25); await f.accept();
    const waiting = f.set(phase === 'active slider' ? 3 : 5, 40);
    if (phase !== 'collection') {
      await flush();
    }
    if (phase === 'callback') {
      f.afterSet.push(() => f.manager.stop());
    } else {
      f.manager.stop();
    }
    await flush(); f.read(); await flush();
    assert.deepEqual(f.sent(), [setLow]); assert.notEqual(await waiting, 0);
    assert.equal((await active) === 0, phase === 'callback');
    assert.equal(f.callbacks.length, 2);
    if (phase === 'replace') {
      const h = await dispatchFixture(t, f, bothSeparate);
      await f.blocked(5, 40); assert.equal((await h.dispatch([[3, 25]], {}))[3], 0);
      assert.deepEqual(f.sent(), [setLow]);
    }
  });
}

test('R2 P10 stopped presentation cannot regain eligibility after replacement', async t => {
  const f = await publicationHost(t, ['primary', 'slider']);
  f.manager.stop();
  const h = await dispatchFixture(t, { ...f, publication: undefined }, bothSeparate);
  f.gates.primary.resolve(); f.gates.slider.resolve(); await flush();
  await f.blocked(3, 25); await f.blocked(5, 40); await f.blocked(4, true);
  assert.deepEqual(f.sent(), []);
  const current = h.dispatch([[3, 25]], {}); await f.accept(); f.read();
  assert.equal((await current)[3], 0); assert.deepEqual(f.sent(), [setLow]);
});

test('R2 P11 thrown slider publication faults once without retiring primary', async t => {
  const f = await publicationHost(t, ['throw']);
  await f.blocked(5, 25); await f.refresh(); assert.equal(f.notices.length, 1);
  const active = f.set(3, 25); await f.accept(); f.read();
  assert.equal(await active, 0); assert.deepEqual(f.sent(), [setLow]);
});

for (const reject of [false, true]) {
  test('R2 P12 separate Playback blocked until fulfilment, rejection=' + reject, async t => {
    const f = await publicationHost(t, ['playback']);
    const active = f.set(3, 25); await f.accept();
    const waiting = f.set(3, 40); await flush();
    await f.blocked(4, false);
    if (reject) {
      f.gates.playback.reject(Error('synthetic'));
    } else {
      f.gates.playback.resolve();
    }
    await flush(); f.read(); await flush(); await f.accept(); f.read(highPair);
    assert.equal(await active, 0); assert.equal(await waiting, 0);
    if (reject) {
      await f.blocked(4, true); assert.equal(f.notices.length, 1);
    } else {
      const play = f.set(4, true); await f.accept(); f.media(false); assert.equal(await play, 0);
    }
    assert.deepEqual(f.sent(), [setLow, { level: 6 }, ...reject ? [] : [startPlay]]);
  });
}
