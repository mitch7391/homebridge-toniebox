import assert from 'node:assert/strict';
import net from 'node:net';
import { before, after, afterEach, mock, test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
let PlatformRuntime, createAccountCoordinator;
let forbidden = 0;
const runtimes = [];
before(async () => {
  const deny = () => {
    forbidden++; throw new Error('Forbidden network/timer');
  };
  mock.method(globalThis, 'fetch', deny); mock.method(net.Socket.prototype, 'connect', deny);
  mock.method(globalThis, 'setTimeout', deny); mock.method(globalThis, 'setInterval', deny);
  ({ PlatformRuntime } = await import('../dist/platformRuntime.js'));
  ({ createAccountCoordinator } = await import('../dist/toniebox/accountCoordinator.js'));
});
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) {
    runtime.stop();
  }
  await turn(); assert.equal(forbidden, 0);
});
after(() => mock.restoreAll());
const credentials = { username: ' SYNTHETIC_USER ', password: ' SYNTHETIC_PASSWORD ' };
const complete = { ok: true, recovery: { disposition: 'none', reason: 'complete', coverage: 'complete' } };
const retry = minimumRetryDelayMs => ({ ok: false, reason: 'discovery', recovery: {
  disposition: 'retry', reason: 'transient', coverage: 'unknown',
  ...(minimumRetryDelayMs === undefined ? {} : { minimumRetryDelayMs }),
} });
const deferred = () => {
  let resolve, reject; const promise = new Promise((a,b) => {
    resolve=a; reject=b;
  }); return { promise, resolve, reject };
};
async function drain() {
  for (let i=0;i<80;i++) {
    await Promise.resolve();
  }
}
function fixture(options = {}) {
  const f = { time: 0, jobs: new Set(), history: [], calls: [], logs: [], levels: [], result: complete };
  const schedule = (fn, ms) => {
    const job = { fn, ms }; f.jobs.add(job); f.history.push(job);
    return () => {
      f.jobs.delete(job); options.cancel?.();
    };
  };
  const logger = { debug: message => {
    f.levels.push(['debug', message]); return options.debug?.(f);
  }, info: message => {
    f.levels.push(['info', message]); f.logs.push(message); return options.log?.(f);
  },
  warn: message => {
    f.levels.push(['warn', message]); f.logs.push(message); return options.log?.(f);
  } };
  const factory = status => {
    f.calls.push('create'); f.status = status; options.factory?.(f);
    return {
      setCredentials(value) {
        f.credentials = value; f.calls.push('credentials'); options.credentials?.(f); return { ok: true };
      },
      start() {
        f.calls.push('start'); options.start?.(f); return { ok: true };
      },
      discover({ signal }) {
        f.calls.push('discover'); f.signal = signal; options.discover?.(f); return f.result;
      },
      stop() {
        f.calls.push('stop'); options.stop?.(f);
      },
    };
  };
  f.runtime = new PlatformRuntime(options.config === undefined ? credentials : options.config, logger,
    { coordinatorFactory: factory, now: () => f.time, schedule, jitter: () => 0, ...options.dependencies });
  runtimes.push(f.runtime);
  f.fire = () => {
    const job = [...f.jobs][0]; assert.ok(job); f.time += job.ms; job.fn();
  };
  return f;
}
test('construction snapshots credentials without effects; duplicate launch joins exactly once', async () => {
  const config = { ...credentials }; const f = fixture({ config }); config.password='OTHER';
  assert.deepEqual(f.calls, []); assert.equal(f.jobs.size, 0); f.runtime.launch(); f.runtime.launch(); await drain();
  assert.deepEqual(f.calls, ['create','credentials','start','discover']); assert.deepEqual(f.credentials, credentials);
  assert.equal(f.jobs.size, 0); assert.ok(f.logs.includes('Toniebox discovery completed.'));
});
for (const config of [{}, null, [], 'bad', { username:'x' }, { password:'x' }, { username:1,password:'x' },
  { username:'   ',password:'x' }, { username:'x',password:'' }, { username:'x',password:2 },
  { get username() {
    throw new Error('SYNTHETIC');
  } }, { username:'x',get password() {
    throw new Error('SYNTHETIC');
  } }]) {
  test('invalid or missing configuration remains offline: ' + typeof config, () => {
    const f=fixture({ config }); f.runtime.launch(); assert.deepEqual(f.calls, []); assert.equal(f.jobs.size,0);
    assert.doesNotMatch(JSON.stringify(f.logs), /SYNTHETIC/);
  });
}
test('successful partial enumeration logs degraded coverage without polling', async () => {
  const f=fixture(); f.result={ ok:true,recovery:{ disposition:'none',reason:'incomplete',coverage:'partial' } };
  f.runtime.launch(); await drain(); assert.equal(f.jobs.size,0); assert.match(f.logs.join(), /incomplete/);
});
test('bounded backoff never overlaps timers or discovery', async () => {
  const f=fixture(); f.result=retry(); f.runtime.launch(); await drain();
  for (const ms of [30000,120000,300000,900000,900000]) {
    assert.equal(f.jobs.size,1); assert.equal([...f.jobs][0].ms,ms);
    const before=f.calls.length; f.runtime.launch(); assert.equal(f.calls.length,before);
    f.fire(); await drain();
  }
  f.result=complete; f.fire(); await drain(); assert.equal(f.jobs.size,0);
  const count=f.calls.length; f.status({ phase:'retrying',connections:[] }); await drain(); assert.equal(f.calls.length,count);
});
for (const jitter of [0,0.5,1]) {
  test('positive jitter bound ' + jitter, async () => {
    const f=fixture({ dependencies:{ jitter:()=>jitter } }); f.result=retry(); f.runtime.launch(); await drain();
    assert.equal([...f.jobs][0].ms,30000*(1+0.2*jitter));
  });
}
test('server minimum dominates jitter and early callbacks do not dispatch', async () => {
  const f=fixture({ dependencies:{ jitter:()=>1 } }); f.result=retry(120000); f.runtime.launch(); await drain();
  assert.equal([...f.jobs][0].ms,120000); const old=[...f.jobs][0]; old.fn();
  assert.equal(f.calls.filter(x=>x==='discover').length,1); assert.equal(f.jobs.size,1);
  old.fn(); assert.equal(f.jobs.size,1);
});
test('very long deadline uses safe chunks without shortened cooldown', async () => {
  const f=fixture(); f.result=retry(5000000000); f.runtime.launch(); await drain();
  assert.equal([...f.jobs][0].ms,2147483647); f.fire();
  assert.equal([...f.jobs][0].ms,2147483647); f.fire();
  assert.equal([...f.jobs][0].ms,705032706); assert.equal(f.calls.filter(x=>x==='discover').length,1);
  f.result=complete; f.fire(); await drain(); assert.equal(f.calls.filter(x=>x==='discover').length,2); assert.equal(f.jobs.size,0);
});
for (const recovery of [undefined, {}, { disposition:'other' },
  { disposition:'retry',reason:'UNSUPPORTED',coverage:'unknown' },
  { disposition:'retry',reason:'permission',coverage:'unknown' },
  { disposition:'retry',reason:'transient',coverage:'complete' },
  { disposition:'retry',reason:'transient',coverage:'unknown',minimumRetryDelayMs:NaN },
  { disposition:'retry',reason:'transient',coverage:'unknown',minimumRetryDelayMs:Infinity },
  { disposition:'retry',reason:'transient',coverage:'unknown',minimumRetryDelayMs:-1 },
  { disposition:'attention',reason:'permission',coverage:'unknown' },
  { disposition:'attention',reason:'authentication',coverage:'unknown' },
  { disposition:'none',reason:'cancelled',coverage:'unknown' },
  { disposition:'none',reason:'stopped',coverage:'unknown' }]) {
  test('nonretry advice never schedules: ' + JSON.stringify(recovery), async () => {
    const f=fixture(); f.result={ ok:false,reason:'discovery',recovery }; f.runtime.launch(); await drain(); assert.equal(f.jobs.size,0);
  });
}
for (const stage of ['factory','credentials','start','discover']) {
  test('reentrant shutdown during '+stage+' revokes authority before continuing', async () => {
    const f=fixture({ [stage]:f=>f.runtime.stop() }); f.runtime.launch(); await drain();
    assert.equal(f.calls.filter(x=>x==='stop').length,1); assert.equal(f.jobs.size,0);
    if(stage!=='discover') {
      assert.equal(f.calls.includes('discover'),false);
    }
    f.runtime.launch(); assert.equal(f.calls.filter(x=>x==='create').length,1);
  });
}
for (const reject of [false,true]) {
  test('shutdown ignores late discovery '+reject, async () => {
    const f=fixture(),late=deferred(); f.result=late.promise; f.runtime.launch(); f.runtime.stop();
    const count=f.logs.length; assert.equal(f.signal.aborted,true);
    if(reject) {
      late.reject(new Error('SYNTHETIC'));
    } else {
      late.resolve(retry());
    }
    await drain(); f.status({ phase:'connected',connections:[{ lane:'production',status:{ phase:'ready',connected:true } }] });
    f.runtime.stop(); f.runtime.launch(); assert.equal(f.logs.length,count); assert.equal(f.jobs.size,0);
    assert.equal(f.calls.filter(x=>x==='stop').length,1);
  });
}
test('shutdown cancels retry even if cancellation throws and callback runs late', async () => {
  const f=fixture({ cancel:()=>{
    throw new Error('SYNTHETIC');
  } }); f.result=retry(); f.runtime.launch(); await drain();
  const old=[...f.jobs][0]; f.runtime.stop(); old.fn(); assert.equal(f.calls.filter(x=>x==='discover').length,1);
  assert.equal(f.calls.filter(x=>x==='stop').length,1);
});
for (const stage of ['factory','credentials','start','discover','stop']) {
  test('throwing dependency contained: '+stage, async () => {
    const f=fixture({ [stage]:()=>{
      throw new Error('SYNTHETIC_SECRET');
    } }); f.runtime.launch(); await drain(); f.runtime.stop();
    assert.equal(f.jobs.size,0); assert.doesNotMatch(JSON.stringify(f.logs),/SYNTHETIC/);
  });
}
for (const log of [()=>{
  throw new Error('SYNTHETIC');
},()=>Promise.reject(new Error('SYNTHETIC'))]) {
  test('throwing logger cannot prevent ownership or cleanup', async () => {
    const f=fixture({ log }); f.runtime.launch(); await drain(); f.runtime.stop(); assert.equal(f.calls.filter(x=>x==='stop').length,1);
  });
}
for (const dependencies of [ { jitter:()=>NaN }, { jitter:()=>-1 }, { jitter:()=>2 }, { now:()=>NaN },
  { schedule:()=>{
    throw new Error('SYNTHETIC');
  } }, { schedule:()=>null },
  { schedule:fn=>{
    fn();return ()=>{};
  } } ]) {
  test('invalid scheduler clock or jitter fails closed', async () => {
    const f=fixture({ dependencies }); f.result=retry(); f.runtime.launch(); await drain();
    assert.equal(f.calls.filter(x=>x==='discover').length <= 1,true); assert.equal(f.jobs.size,0);
    assert.doesNotMatch(JSON.stringify(f.logs),/SYNTHETIC/);
  });
}
test('regressing clock at retry cannot dispatch', async () => {
  const f=fixture(); f.time=100; f.result=retry(); f.runtime.launch(); await drain(); const job=[...f.jobs][0];
  f.time=99; job.fn(); assert.equal(f.calls.filter(x=>x==='discover').length,1); assert.equal(f.calls.filter(x=>x==='stop').length,1);
});
test('lane diagnostics are private and repeated flaps bounded without log timers', async () => {
  const f=fixture(); f.runtime.launch(); await drain();
  const ready={ phase:'connected',connections:[{ lane:'production',status:{ phase:'ready',connected:true,private:'SYNTHETIC' } }] };
  f.status(ready); f.status(ready);
  f.status({ ...ready,phase:'attention-required',connections:[...ready.connections,
    { lane:'experimental',status:{ phase:'attention-required',connected:false,error:{ private:'SYNTHETIC' } } }] });
  assert.match(f.logs.join(),/production connection established/); assert.match(f.logs.join(),/experimental connectivity requires attention/);
  assert.doesNotMatch(f.logs.join(),/production connection interrupted/);
  for(let i=0;i<100;i++) {
    f.status({ phase:'retrying',connections:[{ lane:'production',status:{ phase:'waiting-retry',connected:false } }] }); f.status(ready);
  }
  assert.equal(f.logs.filter(s=>s.includes('production connection established')).length,1);
  assert.equal(f.logs.filter(s=>s.includes('production connection retrying')).length,1);
  assert.equal(f.jobs.size,0); assert.doesNotMatch(f.logs.join(),/SYNTHETIC/);
});
test('status observer shutdown prevents misleading subsequent notices', async () => {
  const f=fixture({ log:f=>{
    if(f.logs.at(-1).includes('production connection established')) {
      f.runtime.stop();
    }
  } });
  f.runtime.launch(); await drain();
  f.status({ phase:'attention-required',connections:[{ lane:'production',status:{ phase:'ready',connected:true } },
    { lane:'experimental',status:{ phase:'attention-required',connected:false } }] });
  assert.doesNotMatch(f.logs.join(),/experimental/); assert.equal(f.calls.filter(x=>x==='stop').length,1);
});
test('actual coordinator is joined in same turn: one login and one discovery sequence', async () => {
  const calls=[],jobs=new Set();
  const diagnostics={ rejectedEntries:0,degradedEntries:0,duplicateEntries:0,ambiguousRoutingEntries:0,continuationDetected:false };
  const ok=value=>({ ok:true,value,diagnostics });
  const f=fixture({ dependencies:{ coordinatorFactory:onStatus=>createAccountCoordinator({ onStatus,
    clock:{ now:()=>({ monotonicMs:0,wallMs:0 }) },scheduler:{ schedule:(fn,ms)=>{
      const j={ fn,ms };jobs.add(j);return ()=>jobs.delete(j);
    } },
    authClient:{ login:async()=>{
      calls.push('login');return { ok:true,tokens:{ accessToken:'SYNTHETIC',refreshToken:'SYNTHETIC',
        tokenType:'Bearer',expiresInSeconds:300 } };
    },refresh:async()=>{
      throw new Error('Unexpected refresh');
    } },
    discoveryClient:{ getAccount:async()=>{
      calls.push('account');return ok({ id:'SYNTHETIC',identitySource:'uuid' });
    },
    getHouseholds:async()=>{
      calls.push('households');return ok([]);
    },getTonieboxes:async()=>{
      throw new Error('Unexpected boxes');
    } },
  }) } });
  f.runtime.launch(); await drain(); assert.deepEqual(calls,['login','account','households']);
  assert.match(f.logs.join(),/discovery completed/); assert.equal(f.jobs.size,0);
  f.runtime.stop(); assert.equal(jobs.size,0);
});

