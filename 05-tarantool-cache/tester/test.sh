#!/bin/sh
# Тестер кэша на curl.
#   PROXY_URL   - адрес кэша Tarantool   (по умолчанию http://127.0.0.1:8080)
#   ORIGIN_URL  - адрес nginx напрямую   (по умолчанию http://127.0.0.1)
#   CACHE_TTL   - ожидаемое время жизни кэша, секунд (по умолчанию 300)
#   WAIT_EXPIRE=1 - дополнительно дождаться истечения кэша (ждёт CACHE_TTL секунд)
PROXY=${PROXY_URL:-http://127.0.0.1:8080}
ORIGIN=${ORIGIN_URL:-http://127.0.0.1}
TTL=${CACHE_TTL:-300}
H=/tmp/h.$$
B=/tmp/b.$$
fail=0

pass() { echo "PASS: $1"; }
bad()  { echo "FAIL: $1"; fail=1; }
check() { if [ "$2" = "$3" ]; then pass "$1"; else bad "$1 (ожидалось '$2', получено '$3')"; fi; }

# get URL: сохраняет заголовки в $H, тело в $B, печатает код ответа
get() { curl -s -D "$H" -o "$B" -w '%{http_code}' "$1"; }
# hdr ИМЯ: значение заголовка из последнего ответа
hdr() { grep -i "^$1:" "$H" | head -n 1 | tr -d '\r' | sed 's/^[^:]*: *//'; }
# число запросов, которые обработал nginx (3-е число 3-й строки stub_status)
origin_requests() { curl -s "$ORIGIN/stub_status" | awk 'NR==3 {print $3}'; }

echo "== ждём кэш на $PROXY"
i=0
until curl -s -o /dev/null --max-time 2 "$PROXY/_cache/stats"; do
  i=$((i + 1))
  [ "$i" -ge 60 ] && { echo "FAIL: кэш не отвечает"; exit 1; }
  sleep 1
done

echo "== сброс кэша"
check "POST /_cache/purge -> 200" 200 "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$PROXY/_cache/purge")"

echo "== первый запрос идёт к nginx, следующие - из кэша"
base=$(origin_requests)
check "GET /time (1-й раз): код" 200 "$(get "$PROXY/time")"
check "GET /time (1-й раз): X-Cache" MISS "$(hdr X-Cache)"
first=$(cat "$B")
n=0
while [ "$n" -lt 5 ]; do
  n=$((n + 1))
  code=$(get "$PROXY/time")
  if [ "$code" = 200 ] && [ "$(hdr X-Cache)" = HIT ] && [ "$(cat "$B")" = "$first" ]; then
    pass "GET /time (повтор $n): HIT, тело то же"
  else
    bad "GET /time (повтор $n): код=$code X-Cache=$(hdr X-Cache)"
  fi
done
left=$(hdr X-Cache-Expires-In)
if [ -n "$left" ] && [ "$left" -ge 1 ] && [ "$left" -le "$TTL" ]; then
  pass "X-Cache-Expires-In=$left (в пределах 1..$TTL)"
else
  bad "X-Cache-Expires-In=$left (ожидалось 1..$TTL)"
fi
after=$(origin_requests)
# между двумя чтениями stub_status: 1 запрос кэша к nginx (MISS) + само второе чтение
check "nginx получил ровно 1 запрос за 6 обращений к кэшу" $((base + 2)) "$after"

echo "== кэш отдаёт сохранённый ответ, а не свежий"
curl -s "$ORIGIN/time" > "$B"
if [ "$(cat "$B")" != "$first" ]; then pass "nginx напрямую отдаёт другой ответ (ответ в кэше устарел намеренно)"; else bad "прямой ответ nginx совпал с кэшем"; fi

echo "== разные адреса и query-строки кэшируются отдельно"
get "$PROXY/time?x=1" >/dev/null; check "GET /time?x=1 (1-й раз)" MISS "$(hdr X-Cache)"
get "$PROXY/time?x=1" >/dev/null; check "GET /time?x=1 (2-й раз)" HIT "$(hdr X-Cache)"
get "$PROXY/time?x=2" >/dev/null; check "GET /time?x=2 (1-й раз)" MISS "$(hdr X-Cache)"
get "$PROXY/about.html" >/dev/null; check "GET /about.html (1-й раз)" MISS "$(hdr X-Cache)"
get "$PROXY/about.html" >/dev/null; check "GET /about.html (2-й раз)" HIT "$(hdr X-Cache)"
if hdr Content-Type | grep -qi 'text/html'; then pass "Content-Type из кэша: $(hdr Content-Type)"; else bad "Content-Type из кэша: $(hdr Content-Type)"; fi
curl -s "$ORIGIN/about.html" > "$H.o"
if cmp -s "$B" "$H.o"; then pass "тело из кэша совпадает с ответом nginx"; else bad "тело из кэша не совпадает с nginx"; fi
rm -f "$H.o"

echo "== не-200 ответы не кэшируются"
check "GET /nope: код" 404 "$(get "$PROXY/nope")"
check "GET /nope: X-Cache" BYPASS "$(hdr X-Cache)"
get "$PROXY/nope" >/dev/null; check "GET /nope (повтор): X-Cache" BYPASS "$(hdr X-Cache)"

echo "== HEAD и служебные адреса"
check "HEAD /about.html: X-Cache" HIT "$(curl -s -I "$PROXY/about.html" | tr -d '\r' | grep -i '^x-cache:' | sed 's/^[^:]*: *//')"
check "DELETE /time -> 405" 405 "$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$PROXY/time")"
hits=$(curl -s "$PROXY/_cache/stats" | grep -o '"hits":[0-9]*' | cut -d: -f2)
if [ -n "$hits" ] && [ "$hits" -ge 5 ]; then pass "/_cache/stats: hits=$hits"; else bad "/_cache/stats: hits=$hits"; fi

if [ "$WAIT_EXPIRE" = 1 ]; then
  echo "== ждём истечения кэша ($TTL с)"
  sleep $((TTL + 2))
  check "после TTL: X-Cache" MISS "$(get "$PROXY/time" >/dev/null; hdr X-Cache)"
  if [ "$(cat "$B")" != "$first" ]; then pass "после TTL: ответ обновился"; else bad "после TTL: ответ не обновился"; fi
else
  echo "(проверка истечения пропущена: запустите с WAIT_EXPIRE=1 и небольшим CACHE_TTL, например 10)"
fi

rm -f "$H" "$B"
if [ "$fail" = 0 ]; then echo "ВСЕ ПРОВЕРКИ ПРОЙДЕНЫ"; else echo "ЕСТЬ ОШИБКИ"; fi
exit "$fail"

