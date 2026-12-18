import assert from 'node:assert/strict';
import net from 'node:net';
import { after, afterEach, before, mock, test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
const { TextEncoder, AbortController } = globalThis;
let createAccountCoordinator, createMqttLifecycle;
let attempts = 0;
const coordinators = [];
before(async () => {
  const deny = () => {
    attempts++; throw new Error('Forbidden network');
  };
  mock.method(globalThis, 'fetch', deny);
  mock.method(net.Socket.prototype, 'connect', deny);
  mock.method(globalThis, 'setTimeout', deny);
  mock.method(globalThis, 'setInterval', deny);
  ({ createAccountCoordinator } = await import('../dist/toniebox/accountCoordinator.js'));
  ({ createMqttLifecycle } = await import('../dist/toniebox/mqttLifecycle.js'));
});
afterEach(async () => {
  for (const c of coordinators.splice(0)) {
    c.stop();
  }
  await turn(); assert.equal(attempts, 0);
});
after(() => {
  mock.restoreAll();
});
const credentials = { username: 'SYNTHETIC_USER', password: 'SYNTHETIC_PASSWORD' };
const diagnostics = { rejectedEntries: 0, degradedEntries: 0, duplicateEntries: 0, ambiguousRoutingEntries: 0, continuationDetected: false };
const ok = value => ({ ok: true, value, diagnostics: { ...diagnostics } });
const box = (id = 'SYNTHETIC_A', extra = {}) => ({ id, macAddress: id + '_MAC', product: 'tb2', generation: 'tng', features: ['playbackControls'], ...extra });
const deferred = () => {
  let resolve, reject; const promise = new Promise((a,b) => {
    resolve=a; reject=b;
  }); return { promise, resolve, reject };
};
async function drain() {
  for (let i=0;i<60;i++) {
    await Promise.resolve();
  }
}
function fixture(extra = {}) {
  let time = 0;
  const jobs = new Set(), lifecycles = [], calls = [], notices = [];
  const scheduler = { schedule(fn, ms) {
    const job={ fn,ms }; jobs.add(job); return () => jobs.delete(job);
  } };
  const f = { jobs, lifecycles, calls, notices, boxes: [box()], account: { id: 'SYNTHETIC_ACCOUNT', identitySource: 'uuid' },
    accountResult: undefined, boxesResult: undefined, authResult: undefined };
  const clock = { now: () => ({ monotonicMs: time, wallMs: time }) };
  const authClient = { login: async () => {
    calls.push('login'); return f.authResult ?? { ok: true, tokens: {
      accessToken: 'SYNTHETIC_ACCESS', refreshToken: 'SYNTHETIC_REFRESH', tokenType: 'Bearer', expiresInSeconds: 300,
    } };
  }, refresh: async () => {
    throw new Error('Unexpected refresh');
  } };
  const discoveryClient = {
    getAccount: async () => {
      calls.push('account'); return f.accountResult ?? ok(f.account);
    },
    getHouseholds: async () => {
      calls.push('households'); return ok([{ id: 'SYNTHETIC_HOUSE' }]);
    },
    getTonieboxes: async () => {
      calls.push('boxes'); return f.boxesResult ?? ok(f.boxes);
    },
  };
  const lifecycleFactory = options => {
    const l = { options, stops: 0, starts: 0, phase: 'idle', start() {
      this.starts++; this.phase='ready'; options.onStatus({ phase:'ready', connected:true, session:1 });
    }, stop() {
      this.stops++; this.phase='stopped';
    }, getStatus() {
      return { phase:this.phase, connected:this.phase==='ready' };
    } };
    lifecycles.push(l); return l;
  };
  f.c = createAccountCoordinator({ authClient, discoveryClient, clock, scheduler, lifecycleFactory,
    onStatus: status => {
      notices.push(status); return extra.observer?.(status, f);
    }, ...extra.options });
  coordinators.push(f.c);
  f.advance = ms => {
    time += ms;
  };
  f.begin = async () => {
    assert.equal(f.c.setCredentials(credentials).ok,true); f.c.start(); return f.c.discover();
  };
  f.message = (l = lifecycles[0], level = 4) => l.options.onMessage({ routeId: 'SYNTHETIC_A',
    topic: 'external/toniebox/SYNTHETIC_A_MAC/volume/state', payload: new TextEncoder().encode(JSON.stringify({ level })),
    receivedAtMs: 1000, session: 1, retained: true, duplicate: false, qos: 1 });
  return f;
}
test('construction and credential supply are inert; start shares one discovery', async () => {
  const f=fixture(); assert.deepEqual(f.calls,[]); assert.equal(f.jobs.size,0);
  f.c.setCredentials(credentials); assert.deepEqual(f.calls,[]);
  f.c.start(); await Promise.all(Array.from({ length:20 },()=>f.c.discover()));
  assert.deepEqual(f.calls,['login','account','households','boxes']);
  assert.equal(f.lifecycles.length,1); assert.equal(f.c.getStatus().phase,'connected');
});
test('multiple devices use one production lifecycle and private states', async () => {
  const f=fixture(); f.boxes=[box(),box('SYNTHETIC_B')]; await f.begin();
  assert.equal(f.lifecycles[0].options.routes.length,2); f.message();
  assert.equal(f.c.getDevice('SYNTHETIC_A').state.topics['volume/state'].value.level,4);
  assert.deepEqual(f.c.getDevice('SYNTHETIC_B').state.topics,{});
});
test('identical credentials and unchanged rediscovery preserve binding and lifecycle', async () => {
  const f=fixture(); await f.begin(); f.message();
  f.c.setCredentials({ ...credentials }); await f.c.discover();
  assert.equal(f.lifecycles.length,1); assert.equal(f.lifecycles[0].starts,1);
  assert.equal(f.c.getDevice('SYNTHETIC_A').freshness['volume/state'],'retained');
});
for (const mode of ['failure','partial','metadata']) {
  test(mode+' discovery preserves healthy production without speculative routes', async () => {
    const f=fixture(); await f.begin(); f.message();
    if(mode==='failure') {
      f.accountResult={ ok:false,error:{ kind:'invalid-response' } };
    }
    if(mode==='partial') {
      f.boxesResult={ ...ok([box('NEW')]),diagnostics:{ ...diagnostics,rejectedEntries:1 } };
    }
    if(mode==='metadata') {
      f.boxes=[box(undefined,{ features:[] }),box('NEW',{ features:[] })];
    }
    await f.c.discover(); assert.equal(f.lifecycles.length,1); assert.equal(f.lifecycles[0].stops,0);
    assert.equal(f.c.getDevice('NEW'),undefined); assert.equal(f.c.getStatus().authority,'last-known');
  });
}
for(const mode of ['absence','conflict','replacement']) {
  test(mode+' revokes old callbacks before replacement', async()=>{
    const f=fixture(); await f.begin(); const old=f.lifecycles[0];
    f.boxes=mode==='absence'?[]:mode==='conflict'?[box(),box('OTHER',{ macAddress:box().macAddress })]:[box(),box('NEW')];
    await f.c.discover(); f.message(old,99);
    assert.equal(old.stops,1);
    assert.equal(f.c.getDevice('SYNTHETIC_A')?.state.topics['volume/state'],undefined);
    assert.equal(f.lifecycles.length,mode==='replacement'?2:1);
  });
}
const restriction={ rules:[{ product:'tb2',generation:'tng',family:'toniebox-2',decision:'unsupported',evidence:'SYNTHETIC' }] };
test('policy restriction revokes without network and invalid policy cannot grant or revoke',async()=>{
  const f=fixture(); await f.begin(); const n=f.calls.length;
  f.c.setPolicy({ rules:'bad' }); assert.equal(f.lifecycles[0].stops,0);
  f.c.setPolicy(restriction); assert.equal(f.lifecycles[0].stops,1); assert.equal(f.calls.length,n);
});
test('experiments have separate connections and bindings; production remains healthy',async()=>{
  const policy={ rules:[{ product:'SYNTHETIC_MODEL',
    generation:'SYNTHETIC_GEN',family:'unknown',decision:'experimental',protocol:'ici-seven-state-topics',evidence:'SYNTHETIC' }] };
  const f=fixture({ options:{ policy } }); f.boxes=[box(),box('EXP',{ product:'SYNTHETIC_MODEL',generation:'SYNTHETIC_GEN' })];
  await f.begin(); assert.equal(f.lifecycles.length,2); f.message();
  assert.equal(f.c.getDevice('EXP'),undefined); assert.ok(f.c.getDevice('EXP','experimental'));
  await f.c.discover(); assert.equal(f.lifecycles.length,2);
  f.accountResult={ ok:false,error:{ kind:'invalid-response' } }; await f.c.discover();
  assert.equal(f.lifecycles[0].stops,0); assert.equal(f.lifecycles[1].stops,1);
});
for(const action of ['clear','invalidate','stop']) {
  test(action+' settles pending discovery and ignores late results',async()=>{
    const f=fixture(); const late=deferred(); f.accountResult=late.promise;
    f.c.setCredentials(credentials); f.c.start(); const pending=f.c.discover(); await drain();
    f.c[action](); assert.equal((await pending).ok,false);
    late.resolve(ok(f.account)); await drain(); assert.equal(f.lifecycles.length,0);
    assert.equal(f.c.getDevice('SYNTHETIC_A'),undefined); f.c.stop(); assert.equal(f.jobs.size,0);
  });
}
test('changed credentials revoke old discovery and MQTT authority',async()=>{
  const f=fixture(); await f.begin(); const old=f.lifecycles[0];
  f.c.setCredentials({ ...credentials,password:'SYNTHETIC_NEW' }); f.message(old,99);
  assert.equal(old.options.contextSignal.aborted,true); assert.equal(old.stops,1);
  assert.equal(f.c.getDevice('SYNTHETIC_A'),undefined);
  f.advance(30000); await f.begin(); assert.equal(f.c.getStatus().devices,1);
});
test('late rejection after replacement is absorbed',async()=>{
  const f=fixture(); const late=deferred(); f.accountResult=late.promise;
  f.c.setCredentials(credentials); f.c.start(); const pending=f.c.discover(); await drain();
  f.c.setCredentials({ ...credentials,password:'OTHER' }); assert.equal((await pending).reason,'invalidated');
  late.reject(new Error('SYNTHETIC_PRIVATE')); await drain(); assert.equal(f.lifecycles.length,0);
});
test('one caller cancellation does not abandon shared discovery',async()=>{
  const f=fixture(); const late=deferred(); f.accountResult=late.promise;
  const abort=new AbortController(); f.c.setCredentials(credentials); f.c.start();
  const a=f.c.discover({ signal:abort.signal }),b=f.c.discover(); await drain(); abort.abort();
  assert.equal((await a).reason,'cancelled'); late.resolve(ok(f.account)); assert.equal((await b).ok,true);
});
for(const status of [429,503]) {
  test(status+' cooldown survives clear and credential context replacement',async()=>{
    const f=fixture(); f.accountResult={ ok:false,error:{ kind:status===429?'rate-limited':'http',status,retryAfterMs:120000 } };
    await f.begin(); const n=f.calls.length;
    f.c.clear(); f.c.setCredentials({ ...credentials,password:'OTHER' }); f.c.start();
    assert.equal((await f.c.discover()).reason,'cooldown'); assert.equal(f.calls.length,n);
    f.advance(119999); assert.equal((await f.c.discover()).reason,'cooldown');
    f.advance(1); f.accountResult=undefined; assert.equal((await f.c.discover()).ok,true);
  });
}
test('429 missing guidance uses 60 seconds and stale rate limit cannot affect new context',async()=>{
  const f=fixture(); f.accountResult={ ok:false,error:{ kind:'rate-limited',status:429 } };
  await f.begin(); f.c.clear(); f.c.setCredentials(credentials); f.c.start();
  assert.equal((await f.c.discover()).retryAfterMs,60000);
  f.advance(60000); const late=deferred(); f.accountResult=late.promise;
  const pending=f.c.discover(); await drain(); f.c.clear(); await pending;
  late.resolve({ ok:false,error:{ kind:'rate-limited',status:429,retryAfterMs:900000 } }); await drain();
  f.c.setCredentials(credentials); f.c.start(); f.accountResult=undefined;
  assert.notEqual((await f.c.discover()).reason,'cooldown');
});
test('account UUID change invalidates all devices; fallback ID does not replace trusted provenance',async()=>{
  const f=fixture(); await f.begin(); f.account={ id:'FALLBACK',identitySource:'id' };
  await f.c.discover(); assert.equal(f.lifecycles.length,1);
  f.account={ id:'DIFFERENT_UUID',identitySource:'uuid' }; await f.c.discover();
  assert.equal(f.c.getStatus().phase,'attention-required'); assert.equal(f.c.getStatus().devices,0);
});
test('initial fallback account never grants MQTT',async()=>{
  const f=fixture(); f.account.identitySource='id'; await f.begin(); assert.equal(f.lifecycles.length,0);
});
test('MQTT attention remains diagnostic and rediscovery does not manufacture token recovery',async()=>{
  const f=fixture(); await f.begin();
  f.lifecycles[0].options.onStatus({ phase:'attention-required',connected:false,error:{ kind:'authentication-refused',private:'SYNTHETIC' } });
  await f.c.discover(); assert.equal(f.lifecycles.length,1); assert.equal(f.lifecycles[0].starts,1);
  assert.equal(f.c.getStatus().phase,'attention-required'); assert.doesNotMatch(JSON.stringify(f.c.getStatus()),/SYNTHETIC/);
});
for(const callback of [()=>{
  throw new Error('SYNTHETIC');
},()=>Promise.reject(new Error('SYNTHETIC'))]) {
  test('observer failures do not corrupt ownership',async()=>{
    const f=fixture({ observer:callback }); await f.begin(); assert.equal(f.c.getStatus().devices,1);
  });
}
test('reentrant observer shutdown prevents subsequent GETs',async()=>{
  const f=fixture({ observer:(s,f)=>{
    if(s.phase==='discovering'){
      f.c.stop();
    }
  } });
  await f.begin(); assert.equal(f.calls.includes('account'),false); assert.equal(f.c.getStatus().phase,'stopped');
});
test('reentrant readiness invalidation suppresses first message',async()=>{
  const f=fixture({ observer:(s,f)=>{
    if(s.connections.some(c=>c.status.connected)){
      f.c.invalidate();
    }
  } });
  await f.begin(); f.message(); assert.equal(f.c.getDevice('SYNTHETIC_A'),undefined);
});
test('oversized initial plan creates no lifecycle and does not truncate',async()=>{
  const f=fixture(); f.boxes=Array.from({ length:101 },(_,i)=>box('BOX'+i)); await f.begin(); assert.equal(f.lifecycles.length,0);
});
test('definitive authentication failure requires deliberate clear',async()=>{
  const f=fixture(); f.authResult={ ok:false,error:{ kind:'http',status:401,oauthError:'invalid_grant' } };
  await f.begin(); assert.equal(f.c.getStatus().phase,'attention-required');
  assert.equal(f.c.setCredentials({ ...credentials,password:'OTHER' }).ok,false);
  f.c.clear(); f.authResult=undefined; f.advance(30000); await f.begin(); assert.equal(f.c.getStatus().devices,1);
});
test('actual 5B callback ordering delivers first buffered state before promise settlement',async()=>{
  const f=fixture({ options:{ lifecycleFactory:options=>createMqttLifecycle({ ...options,jitter:()=>0.5,
    transportFactory:callbacks=>({ getStatus:()=>({ phase:'idle' }),close(){},connect:async()=>{
      callbacks.onStatus({ phase:'ready' });
      callbacks.onMessage({ routeId:'SYNTHETIC_A',topic:'external/toniebox/SYNTHETIC_A_MAC/volume/state',
        payload:new TextEncoder().encode('{"level":7}'),retained:true,qos:1,duplicate:false,receivedAtMs:1000 });
      return { ok:true };
    } }) }) } });
  await f.begin(); await drain(); assert.equal(f.c.getDevice('SYNTHETIC_A').state.topics['volume/state'].value.level,7);
});
test('public snapshots are detached and contain no private identifiers',async()=>{
  const f=fixture(); await f.begin(); const status=f.c.getStatus(); status.connections[0].status.phase='stopped';
  assert.equal(f.c.getStatus().phase,'connected'); assert.doesNotMatch(JSON.stringify(f.notices),/SYNTHETIC/);
  f.c.stop(); f.c.stop(); assert.equal(f.c.setCredentials(credentials).reason,'stopped'); assert.equal(f.jobs.size,0);
});

for (const factory of [() => {
  throw new Error('SYNTHETIC_PRIVATE');
}, () => ({})]) {
  test('factory contract failure terminates context and releases token timers', async () => {
    const f = fixture({ options: { lifecycleFactory: factory } });
    await f.begin();
    assert.equal(f.c.getStatus().phase, 'attention-required');
    assert.equal(f.c.getStatus().devices, 0);
    assert.equal(f.jobs.size, 0);
    assert.doesNotMatch(JSON.stringify(f.c.getStatus()), /SYNTHETIC/);
  });
}
test('invalid clock fails safely without dispatching discovery', async () => {
  const f = fixture({ options: { clock: { now: () => ({ monotonicMs: NaN, wallMs: 0 }) } } });
  await f.begin();
  assert.equal(f.calls.length, 0);
  assert.equal(f.c.getStatus().phase, 'attention-required');
});
test('invalid credential replacement does not revoke a healthy context', async () => {
  const f = fixture(); await f.begin();
  assert.equal(f.c.setCredentials({ username:'',password:'bad' }).reason, 'invalid-input');
  assert.equal(f.lifecycles[0].stops, 0);
});
test('scheduler failure is contained by existing token/discovery components', async () => {
  const f = fixture({ options: { scheduler: { schedule() {
    throw new Error('SYNTHETIC');
  } } } });
  const result = await f.begin();
  assert.equal(result.ok, false);
  assert.equal(f.lifecycles.length, 0);
  assert.doesNotMatch(JSON.stringify(f.c.getStatus()), /SYNTHETIC/);
});

for (const terminal of [false, true]) {
  test('rejected stale readiness cannot restore public connection status: ' + terminal, async () => {
    const f = fixture(); await f.begin(); f.message();
    const lifecycle = f.lifecycles[0];
    lifecycle.options.onStatus(terminal
      ? { phase: 'attention-required', connected: false, error: { kind: 'authentication-refused' } }
      : { phase: 'waiting-retry', connected: false, retryAfterMs: 10000 });
    const status = f.c.getStatus();
    const count = f.notices.length;
    lifecycle.options.onStatus({ phase: 'ready', connected: true, session: terminal ? 2 : 1 });
    f.message(lifecycle, 99);
    assert.deepEqual(f.c.getStatus(), status);
    assert.equal(f.notices.length, count);
    assert.equal(f.c.getDevice('SYNTHETIC_A').state.topics['volume/state'].value.level, 4);
    assert.equal(f.c.getDevice('SYNTHETIC_A').freshness['volume/state'], 'last-known');
    assert.equal(f.lifecycles.length, 1);
  });
}


const modelRule = (product, generation, decision) => ({ product, generation, family: 'unknown', decision,
  protocol: 'ici-seven-state-topics', evidence: 'SYNTHETIC_EXPLICIT_PERMISSION' });
const experimentalPolicy = { rules: [modelRule('SYNTHETIC_MODEL', 'SYNTHETIC_GEN', 'experimental')] };
const experiments = count => Array.from({ length: count }, (_, i) => box('EXP_' + i,
  { product: 'SYNTHETIC_MODEL', generation: 'SYNTHETIC_GEN' }));

for (const count of [4, 5, 101]) {
  test('experimental aggregate admission is all-or-nothing at count ' + count, async () => {
    const f = fixture({ options: { policy: experimentalPolicy } });
    f.boxes = [box(), ...experiments(count)]; await f.begin();
    const accepted = count <= 4;
    assert.equal(f.lifecycles.length, accepted ? 5 : 1);
    assert.equal(f.c.getStatus().experimentalAdmission, accepted ? undefined : 'resource-limit');
    assert.equal(f.c.getStatus().phase, 'connected');
    assert.equal(f.c.getStatus().devices, accepted ? 5 : 1);
    for (const lifecycle of f.lifecycles) {
      assert.equal(lifecycle.starts, 1);
      assert.equal(lifecycle.options.routes.length, 1);
    }
    assert.equal(f.c.getStatus().connections.filter(c => c.lane === 'experimental').length, accepted ? 4 : 0);
    assert.doesNotMatch(JSON.stringify(f.notices), /SYNTHETIC|EXP_/);
    f.c.stop(); assert.equal(f.jobs.size, 0);
    assert.ok(f.lifecycles.every(l => l.stops === 1));
  });
}

test('oversized experimental rediscovery suspends every experiment without disturbing production state', async () => {
  const f = fixture({ options: { policy: experimentalPolicy } });
  f.boxes = [box(), ...experiments(4)]; await f.begin(); f.message();
  const production = f.lifecycles[0], previous = f.lifecycles.slice(1);
  const state = f.c.getDevice('SYNTHETIC_A');
  f.boxes = [box(), ...experiments(5)]; await f.c.discover();
  assert.equal(f.lifecycles.length, 5); assert.equal(production.stops, 0);
  assert.equal(production.starts, 1); assert.deepEqual(f.c.getDevice('SYNTHETIC_A'), state);
  assert.ok(previous.every(l => l.stops === 1));
  assert.equal(f.c.getStatus().experimentalAdmission, 'resource-limit');
  const notices = f.notices.length;
  for (const old of previous) {
    old.options.onStatus({ phase: 'ready', connected: true, session: 2 });
    f.message(old, 99);
  }
  assert.equal(f.notices.length, notices); assert.equal(f.c.getDevice('EXP_0', 'experimental'), undefined);
  await f.c.discover(); assert.equal(f.lifecycles.length, 5);
  f.boxes = [box(), ...experiments(4)]; await f.c.discover();
  assert.equal(f.lifecycles.length, 9); assert.equal(production.stops, 0);
  assert.equal(f.c.getStatus().experimentalAdmission, undefined);
  assert.equal(f.c.getStatus().devices, 5);
  f.c.stop(); assert.ok(f.lifecycles.every(l => l.stops === 1)); assert.equal(f.jobs.size, 0);
});

for (const lane of ['production', 'experimental']) {
  for (const field of ['product', 'generation']) {
    test(lane + ' confirmed ' + field + ' change replaces model authority before new messages', async () => {
      const oldIdentity = { product: 'SYNTHETIC_MODEL', generation: 'SYNTHETIC_GEN' };
      const nextIdentity = { ...oldIdentity, [field]: 'SYNTHETIC_CHANGED' };
      const decision = lane === 'production' ? 'validated' : 'experimental';
      const policy = { rules: [modelRule(oldIdentity.product, oldIdentity.generation, decision),
        modelRule(nextIdentity.product, nextIdentity.generation, decision)] };
      const f = fixture({ options: { policy } });
      f.boxes = [box(undefined, oldIdentity)]; await f.begin(); f.message();
      const old = f.lifecycles[0];
      const stop = old.stop.bind(old);
      old.stop = () => {
        stop(); old.options.onStatus({ phase: 'ready', connected: true, session: 2 }); f.message(old, 99);
      };
      f.boxes = [box(undefined, nextIdentity)]; await f.c.discover();
      assert.equal(old.stops, 1); assert.equal(f.lifecycles.length, 2);
      assert.deepEqual(f.c.getDevice('SYNTHETIC_A', lane).state.identity,
        box(undefined, nextIdentity));
      assert.deepEqual(f.c.getDevice('SYNTHETIC_A', lane).state.topics, {});
      f.message(f.lifecycles[1], 7);
      const state = f.c.getDevice('SYNTHETIC_A', lane), status = f.c.getStatus(), notices = f.notices.length;
      old.options.onStatus({ phase: 'attention-required', connected: false, error: { kind: 'authentication-refused' } });
      f.message(old, 99);
      assert.deepEqual(f.c.getDevice('SYNTHETIC_A', lane), state);
      assert.equal(state.state.topics['volume/state'].value.level, 7);
      assert.deepEqual(f.c.getStatus(), status); assert.equal(f.notices.length, notices);
      await f.c.discover(); assert.equal(f.lifecycles.length, 2); assert.equal(f.lifecycles[1].starts, 1);
    });
  }
}

for (const metadata of [{ product: undefined }, { generation: undefined }, { features: undefined }, { features: [] }]) {
  test('optional metadata loss retains trusted production identity: ' + Object.keys(metadata)[0] + JSON.stringify(metadata), async () => {
    const f = fixture(); await f.begin(); f.message();
    const state = f.c.getDevice('SYNTHETIC_A');
    f.boxes = [box(undefined, metadata)]; await f.c.discover();
    assert.equal(f.lifecycles.length, 1); assert.equal(f.lifecycles[0].stops, 0);
    assert.deepEqual(f.c.getDevice('SYNTHETIC_A'), state);
    assert.equal(f.c.getStatus().authority, 'last-known');
  });
}

for (const lane of ['production', 'experimental']) {
  test(lane + ' unapproved new model cannot inherit previous compatibility authority', async () => {
    const f = fixture({ options: { policy: { rules: [modelRule('SYNTHETIC_MODEL', 'SYNTHETIC_GEN',
      lane === 'production' ? 'validated' : 'experimental')] } } });
    f.boxes = [box(undefined, { product: 'SYNTHETIC_MODEL', generation: 'SYNTHETIC_GEN' })]; await f.begin();
    f.boxes = [box(undefined, { product: 'UNAPPROVED_MODEL', generation: 'SYNTHETIC_GEN' })]; await f.c.discover();
    assert.equal(f.lifecycles[0].stops, 1); assert.equal(f.lifecycles.length, 1);
    assert.equal(f.c.getDevice('SYNTHETIC_A', lane), undefined);
  });
}


async function finishRetry(f, pending) {
  await drain();
  const job = [...f.jobs].find(j => j.ms === 1000);
  if (job) {
    f.advance(1000); job.fn();
  }
  return pending;
}
for (const count of [0, 1]) {
  test('recovery complete discovery including empty: ' + count, async () => {
    const f = fixture(); f.boxes = count ? [box()] : [];
    assert.deepEqual((await f.begin()).recovery, { disposition: 'none', reason: 'complete', coverage: 'complete' });
  });
}
test('recovery successful incomplete enumeration is not an automatic retry', async () => {
  const f = fixture(); f.boxesResult = { ...ok([box()]), diagnostics: { ...diagnostics, continuationDetected: true } };
  const result = await f.begin(); assert.equal(result.ok, true);
  assert.deepEqual(result.recovery, { disposition: 'none', reason: 'incomplete', coverage: 'partial' });
});
for (const error of [{ kind: 'transport' }, { kind: 'timeout' },
  ...[408, 500, 502, 503, 504].map(status => ({ kind: 'http', status }))]) {
  test('recovery transient ' + JSON.stringify(error), async () => {
    const f = fixture(); f.accountResult = { ok: false, error };
    const result = await finishRetry(f, f.begin());
    assert.equal(result.recovery.disposition, 'retry'); assert.equal(result.recovery.reason, 'transient');
    assert.equal(result.recovery.coverage, 'unknown'); assert.equal(result.reason, 'discovery');
  });
}
for (const status of [429, 503]) {
  for (const delay of [undefined, 120000]) {
    test('recovery HTTP cooldown ' + status + '/' + delay, async () => {
      const f = fixture(); f.accountResult = { ok: false, error: { kind: status === 429 ? 'rate-limited' : 'http', status,
        ...(delay === undefined ? {} : { retryAfterMs: delay }) } };
      const result = await finishRetry(f, f.begin());
      assert.equal(result.recovery.disposition, 'retry');
      assert.equal(result.recovery.minimumRetryDelayMs, delay ?? (status === 429 ? 60000 : undefined));
      if (delay || status === 429) {
        const next = await f.c.discover(); assert.equal(next.reason, 'cooldown');
        assert.equal(next.recovery.minimumRetryDelayMs, delay ?? 60000);
      }
    });
  }
}
test('recovery observed cooldown survives exact discovery deadline', async () => {
  const f = fixture(), late = deferred(); f.accountResult = late.promise;
  const pending = f.begin(); await drain(); f.advance(60000);
  late.resolve({ ok: false, error: { kind: 'rate-limited', status: 429, retryAfterMs: 120000 } });
  const result = await pending;
  assert.equal(result.ok, false); assert.equal(result.recovery.disposition, 'retry');
  assert.equal(result.recovery.minimumRetryDelayMs, 120000);
  assert.equal((await f.c.discover()).recovery.minimumRetryDelayMs, 120000);
});
for (const [error, reason] of [[{ kind: 'unauthorized', status: 401 }, 'authentication'],
  [{ kind: 'forbidden', status: 403 }, 'permission'], [{ kind: 'invalid-response' }, 'invalid-response'],
  [{ kind: 'http', status: 400 }, 'dependency']]) {
  test('recovery nonretryable ' + reason, async () => {
    const f = fixture(); f.accountResult = { ok: false, error };
    const result = await f.begin(); assert.equal(result.recovery.disposition, 'attention');
    assert.equal(result.recovery.reason, reason);
  });
}
for (const status of [401, 429]) {
  test('recovery respects terminal token attention including auth rate limiting: ' + status, async () => {
    const f = fixture(); f.authResult = { ok: false, error: { kind: 'http', status, oauthError: 'invalid_grant' } };
    const result = await f.begin(); assert.equal(result.recovery.disposition, 'attention');
    assert.equal(result.recovery.reason, 'authentication'); assert.equal(f.calls.includes('account'), false);
  });
}
test('recovery temporary authentication backoff does not clear credentials', async () => {
  const f = fixture(); f.authResult = { ok: false, error: { kind: 'transport' } };
  const result = await f.begin(); assert.equal(result.recovery.disposition, 'retry');
  assert.equal(result.recovery.minimumRetryDelayMs, 30000);
  assert.equal((await f.c.discover()).recovery.minimumRetryDelayMs, 30000);
  assert.equal(f.calls.filter(c => c === 'login').length, 1);
});
for (const action of ['clear', 'invalidate', 'stop', 'replace', 'cancel']) {
  test('recovery abandoned operation ' + action, async () => {
    const f = fixture(), late = deferred(), signal = new AbortController(); f.accountResult = late.promise;
    f.c.setCredentials(credentials); f.c.start();
    const pending = f.c.discover({ signal: signal.signal }); await drain();
    if (action === 'replace') {
      f.c.setCredentials({ ...credentials, password: 'SYNTHETIC_REPLACEMENT' });
    } else if (action === 'cancel') {
      signal.abort();
    } else {
      f.c[action]();
    }
    const result = await pending; assert.equal(result.recovery.disposition, 'none');
    late.resolve(ok(f.account)); await drain();
    if (action !== 'cancel') {
      assert.equal(f.lifecycles.length, 0);
    }
  });
}
test('recovery metadata is detached per shared waiter and private', async () => {
  const f = fixture(), late = deferred(); f.accountResult = late.promise;
  f.c.setCredentials(credentials); f.c.start(); const a = f.c.discover(), b = f.c.discover();
  late.resolve(ok(f.account)); const [one, two] = await Promise.all([a, b]);
  one.recovery.coverage = 'unknown'; assert.equal(two.recovery.coverage, 'complete');
  assert.doesNotMatch(JSON.stringify(two), /SYNTHETIC|token|macAddress|household/i);
});
test('recovery malformed dependency is attention without private error data', async () => {
  const f = fixture(); f.accountResult = { private: 'SYNTHETIC_SECRET' };
  const result = await f.begin(); assert.equal(result.recovery.disposition, 'attention');
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC/);
});
test('recovery partial transient failure retains authorised production', async () => {
  const f = fixture(); await f.begin(); f.message(); const old = f.lifecycles[0];
  f.boxesResult = { ok: false, error: { kind: 'transport' } };
  const result = await finishRetry(f, f.c.discover());
  assert.equal(result.recovery.disposition, 'retry'); assert.equal(result.recovery.coverage, 'partial');
  assert.equal(old.stops, 0); assert.equal(f.lifecycles.length, 1);
  assert.equal(f.c.getDevice('SYNTHETIC_A').state.topics['volume/state'].value.level, 4);
});

