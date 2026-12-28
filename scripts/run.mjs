// Runs the measurements one after another and saves one result file per step in results/<date>/.
// Usage: node scripts/run.mjs <connect|latency|environments|cpu|matrix|ttl|race|race2|race3|outage|hotkey|ecpu|all>
// Steps that already have a result file are skipped; set LAB_REDO=1 to run them again.
import { LambdaClient, GetFunctionConfigurationCommand, UpdateFunctionConfigurationCommand, waitUntilFunctionUpdatedV2 } from '@aws-sdk/client-lambda';
import { CloudWatchClient, GetMetricStatisticsCommand } from '@aws-sdk/client-cloudwatch';
import { checkAccount, stack, call, save, load, sleep, REGION } from './lib.mjs';

const which = process.argv[2] || 'all';
await checkAccount();
const o = await stack();
const lambda = new LambdaClient({ region: REGION }), cw = new CloudWatchClient({ region: REGION });

async function newEnvironment() {
  const { Environment } = await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: o.FunctionName }));
  await lambda.send(new UpdateFunctionConfigurationCommand({ FunctionName: o.FunctionName, Environment: { Variables: { ...Environment.Variables, RUN_ID: String(Date.now()) } } }));
  await waitUntilFunctionUpdatedV2({ client: lambda, maxWaitTime: 120 }, { FunctionName: o.FunctionName });
}
const metric = async (ns, name, dims, from, to) => {
  const r = await cw.send(new GetMetricStatisticsCommand({ Namespace: ns, MetricName: name, Dimensions: Object.entries(dims).map(([Name, Value]) => ({ Name, Value })), StartTime: from, EndTime: to, Period: 60, Statistics: ['Sum', 'Maximum'] }));
  return { sum: r.Datapoints.reduce((a, d) => a + d.Sum, 0), max: Math.max(0, ...r.Datapoints.map((d) => d.Maximum)), points: r.Datapoints.length };
};
const nextMinute = async (pad = 5000) => { const now = Date.now(); await sleep(60_000 - (now % 60_000) + pad); };

