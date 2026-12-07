// Приложение: проверяет гипотезу Коллатца (чётное n -> n/2, нечётное n -> 3n+1, пока не получится 1)
// для всех чисел 1..N и считает количество шагов до 1.
// Два режима (USE_CACHE=false / true): чистое вычисление и вычисление с кэшем в Redis.
// Запускайте сколько угодно контейнеров: блоки чисел между ними не пересекаются.
// Всё состояние хранится в Redis, поэтому после остановки счёт продолжается с того же места.
const os = require('os');
const { createClient } = require('redis');
const { keys, MEMO, CLAIM, RENEW, COMPLETE, RELEASE } = require('./scripts');

const SAFE = Number.MAX_SAFE_INTEGER / 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function stepsBig(n, s) {
  while (n !== 1n) {
    n = n % 2n === 0n ? n / 2n : 3n * n + 1n;
    s++;
  }
  return s;
}

// Количество шагов до 1 без кэша (при риске выхода за 2^53 переходим на BigInt).
function collatzSteps(start) {
  let n = start;
  let s = 0;
  while (n !== 1) {
    if (n % 2 === 0) {
      n /= 2;
    } else {
      if (n > SAFE) return stepsBig(BigInt(n), s);
      n = 3 * n + 1;
    }
    s++;
  }
  return s;
}

// Режим nocache: каждое число считается с нуля.
function batchNoCache(b, e) {
  let sum = 0, bestN = b, bestSteps = -1;
  for (let n = b; n <= e; n++) {
    const s = collatzSteps(n);
    sum += s;
    if (s > bestSteps) { bestSteps = s; bestN = n; }
  }
  return { sum, bestN, bestSteps };
}

// Режим cache: для n идём по траектории только до первого значения m < n, дальше берём
// готовое число шагов для m: из этого же пакета или из Redis (один MGET на пакет).
// Если m в Redis ещё нет (его блок считает другой воркер), досчитываем m напрямую.
// Результаты пакета записываются в Redis одним MSET.
async function batchCache(redis, b, e) {
  const len = e - b + 1;
  const ds = new Int32Array(len);          // шагов до первого значения ниже n
  const dm = new Float64Array(len);        // это значение m (0 - число посчитано сразу)
  const direct = new Int32Array(len);      // готовый ответ, если пришлось считать напрямую
  const need = new Set();
  for (let n = b; n <= e; n++) {
    const i = n - b;
    if (n === 1) { direct[i] = 0; continue; }
    let m = n, s = 0, big = false;
    while (m >= n) {
      if (m % 2 === 0) m /= 2;
      else { if (m > SAFE) { big = true; break; } m = 3 * m + 1; }
      s++;
    }
    if (big) { direct[i] = collatzSteps(n); continue; }
    ds[i] = s; dm[i] = m;
    if (m < b) need.add(m);
  }

  const known = new Map();
  if (need.size) {
    const ms = [...need];
    const vals = await redis.mGet(ms.map((m) => MEMO + m));
    ms.forEach((m, k) => known.set(m, vals[k] === null ? collatzSteps(m) : Number(vals[k])));
  }

  const res = new Int32Array(len);
  const pairs = [];
  let sum = 0, bestN = b, bestSteps = -1;
  for (let n = b; n <= e; n++) {
    const i = n - b;
    const m = dm[i];
    const s = m === 0 ? direct[i] : ds[i] + (m >= b ? res[m - b] : known.get(m));
    res[i] = s;
    pairs.push(MEMO + n, String(s));
    sum += s;
    if (s > bestSteps) { bestSteps = s; bestN = n; }
  }
  await redis.mSet(pairs);
  return { sum, bestN, bestSteps };
}