for (const lifetime of [300, 40]) {
  test('recovery ' + (lifetime === 300 ? 'deadline' : 'token-expired') + ' without retry loop', async () => {
    const f = fixture(), late = deferred();
    f.authResult = { ok: true, tokens: { accessToken: 'SYNTHETIC_ACCESS', refreshToken: 'SYNTHETIC_REFRESH',
      tokenType: 'Bearer', expiresInSeconds: lifetime } };
    f.accountResult = late.promise; const pending = f.begin(); await drain();
    const job = [...f.jobs].find(j => j.ms === (lifetime === 300 ? 60000 : 39000));
    assert.ok(job); f.advance(job.ms); job.fn();
    const result = await pending; assert.equal(result.recovery.disposition, 'retry');
    assert.equal(result.recovery.reason, lifetime === 300 ? 'deadline' : 'token-expired');
    late.resolve(ok(f.account)); await drain(); assert.equal(f.calls.includes('households'), false);
  });
}
for (const delay of [NaN, Infinity, -1, 10000000000]) {
  test('recovery validates delay without timer truncation: ' + delay, async () => {
    const f = fixture(); f.accountResult = { ok: false, error: { kind: 'rate-limited', status: 429, retryAfterMs: delay } };
    const result = await f.begin();
    assert.equal(result.recovery.minimumRetryDelayMs, delay === 10000000000 ? delay : 60000);
  });
}

