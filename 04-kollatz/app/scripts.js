// Ключи Redis и Lua-скрипты. Каждый скрипт выполняется в Redis атомарно,
// поэтому несколько воркеров не могут получить один и тот же блок чисел.
//
// Состояние отдельно для каждого режима (nocache / cache), префикс kollatz:<режим>:
//   n, chunk_size  - N и размер блока (запоминаются при первом запуске)
//   chunk_seq      - сколько блоков выдано (блок c = числа (c-1)*size+1 .. min(c*size, N))
//   pending        - ZSET: блоки "в работе", значение = время окончания аренды
//   done_chunks    - сколько блоков посчитано
//   best           - HASH: число с наибольшим количеством шагов (n, steps)
//   sum_steps      - сумма шагов по всем числам (контроль: должна совпасть в обоих режимах)
//   workers        - HASH: воркер -> блоков;   workers_ms - HASH: воркер -> мс вычислений
//   started, finished - метки времени (мс) начала и конца расчёта (бенчмарк)
// Кэш (только режим cache): kollatz:memo:<n> = число шагов для n.
function keys(mode) {
  const p = `kollatz:${mode}:`;
  return {
    n: p + 'n', size: p + 'chunk_size', seq: p + 'chunk_seq', pending: p + 'pending',
    done: p + 'done_chunks', best: p + 'best', sum: p + 'sum_steps',
    workers: p + 'workers', workersMs: p + 'workers_ms',
    started: p + 'started', finished: p + 'finished',
  };
}
const MEMO = 'kollatz:memo:';

// Взять блок: сначала просроченный (воркер упал или остановлен), иначе новый; если все выданы - 0.
// KEYS: pending, seq, started   ARGV: срок аренды (с), всего блоков
const CLAIM = `
local t = redis.call('TIME')
local now = tonumber(t[1]) + tonumber(t[2]) / 1000000
local expired = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', now, 'LIMIT', 0, 1)
local chunk
if #expired > 0 then
  chunk = expired[1]
else
  local seq = tonumber(redis.call('GET', KEYS[2]) or '0')
  if seq >= tonumber(ARGV[2]) then
    return '0'
  end
  chunk = tostring(redis.call('INCR', KEYS[2]))
end
redis.call('SETNX', KEYS[3], string.format('%.0f', now * 1000))
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[1]), chunk)
return chunk
`;

// Продлить аренду блока (если блок ещё "в работе").
// KEYS: pending   ARGV: блок, срок аренды
const RENEW = `
local t = redis.call('TIME')
local now = tonumber(t[1]) + tonumber(t[2]) / 1000000
return redis.call('ZADD', KEYS[1], 'XX', 'CH', now + tonumber(ARGV[2]), ARGV[1])
`;

// Блок посчитан: убрать из "в работе", обновить итоги. Если блок уже закрыл
// другой воркер (аренда истекла), ничего не делаем - так нет двойного учёта.
// Когда посчитан последний блок, ставится метка finished.
// KEYS: pending, done, best, workers, finished, sum, workersMs
// ARGV: блок, лучшее n, его шаги, имя воркера, всего блоков, сумма шагов блока, мс вычислений
const COMPLETE = `
if redis.call('ZREM', KEYS[1], ARGV[1]) == 0 then
  return 0
end
local done = redis.call('INCR', KEYS[2])
local curSteps = redis.call('HGET', KEYS[3], 'steps')
local curN = redis.call('HGET', KEYS[3], 'n')
local steps = tonumber(ARGV[3])
local n = tonumber(ARGV[2])
if (not curSteps) or steps > tonumber(curSteps) or (steps == tonumber(curSteps) and n < tonumber(curN)) then
  redis.call('HSET', KEYS[3], 'n', ARGV[2], 'steps', ARGV[3])
end
redis.call('HINCRBY', KEYS[4], ARGV[4], 1)
redis.call('INCRBY', KEYS[6], ARGV[6])
redis.call('HINCRBY', KEYS[7], ARGV[4], ARGV[7])
if done >= tonumber(ARGV[5]) then
  local t = redis.call('TIME')
  redis.call('SET', KEYS[5], string.format('%.0f', tonumber(t[1]) * 1000 + tonumber(t[2]) / 1000))
end
return 1
`;

// Вернуть блок сразу (при остановке воркера), чтобы его мог взять другой.
// KEYS: pending   ARGV: блок
const RELEASE = `
return redis.call('ZADD', KEYS[1], 'XX', 'CH', 0, ARGV[1])
`;

module.exports = { keys, MEMO, CLAIM, RENEW, COMPLETE, RELEASE };