test('stop before launch remains terminal', () => {
  const f=fixture(); f.runtime.stop(); f.runtime.launch(); assert.deepEqual(f.calls,[]); assert.equal(f.jobs.size,0);
});
test('shutdown reentered by recovery getter cannot log or schedule', async () => {
  const f=fixture(); f.result={ ok:false,get recovery(){
    f.runtime.stop();return retry().recovery;
  } };
  f.runtime.launch(); await drain(); assert.equal(f.jobs.size,0);
  assert.equal(f.logs.at(-1),'Toniebox backend shutdown.'); assert.doesNotMatch(f.logs.join(),/retry scheduled/);
});
test('scheduler reentrant stop cancels newly returned handle', async () => {
  let cancelled=0;
  const f=fixture({ dependencies:{ schedule:()=>{
    f.runtime.stop();return ()=>{
      cancelled++;
    };
  } } });
  f.result=retry(); f.runtime.launch(); await drain(); assert.equal(cancelled,1);
  assert.equal(f.calls.filter(x=>x==='stop').length,1);
});
for (const phase of ['acquiring-token','connecting','ready','waiting-retry']) {
  test('shutdown after MQTT '+phase+' stops backend without rediscovery', async () => {
    const f=fixture(); f.runtime.launch(); await drain();
    f.status({ phase:'connecting',connections:[{ lane:'production',status:{ phase,connected:phase==='ready' } }] });
    f.runtime.stop(); f.runtime.stop();
    assert.equal(f.calls.filter(x=>x==='stop').length,1); assert.equal(f.calls.filter(x=>x==='discover').length,1);
  });
}

