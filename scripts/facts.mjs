// Prints every number the article uses, read straight from the result files.
// Usage: node scripts/facts.mjs [results/<date>]
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = process.argv[2] ? join(ROOT, process.argv[2]) : join(ROOT, 'results', readdirSync(join(ROOT, 'results')).sort().pop());
const R = (n) => (existsSync(join(dir, `${n}.json`)) ? JSON.parse(readFileSync(join(dir, `${n}.json`), 'utf8')) : null);
const median = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const range = (a) => `${Math.min(...a)}..${Math.max(...a)} (median ${median(a).toFixed(2)})`;
const sum = (a) => a.reduce((x, y) => x + y, 0);
console.log(`# facts from results/${dir.split(/[\\/]/).pop()}\n`);

const m = R('matrix');
if (m) {
  console.log('## Right after a write: how many cached reads returned the new state');
  for (const [k, v] of Object.entries(m)) if (v?.rounds) console.log(` ${k.padEnd(44)} GetItem ${v.getFresh}/${v.rounds}, GetItem with projection ${v.projectionFresh}/${v.rounds}, Query ${v.queryFresh}/${v.rounds}${v.primed === v.rounds ? '' : ` (primed ${v.primed})`}`);
}
const t = R('ttl');
if (t) console.log('\n## A stale entry lives as long as its TTL (seconds)\n', t.runs.map((r) => `item ${r.item.ttl}: ${r.item.staleSec} | missing item ${r.negative.ttl}: ${r.negative.staleSec} | query ${r.query.ttl}: ${r.query.staleSec}`).join('\n '));

const races = [...(R('race')?.cells || []), ...(R('race2')?.cells || []), ...(R('race3')?.cells || [])];
if (races.length) {
  console.log('\n## Two requests for one key at the same time, all through the cache: cache differs from DynamoDB afterwards');
  for (const r of races) console.log(` ${r.kind.padEnd(27)} ${r.behavior.padEnd(16)} start within ${String(r.spreadMs).padStart(3)} ms: ${String(r.wrong).padStart(4)} of ${r.rounds} (${(100 * r.wrong / r.rounds).toFixed(2)}%), still wrong 3 s later ${r.stillWrongAfter3s}, request errors ${r.errors}${r.separateClients ? ', separate clients' : ''}`);
  const w = R('race3')?.lasts; if (w) console.log(` item TTL ${w.item_ttl} s: ${w.wrong} wrong entries in ${w.rounds} rounds, wrong for ${range(w.wrongForSec)} s`);
}
const e = R('environments');
if (e) {
  console.log(`\n## Latency of 1 KB items in ${e.runs.length} new execution environments, ${e.runs[0].latency.samples} samples each (ms)`);
  for (const k of ['hit', 'direct', 'miss', 'directStrong', 'cachedStrong']) console.log(` ${k.padEnd(13)} p50 ${range(e.runs.map((r) => r.latency[k].p50))} | p99 ${range(e.runs.map((r) => r.latency[k].p99))}`);
  console.log(` opening a TCP connection to the cache, p50 per address and environment: ${range(e.runs.flatMap((r) => (r.network.tcpConnectMs || []).map((x) => x.p50)))} | fastest hit ${Math.min(...e.runs.map((r) => r.latency.hit.min))}`);
  console.log(` hit faster than direct at p50 by ${range(e.runs.map((r) => Number((r.latency.direct.p50 - r.latency.hit.p50).toFixed(2))))}`);
}
const l = R('latency');
if (l) { console.log('\n## Latency by size, one environment (ms)'); for (const [k, v] of Object.entries(l)) console.log(` ${k}: hit ${v.hit.p50}/${v.hit.p99}, direct ${v.direct.p50}/${v.direct.p99}, miss ${v.miss.p50}/${v.miss.p99} (p50/p99, n=${v.hit.n})`); }
const c = R('connect');
if (c) console.log(`\n## install(): connecting to the cache\n first call in ${c.runs.length} new environments: ${range(c.runs.map((r) => r.first.ms))} ms, errors ${c.runs.filter((r) => r.first.error).length}`);
const cpu = R('cpu');
if (cpu) { console.log('\n## Reads one vCPU gets through'); for (const r of cpu.cells) console.log(` ${r.bytes} bytes ${r.mode}: ${r.okPerSec}/s at CPU ${r.cpuShare}`); }
const h = R('hotkey');
if (h) { console.log('\n## One 16 KB item, 6 functions, 40 s'); for (const x of h.cells) console.log(` ${x.mode.padEnd(6)} ${String(x.concurrency).padStart(3)} at a time: ${Math.round(sum(x.parts.map((p) => p.okPerSec)))}/s, throttled ${sum(x.parts.map((p) => p.errors.ThrottlingException || 0))} of ${sum(x.parts.map((p) => p.sent))}, highest CPU ${Math.max(...x.parts.map((p) => p.cpuShare))}`); }
const o = R('outage');
if (o) { console.log('\n## Connection to the cache cut for 20 s'); for (const x of o.cells) console.log(` connectionTimeout ${x.connectionTimeout}, fallbackDuration ${x.fallbackDuration}: before p50 ${x.before.ms.p50} | first seconds: slowest ${x.firstSecondsOfCut.ms.max} ms, errors ${x.firstSecondsOfCut.errors}/${x.firstSecondsOfCut.reads} | rest p50 ${x.restOfCut.ms.p50}, errors ${x.restOfCut.errors}/${x.restOfCut.reads} | write during the cut: ${x.writeDuringCut.result} | at the end cache says ${x.cachedValueAtEnd}, DynamoDB says ${x.truthAtEnd}`); }

// us-east-1 list prices on the day of the run (AWS Price List API)
const PRICE = { ecpu: 0.0023 / 1e6, readUnit: 0.125 / 1e6, gbHour: 0.084, minGb: 0.1 };
const u = R('ecpu');
if (u) {
  const floor = PRICE.gbHour * PRICE.minGb * 730;
  console.log(`\n## Cost. Smallest cache: $${floor.toFixed(2)} a month (0.1 GB, 730 h)`);
  for (const x of u.cells) {
    const reads = x.reads.ok + x.reads.keys, perHit = x.ecpu.sum / reads, units = x.tableReadUnits.sum / x.reads.keys;
    const hit = perHit * PRICE.ecpu, direct = units * PRICE.readUnit, even = floor / (direct - hit);
    console.log(` ${x.reads.bytes} bytes: ${perHit.toFixed(2)} ECPU per hit = $${(hit * 1e6).toFixed(4)} per million; DynamoDB ${units} read units = $${(direct * 1e6).toFixed(4)} per million; break-even ${Math.round(even / 1e6)} million hits a month = ${(even / (730 * 3600)).toFixed(0)} a second`);
  }
}