const steps = {
  // Ten new execution environments, default 5 s connection timeout.
  async connect() {
    const runs = [];
    for (let i = 0; i < 10; i++) { await newEnvironment(); const r = await call({ action: 'connectTime' }); runs.push(r); console.log('  connect', i, r.wasCold, JSON.stringify(r.first), JSON.stringify(r.rest.map((x) => x.error ?? x.ms))); }
    return { runs };
  },
  async latency() {
    const get1k = await call({ action: 'latency', samples: 1000, bytes: 1000 });
    const get10k = await call({ action: 'latency', samples: 1000, bytes: 10_000 });
    const query50 = await call({ action: 'queryLatency', samples: 200, items: 50, bytes: 1000 });
    return { get1k, get10k, query50 };
  },
  // The same comparison in eight new execution environments, because the network path differs between them.
  async environments() {
    const runs = [];
    for (let i = 0; i < 8; i++) { await newEnvironment(); const network = await call({ action: 'network' }); const r = await call({ action: 'latency', samples: 400, bytes: 1000 }); runs.push({ network, latency: r }); console.log('  environment', i, 'tcp', JSON.stringify(network.tcpConnectMs.map((x) => x.p50)), '| hit', r.hit.p50, r.hit.p99, '| direct', r.direct.p50, r.direct.p99, '| miss', r.miss.p50, '| cached strong', r.cachedStrong.p50, '| direct strong', r.directStrong.p50); }
    return { runs };
  },
  // How much work one vCPU gets done: the same closed loop with each client, alternating.
  async cpu() {
    const cells = [];
    for (const bytes of [1000, 10_000]) { await call({ action: 'seedLoad', bytes, keys: 100, prefix: 'cpu' }); for (const mode of ['direct', 'cached', 'direct', 'cached']) { const r = await call({ action: 'load', mode, bytes, keys: 100, concurrency: 40, seconds: 15, prefix: 'cpu' }); cells.push(r); console.log('  cpu', bytes, mode, r.okPerSec, '/s cpu', r.cpuShare, 'p50', r.ms.p50, JSON.stringify(r.errors)); } }
    return { cells };
  },
  matrix: () => call({ action: 'matrix', rounds: 50 }),
  async ttl() { const runs = []; for (let i = 0; i < 3; i++) runs.push(await call({ action: 'ttl' })); return { runs }; },
  async race() {
    const cells = [];
    for (const behavior of ['UPDATE_CACHED', 'INVALIDATE_ONLY']) for (const kind of ['read-write', 'two-puts', 'two-updates']) {
      const r = await call({ action: 'race', kind, behavior, rounds: 2000, concurrency: 10 }); cells.push(r); console.log('  race', JSON.stringify(r));
    }
    return { cells };
  },
  // The same two writers with more or less time between them, and three ways to avoid the problem.
  async race2() {
    const cells = [];
    for (const c of [{ kind: 'two-puts', spreadMs: 0 }, { kind: 'two-puts', spreadMs: 10 }, { kind: 'two-puts', spreadMs: 50 }, { kind: 'two-puts', spreadMs: 200 },
      { kind: 'two-updates-default' }, { kind: 'two-puts-then-strong-read' }, { kind: 'two-conditional-puts' }, { kind: 'one-update', rounds: 5000 }]) {
      const r = await call({ action: 'race', rounds: 2000, concurrency: 10, ...c }); cells.push(r); console.log('  race2', JSON.stringify(r));
    }
    return { cells };
  },
  // Two writers with a client each, and how long a wrong value lasts.
  async race3() {
    const cells = [];
    for (const c of [{ kind: 'two-puts', spreadMs: 0 }, { kind: 'two-puts' }, { kind: 'two-updates' }, { kind: 'two-updates-default' }, { kind: 'two-conditional-puts' }, { kind: 'two-puts-then-strong-read' }, { kind: 'two-puts', behavior: 'INVALIDATE_ONLY' }]) {
      const r = await call({ action: 'race', rounds: 2000, concurrency: 10, separateClients: true, ...c }); cells.push(r); console.log('  race3', JSON.stringify(r));
    }
    const lasts = await call({ action: 'raceUntilRight' }); console.log('  lasts', JSON.stringify(lasts));
    return { cells, lasts };
  },
  async outage() {
    const cells = [];
    for (const c of [{}, { connectionTimeout: 1000 }, { fallbackDuration: 0 }]) { const r = await call({ action: 'outage', ...c }); cells.push(r); console.log('  outage', JSON.stringify(r)); }
    return { cells };
  },
  // One 16 KB item: an eventually consistent read costs 2 read units, and one partition serves 3,000 a second.
  async hotkey() {
    const cells = []; await call({ action: 'seedLoad', bytes: 16_000, keys: 1, prefix: 'hot' });
    for (const mode of ['direct', 'cached']) for (const conc of [2, 10, 25]) {
      const startAt = Date.now() + 8000;
      const r = await Promise.all(Array.from({ length: 6 }, () => call({ action: 'load', mode, bytes: 16_000, keys: 1, concurrency: conc, seconds: 40, startAt, prefix: 'hot' })));
      cells.push({ mode, concurrency: conc * 6, parts: r }); console.log('  hotkey', mode, conc * 6, 'total ok/s', Math.round(r.reduce((a, x) => a + x.okPerSec, 0)), JSON.stringify(r.map((x) => [x.okPerSec, x.ms.p50, x.ms.p99, x.errors, x.cpuShare]))); await sleep(5000);
    }
    return { cells };
  },
  // A fixed number of cache hits inside its own minutes, then the billed units from CloudWatch.
  async ecpu() {
    const cells = [];
    for (const [bytes, count] of [[1000, 150_000], [10_000, 40_000]]) {
      await call({ action: 'seedLoad', bytes, keys: 100, prefix: 'ecpu' }); await nextMinute(65_000);
      const from = new Date(Math.floor(Date.now() / 60_000) * 60_000);
      const r = await call({ action: 'load', mode: 'cached', bytes, keys: 100, concurrency: 40, seconds: 200, count, prefix: 'ecpu' });
      const to = new Date(Math.ceil(Date.now() / 60_000) * 60_000); cells.push({ from, to, reads: r }); await nextMinute();
    }
    console.log('  waiting 5 minutes for CloudWatch'); await sleep(300_000);
    for (const c of cells) {
      c.ecpu = await metric('AWS/ElastiCache', 'ElastiCacheProcessingUnits', { clusterId: o.CacheName }, c.from, c.to);
      c.bytesUsed = await metric('AWS/ElastiCache', 'BytesUsedForCache', { clusterId: o.CacheName }, c.from, c.to);
      c.tableReadUnits = await metric('AWS/DynamoDB', 'ConsumedReadCapacityUnits', { TableName: o.Table }, c.from, c.to);
      console.log('  ecpu', c.reads.bytes, 'reads', c.reads.ok, JSON.stringify([c.ecpu, c.bytesUsed, c.tableReadUnits]));
    }
    return { cells };
  },
};

for (const [name, fn] of Object.entries(steps)) {
  if (which !== 'all' && which !== name) continue;
  if (load(name) && !process.env.LAB_REDO) { console.log(`${name}: already done, skipped`); continue; }
  const t = Date.now(); const r = await fn(); save(name, r);
  console.log(`${name}: done in ${Math.round((Date.now() - t) / 1000)} s`, JSON.stringify(r).slice(0, 2200));
}