test('commissioning build switch is explicitly disabled and normal logs contain no commissioning records', async () => {
  const { COMMISSIONING_BUILD } = await import('../dist/toniebox/commissioning.js');
  assert.equal(COMMISSIONING_BUILD, false);
  const f = fixture(); f.runtime.launch(); await drain(); f.runtime.stop();
  assert.doesNotMatch(f.logs.join(), /commissioning/);
});

test('commissioning build activation wires bounded observer and suppresses late logger delivery', async () => {
  const { readFileSync } = await import('node:fs');
  const { Buffer } = await import('node:buffer');
  const { URL } = await import('node:url');
  const fakeSource = 'export const calls=[]; export let observer; export function createAccountCoordinator(o) {'
    + 'observer=o.onCommissioning; calls.push("create"); return {'
    + 'setCredentials(){calls.push("credentials"); return {ok:true}},'
    + 'start(){calls.push("start"); return {ok:true}},'
    + 'discover(){calls.push("discover"); return Promise.resolve({ok:true,recovery:{disposition:"none",reason:"complete",coverage:"complete"}})},'
    + 'stop(){calls.push("stop")}}}';
  const fakeUrl='data:text/javascript;base64,'+Buffer.from(fakeSource).toString('base64');
  const fake=await import(fakeUrl);
  const runtimeUrl=new URL('../dist/platformRuntime.js',import.meta.url);
  let source=readFileSync(runtimeUrl,'utf8');
  assert.ok(source.includes('import { COMMISSIONING_BUILD }'));
  source=source.replace(/import \{ COMMISSIONING_BUILD \} from '[^']+';/, 'const COMMISSIONING_BUILD = true;');
  source=source.replace('\'./toniebox/accountCoordinator.js\'',JSON.stringify(fakeUrl));
  source=source.replace('\'./deviceCatalogue.js\'', JSON.stringify(new URL('./deviceCatalogue.js', runtimeUrl).href));
  const { PlatformRuntime: EnabledRuntime }=await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));
  const logs=[]; const runtime=new EnabledRuntime(credentials,{ info:m=>logs.push(m),warn:m=>logs.push(m) });
  runtimes.push(runtime); assert.deepEqual(fake.calls,[]); assert.deepEqual(logs,[]);
  runtime.launch(); await drain(); assert.equal(typeof fake.observer,'function');
  fake.observer({ kind:'session',lane:'production',established:1 });
  assert.match(logs.join(),/commissioning diagnostics active/); assert.match(logs.join(),/established/);
  runtime.stop(); const n=logs.length; fake.observer({ kind:'session',lane:'production',established:2 });
  assert.equal(logs.length,n); assert.deepEqual(fake.calls,['create','credentials','start','discover','stop']);
});