// Commissioning observers never receive private fixtures or authority objects.
test('commissioning disabled by default and opt-in preserves operational results', async () => {
  const events = [];
  const a = fixture(), b = fixture({ options: { onCommissioning: e => events.push(e) } });
  assert.deepEqual(await a.begin(), await b.begin()); a.message(); b.message(); await drain();
  assert.deepEqual(a.calls, b.calls); assert.deepEqual(a.c.getStatus(), b.c.getStatus());
  assert.deepEqual(a.c.getDevice('SYNTHETIC_A'), b.c.getDevice('SYNTHETIC_A'));
  assert.equal(a.lifecycles.length, b.lifecycles.length);
  assert.equal(events.find(e => e.kind === 'discovery').tb2Candidates, 1);
  assert.doesNotMatch(JSON.stringify(events), /SYNTHETIC|external|password|accessToken|refreshToken/);
});
test('commissioning counts receipt, rejection, unchanged application and retained/live separately', async () => {
  const events = []; const f = fixture({ options: { onCommissioning: e => events.push(e) } }); await f.begin();
  f.message(); f.message();
  const send = (payload, retained = false, topic = 'volume/state') => f.lifecycles[0].options.onMessage({
    routeId: 'SYNTHETIC_A', topic: 'external/toniebox/SYNTHETIC_A_MAC/' + topic,
    payload: new TextEncoder().encode(payload), session: 1, retained, duplicate: false, qos: 1, receivedAtMs: 1000,
  });
  send('{"level":5}'); send('not-json'); send('{}', false, 'unknown-private-topic'); await drain();
  const e = events.filter(e => e.kind === 'messages').at(-1);
  assert.equal(e.received, 5); assert.equal(e.accepted, 3); assert.equal(e.rejected, 2);
  assert.equal(e.unchanged, 1); assert.equal(e.changed, 2); assert.equal(e.retained, 2); assert.equal(e.live, 3);
  assert.equal(e.coverage.volume, 4); assert.equal(e.acceptedCoverage.volume, 3);
  assert.equal(Object.keys(e.coverage).length, 7);
  assert.equal(events.filter(e => e.kind === 'messages')[2].evidence.volumeLevel, 5);
  assert.doesNotMatch(JSON.stringify(events), /unknown-private-topic|not-json|SYNTHETIC/);
});
for (const mode of ['fallback', 'partial', 'unsupported', 'empty']) {
  test('commissioning discovery authority accurately reports ' + mode, async () => {
    const events = []; const f = fixture({ options: { onCommissioning: e => events.push(e) } });
    if (mode === 'fallback') {
      f.account.identitySource = 'id';
    }
    if (mode === 'partial') {
      f.boxesResult = { ...ok(f.boxes), diagnostics: { ...diagnostics, continuationDetected: true } };
    }
    if (mode === 'unsupported') {
      f.boxes = [box('SYNTHETIC_A', { product: 'unknown' })];
    }
    if (mode === 'empty') {
      f.boxes = [];
    }
    await f.begin(); await drain(); const e = events.find(e => e.kind === 'discovery');
    assert.equal(e.productionRoutes, 0); assert.equal(f.lifecycles.length, 0);
    assert.equal(e.provenance, mode === 'fallback' ? 'unverified' : 'uuid');
    assert.equal(e.coverage, mode === 'partial' ? 'partial' : 'complete');
    assert.equal(e.households, 1); assert.equal(e.devices, mode === 'empty' ? 0 : 1);
    assert.equal(e.tb2Candidates, ['empty','unsupported'].includes(mode) ? 0 : 1);
    if (mode === 'unsupported') {
      assert.equal(e.exclusions['compatibility-unknown'], 1);
    }
  });
}
for (const action of ['stop', 'invalidate', 'clear']) {
  test('commissioning queued and late observations cannot outlive ' + action, async () => {
    const events = []; const f = fixture({ options: { onCommissioning: e => events.push(e) } });
    await f.begin(); await drain(); const old = f.lifecycles[0]; const before = events.length;
    f.message(); f.c[action](); f.message(old); await drain(); assert.equal(events.length, before);
  });
}
test('commissioning stale sessions and repeated readiness are ignored', async () => {
  const events = []; const f = fixture({ options: { onCommissioning: e => events.push(e) } }); await f.begin(); await drain();
  const l = f.lifecycles[0]; l.options.onStatus({ phase:'ready', connected:true, session:1 });
  l.options.onStatus({ phase:'waiting-retry', connected:false });
  l.options.onStatus({ phase:'ready', connected:true, session:2 }); await drain();
  const n = events.length; f.message(l); await drain(); assert.equal(events.length, n);
  assert.equal(events.filter(e => e.kind === 'session').length, 2);
});
for (const observer of [() => {
  throw new Error('SYNTHETIC');
}, () => Promise.reject(new Error('SYNTHETIC'))]) {
  test('commissioning observer failure does not affect state or cleanup', async () => {
    const f = fixture({ options: { onCommissioning: observer } }); await f.begin(); f.message(); await drain();
    assert.equal(f.c.getDevice('SYNTHETIC_A').state.topics['volume/state'].value.level, 4);
    f.c.stop(); assert.equal(f.jobs.size, 0);
  });
}
test('commissioning output is detached and bounded under many messages and rediscoveries', async () => {
  const events = []; const f = fixture({ options: { onCommissioning: e => {
    events.push(globalThis.structuredClone(e)); e.kind = 'mutated';
  } } });
  await f.begin(); for (let i = 0; i < 70000; i++) {
    f.message();
  } await drain();
  assert.ok(events.length < 30);
  for (let i = 0; i < 80; i++) {
    await f.c.discover();
  }
  await drain(); assert.ok(events.length <= 64);
  assert.equal(f.c.getDevice('SYNTHETIC_A').state.topics['volume/state'].value.level, 4);
  assert.equal(f.lifecycles.length, 1);
});
test('commissioning all seven categories use existing parser outcomes without payload disclosure', async () => {
  const events = []; const f = fixture({ options: { onCommissioning: e => events.push(e) } }); await f.begin();
  const values = [['metrics/battery',{ percent:50 }],['online-state',{ onlineState:'connected' }],
    ['metrics/headphones',{ connected:[] }],['settings-applied',{ settingsApplied:false }],
    ['playback/state',{ tonie:'SYNTHETIC_CONTENT', paused:false }],['volume/state',{ level:4 }],
    ['app-reply/bedtime-state',{ stl:{ state:'off' } }]];
  for (const [topic, value] of values) {
    f.lifecycles[0].options.onMessage({ routeId:'SYNTHETIC_A',
      topic:'external/toniebox/SYNTHETIC_A_MAC/'+topic, payload:new TextEncoder().encode(JSON.stringify(value)),
      session:1,retained:true,duplicate:false,qos:1,receivedAtMs:1000 });
  }
  await drain(); const e=events.filter(e=>e.kind==='messages').at(-1);
  assert.deepEqual(Object.values(e.acceptedCoverage),Array(7).fill(1));
  assert.equal(f.c.getDevice('SYNTHETIC_A').playback,'playing');
  assert.doesNotMatch(JSON.stringify(events),/SYNTHETIC|playing/);
});

test('commissioning lane counters are independent and account reset does not replenish output budget', async () => {
  const events = [];
  const policy = { rules: [{ product:'EXPERIMENT', generation:'GEN', family:'unknown', decision:'experimental',
    protocol:'ici-seven-state-topics', evidence:'synthetic' }] };
  const f = fixture({ options: { policy, onCommissioning: e => events.push(e) } });
  f.boxes = [box(), box('EXP', { product:'EXPERIMENT', generation:'GEN' })];
  await f.begin(); f.message();
  f.lifecycles[1].options.onMessage({ routeId:'EXP', topic:'external/toniebox/EXP_MAC/volume/state',
    payload:new TextEncoder().encode('{"level":3}'), session:1, retained:false, duplicate:false, qos:1, receivedAtMs:1000 });
  await drain();
  const messages = events.filter(e => e.kind === 'messages');
  assert.deepEqual(messages.map(e => [e.lane,e.received]), [['production',1],['experimental',1]]);
  const old = f.lifecycles[0];
  f.message(); f.c.clear(); await f.begin(); f.message(old); f.message(f.lifecycles[2]); await drain();
  assert.equal(events.filter(e=>e.kind==='messages').at(-1).received,1);
  // Invalidated queued observations consume budget without delivery. Exhaust the
  // lifetime budget across resets rather than assuming all 64 slots are delivered.
  for (let i=0; i<100; i++) {
    f.c.clear(); await f.begin(); await drain();
  }
  const exhausted = events.length;
  assert.ok(exhausted > messages.length && exhausted <= 64);
  for (let i=0; i<10; i++) {
    f.c.clear(); await f.begin(); await drain();
  }
  assert.equal(events.length, exhausted);
});
test('commissioning failed discovery reports unknown coverage without speculative counts', async () => {
  const events=[]; const f=fixture({ options:{ onCommissioning:e=>events.push(e) } });
  f.accountResult={ ok:false,error:{ kind:'invalid-response' } }; await f.begin(); await drain();
  const e=events.find(e=>e.kind==='discovery');
  assert.equal(e.coverage,'unknown'); assert.equal(e.provenance,'unverified');
  assert.equal(e.devices,0); assert.equal(e.productionRoutes,0); assert.equal(e.tb2Candidates,0);
});
test('commissioning deferred observer reentrancy cannot restore stopped authority', async () => {
  let f; const events=[];
  f=fixture({ options:{ onCommissioning:e=>{
    events.push(e); f.c.stop();
  } } });
  await f.begin(); await drain(); assert.equal(events.length,1);
  assert.equal(f.c.getStatus().phase,'stopped'); assert.equal(f.jobs.size,0);
  for (const l of f.lifecycles) {
    f.message(l);
  }
  await drain(); assert.equal(events.length,1);
});

