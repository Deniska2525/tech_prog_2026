// node status.js            - состояние и сравнение режимов (бенчмарк)
// node status.js --watch    - то же, обновляя каждые 2 с
// node status.js reset      - очистить всё в Redis (сброс счёта и кэша)
const { createClient } = require('redis');
const { keys } = require('./scripts');

async function section(redis, mode, now) {
  const K = keys(mode);
  const [n, size, seq, done, pendingAll, active, best, workers, workersMs, sum, started, finished] = await Promise.all([
    redis.get(K.n), redis.get(K.size), redis.get(K.seq), redis.get(K.done),
    redis.zCard(K.pending), redis.zCount(K.pending, now, '+inf'),
    redis.hGetAll(K.best), redis.hGetAll(K.workers), redis.hGetAll(K.workersMs),
    redis.get(K.sum), redis.get(K.started), redis.get(K.finished),
  ]);
  if (!n) return { mode, lines: [`[${mode}] не запускался`], r: null };
  const total = Math.ceil(Number(n) / Number(size));
  const wall = started && finished ? (Number(finished) - Number(started)) / 1000 : null;
  const cpu = Object.values(workersMs).reduce((a, b) => a + Number(b), 0) / 1000;
  const lines = [
    `[${mode}] N=${n}, блок ${size}`,
    `  блоков: выдано ${seq || 0}, посчитано ${done || 0} из ${total}; в работе ${active}, ждут (просрочены) ${pendingAll - active}`,
    `  рекорд по шагам: ${best.n ? `n=${best.n}, шагов ${best.steps}` : '-'}`,
    `  по воркерам: ${Object.keys(workers).length ? Object.entries(workers).map(([w, c]) => `${w}=${c}`).join(', ') : '-'}`,
    `  время: ${wall !== null ? `${wall.toFixed(2)} с (общее), ` : 'расчёт не завершён, '}${cpu.toFixed(2)} с (сумма по воркерам)`,
  ];
  return { mode, lines, r: { n: Number(n), done: Number(done || 0), total, wall, cpu, sum, best } };
}

async function show(redis) {
  const t = await redis.sendCommand(['TIME']);
  const now = Number(t[0]) + Number(t[1]) / 1e6;
  const a = await section(redis, 'nocache', now);
  const b = await section(redis, 'cache', now);
  console.log([...a.lines, ...b.lines].join('\n'));
  if (a.r && b.r && a.r.wall !== null && b.r.wall !== null) {
    const same = a.r.n === b.r.n && a.r.sum === b.r.sum && a.r.best.n === b.r.best.n && a.r.best.steps === b.r.best.steps;
    console.log('\nБЕНЧМАРК (одинаковое N):');
    console.log(`  без кэша: ${a.r.wall.toFixed(2)} с   с кэшем Redis: ${b.r.wall.toFixed(2)} с   ` +
      (b.r.wall < a.r.wall ? `кэш быстрее в ${(a.r.wall / b.r.wall).toFixed(2)} раза` : `кэш медленнее в ${(b.r.wall / a.r.wall).toFixed(2)} раза`));
    console.log(`  результаты ${same ? 'совпадают (сумма шагов и рекорд одинаковы)' : 'РАЗЛИЧАЮТСЯ - проверьте расчёт'}`);
  }
}

(async () => {
  const redis = createClient({ url: process.env.REDIS_URL || 'redis://redis:6379' });
  redis.on('error', (e) => console.error('redis:', e.message));
  await redis.connect();
  if (process.argv.includes('reset')) {
    await redis.flushAll();
    console.log('Redis очищен: счёт и кэш сброшены');
  } else if (process.argv.includes('--watch')) {
    for (;;) {
      console.log('\n--- ' + new Date().toLocaleTimeString('ru-RU') + ' ---');
      await show(redis);
      await new Promise((r) => setTimeout(r, 2000));
    }
  } else {
    await show(redis);
  }
  await redis.quit();
})().catch((e) => { console.error(e); process.exit(1); });