const productionStatus = status => ({ phase: 'connected', connections: [{ lane: 'production', status }] });
const readyStatus = (session, replacement) => ({ phase: 'ready', connected: true, session, ...(replacement ? { replacement } : {}) });
const rotatingStatus = { phase: 'connecting', connected: false, replacement: 'proactive' };
const productionLogs = f => f.levels.filter(([, message]) => message.includes('production'));

test('healthy credential rotations log DEBUG only after initial INFO, including duplicates and old ready', async () => {
  const f = fixture(); f.runtime.launch(); await drain();
  f.status(productionStatus({ phase: 'connecting', connected: false }));
  f.status(productionStatus(readyStatus(1))); f.status(productionStatus(readyStatus(1)));
  assert.deepEqual(productionLogs(f), [['info', 'Toniebox production connection established.']]);
  for (let session = 2; session <= 5; session++) {
    f.time += 240000;
    f.status(productionStatus(rotatingStatus)); f.status(productionStatus(rotatingStatus));
    f.status(productionStatus(readyStatus(session - 1, 'proactive')));
    assert.equal(productionLogs(f).at(-1)[1], 'Toniebox production connection replacing credentials.');
    f.status(productionStatus(readyStatus(session, 'proactive')));
    f.status(productionStatus(readyStatus(session, 'proactive')));
  }
  assert.equal(productionLogs(f).filter(([level]) => level === 'info').length, 1);
  assert.equal(productionLogs(f).filter(([level]) => level === 'warn').length, 0);
  assert.equal(productionLogs(f).filter(([level]) => level === 'debug').length, 8);
  assert.equal(productionLogs(f).at(-1)[1], 'Toniebox production credential replacement complete.');
  assert.equal(f.jobs.size, 0); assert.equal(f.calls.filter(x => x === 'discover').length, 1);
});