test('commissioning session establishments count independently per lane and reset with account context', async () => {
  const events = [];
  const policy = { rules: [{ product:'EXPERIMENT', generation:'GEN', family:'unknown', decision:'experimental',
    protocol:'ici-seven-state-topics', evidence:'synthetic' }] };
  const f = fixture({ options: { policy, onCommissioning: e => events.push(e) } });
  f.boxes = [box(), box('EXP', { product:'EXPERIMENT', generation:'GEN' })];
  await f.begin(); await drain();
  const sessions = () => events.filter(e => e.kind === 'session').map(e => [e.lane, e.established]);
  assert.deepEqual(sessions(), [['production',1],['experimental',1]]);
  const reconnect = (l, session) => {
    l.options.onStatus({ phase:'waiting-retry', connected:false });
    l.options.onStatus({ phase:'ready', connected:true, session });
  };
  reconnect(f.lifecycles[1], 2); await drain();
  reconnect(f.lifecycles[0], 2); await drain();
  assert.deepEqual(sessions(), [['production',1],['experimental',1],['experimental',2],['production',2]]);
  reconnect(f.lifecycles[0], 3); reconnect(f.lifecycles[1], 3);
  f.c.clear(); f.advance(30000); await f.begin(); await drain();
  assert.deepEqual(sessions().slice(-2), [['production',1],['experimental',1]]);
  assert.equal(sessions().length, 6); // Queued old-context establishments never escape.
  for (let i=0; i<100; i++) {
    f.c.clear(); await f.begin(); await drain();
  }
  const exhausted = events.length; assert.ok(exhausted <= 64);
  f.c.clear(); await f.begin(); await drain(); assert.equal(events.length, exhausted);
});

for (const phase of ['waiting-retry', 'attention-required']) {
  test('commissioning post-ready lifecycle observation: ' + phase, async () => {
    const events=[]; const f=fixture({ options:{ onCommissioning:e=>events.push(e) } }); await f.begin(); await drain();
    const status={ phase, connected:false, error:{ kind:'transport', tokenFailure:'backoff', private:'SYNTHETIC_SECRET' } };
    for(let i=0;i<100;i++) {
      f.lifecycles[0].options.onStatus(status);
    }
    await drain(); const observed=events.filter(e=>e.kind==='lifecycle');
    assert.deepEqual(observed,[{ kind:'lifecycle',lane:'production',previouslyReady:true,phase,failure:'transport' }]);
    assert.equal(f.c.getStatus().connections[0].status.phase,phase);
    assert.doesNotMatch(JSON.stringify(events),/SYNTHETIC|private/);
  });
}
for (const error of [{ kind:'token',tokenFailure:'authentication-failed' }, { kind:'token',tokenFailure:'PRIVATE' },
  { kind:'PRIVATE',tokenFailure:'backoff' }, undefined]) {
  test('commissioning initial failure uses only existing sanitised categories ' + JSON.stringify(error), async () => {
    const events=[];
    const f=fixture({ options:{ onCommissioning:e=>events.push(e), lifecycleFactory:o=>({
      getStatus:()=>({ phase:'idle',connected:false }),stop(){},start(){
        o.onStatus({ phase:'attention-required',connected:false,error });
      },
    }) } });
    await f.begin(); await drain(); const event=events.find(e=>e.kind==='lifecycle');
    assert.equal(event.previouslyReady,false); assert.equal(event.phase,'attention-required');
    assert.equal(event.failure,error?.kind==='token'?'token':undefined);
    assert.equal(event.tokenFailure,error?.tokenFailure==='authentication-failed'?'authentication-failed':undefined);
    assert.doesNotMatch(JSON.stringify(events),/PRIVATE|SYNTHETIC/);
  });
}
test('commissioning lifecycle lanes stay separate and obsolete transitions never publish', async () => {
  const events=[]; const policy={ rules:[{ product:'EXPERIMENT',generation:'GEN',family:'unknown',decision:'experimental',
    protocol:'ici-seven-state-topics',evidence:'synthetic' }] };
  const f=fixture({ options:{ policy,onCommissioning:e=>events.push(e) } });
  f.boxes=[box(),box('EXP',{ product:'EXPERIMENT',generation:'GEN' })]; await f.begin(); await drain();
  const failure={ phase:'attention-required',connected:false,error:{ kind:'authentication-refused' } };
  f.lifecycles[1].options.onStatus(failure); await drain();
  assert.equal(events.find(e=>e.kind==='lifecycle').lane,'experimental');
  assert.equal(f.c.getStatus().connections.find(c=>c.lane==='production').status.phase,'ready');
  const n=events.length; f.lifecycles[0].options.onStatus(failure); f.c.clear(); await drain();
  f.lifecycles[0].options.onStatus(failure); await drain(); assert.equal(events.length,n);
});
test('commissioning lifecycle budget, supersession and observer exceptions are contained', async () => {
  let attempts=0;const f=fixture({ options:{ onCommissioning:()=>{
    attempts++;throw Error('SYNTHETIC');
  } } });
  await f.begin();await drain();const l=f.lifecycles[0];const n=attempts;
  l.options.onStatus({ phase:'waiting-retry',connected:false,error:{ kind:'transport' } });
  l.options.onStatus({ phase:'ready',connected:true,session:2 });await drain();assert.equal(attempts,n+1);
  for(let i=0;i<100;i++) {
    l.options.onStatus({ phase:'waiting-retry',connected:false,error:{ kind:i%2?'transport':'timeout' } });await drain();
  }
  assert.ok(attempts<=64);assert.equal(f.c.getStatus().connections[0].status.phase,'waiting-retry');
  f.c.stop();const stopped=attempts;l.options.onStatus({ phase:'attention-required',connected:false });await drain();
  assert.equal(attempts,stopped);assert.equal(f.jobs.size,0);
});


test('shared real token manager renews production and experimental slots without discovery or rebinding', async () => {
  const events = [], transports = [], slots = []; let serial = 0, logins = 0, refreshes = 0;
  const grant = () => ({ ok: true, tokens: { accessToken: 'SYNTHETIC_' + (++serial), refreshToken: 'SYNTHETIC_REFRESH_' + serial,
    tokenType: 'Bearer', expiresInSeconds: 300 } });
  let f;
  f = fixture({ options: { policy: experimentalPolicy, onCommissioning: e => events.push(e), authClient: {
    login: async () => {
      logins++; return grant();
    }, refresh: async () => {
      refreshes++; return grant();
    },
  }, lifecycleFactory: options => {
    slots.push(options);
    return createMqttLifecycle({ ...options, jitter: () => 0.5, transportFactory: callbacks => {
      const t = { callbacks, closed: false, getStatus: () => ({ phase: 'idle' }), close() {
        this.closed = true;
      },
      async connect(auth, routes) {
        this.auth = auth; this.routes = routes;
        assert.ok(transports.filter(p => p !== this && p.routes?.[0].routeId === routes[0].routeId).every(p => p.closed));
        callbacks.onStatus({ phase: 'ready' });
        callbacks.onMessage({ routeId: routes[0].routeId, topic: 'external/toniebox/' + routes[0].macAddress + '/volume/state',
          payload: new TextEncoder().encode('{"level":7}'), retained: true, duplicate: false, qos: 1, receivedAtMs: serial * 1000 });
        return { ok: true };
      } };
      transports.push(t); return t;
    } });
  } } });
  f.boxes = [box(), ...experiments(1)]; await f.begin(); await drain();
  for (let n = 2; n <= 4; n++) {
    const old = transports.slice(); const renewal = [...f.jobs].find(j => j.ms === 240000); assert.ok(renewal);
    f.advance(240000); f.jobs.delete(renewal); renewal.fn(); await drain();
    assert.equal(slots.length, 2); assert.equal(transports.length, n * 2);
    const device = f.c.getDevice('SYNTHETIC_A');
    assert.equal(device.state.topics['volume/state'].session, n); assert.equal(device.freshness['volume/state'], 'retained');
    old[0].callbacks.onMessage({ routeId: 'SYNTHETIC_A', topic: 'external/toniebox/SYNTHETIC_A_MAC/volume/state',
      payload: new TextEncoder().encode('{"level":99}'), retained: false, duplicate: false, qos: 1, receivedAtMs: 999999 });
    assert.equal(f.c.getDevice('SYNTHETIC_A').state.topics['volume/state'].value.level, 7);
  }
  assert.equal(logins, 1); assert.equal(refreshes, 3); assert.deepEqual(f.calls, ['account', 'households', 'boxes']);
  assert.equal(events.filter(e => e.kind === 'renewal' && e.grant === 'refresh' && e.outcome === 'success').length, 3);
  assert.equal(events.filter(e => e.kind === 'replacement' && e.phase === 'ready').length, 6);
  assert.doesNotMatch(JSON.stringify([f.c.getStatus(), events]), /SYNTHETIC|accessToken|refreshToken|revision/);
  f.c.stop(); assert.ok(transports.every(t => t.closed)); assert.equal(f.jobs.size, 0);
});

test('commissioning refusal metadata is narrowly projected and stale transitions remain suppressed', async () => {
  const events = []; const f = fixture({ options: { onCommissioning: e => events.push(e) } }); await f.begin();
  const l = f.lifecycles[0];
  l.options.onStatus({ phase: 'waiting-retry', connected: false, error: {
    kind: 'authentication-refused', origin: 'disconnect', reasonCode: 135, message: 'SYNTHETIC_SECRET', packet: { private: true },
  } }); await drain();
  const event = events.filter(e => e.kind === 'lifecycle').at(-1);
  assert.equal(event.origin, 'disconnect'); assert.equal(event.reasonCode, 135);
  assert.doesNotMatch(JSON.stringify(events), /SYNTHETIC|packet|message/);
  const before = events.length;
  l.options.onStatus({ phase: 'connecting', connected: false, replacement: 'proactive' });
  f.c.stop(); await drain(); assert.equal(events.length, before);
});

// Production presentation contract: private inventory, identifier-free refresh hints.
function productionFixture(options = {}) {
  const changes = [];
  const f = fixture({ options: { ...options, onProductionChange: event => changes.push(event) } });
  return Object.assign(f, { changes });
}
function productionMessage(f, patch = {}, lifecycle = f.lifecycles[0]) {
  lifecycle.options.onMessage({ routeId: 'SYNTHETIC_A', topic: 'external/toniebox/SYNTHETIC_A_MAC/volume/state',
    payload: new TextEncoder().encode('{"level":4}'), receivedAtMs: 1000, session: 1, retained: true, duplicate: false, qos: 1, ...patch });
}

test('production contract: inert empty inventory and no construction notifications', async () => {
  const f = productionFixture(); await drain();
  assert.deepEqual(f.c.getProductionInventory(), { authority: 'none', devices: [] });
  f.c.setCredentials(credentials); await drain();
  assert.deepEqual(f.c.getProductionInventory(), { authority: 'none', devices: [] });
  assert.deepEqual(f.changes, []); assert.deepEqual(f.calls, []); assert.equal(f.jobs.size, 0);
});

test('production contract: detached frozen inventory uses approved identity and optional name only', async () => {
  const f = productionFixture(); f.boxes = [box(undefined, { name: 'SYNTHETIC_NAME' })]; await f.begin(); await drain();
  const inventory = f.c.getProductionInventory();
  assert.deepEqual(inventory, { authority: 'current', accountUuid: 'SYNTHETIC_ACCOUNT', identitySource: 'uuid',
    devices: [{ routeId: 'SYNTHETIC_A', macAddress: 'SYNTHETIC_A_MAC', displayName: 'SYNTHETIC_NAME' }] });
  assert.ok(Object.isFrozen(inventory)); assert.ok(Object.isFrozen(inventory.devices)); assert.ok(Object.isFrozen(inventory.devices[0]));
  assert.throws(() => {
    inventory.devices[0].routeId = 'OTHER';
  }, TypeError);
  const second = f.c.getProductionInventory(); assert.notEqual(second, inventory); assert.notEqual(second.devices[0], inventory.devices[0]);
  f.boxes[0].name = 'MUTATED'; assert.equal(f.c.getProductionInventory().devices[0].displayName, 'SYNTHETIC_NAME');
  assert.ok(f.changes.some(e => e.reasons.includes('inventory')));
});

test('production contract: multiple routes share account authority and exclude experimental inventory and events', async () => {
  const f = productionFixture({ policy: experimentalPolicy }); f.boxes = [box(), box('SYNTHETIC_B'), ...experiments(1)];
  await f.begin(); await drain();
  assert.deepEqual(f.c.getProductionInventory().devices.map(d => d.routeId), ['SYNTHETIC_A', 'SYNTHETIC_B']);
  const before = f.changes.length; const experimental = f.lifecycles[1];
  productionMessage(f, { routeId: 'EXP_0', topic: 'external/toniebox/EXP_0_MAC/volume/state' }, experimental);
  assert.equal(f.c.getDevice('EXP_0', 'experimental').state.topics['volume/state'].value.level, 4);
  experimental.options.onStatus({ phase: 'waiting-retry', connected: false }); await drain();
  assert.equal(f.changes.length, before); assert.equal(f.c.getProductionInventory().devices.length, 2);
});

test('production contract: an experimental-only account exposes no production inventory', async () => {
  const f = productionFixture({ policy: experimentalPolicy }); f.boxes = experiments(1); await f.begin(); await drain();
  assert.equal(f.lifecycles.length, 1); assert.deepEqual(f.c.getProductionInventory(), { authority: 'none', devices: [] });
  assert.deepEqual(f.changes, []);
});

for (const mode of ['partial', 'fallback', 'unsupported']) {
  test('production contract: initial ' + mode + ' evidence cannot authorise inventory', async () => {
    const f = productionFixture();
    if (mode === 'partial') {
      f.boxesResult = { ...ok([box()]), diagnostics: { ...diagnostics, rejectedEntries: 1 } };
    } else if (mode === 'fallback') {
      f.account.identitySource = 'id';
    } else {
      f.boxes = [box(undefined, { features: [] })];
    }
    await f.begin(); await drain();
    assert.deepEqual(f.c.getProductionInventory(), { authority: 'none', devices: [] }); assert.equal(f.lifecycles.length, 0);
  });
}

test('production contract: partial rediscovery retains prior authority without speculative additions or restarts', async () => {
  const f = productionFixture(); await f.begin(); await drain(); const prior = f.c.getProductionInventory();
  f.boxesResult = { ...ok([box('NEW')]), diagnostics: { ...diagnostics, rejectedEntries: 1 } };
  await f.c.discover(); await drain(); const retained = f.c.getProductionInventory();
  assert.equal(retained.authority, 'last-known'); assert.deepEqual(retained.devices, prior.devices);
  assert.equal(retained.accountUuid, prior.accountUuid); assert.equal(f.lifecycles.length, 1); assert.equal(f.lifecycles[0].stops, 0);
  assert.ok(f.changes.at(-1).reasons.includes('inventory'));
  const count = f.changes.length; await f.c.discover(); await drain(); assert.equal(f.changes.length, count);
});

test('production contract: unchanged rediscovery is silent and definitive removal withdraws inventory', async () => {
  const f = productionFixture(); await f.begin(); await drain(); const count = f.changes.length;
  await f.c.discover(); await drain(); assert.equal(f.changes.length, count);
  f.boxes = []; await f.c.discover(); await drain();
  assert.deepEqual(f.c.getProductionInventory(), { authority: 'none', devices: [] });
  assert.deepEqual(f.changes.at(-1).reasons, ['inventory']); assert.equal(f.lifecycles[0].stops, 1);
  productionMessage(f); await drain(); assert.equal(f.changes.length, count + 1);
});