async function runWorker({ redis, id, mode, n: nEnv, chunkSize, leaseSeconds, batchSize, shouldStop, log, idleMs = 1000 }) {
  const K = keys(mode);
  await redis.set(K.n, String(nEnv), { NX: true });          // N и размер блока задаются один раз
  await redis.set(K.size, String(chunkSize), { NX: true });
  const N = Number(await redis.get(K.n));
  const size = Number(await redis.get(K.size));
  if (N !== nEnv) log(`внимание: в Redis уже сохранено N=${N} (в окружении N=${nEnv}); для нового N выполните сброс`);
  const total = Math.ceil(N / size);

  const [seq, done, pending] = await Promise.all([
    redis.get(K.seq), redis.get(K.done), redis.zCard(K.pending),
  ]);
  log(`старт: режим ${mode}, N=${N}, блоков ${total} по ${size}; выдано ${seq || 0}, посчитано ${done || 0}, в работе/ожидают ${pending}`);

  while (!(await shouldStop())) {
    let chunk = 0;
    try {
      chunk = Number(await redis.eval(CLAIM, { keys: [K.pending, K.seq, K.started], arguments: [String(leaseSeconds), String(total)] }));
      if (chunk === 0) {
        if (Number(await redis.get(K.done) || 0) >= total) break;   // всё посчитано
        await sleep(idleMs);                                        // блоки ещё в работе у других
        continue;
      }
      const start = (chunk - 1) * size + 1;
      const end = Math.min(chunk * size, N);

      const t0 = Date.now();
      let lastRenew = t0, sum = 0, bestN = start, bestSteps = -1, interrupted = false;
      for (let b = start; b <= end; b += batchSize) {
        if (await shouldStop()) { interrupted = true; break; }
        const e = Math.min(b + batchSize - 1, end);
        const r = mode === 'cache' ? await batchCache(redis, b, e) : batchNoCache(b, e);
        sum += r.sum;
        if (r.bestSteps > bestSteps) { bestSteps = r.bestSteps; bestN = r.bestN; }
        if (Date.now() - lastRenew > leaseSeconds * 333) {
          await redis.eval(RENEW, { keys: [K.pending], arguments: [String(chunk), String(leaseSeconds)] });
          lastRenew = Date.now();
        }
      }

      if (interrupted) {
        await redis.eval(RELEASE, { keys: [K.pending], arguments: [String(chunk)] });
        log(`блок ${chunk} возвращён в очередь (остановка)`);
        break;
      }

      const ok = await redis.eval(COMPLETE, {
        keys: [K.pending, K.done, K.best, K.workers, K.finished, K.sum, K.workersMs],
        arguments: [String(chunk), String(bestN), String(bestSteps), id, String(total), String(sum), String(Date.now() - t0)],
      });
      log(Number(ok) === 1
        ? `блок ${chunk}/${total}: числа ${start}..${end}, максимум шагов ${bestSteps} (n=${bestN}), ${Date.now() - t0} мс`
        : `блок ${chunk}: уже закрыт другим воркером, пропускаю`);
    } catch (e) {
      log(`ошибка: ${e.message}`);
      await sleep(2000);
    }
  }

  const [d, st, fin] = await Promise.all([redis.get(K.done), redis.get(K.started), redis.get(K.finished)]);
  if (Number(d || 0) >= total && st && fin) log(`ВСЕ ЧИСЛА 1..${N} ПОСЧИТАНЫ за ${((Number(fin) - Number(st)) / 1000).toFixed(2)} с (режим ${mode})`);
}

async function main() {
  const mode = String(process.env.USE_CACHE || 'false').toLowerCase() === 'true' ? 'cache' : 'nocache';
  const id = os.hostname();
  const log = (m) => console.log(`[${id}] ${m}`);

  const redis = createClient({ url: process.env.REDIS_URL || 'redis://redis:6379', disableOfflineQueue: true });
  redis.on('error', (e) => console.error(`[${id}] redis: ${e.message}`));
  await redis.connect();

  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  const N = Number(process.env.N || 100000);
  if (!Number.isInteger(N) || N < 1) { console.error('N должно быть целым числом >= 1'); process.exit(1); }

  await runWorker({
    redis, id, mode, log, n: N,
    chunkSize: Number(process.env.CHUNK_SIZE || 10000),
    leaseSeconds: Number(process.env.LEASE_SECONDS || 30),
    batchSize: Number(process.env.BATCH_SIZE || 1000),
    shouldStop: async () => stopping,
  });
  log('завершён');
  await redis.quit();
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { runWorker, collatzSteps };