for (const failure of ['waiting-retry', 'attention-required', 'idle', 'absent']) {
  test('failed or abandoned proactive replacement stays visible: ' + failure, async () => {
    const f = fixture(); f.runtime.launch(); await drain(); f.status(productionStatus(readyStatus(1)));
    f.time = 240000; f.status(productionStatus(rotatingStatus));
    f.status(failure === 'absent' ? { phase: 'idle', connections: [] } : productionStatus({ phase: failure,
      connected: false, replacement: 'proactive', error: { kind: 'authentication-refused' } }));
    const expected = failure === 'waiting-retry' ? 'retrying' : failure === 'attention-required' ? 'requires attention' : 'interrupted';
    assert.deepEqual(productionLogs(f).at(-1), ['warn', 'Toniebox production connection ' + expected + '.']);
    f.status(productionStatus(readyStatus(2, 'proactive')));
    assert.deepEqual(productionLogs(f).at(-1), ['info', 'Toniebox production connection established.']);
    assert.ok(!productionLogs(f).some(([, m]) => m.includes('replacement complete')));
  });
}
for (const replacement of [undefined, null, {}, 'unknown', 'recovery']) {
  test('missing or non-proactive metadata cannot hide an interruption: ' + JSON.stringify(replacement), async () => {
    const f = fixture(); f.runtime.launch(); await drain(); f.status(productionStatus(readyStatus(1)));
    f.time = 240000; f.status(productionStatus({ phase: 'connecting', connected: false, replacement }));
    assert.deepEqual(productionLogs(f).at(-1), ['warn', 'Toniebox production connection interrupted.']);
    f.status(productionStatus(readyStatus(2, replacement)));
    assert.deepEqual(productionLogs(f).at(-1), ['info', 'Toniebox production connection established.']);
    assert.ok(!productionLogs(f).some(([level]) => level === 'debug'));
  });
}
test('proactive-labelled initial ready is INFO and malformed connecting evidence is not maintenance', async () => {
  const f = fixture(); f.runtime.launch(); await drain();
  f.status(productionStatus(rotatingStatus)); f.status(productionStatus(readyStatus(1, 'proactive')));
  assert.deepEqual(productionLogs(f), [['info', 'Toniebox production connection established.']]);
  f.time = 240000;
  f.status(productionStatus({ ...rotatingStatus, error: { kind: 'timeout', private: 'SYNTHETIC_SECRET' } }));
  assert.deepEqual(productionLogs(f).at(-1), ['warn', 'Toniebox production connection interrupted.']);
  assert.doesNotMatch(JSON.stringify(f.levels), /SYNTHETIC/);
});
test('experimental and account attention remain visible during maintenance', async () => {
  const f = fixture(); f.runtime.launch(); await drain(); f.status(productionStatus(readyStatus(1)));
  f.time = 240000;
  f.status({ phase: 'attention-required', connections: [...productionStatus(rotatingStatus).connections,
    { lane: 'experimental', status: { phase: 'attention-required', connected: false } }] });
  assert.ok(f.levels.some(([level, m]) => level === 'warn' && m.includes('experimental connectivity requires attention')));
  f.status({ phase: 'attention-required', reason: 'authentication', connections: [] });
  assert.ok(f.levels.some(([level, m]) => level === 'warn' && m === 'Toniebox authentication requires attention.'));
});
for (const mode of ['throw', 'reject', 'stop', 'reenter']) {
  test('DEBUG observer containment and terminal shutdown: ' + mode, async () => {
    let acted = false;
    const f = fixture({ debug: value => {
      if (acted) {
        return;
      }
      acted = true;
      if (mode === 'throw') {
        throw new Error('SYNTHETIC_SECRET');
      }
      if (mode === 'reject') {
        return Promise.reject(new Error('SYNTHETIC_SECRET'));
      }
      if (mode === 'stop') {
        value.runtime.stop();
      }
      if (mode === 'reenter') {
        value.status(productionStatus(readyStatus(2, 'proactive')));
      }
    } });
    f.runtime.launch(); await drain(); f.status(productionStatus(readyStatus(1)));
    f.time = 240000; f.status(productionStatus(rotatingStatus));
    f.status(productionStatus(readyStatus(2, 'proactive'))); await drain();
    if (mode === 'stop') {
      assert.ok(!productionLogs(f).some(([, m]) => m.includes('replacement complete')));
    } else {
      assert.equal(productionLogs(f).filter(([, m]) => m.includes('replacement complete')).length, 1);
    }
    f.runtime.stop(); const count = f.levels.length;
    f.status(productionStatus(rotatingStatus)); f.status(productionStatus(readyStatus(3, 'proactive'))); await drain();
    assert.equal(f.levels.length, count); assert.equal(f.calls.filter(x => x === 'stop').length, 1);
    assert.equal(f.jobs.size, 0); assert.doesNotMatch(JSON.stringify(f.levels), /SYNTHETIC/);
  });
}