test('production contract: changed and unchanged accepted messages both refresh committed backend observations', async () => {
  const f = productionFixture(); await f.begin(); await drain(); f.changes.length = 0;
  productionMessage(f); assert.equal(f.changes.length, 0); await drain();
  assert.deepEqual(f.changes, [{ reasons: ['observation'] }]);
  const first = f.c.getDevice('SYNTHETIC_A');
  productionMessage(f, { receivedAtMs: 2000, duplicate: true }); await drain();
  assert.equal(f.changes.length, 2); const second = f.c.getDevice('SYNTHETIC_A');
  assert.deepEqual(second.state.topics['volume/state'].value, first.state.topics['volume/state'].value);
  assert.equal(second.state.topics['volume/state'].receivedAtMs, 2000);
  productionMessage(f, { retained: false, receivedAtMs: 3000 }); await drain();
  assert.equal(f.changes.length, 3); assert.equal(f.c.getDevice('SYNTHETIC_A').freshness['volume/state'], 'observed');
  assert.equal(first.freshness['volume/state'], 'retained');
});

test('production contract: disconnection and new session refresh freshness without losing last-known values', async () => {
  const f = productionFixture(); await f.begin(); productionMessage(f); await drain(); f.changes.length = 0;
  const l = f.lifecycles[0]; l.options.onStatus({ phase: 'waiting-retry', connected: false }); await drain();
  assert.deepEqual(f.changes, [{ reasons: ['transport'] }]);
  assert.equal(f.c.getDevice('SYNTHETIC_A').freshness['volume/state'], 'last-known');
  l.options.onStatus({ phase: 'ready', connected: true, session: 2 }); await drain();
  assert.equal(f.changes.length, 2); assert.equal(f.c.getDevice('SYNTHETIC_A').freshness['volume/state'], 'last-known');
  productionMessage(f, { session: 2, receivedAtMs: 2000 }); await drain();
  assert.equal(f.changes.length, 3); assert.equal(f.c.getDevice('SYNTHETIC_A').freshness['volume/state'], 'retained');
  assert.equal(f.c.getDevice('SYNTHETIC_A').state.topics['volume/state'].value.level, 4);
  l.options.onStatus({ phase: 'ready', connected: true, session: 2 });
  l.options.onStatus({ phase: 'ready', connected: true, session: 1 }); productionMessage(f); await drain();
  assert.equal(f.changes.length, 3);
});

for (const patch of [
  { session: 99 }, { routeId: 'UNKNOWN' }, { topic: 'external/toniebox/WRONG/volume/state' },
  { payload: new TextEncoder().encode('invalid') }, { receivedAtMs: -1 },
]) {
  test('production contract: rejected message cannot notify: ' + Object.keys(patch)[0], async () => {
    const f = productionFixture(); await f.begin(); await drain(); f.changes.length = 0;
    productionMessage(f, patch); await drain(); assert.deepEqual(f.changes, []);
    assert.deepEqual(f.c.getDevice('SYNTHETIC_A').state.topics, {});
  });
}

test('production contract: queued old-session observations are suppressed and same-turn accepted messages coalesce', async () => {
  const f = productionFixture(); await f.begin(); await drain(); f.changes.length = 0;
  for (let i = 0; i < 100; i++) {
    productionMessage(f, { receivedAtMs: 1000 + i });
  }
  await drain(); assert.deepEqual(f.changes, [{ reasons: ['observation'] }]);
  f.changes.length = 0; productionMessage(f, { receivedAtMs: 2000 });
  f.lifecycles[0].options.onStatus({ phase: 'waiting-retry', connected: false });
  f.lifecycles[0].options.onStatus({ phase: 'ready', connected: true, session: 2 }); await drain();
  assert.deepEqual(f.changes, [{ reasons: ['transport'] }]);
});

for (const action of ['clear', 'invalidate', 'stop', 'replace']) {
  test('production contract: ' + action + ' revokes queued messages and old callbacks before notification', async () => {
    const f = productionFixture(); await f.begin(); await drain(); f.changes.length = 0; productionMessage(f);
    if (action === 'replace') {
      f.c.setCredentials({ username: 'REPLACEMENT', password: 'REPLACEMENT' });
    } else {
      f.c[action]();
    }
    assert.deepEqual(f.c.getProductionInventory(), { authority: 'none', devices: [] });
    productionMessage(f); f.lifecycles[0].options.onStatus({ phase: 'ready', connected: true, session: 2 }); await drain();
    assert.deepEqual(f.changes, [{ reasons: [action === 'stop' ? 'stopped' : 'revoked'] }]);
    assert.equal(f.c.getDevice('SYNTHETIC_A'), undefined); assert.equal(f.lifecycles[0].stops, 1);
    if (action === 'replace') {
      f.advance(30000); f.c.start(); assert.equal((await f.c.discover()).ok, true); await drain(); const count = f.changes.length;
      productionMessage(f, { receivedAtMs: 9000 }); await drain(); assert.equal(f.changes.length, count);
      assert.deepEqual(f.c.getDevice('SYNTHETIC_A').state.topics, {});
    }
  });
}

test('production contract: reentrant observer shutdown sees committed state and is terminal', async () => {
  const changes = []; let f;
  f = fixture({ options: { onProductionChange: notice => {
    changes.push(notice);
    if (notice.reasons.includes('inventory')) {
      assert.equal(f.c.getProductionInventory().devices.length, 1);
      assert.equal(f.c.getStatus().phase, 'connected'); f.c.stop();
    }
  } } });
  await f.begin(); await drain(); assert.equal(changes.length, 2); assert.deepEqual(changes[1].reasons, ['stopped']);
  f.c.stop(); f.c.start(); productionMessage(f); await f.c.discover(); await drain();
  assert.equal(changes.length, 2); assert.equal(f.jobs.size, 0); assert.equal(f.lifecycles[0].stops, 1);
});

for (const mode of ['throw', 'reject']) {
  test('production contract: ' + mode + ' from observer is contained without changing state or lifecycle', async () => {
    let calls = 0;
    const f = fixture({ options: { onProductionChange: () => {
      calls++;
      if (mode === 'throw') {
        throw new Error('SYNTHETIC_SECRET');
      }
      return Promise.reject(new Error('SYNTHETIC_SECRET'));
    } } });
    await f.begin(); await drain(); productionMessage(f); await drain();
    assert.equal(calls, 2); assert.equal(f.c.getStatus().phase, 'connected'); assert.equal(f.lifecycles[0].stops, 0);
    assert.equal(f.c.getDevice('SYNTHETIC_A').state.topics['volume/state'].value.level, 4);
    f.c.stop(); await drain(); assert.equal(calls, 3); assert.equal(f.jobs.size, 0);
  });
}

test('production contract: notifications and public diagnostics remain identifier-free and detached', async () => {
  const commissioning = []; const f = productionFixture({ onCommissioning: e => commissioning.push(e) });
  f.boxes = [box(undefined, { name: 'SYNTHETIC_NAME' })]; await f.begin(); productionMessage(f); await drain();
  assert.doesNotMatch(JSON.stringify([f.changes, f.notices, commissioning, f.c.getStatus()]), /SYNTHETIC|accessToken|refreshToken|macAddress/);
  assert.ok(f.changes.every(e => Object.isFrozen(e) && Object.isFrozen(e.reasons)));
  assert.throws(() => {
    f.changes[0].reasons.push('private');
  }, TypeError);
  const device = f.c.getDevice('SYNTHETIC_A'); device.state.topics['volume/state'].value.level = 999;
  assert.equal(f.c.getDevice('SYNTHETIC_A').state.topics['volume/state'].value.level, 4);
});

test('production contract: observing adds no grants, requests, timers, connections or route subscriptions', async () => {
  const plain = fixture(), observed = productionFixture(); await plain.begin(); await observed.begin(); await drain();
  assert.deepEqual(observed.calls, plain.calls); assert.equal(observed.jobs.size, plain.jobs.size);
  assert.deepEqual(observed.lifecycles[0].options.routes, plain.lifecycles[0].options.routes);
  const jobs = [...observed.jobs], calls = [...observed.calls];
  for (let i = 0; i < 10; i++) {
    productionMessage(observed, { receivedAtMs: 1000 + i }); await drain();
    observed.c.getProductionInventory(); observed.c.getDevice('SYNTHETIC_A');
  }
  assert.deepEqual([...observed.jobs], jobs); assert.deepEqual(observed.calls, calls);
  assert.equal(observed.lifecycles.length, 1); assert.equal(observed.lifecycles[0].starts, 1);
});

test('production contract: inventory exposes the routing policy normalised MAC without manufacturing a name', async () => {
  const f = productionFixture(); f.boxes = [box(undefined, { macAddress: 'synthetic_a_mac' })]; await f.begin();
  assert.deepEqual(f.c.getProductionInventory().devices, [{ routeId: 'SYNTHETIC_A', macAddress: 'SYNTHETIC_A_MAC' }]);
});

test('production contract: changed verified account revokes inventory while fallback cannot replace provenance', async () => {
  const f = productionFixture(); await f.begin(); await drain(); f.changes.length = 0;
  f.account = { id: 'UNTRUSTED_FALLBACK', identitySource: 'id' }; await f.c.discover(); await drain();
  assert.equal(f.c.getProductionInventory().accountUuid, 'SYNTHETIC_ACCOUNT');
  assert.equal(f.c.getProductionInventory().authority, 'last-known'); f.changes.length = 0;
  f.account = { id: 'OTHER_VERIFIED_ACCOUNT', identitySource: 'uuid' }; await f.c.discover(); await drain();
  assert.deepEqual(f.c.getProductionInventory(), { authority: 'none', devices: [] });
  assert.deepEqual(f.changes, [{ reasons: ['revoked'] }]);
});

test('production contract: replacement drops old-slot observations and publishes the committed new inventory', async () => {
  const f = productionFixture(); await f.begin(); await drain(); f.changes.length = 0;
  const old = f.lifecycles[0]; f.boxes = [box('SYNTHETIC_B')];
  await f.c.discover(); await drain(); assert.deepEqual(f.c.getProductionInventory().devices.map(d => d.routeId), ['SYNTHETIC_B']);
  assert.ok(f.changes.at(-1).reasons.includes('inventory')); const count = f.changes.length;
  productionMessage(f, {}, old); old.options.onStatus({ phase: 'ready', connected: true, session: 9 }); await drain();
  assert.equal(f.changes.length, count); assert.equal(f.c.getDevice('SYNTHETIC_A'), undefined);
});

test('production contract: ignored retained history after live data cannot create a refresh', async () => {
  const f = productionFixture(); await f.begin();
  productionMessage(f, { topic: 'external/toniebox/SYNTHETIC_A_MAC/online-state',
    payload: new TextEncoder().encode('{"onlineState":"connected"}'), retained: false });
  await drain(); assert.equal(f.c.getDevice('SYNTHETIC_A').freshness['online-state'], 'observed');
  const count = f.changes.length;
  productionMessage(f, { topic: 'external/toniebox/SYNTHETIC_A_MAC/online-state',
    payload: new TextEncoder().encode('{"onlineState":"disconnected"}'), receivedAtMs: 2000 });
  await drain(); assert.equal(f.changes.length, count);
  assert.equal(f.c.getDevice('SYNTHETIC_A').freshness['online-state'], 'observed');
});

test('production contract: real lifecycle buffered first message is visible before its connect promise settles', async () => {
  const connecting = deferred(), changes = []; let callbacks, f;
  f = fixture({ options: {
    onProductionChange: event => changes.push({ event, inventory: f.c.getProductionInventory(), observation: f.c.getDevice('SYNTHETIC_A') }),
    lifecycleFactory: options => createMqttLifecycle({ ...options, jitter: () => 0.5, transportFactory: hooks => {
      callbacks = hooks;
      return { getStatus: () => ({ phase: 'idle' }), close() {}, connect() {
        hooks.onStatus({ phase: 'ready' });
        hooks.onMessage({ routeId: 'SYNTHETIC_A', topic: 'external/toniebox/SYNTHETIC_A_MAC/volume/state',
          payload: new TextEncoder().encode('{"level":7}'), retained: true, duplicate: false, qos: 1, receivedAtMs: 1000 });
        return connecting.promise;
      } };
    } }),
  } });
  await f.begin(); await drain();
  const observed = changes.find(e => e.event.reasons.includes('observation'));
  assert.ok(observed); assert.equal(observed.inventory.devices.length, 1);
  assert.equal(observed.observation.state.topics['volume/state'].value.level, 7);
  assert.equal(observed.observation.freshness['volume/state'], 'retained');
  assert.equal(observed.observation.transport.session, 1);
  f.c.stop(); await drain(); const count = changes.length;
  connecting.resolve({ ok: true }); callbacks.onStatus({ phase: 'ready' }); await drain();
  assert.equal(changes.length, count); assert.equal(f.jobs.size, 0);
});

const playbackFailure = (reason, delivery = 'not-dispatched') => ({ ok: false, reason, delivery });
const brokerAck = { ok: true, acknowledgement: 'broker' };
const target = (id = 'SYNTHETIC_A') => ({ accountUuid: 'SYNTHETIC_ACCOUNT', routeId: id, macAddress: id + '_MAC' });
async function playbackFixture(options = {}, boxes) {
  const f = fixture({ options: { enablePlaybackCommands: true, ...options } });
  if (boxes) {
    f.boxes = boxes;
  }
  await f.begin();
  const l = f.lifecycles[0], publications = [];
  l.session = 1;
  l.getStatus = () => ({ phase: l.phase, connected: l.phase === 'ready', ...(l.phase === 'ready' ? { session: l.session } : {}) });
  l.publishPlayback = (routeId, action, request) => {
    const d = deferred(); publications.push({ routeId, action, request, ...d }); return d.promise;
  };
  f.send = (category, value, metadata = {}) => {
    const id = metadata.routeId ?? 'SYNTHETIC_A';
    l.options.onMessage({ routeId: id, topic: 'external/toniebox/' + id + '_MAC/' + category,
      payload: new TextEncoder().encode(JSON.stringify(value)), receivedAtMs: 1000,
      session: l.session, retained: false, duplicate: false, qos: 1, ...metadata });
  };
  f.seed = (paused = true, retained = true, routeId = 'SYNTHETIC_A') => {
    f.send('online-state', { onlineState: 'connected' }, { retained, routeId });
    f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused }, { retained, routeId });
  };
  f.status = (phase, session = l.session) => {
    l.phase = phase; l.session = session;
    l.options.onStatus({ phase, connected: phase === 'ready', ...(phase === 'ready' ? { session } : {}) });
  };
  f.request = (action = 'play', options, identity = target()) => f.c.requestPlayback(identity, action, options);
  return Object.assign(f, { l, publications });
}
test('playback is disabled by default and transport grants are production-profile-only', async () => {
  const f = await playbackFixture({ enablePlaybackCommands: undefined }); f.seed();
  assert.equal(f.l.options.playbackRouteIds, undefined);
  assert.deepEqual(await f.request(), playbackFailure('not-authorised')); assert.equal(f.publications.length, 0);
  const g = await playbackFixture(); assert.deepEqual(g.l.options.playbackRouteIds, ['SYNTHETIC_A']);
});
test('playback identity, action and cancellation inputs are validated', async () => {
  const f = await playbackFixture(); f.seed();
  for (const identity of [{ ...target(), accountUuid: 'OTHER' }, { ...target(), macAddress: 'OTHER' }, target('OTHER')]) {
    assert.deepEqual(await f.request('play', {}, identity), playbackFailure('not-authorised'));
  }
  assert.deepEqual(await f.request('stop'), playbackFailure('invalid-input'));
  assert.deepEqual(await f.request('play', { signal: {} }), playbackFailure('invalid-input'));
  assert.deepEqual(await f.request('play', {}, null), playbackFailure('invalid-input'));
  assert.equal(f.publications.length, 0);
});
test('unsupported validated state profiles and experimental routes never receive playback command permission', async () => {
  const policy = { rules: [{ product: 'OTHER', generation: 'GEN', family: 'toniebox-lite', decision: 'validated',
    protocol: 'ici-seven-state-topics', evidence: 'SYNTHETIC' }, { product: 'EXP', generation: 'GEN', family: 'unknown',
    decision: 'experimental', protocol: 'ici-seven-state-topics', evidence: 'SYNTHETIC' }] };
  const f = await playbackFixture({ policy }, [box(), box('OTHER', { product: 'OTHER', generation: 'GEN' }),
    box('EXP', { product: 'EXP', generation: 'GEN' })]);
  assert.deepEqual(f.l.options.playbackRouteIds, ['SYNTHETIC_A']);
  assert.equal(f.lifecycles[1].options.playbackRouteIds, undefined);
  for (const id of ['OTHER', 'EXP']) {
    assert.deepEqual(await f.request('play', {}, target(id)), playbackFailure('not-authorised'));
  }
});
test('offline, unknown, empty and inactive evidence cannot authorise playback', async () => {
  const f = await playbackFixture();
  assert.deepEqual(await f.request(), playbackFailure('not-ready'));
  f.send('online-state', { onlineState: 'connected' });
  for (const playback of [{}, { tonie: null }, { tonie: 'SYNTHETIC', paused: true, ended: true }]) {
    f.send('playback/state', playback); assert.deepEqual(await f.request(), playbackFailure('insufficient-state'));
  }
  f.seed(); f.send('online-state', { onlineState: 'offline' });
  assert.deepEqual(await f.request(), playbackFailure('not-ready')); assert.equal(f.publications.length, 0);
});
test('live already-satisfied requests do not publish; retained equivalents still require a command', async () => {
  const f = await playbackFixture(); f.seed(false, false);
  assert.deepEqual(await f.request('play'), { ok: true, outcome: 'already-satisfied' });
  f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: true });
  assert.deepEqual(await f.request('pause'), { ok: true, outcome: 'already-satisfied' }); assert.equal(f.publications.length, 0);
  const g = await playbackFixture(); g.seed(false, true); const p = g.request();
  assert.equal(g.publications.length, 1); g.publications[0].resolve(brokerAck); await drain();
  g.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false });
  assert.deepEqual(await p, { ok: true, outcome: 'confirmed' });
});
for (const order of ['ack-first', 'state-first']) {
  test('physical confirmation requires PUBACK and accepted live state: ' + order, async () => {
    const f = await playbackFixture(); f.seed(); const p = f.request(); let settled = false; void p.then(() => {
      settled = true;
    });
    const state = () => f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false });
    if (order === 'ack-first') {
      f.publications[0].resolve(brokerAck);
    } else {
      state();
    }
    await drain(); assert.equal(settled, false);
    if (order === 'ack-first') {
      state();
    } else {
      f.publications[0].resolve(brokerAck);
    }
    assert.deepEqual(await p, { ok: true, outcome: 'confirmed' }); assert.equal(f.publications[0].request.signal.aborted, true);
  });
}
test('wrong-device, stale-session, duplicate, retained, invalid and non-playback messages cannot confirm', async () => {
  const f = await playbackFixture({}, [box(), box('SECOND')]); f.seed(); f.seed(true, true, 'SECOND');
  const p = f.request(); f.publications[0].resolve(brokerAck); let settled = false; void p.then(() => {
    settled = true;
  }); await drain();
  const value = { tonie: 'SYNTHETIC_CONTENT', paused: false };
  f.send('playback/state', value, { routeId: 'SECOND' });
  f.send('playback/state', value, { session: 99 });
  f.send('playback/state', value, { retained: true });
  f.send('playback/state', value, { duplicate: true });
  f.send('playback/state', value, { payload: new Uint8Array([0]) });
  f.send('volume/state', { level: 5 }); await drain(); assert.equal(settled, false);
  f.send('playback/state', value); // Accepted changed:false still confirms.
  assert.deepEqual(await p, { ok: true, outcome: 'confirmed' });
});
test('PUBACK without confirmation expires at one five-second deadline; late state still updates read-only state', async () => {
  const f = await playbackFixture(); f.seed(); const p = f.request(); f.publications[0].resolve(brokerAck); await drain();
  const alarm = [...f.jobs].find(j => j.ms <= 5000); assert.equal(alarm.ms, 5000);
  f.advance(5000); f.jobs.delete(alarm); alarm.fn();
  assert.deepEqual(await p, playbackFailure('timeout', 'uncertain'));
  f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false });
  assert.equal(f.c.getDevice('SYNTHETIC_A').playback, 'playing'); alarm.fn();
});
test('deadline is checked on incoming evidence even if the timer has not run', async () => {
  const f = await playbackFixture(); f.seed(); const p = f.request(); f.publications[0].resolve(brokerAck); await drain();
  f.advance(5000); f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false });
  assert.deepEqual(await p, playbackFailure('timeout', 'uncertain'));
});
test('competing device requests are busy and shared transport capacity is never queued', async () => {
  const f = await playbackFixture({}, [box(), box('SECOND')]); f.seed(); f.seed(true, true, 'SECOND');
  const p = f.request(); assert.deepEqual(await f.request('pause'), playbackFailure('busy'));
  const q = f.request('play', {}, target('SECOND')); f.publications[1].resolve({ ok: false, reason: 'capacity', delivery: 'not-dispatched' });
  assert.deepEqual(await q, playbackFailure('busy')); f.c.stop(); assert.deepEqual(await p, playbackFailure('stopped', 'uncertain'));
  assert.equal(f.publications.length, 2);
});
test('caller cancellation distinguishes pre-dispatch from uncertain execution', async () => {
  const f = await playbackFixture(); f.seed(); const a = new AbortController(); a.abort();
  assert.deepEqual(await f.request('play', { signal: a.signal }), playbackFailure('cancelled')); assert.equal(f.publications.length, 0);
  const b = new AbortController(), p = f.request('play', { signal: b.signal }); b.abort();
  assert.deepEqual(await p, playbackFailure('cancelled', 'uncertain')); assert.equal(f.publications[0].request.signal.aborted, true);
  f.publications[0].resolve(brokerAck); f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false }); await drain();
});
for (const mode of ['clear', 'invalidate', 'stop', 'credentials', 'disconnect', 'session', 'attention', 'offline', 'policy']) {
  test('pending playback revoked by ' + mode, async () => {
    const f = await playbackFixture(); f.seed(); const p = f.request();
    if (['clear', 'invalidate', 'stop'].includes(mode)) {
      f.c[mode]();
    }
    if (mode === 'credentials') {
      f.c.setCredentials({ username: 'NEXT', password: 'NEXT' });
    }
    if (mode === 'disconnect') {
      f.status('connecting');
    }
    if (mode === 'session') {
      f.status('ready', 2);
    }
    if (mode === 'attention') {
      f.status('attention-required');
    }
    if (mode === 'offline') {
      f.send('online-state', { onlineState: 'offline' });
    }
    if (mode === 'policy') {
      f.c.setPolicy({ rules: [{ product: 'tb2', generation: 'tng', family: 'toniebox-2', decision: 'unsupported', evidence: 'SYNTHETIC' }] });
    }
    const result = await p; assert.equal(result.ok, false); assert.equal(result.delivery, 'uncertain');
    assert.equal(f.publications[0].request.signal.aborted, true);
    f.publications[0].resolve(brokerAck); await drain(); assert.equal(f.publications.length, 1);
  });
}
test('incomplete discovery retains observation routing but revokes command authority', async () => {
  const f = await playbackFixture(); f.seed(); const p = f.request();
  f.boxesResult = { ok: false, error: { kind: 'invalid-response' } }; await f.c.discover();
  assert.equal(f.c.getStatus().authority, 'last-known'); assert.deepEqual(await p, playbackFailure('invalidated', 'uncertain'));
  assert.deepEqual(await f.request(), playbackFailure('not-authorised'));
});
test('broker refusal, definitely-unsent failure, rejected and malformed lifecycle results are sanitised', async () => {
  const f = await playbackFixture(); f.seed();
  for (const raw of [{ ok: false, reason: 'broker-refused', delivery: 'uncertain', secret: credentials },
    { ok: false, reason: 'not-ready', delivery: 'not-dispatched' }, { ok: true }, null]) {
    const p = f.request(); f.publications.at(-1).resolve(raw);
    const result = await p;
    assert.deepEqual(result, raw?.reason ? playbackFailure(raw.reason, raw.delivery) : playbackFailure('dependency', 'uncertain'));
    assert.doesNotMatch(JSON.stringify([result, f.c.getStatus(), f.notices]), /SYNTHETIC|external\/|password|accessToken/);
  }
  const p = f.request(); f.publications.at(-1).reject(new Error('SYNTHETIC_PRIVATE'));
  assert.deepEqual(await p, playbackFailure('dependency', 'uncertain'));
});

test('provisional confirmation is cleared by contradictory and duplicate playback evidence', async () => {
  const f = await playbackFixture(); f.seed(); const p = f.request();
  f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false });
  f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: true });
  f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false }, { duplicate: true });
  f.publications[0].resolve(brokerAck); let settled = false; void p.then(() => {
    settled = true;
  }); await drain();
  assert.equal(settled, false);
  f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false });
  assert.deepEqual(await p, { ok: true, outcome: 'confirmed' });
});

test('playback received during preparation cannot confirm a subsequent dispatch', async () => {
  const f = await playbackFixture(); f.seed(); const original = f.l.publishPlayback;
  Object.defineProperty(f.l, 'publishPlayback', { get() {
    f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false }); return original;
  } });
  const p = f.request(); f.publications[0].resolve(brokerAck); let settled = false; void p.then(() => {
    settled = true;
  }); await drain();
  assert.equal(settled, false);
  f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false });
  assert.deepEqual(await p, { ok: true, outcome: 'confirmed' });
});

for (const mode of ['getter-stop', 'getter-expiry', 'getter-invalid-status', 'getter-reentrant']) {
  test('command admission rechecks after lifecycle callbacks: ' + mode, async () => {
    const f = await playbackFixture(); f.seed(); const original = f.l.getStatus; let once = false, nested;
    f.l.getStatus = () => {
      if (!once) {
        once = true;
        if (mode === 'getter-stop') {
          f.c.stop();
        }
        if (mode === 'getter-expiry') {
          f.advance(5000);
        }
        if (mode === 'getter-invalid-status') {
          return { phase: 'ready', connected: true };
        }
        if (mode === 'getter-reentrant') {
          nested = f.request();
        }
      }
      return original();
    };
    const p = f.request();
    if (nested) {
      assert.deepEqual(await nested, playbackFailure('busy')); f.c.stop();
    }
    assert.equal((await p).ok, false);
    assert.equal(f.publications.length, nested ? 1 : 0);
  });
}

for (const mode of ['throw', 'no-cleanup', 'synchronous', 'stop', 'early']) {
  test('command scheduler failure and early callback safety: ' + mode, async () => {
    let custom = false, f; const jobs = new Set();
    const scheduler = { schedule(fn, ms) {
      if (custom) {
        if (mode === 'throw') {
          throw new Error('SYNTHETIC');
        }
        if (mode === 'no-cleanup') {
          return undefined;
        }
        if (mode === 'synchronous') {
          fn(); return () => {};
        }
        if (mode === 'stop') {
          f.c.stop(); return () => {};
        }
      }
      const j = { fn, ms }; jobs.add(j); return () => jobs.delete(j);
    } };
    f = await playbackFixture({ scheduler }); f.seed(); custom = true;
    const p = f.request();
    if (mode === 'early') {
      const alarm = [...jobs].find(j => j.ms === 5000); jobs.delete(alarm); f.advance(2000); alarm.fn();
      assert.ok([...jobs].some(j => j.ms === 3000));
      f.advance(3000); const next = [...jobs].find(j => j.ms === 3000); jobs.delete(next); next.fn();
      assert.deepEqual(await p, playbackFailure('timeout', 'uncertain'));
    } else {
      assert.equal((await p).ok, false); assert.equal(f.publications.length, 0);
    }
    f.c.stop(); assert.equal(jobs.size, 0);
  });
}

test('cancellation cleanup rejects reentrant admission and removes caller listeners', async () => {
  const { getEventListeners } = await import('node:events');
  const f = await playbackFixture(); f.seed(); const controller = new AbortController();
  const p = f.request('play', { signal: controller.signal }); let nested;
  f.publications[0].request.signal.addEventListener('abort', () => {
    nested = f.request();
  });
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1); controller.abort();
  assert.deepEqual(await p, playbackFailure('cancelled', 'uncertain'));
  assert.deepEqual(await nested, playbackFailure('busy'));
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(f.publications.length, 1); assert.equal([...f.jobs].filter(j => j.ms <= 5000).length, 0);
});

for (const mode of ['removed', 'mac', 'account']) {
  test('discovery revocation invalidates pending command: ' + mode, async () => {
    const f = await playbackFixture(); f.seed(); const p = f.request();
    if (mode === 'removed') {
      f.boxes = [];
    }
    if (mode === 'mac') {
      f.boxes = [box(undefined, { macAddress: 'CHANGED_MAC' })];
    }
    if (mode === 'account') {
      f.account = { id: 'NEW_ACCOUNT', identitySource: 'uuid' };
    }
    await f.c.discover(); assert.deepEqual(await p, playbackFailure('invalidated', 'uncertain'));
    f.publications[0].resolve(brokerAck); f.seed(false, false); await drain(); assert.equal(f.publications.length, 1);
  });
}