test('rapid maintenance notices retain the existing per-message throttle without timers', async () => {
  const f = fixture(); f.runtime.launch(); await drain(); f.status(productionStatus(readyStatus(1)));
  for (let session = 2; session <= 10; session++) {
    f.status(productionStatus(rotatingStatus)); f.status(productionStatus(readyStatus(session, 'proactive')));
  }
  assert.equal(productionLogs(f).filter(([level]) => level === 'debug').length, 2);
  f.time = 60000;
  f.status(productionStatus(rotatingStatus)); f.status(productionStatus(readyStatus(11, 'proactive')));
  assert.equal(productionLogs(f).filter(([level]) => level === 'debug').length, 4);
  assert.equal(productionLogs(f).filter(([level]) => level === 'info').length, 1);
  assert.equal(f.jobs.size, 0);
});

for (const enabled of [undefined, false, true, 'true']) {
  test('trusted playback opt-in reaches both factories: ' + String(enabled), async () => {
    const seen = [], coordinator = { setCredentials: () => ({ ok: true }), start: () => ({ ok: true }),
      discover: async () => complete, stop() {} };
    const f = fixture({ config: { ...credentials, enablePlaybackCommands: true }, dependencies: {
      enablePlaybackCommands: enabled,
      coordinatorFactory: (_status, _change, permission) => {
        seen.push(permission); return coordinator;
      },
      presentationFactory: (reader, permission) => {
        assert.equal(reader, coordinator); seen.push(permission); return { refresh() {}, stop() {} };
      },
    } });
    f.runtime.launch(); await drain(); assert.deepEqual(seen, [enabled === true, enabled === true]);
  });
}

test('runtime forwards coalesced battery authority changes from the real coordinator', async () => {
  const { TextEncoder } = globalThis;
  const snapshots = [], jobs = new Set(); let lifecycle, coordinator, degraded = false;
  const diagnostics = { rejectedEntries: 0, degradedEntries: 0, duplicateEntries: 0, ambiguousRoutingEntries: 0, continuationDetected: false };
  const ok = value => ({ ok: true, value, diagnostics });
  const f = fixture({ dependencies: {
    coordinatorFactory: (onStatus, onProductionChange) => coordinator = createAccountCoordinator({ onStatus, onProductionChange,
      clock: { now: () => ({ monotonicMs: 0, wallMs: 0 }) }, scheduler: { schedule: fn => {
        jobs.add(fn); return () => jobs.delete(fn);
      } },
      authClient: { login: async () => ({ ok: true, tokens: { accessToken: 'SYNTHETIC', refreshToken: 'SYNTHETIC',
        tokenType: 'Bearer', expiresInSeconds: 300 } }), refresh: async () => {
        throw new Error('Unexpected refresh');
      } },
      discoveryClient: { getAccount: async () => ok({ id: 'SYNTHETIC', identitySource: 'uuid' }),
        getHouseholds: async () => ok([{ id: 'SYNTHETIC_HOUSE' }]),
        getTonieboxes: async () => degraded ? { ...ok([]), diagnostics: { ...diagnostics, rejectedEntries: 1 } }
          : ok([{ id: 'SYNTHETIC_ROUTE', macAddress: 'SYNTHETIC_MAC',
            product: 'tb2', generation: 'tng', features: ['playbackControls'] }]) },
      lifecycleFactory: options => {
        lifecycle = options; return { start: () => options.onStatus({ phase: 'ready', connected: true, session: 1 }),
          stop() {}, getStatus: () => ({ phase: 'idle', connected: false }) };
      },
    }),
    presentationFactory: reader => ({ refresh() {
      snapshots.push(reader.getDevice('SYNTHETIC_ROUTE'));
    }, stop() {} }),
  } });
  f.runtime.launch(); await drain();
  const send = (topic, value) => lifecycle.onMessage({ routeId: 'SYNTHETIC_ROUTE', topic: 'external/toniebox/SYNTHETIC_MAC/' + topic,
    payload: new TextEncoder().encode(JSON.stringify(value)), session: 1, retained: false, qos: 1, duplicate: false, receivedAtMs: 1 });
  send('online-state', { onlineState: 'connected' }); send('metrics/battery', { percent: 64, status: 'charging' }); await drain();
  assert.equal(snapshots.at(-1).state.batteryChargingSession, 1);
  const count = snapshots.length;
  send('online-state', { onlineState: 'disconnected' }); send('online-state', { onlineState: 'connected' }); await drain();
  assert.equal(snapshots.length, count + 1);
  assert.equal(snapshots.at(-1).state.batteryChargingSession, undefined);
  assert.equal(snapshots.at(-1).state.topics['metrics/battery'].value.percent, 64);
  send('metrics/battery', { percent: 64, status: 'charging' }); await drain();
  assert.equal(snapshots.at(-1).state.batteryChargingSession, 1);
  send('metrics/headphones', { speaker: { output: true }, connected: [] });
  send('volume/state', { level: 4, hardwarePercentage: 22 }); await drain();
  assert.ok(snapshots.at(-1).volume.livePairOrder);
  const prior = snapshots.length;
  send('volume/state', {}); send('metrics/headphones', {}); await drain();
  assert.equal(snapshots.length, prior + 1);
  assert.equal(snapshots.at(-1).volume.livePairOrder, undefined);
  assert.equal(snapshots.at(-1).volume.speaker, false);
  assert.equal(snapshots.at(-1).state.topics['volume/state'].value.hardwarePercentage, 22);
  assert.equal(snapshots.at(-1).state.batteryChargingSession, 1);
  const installed = lifecycle;
  degraded = true; await coordinator.discover(); await drain();
  assert.equal(coordinator.getProductionInventory().authority, 'last-known');
  assert.equal(snapshots.at(-1).state.batteryChargingSession, undefined);
  send('metrics/battery', { percent: 18, status: 'charging' }); await drain();
  assert.equal(snapshots.at(-1).state.topics['metrics/battery'].value.percent, 18);
  assert.equal(snapshots.at(-1).state.batteryChargingSession, undefined);
  degraded = false; await coordinator.discover(); await drain();
  assert.equal(coordinator.getProductionInventory().authority, 'current'); assert.equal(lifecycle, installed);
  assert.equal(snapshots.at(-1).state.batteryChargingSession, undefined);
  send('metrics/battery', { percent: 18, status: 'charging' }); await drain();
  assert.equal(snapshots.at(-1).state.batteryChargingSession, 1);
  f.runtime.stop(); assert.equal(jobs.size, 0);
});

for (const bad of [true, 1, false, 'GROUPED', ' grouped', null, undefined, {}, [], 'PRIVATE']) {
  test('F2 invalid mode is isolated ' + JSON.stringify(bad), async () => {
    const config = { ...credentials, playbackSwitch: bad, volumeSlider: 'separate', enablePlaybackCommands: true };
    const calls = [];
    const f = fixture({ config, dependencies: { presentationFactory: (_, enabled, layout) => {
      calls.push({ enabled, layout }); return { stop() {} };
    } } });
    config.volumeSlider = 'grouped';
    f.runtime.launch(); f.runtime.launch(); await drain();
    assert.deepEqual(f.credentials, credentials);
    assert.deepEqual(calls, [{ enabled: false, layout: { playbackSwitch: 'disabled', volumeSlider: 'separate' } }]);
    assert.equal(f.levels.filter(([level]) => level === 'warn').length, 1);
    assert.doesNotMatch(f.logs.join(' '), /PRIVATE|SYNTHETIC/);
  });
}

test('F2 throwing layout getters cannot suppress credentials or leak errors', async () => {
  for (const key of ['playbackSwitch', 'volumeSlider']) {
    let reads = 0, seen;
    const config = { ...credentials, playbackSwitch: 'separate', volumeSlider: 'grouped' };
    const expected = { ...config, [key]: 'disabled' };
    Object.defineProperty(config, key, { get() {
      reads++; throw Error('PRIVATE');
    } });
    const f = fixture({ config, dependencies: { enablePlaybackCommands: true, presentationFactory: (_, enabled, layout) => {
      seen = { enabled, layout }; return { stop() {} };
    } } });
    f.runtime.launch(); await drain();
    assert.equal(reads, 1); assert.deepEqual(f.credentials, credentials);
    assert.equal(seen.enabled, true); assert.equal(Object.isFrozen(seen.layout), true);
    assert.deepEqual({ ...credentials, ...seen.layout }, expected);
    assert.doesNotMatch(f.logs.join(' '), /PRIVATE/);
    assert.equal(f.logs.filter(s => s.includes(key)).length, 1);
  }
});