test('terminal token renewal cancels confirmation after PUBACK while preserving receive-only readiness', async () => {
  let refreshes = 0;
  const f = await playbackFixture({ authClient: {
    login: async () => ({ ok: true, tokens: { accessToken: 'SYNTHETIC_ACCESS', refreshToken: 'SYNTHETIC_REFRESH',
      tokenType: 'Bearer', expiresInSeconds: 300 } }),
    refresh: async () => {
      refreshes++; return { ok: false, error: { kind: 'http', status: 401 } };
    },
  } });
  f.seed(); f.advance(239000); const p = f.request(); f.publications[0].resolve(brokerAck); await drain();
  const renewal = [...f.jobs].find(j => j.ms === 240000); f.advance(1000); f.jobs.delete(renewal); renewal.fn(); await drain();
  assert.equal(refreshes, 1); assert.deepEqual(await p, playbackFailure('invalidated', 'uncertain'));
  assert.equal(f.c.getStatus().connections[0].status.phase, 'ready');
  assert.deepEqual(await f.request(), playbackFailure('not-ready'));
});

test('real token manager and lifecycle compose confirmation, capacity and proactive cancellation without replay', async () => {
  const transports = [], slots = []; let refreshes = 0;
  const grant = () => ({ ok: true, tokens: { accessToken: 'SYNTHETIC_ACCESS_' + refreshes,
    refreshToken: 'SYNTHETIC_REFRESH_' + refreshes, tokenType: 'Bearer', expiresInSeconds: 300 } });
  const f = fixture({ options: { enablePlaybackCommands: true,
    authClient: { login: async () => grant(), refresh: async () => {
      refreshes++; return grant();
    } },
    lifecycleFactory: options => {
      slots.push(options);
      return createMqttLifecycle({ ...options, jitter: () => 0.5, transportFactory: hooks => {
        const publications = [];
        const t = { hooks, publications, closed: false, getStatus: () => ({ phase: 'idle' }),
          close() {
            this.closed = true;
          },
          connect(auth, routes, permissions) {
            this.permissions = permissions; assert.ok(transports.filter(p => p !== this).every(p => p.closed));
            hooks.onStatus({ phase: 'ready' }); return Promise.resolve({ ok: true });
          },
          publishPlayback(routeId, action, options) {
            const d = deferred(); publications.push({ routeId, action, options, ...d }); return d.promise;
          },
        };
        transports.push(t); return t;
      } });
    },
  } });
  f.boxes = [box(), box('SECOND')]; await f.begin(); await drain();
  const send = (transport, id, category, value, retained = true) => transport.hooks.onMessage({ routeId: id,
    topic: 'external/toniebox/' + id + '_MAC/' + category, payload: new TextEncoder().encode(JSON.stringify(value)),
    retained, duplicate: false, qos: 1, receivedAtMs: 1000 });
  const seed = t => {
    for (const id of ['SYNTHETIC_A', 'SECOND']) {
      send(t, id, 'online-state', { onlineState: 'connected' });
      send(t, id, 'playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: true });
    }
  };
  const first = transports[0]; seed(first);
  assert.deepEqual(first.permissions.playbackRouteIds, ['SECOND', 'SYNTHETIC_A']);
  const p = f.c.requestPlayback(target(), 'play');
  assert.deepEqual(await f.c.requestPlayback(target('SECOND'), 'play'), playbackFailure('busy'));
  assert.equal(first.publications.length, 1);
  send(first, 'SYNTHETIC_A', 'playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false }, false);
  first.publications[0].resolve(brokerAck);
  assert.deepEqual(await p, { ok: true, outcome: 'confirmed' });
  f.advance(239000); const q = f.c.requestPlayback(target(), 'pause');
  first.publications[1].resolve(brokerAck); await drain();
  const renewal = [...f.jobs].find(j => j.ms === 240000); f.advance(1000); f.jobs.delete(renewal); renewal.fn(); await drain();
  assert.equal((await q).delivery, 'uncertain'); assert.equal(transports.length, 2); assert.equal(slots.length, 1);
  const second = transports[1]; assert.equal(second.publications.length, 0); seed(second);
  const r = f.c.requestPlayback(target(), 'play'); second.publications[0].resolve(brokerAck); await drain();
  send(first, 'SYNTHETIC_A', 'playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false }, false);
  let settled = false; void r.then(() => {
    settled = true;
  }); await drain(); assert.equal(settled, false);
  send(second, 'SYNTHETIC_A', 'playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false }, false);
  assert.deepEqual(await r, { ok: true, outcome: 'confirmed' });
  assert.equal(refreshes, 1); assert.deepEqual(f.calls, ['account', 'households', 'boxes']);
  f.c.stop(); assert.equal(f.jobs.size, 0); assert.ok(transports.every(t => t.closed));
});

test('fresh validated routing with withdrawn playback capability revokes immutable command grants', async () => {
  const policy = { rules: [{ product: 'tb2', generation: 'tng', family: 'toniebox-2', decision: 'validated',
    protocol: 'ici-seven-state-topics', evidence: 'SYNTHETIC' }] };
  const f = await playbackFixture({ policy }); f.seed(); const p = f.request();
  f.boxes = [box(undefined, { features: [] })]; await f.c.discover();
  assert.deepEqual(await p, playbackFailure('invalidated', 'uncertain'));
  assert.equal(f.c.getStatus().authority, 'current'); assert.equal(f.l.stops, 1);
  assert.deepEqual(f.lifecycles[1].options.playbackRouteIds, []);
  assert.deepEqual(await f.request(), playbackFailure('not-authorised'));
});

for (const invalid of [NaN, -1, Number.MAX_SAFE_INTEGER]) {
  test('invalid or exhausted monotonic clock cannot dispatch: ' + invalid, async () => {
    let time = 0;
    const f = await playbackFixture({ clock: { now: () => ({ monotonicMs: time, wallMs: 0 }) } }); f.seed(); time = invalid;
    assert.deepEqual(await f.request(), playbackFailure('dependency')); assert.equal(f.publications.length, 0);
  });
}

test('clock reentrancy cannot use a stale no-op snapshot or survive ownership invalidation', async () => {
  let hook;
  const f = await playbackFixture({ clock: { now: () => {
    const run = hook; hook = undefined; run?.(); return { monotonicMs: 0, wallMs: 0 };
  } } });
  f.seed(false, false);
  const original = f.l.getStatus; let once = false;
  f.l.getStatus = () => {
    if (!once) {
      once = true; hook = () => f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: true });
    }
    return original();
  };
  const p = f.request(); assert.equal(f.publications.length, 1); f.c.stop();
  assert.deepEqual(await p, playbackFailure('stopped', 'uncertain'));
});

test('caller identity mutation cannot redirect an admitted command', async () => {
  const f = await playbackFixture(); f.seed(); const identity = target(), p = f.request('play', {}, identity);
  identity.accountUuid = 'OTHER'; identity.routeId = 'OTHER'; identity.macAddress = 'OTHER';
  f.publications[0].resolve(brokerAck); await drain();
  f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false });
  assert.deepEqual(await p, { ok: true, outcome: 'confirmed' });
  assert.equal(f.publications[0].routeId, 'SYNTHETIC_A');
});

test('synchronous publication admission cannot launder pre-dispatch state into confirmation', async () => {
  const f = await playbackFixture(); f.seed(); const original = f.l.publishPlayback;
  f.l.publishPlayback = (...args) => {
    f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false }); return original(...args);
  };
  const p = f.request(); f.publications[0].resolve(brokerAck); let settled = false; void p.then(() => {
    settled = true;
  }); await drain();
  assert.equal(settled, false);
  f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false });
  assert.deepEqual(await p, { ok: true, outcome: 'confirmed' });
});

for (const order of ['failure-first', 'state-first']) {
  test('negative publication cannot become physical success: ' + order, async () => {
    const f = await playbackFixture(); f.seed(); const p = f.request();
    const state = () => f.send('playback/state', { tonie: 'SYNTHETIC_CONTENT', paused: false });
    if (order === 'state-first') {
      state();
    }
    f.publications[0].resolve({ ok: false, reason: 'broker-refused', delivery: 'uncertain' });
    assert.deepEqual(await p, playbackFailure('broker-refused', 'uncertain'));
    if (order === 'failure-first') {
      state();
    }
    assert.equal(f.c.getDevice('SYNTHETIC_A').playback, 'playing');
    assert.deepEqual(await p, playbackFailure('broker-refused', 'uncertain'));
    assert.equal(f.publications.length, 1); f.c.stop();
  });
}

function batteryMessage(f, topic, value, patch = {}, lane = f.lifecycles[0], id = 'SYNTHETIC_A') {
  productionMessage(f, { routeId: id, topic: 'external/toniebox/' + id + '_MAC/' + topic,
    payload: new TextEncoder().encode(JSON.stringify(value)), retained: false, ...patch }, lane);
}

for (const during of [false, true]) {
  test('charging requires fresh live evidence after retained inventory degradation, intervening message=' + during, async () => {
    const f = productionFixture(); await f.begin();
    const current = () => f.c.getDevice('SYNTHETIC_A');
    const online = () => batteryMessage(f, 'online-state', { onlineState: 'connected' });
    const send = (percent, patch) => batteryMessage(f, 'metrics/battery', { percent, status: 'charging' }, patch);
    online(); send(50); const before = current();
    assert.equal(before.state.batteryChargingSession, 1);
    await f.c.discover(); assert.equal(current().state.batteryChargingSession, 1);
    f.boxesResult = { ...ok([]), diagnostics: { ...diagnostics, rejectedEntries: 1 } };
    await f.c.discover(); assert.equal(f.c.getProductionInventory().authority, 'last-known');
    assert.equal(current().state.batteryChargingSession, undefined);
    if (during) {
      send(19); assert.equal(current().state.batteryChargingSession, undefined);
    }
    f.boxesResult = undefined; await f.c.discover();
    assert.equal(f.c.getProductionInventory().authority, 'current');
    assert.equal(f.lifecycles.length, 1); assert.equal(f.lifecycles[0].starts, 1); assert.equal(f.lifecycles[0].stops, 0);
    assert.deepEqual(current().transport, before.transport);
    assert.equal(current().state.batteryChargingSession, undefined);
    online(); online();
    batteryMessage(f, 'playback/state', { tonie: 'SYNTHETIC', paused: false });
    send(30, { retained: true }); send(101); send(31, { session: 2 });
    assert.equal(current().state.topics['metrics/battery'].value.percent, during ? 19 : 50);
    assert.equal(current().state.batteryChargingSession, undefined);
    batteryMessage(f, 'metrics/battery', { percent: 20 });
    assert.deepEqual(current().state.topics['metrics/battery'].value, { percent: 20 });
    assert.equal(current().state.batteryChargingSession, undefined);
    send(20); assert.equal(current().state.batteryChargingSession, 1);
  });
}

test('synchronous slot startup obeys degraded inventory and retired slots cannot grant charging', async () => {
  const lanes = [];
  const f = fixture({ options: { lifecycleFactory: options => {
    const lane = { options, start() {
      options.onStatus({ phase: 'ready', connected: true, session: 1 });
      batteryMessage(f, 'online-state', { onlineState: 'connected' }, {}, lane);
      batteryMessage(f, 'metrics/battery', { percent: 50, status: 'charging' }, {}, lane);
    }, stop() {}, getStatus: () => ({ phase: 'idle', connected: false }) };
    lanes.push(lane); return lane;
  } } });
  await f.begin();
  const first = () => f.c.getDevice('SYNTHETIC_A');
  assert.equal(first().state.batteryChargingSession, 1);
  f.boxes = [box(undefined, { features: [] }), box('SYNTHETIC_B')];
  await f.c.discover();
  assert.equal(f.c.getProductionInventory().authority, 'last-known');
  assert.equal(lanes.length, 2); assert.equal(first().state.batteryChargingSession, undefined);
  assert.equal(first().state.topics['metrics/battery'].value.percent, 50);
  f.boxes = [box(), box('SYNTHETIC_B')]; await f.c.discover();
  assert.equal(f.c.getProductionInventory().authority, 'current');
  assert.equal(lanes.length, 2);
  batteryMessage(f, 'metrics/battery', { percent: 5, status: 'charging' }, {}, lanes[0]);
  assert.equal(first().state.batteryChargingSession, undefined);
  assert.equal(first().state.topics['metrics/battery'].value.percent, 50);
  batteryMessage(f, 'metrics/battery', { percent: 25, status: 'discharging' }, {}, lanes[1]);
  assert.equal(first().state.batteryChargingSession, 1);
  assert.deepEqual(f.c.getDevice('SYNTHETIC_B').state.topics, {});
  f.boxes = [box('SYNTHETIC_B')]; await f.c.discover();
  assert.equal(first(), undefined); assert.equal(f.c.getDevice('SYNTHETIC_B').state.batteryChargingSession, undefined);
  f.c.stop(); assert.equal(f.c.getDevice('SYNTHETIC_B'), undefined);
});
for (const mode of ['revoke', 'replace', 'stop']) {
  test('battery authority retires on account ' + mode, async () => {
    const f = fixture(); await f.begin();
    batteryMessage(f, 'online-state', { onlineState: 'connected' });
    batteryMessage(f, 'metrics/battery', { percent: 40, status: 'charging' });
    assert.equal(f.c.getDevice('SYNTHETIC_A').state.batteryChargingSession, 1);
    if (mode === 'revoke') {
      f.c.invalidate();
    } else if (mode === 'replace') {
      f.c.setCredentials({ ...credentials, username: 'REPLACEMENT' });
      f.account = { id: 'OTHER_ACCOUNT', identitySource: 'uuid' };
      f.advance(30000); // Existing token manager minimum grant interval spans credential replacement.
      f.c.start(); assert.equal((await f.c.discover()).ok, true);
      assert.equal(f.c.getProductionInventory().accountUuid, 'OTHER_ACCOUNT');
    } else {
      f.c.stop();
    }
    batteryMessage(f, 'metrics/battery', { percent: 99, status: 'charging' });
    if (mode === 'replace') {
      assert.deepEqual(f.c.getDevice('SYNTHETIC_A').state.topics, {});
    } else {
      assert.equal(f.c.getDevice('SYNTHETIC_A'), undefined);
    }
  });
}

const c1Speaker = { speaker: { output: true }, connected: [] };
function c1Context(f, lane = f.lifecycles.at(-1), id = 'SYNTHETIC_A', retained = true) {
  batteryMessage(f, 'online-state', { onlineState: 'connected' }, { retained }, lane, id);
  batteryMessage(f, 'metrics/headphones', c1Speaker, { retained }, lane, id);
}
const c1Device = f => f.c.getDevice('SYNTHETIC_A');
const c1Offline = f => batteryMessage(f, 'online-state', { onlineState: 'offline' }, {}, f.lifecycles.at(-1));