test('F2 missing settings preserve E defaults', async () => {
  let layout;
  const f = fixture({ dependencies: { presentationFactory: (_, enabled, modes) => {
    layout = modes; return { stop() {} };
  } } });
  f.runtime.launch(); await drain();
  assert.deepEqual(layout, { playbackSwitch: 'grouped', volumeSlider: 'disabled' });
});

const selector = '12345678-1234-4abc-8def-123456789abc';
const disabled = { playbackSwitch: 'disabled', volumeSlider: 'disabled', debug: false };
async function resolved(config, options = {}) {
  let layout;
  const f = fixture({ ...options, config: { ...credentials, ...config }, dependencies: {
    presentationFactory: (_, enabled, modes) => {
      assert.equal(enabled, false);
      layout = modes;
      return { stop() {} };
    },
  } });
  f.runtime.launch(); await drain();
  return { f, layout };
}

test('D1 startup canonical lookup is detached and an individual record resets missing fields', async () => {
  const row = { accessoryId: selector.toUpperCase(), debug: true };
  const { layout } = await resolved({ devices: [row], playbackSwitch: 'separate', volumeSlider: 'grouped' });
  row.volumeSlider = 'grouped'; row.debug = false;
  assert.deepEqual(layout.resolve(selector), { playbackSwitch: 'grouped', volumeSlider: 'disabled', debug: true });
  assert.deepEqual(layout.resolve('unmatched'), { playbackSwitch: 'separate', volumeSlider: 'grouped', debug: false });
});

for (const bad of [null, 'bad', {}, Array(101).fill({ accessoryId: selector, volumeSlider: 'grouped' }),
  Object.defineProperty([1], '0', { get() {
    throw Error('PRIVATE');
  } })]) {
  test('D1 unreliable collection fails closed ' + (Array.isArray(bad) ? bad.length : String(bad)), async () => {
    const { layout, f } = await resolved({ devices: bad, volumeSlider: 'separate' });
    assert.deepEqual(layout.resolve(selector), disabled);
    assert.deepEqual(layout.resolve('other'), disabled);
    assert.doesNotMatch(f.logs.join(' '), /PRIVATE/);
    assert.deepEqual(f.credentials, credentials);
  });
}

test('D1 malformed selector and bad fields are isolated with bounded sanitised warnings', async () => {
  const row = { accessoryId: selector, playbackSwitch: 'separate', debug: 1,
    get volumeSlider() {
      throw Error('PRIVATE');
    } };
  const { layout, f } = await resolved({ devices: [null, {}, { accessoryId: selector + ' ' }, row], debug: 'true' });
  assert.deepEqual(layout.resolve(selector), { ...disabled, playbackSwitch: 'separate' });
  assert.deepEqual(layout.resolve('unrelated'), { ...disabled, playbackSwitch: 'grouped' });
  assert.ok(f.levels.filter(([k]) => k === 'warn').length <= 3);
  assert.doesNotMatch(f.logs.join(' '), /PRIVATE|SYNTHETIC|12345678|Toniebox Debug/);
});

test('D1 duplicate canonical selectors quarantine only that device, independent of order', async () => {
  const a = { accessoryId: selector, playbackSwitch: 'separate', debug: true };
  const b = { accessoryId: selector.toUpperCase(), volumeSlider: 'grouped' };
  const next = { ...a, accessoryId: selector.replace('1234', 'abcd') };
  for (const devices of [[a, b, next], [next, b, a]]) {
    const { layout } = await resolved({ devices });
    assert.deepEqual(layout.resolve(selector), disabled);
    assert.equal(layout.resolve(next.accessoryId).debug, true);
  }
});

for (const debug of [false, true]) {
  for (const individual of [false, true]) {
    test('D1 Debug truth table ' + [debug, individual].join('/'), async () => {
      const { f, layout } = await resolved({ debug, devices: [{ accessoryId: selector, debug: individual }] });
      assert.equal(layout.resolve(selector).debug, debug || individual);
      assert.equal(layout.resolve('other').debug, debug);
      const active = () => f.logs.filter(l => l.startsWith('[Toniebox Debug]'));
      assert.equal(active().length > 0, debug);
      const before = active().length;
      for (let i = 0; i < 50; i++) {
        f.status({ phase: 'active', connections: [{ lane: 'production', status: { connected: true, phase: 'ready', error: 'PRIVATE' } }] });
      }
      assert.equal(active().length - before, Number(debug));
      assert.doesNotMatch(f.logs.join(' '), /PRIVATE|SYNTHETIC|12345678/);
    });
  }
}

test('D1 throwing diagnostic logger cannot prevent normal discovery or manufacture permission', async () => {
  const { f } = await resolved({ debug: true, enablePlaybackCommands: true }, { log() {
    throw Error('PRIVATE');
  } });
  assert.deepEqual(f.credentials, credentials);
  assert.ok(f.calls.includes('discover'));
});