test('C1 synchronous sibling replacement transfers only applicable shutdown before buffered observations', async () => {
  const lanes = [];
  const f = fixture({ options: { lifecycleFactory: options => {
    const lane = { options, start() {
      options.onStatus({ phase: 'ready', connected: true, session: 1 });
      for (const route of options.routes) {
        c1Context(f, lane, route.routeId);
      }
    }, stop() {}, getStatus: () => ({ phase: 'idle', connected: false }) };
    lanes.push(lane); return lane;
  } } });
  await f.begin();
  assert.equal(c1Device(f).volume.speaker, true);
  const owner = c1Device(f).volume.ownerGeneration;
  batteryMessage(f, 'online-state', { onlineState: 'offline' }, {}, lanes[0]);
  f.boxes.push(box('SYNTHETIC_B')); await f.c.discover();
  assert.notEqual(c1Device(f).volume.ownerGeneration, owner);
  assert.equal(c1Device(f).volume.speaker, false);
  assert.equal(f.c.getDevice('SYNTHETIC_B').volume.speaker, true);
  c1Context(f, lanes[0], 'SYNTHETIC_A', false);
  assert.equal(c1Device(f).state.volume.shutdown, true);
  batteryMessage(f, 'metrics/headphones', c1Speaker, {}, lanes[1]);
  assert.equal(c1Device(f).volume.speaker, true);
  f.boxes = [box()]; await f.c.discover();
  assert.equal(c1Device(f).volume.speaker, true);
  assert.equal(c1Device(f).state.volume.shutdown, false);
});

test('C1 withdrawal on missing current model preserves route, negative evidence and blocks retained restoration', async () => {
  const f = productionFixture(); await f.begin();
  c1Context(f); c1Offline(f);
  f.boxes = [box(undefined, { generation: undefined })]; await f.c.discover();
  assert.equal(f.c.getProductionInventory().authority, 'last-known');
  assert.equal(f.c.getVolumeCapability('SYNTHETIC_A'), undefined);
  c1Context(f, f.lifecycles[0], 'SYNTHETIC_A', false);
  assert.equal(c1Device(f).volume.speaker, false);
  f.boxes = [box()]; await f.c.discover();
  assert.equal(f.c.getVolumeCapability('SYNTHETIC_A').profile, 'normal-speaker');
  assert.equal(c1Device(f).volume.online, false);
  assert.equal(f.lifecycles.length, 1);
  f.lifecycles[0].options.onStatus({ phase: 'ready', connected: true, session: 2 });
  for (const [topic, value] of [['online-state', { onlineState: 'connected' }], ['metrics/headphones', c1Speaker]]) {
    batteryMessage(f, topic, value, { session: 2, retained: true });
  }
  assert.equal(c1Device(f).volume.speaker, false);
  batteryMessage(f, 'metrics/headphones', c1Speaker, { session: 2 });
  assert.equal(c1Device(f).volume.speaker, true);
});

test('C1 temporary inventory loss retires positive evidence without new listeners or automatic restoration', async () => {
  const f = productionFixture(); await f.begin(); c1Context(f);
  assert.equal(c1Device(f).volume.speaker, true);
  f.accountResult = { ok: false, error: { kind: 'invalid-response' } };
  await f.c.discover(); assert.equal(c1Device(f).volume.speaker, false);
  f.accountResult = undefined; await f.c.discover();
  assert.equal(c1Device(f).volume.speaker, false);
  assert.equal(f.lifecycles.length, 1); c1Context(f);
  assert.equal(c1Device(f).volume.speaker, true);
  const prior = c1Device(f);
  f.boxes.push(box('SYNTHETIC_B')); await f.c.discover();
  assert.notEqual(c1Device(f).volume.ownerGeneration, prior.volume.ownerGeneration);
  assert.equal(c1Device(f).volume.speaker, false);
});

for (const mode of ['removal', 'replacement', 'account']) {
  test('C1 negative authority retires on ' + mode, async () => {
    const f = productionFixture(); await f.begin(); c1Offline(f);
    assert.equal(c1Device(f).state.volume.shutdown, true);
    if (mode === 'removal') {
      f.boxes = []; await f.c.discover(); assert.equal(c1Device(f), undefined);
      f.boxes = [box()]; await f.c.discover();
    } else if (mode === 'replacement') {
      f.boxes = [box(undefined, { macAddress: 'OTHER_MAC' })]; await f.c.discover();
    } else {
      f.c.setCredentials({ ...credentials, username: 'REPLACEMENT' });
      f.account = { id: 'OTHER_ACCOUNT', identitySource: 'uuid' };
      f.advance(30000); f.c.start(); await f.c.discover();
    }
    assert.equal(c1Device(f).state.volume.shutdown, false);
    assert.equal(c1Device(f).volume.speaker, false);
    assert.deepEqual(c1Device(f).state.topics, {});
  });
}

test('C1 current compatibility withdrawal reaches observers on the same slot without granting Volume', async () => {
  const f = productionFixture({ enablePlaybackCommands: true }); await f.begin(); c1Context(f); await drain();
  const current = f.lifecycles[0];
  assert.deepEqual(current.options.playbackRouteIds, ['SYNTHETIC_A']);
  assert.equal(current.options.volumeRouteIds, undefined);
  assert.equal(f.c.requestVolume, undefined);
  assert.equal(c1Device(f).volume.speaker, true);
  f.changes.length = 0;
  f.c.setPolicy({ rules: [{ product: 'tb2', generation: 'tng', family: 'toniebox-2', decision: 'validated',
    protocol: 'ici-seven-state-topics', evidence: 'SYNTHETIC' }] });
  await f.c.discover(); await drain();
  assert.equal(f.c.getProductionInventory().authority, 'current');
  assert.equal(f.c.getVolumeCapability('SYNTHETIC_A'), undefined);
  assert.ok(f.changes.some(e => e.reasons.includes('inventory')));
  batteryMessage(f, 'volume/state', { level: 6, hardwarePercentage: 40 });
  assert.equal(c1Device(f).state.topics['volume/state'].value.level, 6);
  assert.equal(c1Device(f).volume.livePairOrder, undefined);
  f.c.setPolicy(); await drain();
  f.changes.length = 0;
  await f.c.discover(); await drain();
  assert.ok(f.changes.some(e => e.reasons.includes('inventory')));
  assert.equal(f.c.getVolumeCapability('SYNTHETIC_A').profile, 'normal-speaker');
  assert.equal(c1Device(f).volume.speaker, false);
  assert.equal(f.lifecycles.length, 1);
});

test('C1 authority-only invalidations notify once, coalesce and ignore retired callback generations', async () => {
  const f = productionFixture(); await f.begin(); c1Context(f);
  const reading = { level: 4, hardwarePercentage: 22 };
  batteryMessage(f, 'volume/state', reading); await drain();
  const before = f.changes.length;
  batteryMessage(f, 'volume/state', {});
  batteryMessage(f, 'metrics/headphones', { connected: [{}] }, { duplicate: true });
  await drain();
  assert.equal(f.changes.length, before + 1);
  assert.deepEqual(f.changes.at(-1).reasons, ['observation']);
  assert.equal(c1Device(f).volume.speaker, false);
  assert.equal(c1Device(f).volume.livePairOrder, undefined);
  assert.deepEqual(c1Device(f).state.topics['volume/state'].value, reading);
  f.boxes.push(box('SYNTHETIC_B')); await f.c.discover(); await drain();
  const count = f.changes.length;
  batteryMessage(f, 'volume/state', {}); c1Offline({ ...f, lifecycles: [f.lifecycles[0]] });
  await drain(); assert.equal(f.changes.length, count);
  assert.equal(c1Device(f).state.volume.shutdown, false);
});

test('C1 provisional live output cannot clear account shutdown if a sibling forces replacement before connected', async () => {
  const f = productionFixture(); await f.begin(); c1Offline(f);
  batteryMessage(f, 'metrics/headphones', c1Speaker);
  f.boxes.push(box('SYNTHETIC_B')); await f.c.discover(); c1Context(f);
  assert.equal(c1Device(f).volume.speaker, false);
  assert.equal(c1Device(f).state.volume.shutdown, true);
  batteryMessage(f, 'metrics/headphones', c1Speaker, {}, f.lifecycles.at(-1));
  assert.equal(c1Device(f).volume.speaker, true);
});

test('C1 incomplete discovery cannot erase shutdown when approval subsequently returns', async () => {
  const f = productionFixture(); await f.begin(); c1Offline(f);
  f.boxesResult = { ...ok([]), diagnostics: { ...diagnostics, rejectedEntries: 1 } };
  await f.c.discover();
  assert.equal(f.c.getVolumeCapability('SYNTHETIC_A'), undefined);
  f.boxesResult = undefined; f.boxes.push(box('SYNTHETIC_B'));
  await f.c.discover(); c1Context(f);
  assert.equal(c1Device(f).state.volume.shutdown, true);
  assert.equal(c1Device(f).volume.speaker, false);
  assert.equal(c1Device(f).volume.online, true);
});

test('R1 capability alone notifies withdrawal and restoration on the current production slot', async () => {
  const observed = [];
  const policy = { rules: [{ product: 'tb2', generation: 'tng', family: 'toniebox-2', decision: 'validated',
    protocol: 'ici-seven-state-topics', evidence: 'SYNTHETIC', requiredFeatures: ['stateOnly'] }] };
  const f = fixture({ options: { policy, enablePlaybackCommands: true, onProductionChange: event => {
    observed.push({ reasons: event.reasons, profile: f.c.getVolumeCapability('SYNTHETIC_A')?.profile });
  } } });
  await f.begin(); await drain();
  assert.equal(f.c.getVolumeCapability('SYNTHETIC_A').profile, 'normal-speaker');
  const slot = f.lifecycles[0];
  for (const withdraw of [true, false]) {
    observed.length = 0;
    const expected = [{ reasons: ['inventory'], profile: withdraw ? undefined : 'normal-speaker' }];
    // Negative control: the assertion must reject a missing transition even after successful discovery.
    await f.c.discover(); await drain();
    assert.deepEqual(observed, []);
    assert.throws(() => assert.deepEqual(observed, expected), assert.AssertionError);
    f.boxes = [withdraw ? box(undefined, { features: ['playbackControls', 'stateOnly'] }) : box()];
    await f.c.discover(); await drain();
    assert.deepEqual(observed, expected);
    assert.equal(f.c.getProductionInventory().authority, 'current');
    assert.equal(f.lifecycles.length, 1);
    assert.equal(f.lifecycles[0], slot);
    assert.equal(slot.stops, 0);
  }
});

for (const [label, invalid] of [['backslash', [box(undefined, { macAddress: 'BAD\\MAC' })]],
  ['overlength', [box(undefined, { macAddress: 'M'.repeat(257) })]],
  ['conflict', [box(), box('OTHER', { macAddress: box().macAddress })]],
  ['household', [box(undefined, { householdId: 'OTHER', macAddress: 'OTHER_MAC' })]]]) {
  for (const sibling of [false, true]) {
    test('R1 shutdown survives ' + label + ' route, sibling=' + sibling, async () => {
      const f = productionFixture();
      const others = sibling ? [box('SYNTHETIC_B')] : [];
      f.boxes.push(...others); await f.begin(); c1Offline(f);
      assert.equal(c1Device(f).state.volume.shutdown, true);
      f.boxes = [...invalid, ...others]; await f.c.discover();
      assert.equal(f.c.getVolumeCapability('SYNTHETIC_A'), undefined);
      if (sibling) {
        c1Context(f, f.lifecycles.at(-1), 'SYNTHETIC_B');
        assert.equal(f.c.getDevice('SYNTHETIC_B').volume.speaker, true);
      }
      f.boxes = [box(), ...others]; await f.c.discover();
      const lane = f.lifecycles.at(-1);
      c1Context(f, lane);
      assert.equal(c1Device(f).volume.online, true);
      assert.equal(c1Device(f).state.volume.shutdown, true);
      assert.equal(c1Device(f).volume.speaker, false);
      batteryMessage(f, 'metrics/headphones', c1Speaker, {}, lane);
      assert.equal(c1Device(f).volume.speaker, true);
      assert.equal(c1Device(f).state.volume.shutdown, false);
    });
  }
}

test('R1 verified replacement retires the old obligation even if the original identity returns', async () => {
  const f = productionFixture(); await f.begin(); c1Offline(f);
  f.boxes = [box(undefined, { macAddress: 'VALID_OTHER' })]; await f.c.discover();
  f.boxes = [box()]; await f.c.discover(); c1Context(f);
  assert.equal(c1Device(f).volume.speaker, true);
});

for (const value of [{}, { level: 4 }, { hardwarePercentage: 22 }]) {
  test('R1 intervening invalidation survives coalesced complete feedback ' + (Object.keys(value)[0] ?? 'malformed'), async () => {
    const f = productionFixture(); await f.begin(); c1Context(f);
    const send = report => batteryMessage(f, 'volume/state', report);
    const malformed = Object.keys(value).length === 0;
    if (malformed) {
      send({});
    }
    await drain(); f.changes.length = 0;
    const admission = c1Device(f).state.volume.order;
    send(value);
    const boundary = c1Device(f).state.volume.invalidatedAt;
    send({ level: 4, hardwarePercentage: 22 });
    assert.equal(f.changes.length, 0);
    await drain();
    assert.ok(boundary > admission);
    assert.equal(c1Device(f).state.volume.invalidatedAt, boundary);
    assert.ok(c1Device(f).volume.livePairOrder > boundary);
    assert.deepEqual(f.changes.map(e => e.reasons), [['observation']]);
    if (malformed) {
      send({}); await drain(); f.changes.length = 0;
      send({}); send({}); await drain();
      assert.deepEqual(f.changes, []);
    }
  });
}

test('R1 replacement provenance reaches production observers once per effective change', async () => {
  const f = productionFixture(); await f.begin(); c1Context(f); await drain();
  const status = f.lifecycles[0].options.onStatus;
  status({ phase: 'connecting', connected: false, replacement: 'proactive' }); await drain();
  f.changes.length = 0;
  const retry = { phase: 'waiting-retry', connected: false };
  status(retry); status(retry); await drain();
  assert.deepEqual(f.changes.map(e => e.reasons), [['transport']]);
  assert.equal(c1Device(f).volume.replacement, undefined);
  assert.equal(c1Device(f).volume.speaker, false);
  status(retry); await drain(); assert.equal(f.changes.length, 1);
  status({ phase: 'ready', connected: true, session: 2 });
  assert.equal(c1Device(f).volume.speaker, false);
});
