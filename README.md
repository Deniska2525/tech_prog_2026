# Лабораторные работы по Docker

Три работы: каждая запускается в своём Docker. Проверялись на виртуальной машине Alpine Linux.

## Подготовка

```sh
apk add docker docker-compose git
rc-update add docker default
rc-service docker start
```

## Проброс портов (VirtualBox)

- 8080 -> 8080 / TCP
- 20080 -> 80 / TCP

## 01-nginx: собственная страница в nginx
Образ на базе nginx:alpine со своей стартовой страницей (index.html).

```sh
cd 01-nginx
docker build -t my-nginx .
docker run -d --name my-nginx -p 8080:80 my-nginx
```
Адрес: http://127.0.0.1:8080/

## 02-docker-game: игра ZigZag тремя способами
Игра: https://github.com/michaelkolesidis/zigzag (Vite + React Three Fiber).
Репозиторий игры в каталог не входит, его нужно клонировать:

```sh
cd 02-docker-game
git clone https://github.com/michaelkolesidis/zigzag.git zigzag
```

Три Dockerfile:
- Dockerfile.1-prebuilt   - игра собрана заранее на хосте (pnpm build), в образ копируется готовый dist.
- Dockerfile.2-multistage - игра собирается при сборке образа (multi-stage), в итоговом образе только nginx и статика.
- Dockerfile.3-runtime    - игра собирается при старте контейнера.

~ Подход 1 (на хосте нужны nodejs, npm, pnpm):
```sh
cd zigzag && HUSKY=0 pnpm install --config.strict-dep-builds=false ; pnpm build ; cd ..
docker build -f Dockerfile.1-prebuilt -t game-prebuilt .
docker run -d --name game-prebuilt -p 8080:80 game-prebuilt
```

~ Подход 2:
```sh
docker build -f Dockerfile.2-multistage -t game-multistage .
docker run -d --name game-multistage -p 8080:80 game-multistage
```

~ Подход 3 (после запуска подождать 1-3 минуты, пока идёт сборка):
```sh
docker build -f Dockerfile.3-runtime -t game-runtime .
docker run -d --name game-runtime -p 8080:80 game-runtime
```

Контейнеры запускаются по очереди на одном порту: перед следующим подходом
предыдущий контейнер удаляется (docker rm -f <имя>).
Адрес: http://127.0.0.1:8080/

## 03-www-db: nginx + PHP-FPM + MySQL + PostgreSQL + Redis
Запуск через docker-compose. Страница показывает версии трёх баз данных.

```sh
cd 03-www-db
docker-compose up -d --build
docker-compose ps
```
Адрес: http://127.0.0.1/ (порт 80 на машине должен быть свободен)

Остановка: 
```sh
docker-compose down
```

# 04-kollatz: гипотеза Коллатца (Node.js + Redis), с кэшем и без

Для каждого числа от 1 до N: если n чётное, n -> n/2, иначе n -> 3n+1, пока не получится 1.
Считается количество шагов. Расчёт выполняется в двух режимах, результаты сравниваются бенчмарком:
- `app-nocache` - каждое число считается с нуля;
- `app-cache` - Redis используется как кэш: для n считаем траекторию только до первого значения m < n,
  дальше берём готовое число шагов для m из Redis (один MGET на пакет), результаты пакета пишем в Redis (MSET).

Контейнеры (docker-compose): приложение на Node.js (`app-nocache` или `app-cache`) и хранилище `redis`.
Количество чисел N задаётся через окружение (файл `.env` или переменная `N`).

## Как работает распределение
- Числа делятся на блоки (по умолчанию 10000). Контейнер берёт блок из Redis атомарным Lua-скриптом,
  поэтому несколько контейнеров считают параллельно и не пересекаются.
- У блока "в работе" есть аренда (30 с): если контейнер упал, блок берёт другой.
  При обычной остановке (docker stop) блок возвращается сразу.
- Всё состояние (выданные и готовые блоки, итоги, время) лежит в Redis (том `redis-data`),
  поэтому после остановки и запуска счёт продолжается с того же места.
- Когда посчитан последний блок, контейнеры завершаются сами.

## Запуск
```sh
cd 04-kollatz
docker-compose up -d --build app-nocache      # N берётся из .env (по умолчанию 100000)
docker-compose logs -f app-nocache            # закончится, когда всё посчитано
```
Другое N:
```sh
N=1000000 docker-compose up -d app-nocache
```
Несколько контейнеров параллельно:
```sh
docker-compose up -d --scale app-nocache=3
```

## Бенчмарк (режимы по очереди, чтобы не мешали друг другу)
```sh
docker-compose run --rm app-nocache node status.js reset   # чистое состояние
docker-compose up -d app-nocache && docker-compose logs -f app-nocache
docker-compose up -d app-cache && docker-compose logs -f app-cache
docker-compose run --rm app-cache node status.js           # сравнение режимов
```
`status.js` показывает для каждого режима прогресс, рекорд по шагам, время (общее и сумму по воркерам),
а при двух завершённых режимах - сравнение времени и проверку, что результаты совпадают.
Состояние в любой момент: `docker-compose run --rm app-cache node status.js --watch`.

## Остановка и продолжение
```sh
docker-compose stop     # остановить всё, данные в Redis сохраняются
docker-compose start    # продолжить с того же места
docker-compose down     # удалить контейнеры, данные остаются в томе
docker-compose down -v  # удалить и данные (начать с нуля)
```
Для измерения времени расчёт лучше не прерывать: общее время считается от первого до последнего блока.

# 05-tarantool-cache: кэш на Tarantool перед nginx

Контейнеры (docker-compose):
- `nginx`: источник данных (origin): статические страницы, `/time` (ответ меняется при каждом запросе) и `/stub_status` (счётчик запросов);
- `tarantool`: кэш-прокси. Клиенты ходят на порт 8080. Tarantool при первом запросе забирает ответ у nginx,
  сохраняет его в спейсе `cache` на 5 минут (`CACHE_TTL=300`) и дальше отдаёт клиенту сам, не обращаясь к nginx;
- `tester`: тестер на curl (запускается отдельной командой).

HTTP-сервер кэша написан на встроенных модулях Tarantool (`socket`, `http.client`), внешние модули не нужны.

## Как работает кэш
- Ключ: адрес запроса вместе с query-строкой (`/time` и `/time?x=1` кэшируются отдельно).
- Кэшируются только ответы nginx с кодом 200 (тело до 512 КБ). 404, редиректы и ошибки не кэшируются.
- Заголовки ответа: `X-Cache: HIT | MISS | BYPASS | ERROR`, `X-Cache-Age` и `X-Cache-Expires-In` (секунды).
- Истёкшие записи удаляются фоновой задачей; данные лежат на диске (том `tarantool-data`).
- Служебные адреса: `GET /_cache/stats` (hits, misses, entries), `POST /_cache/purge` (очистка кэша).

## Запуск
```sh
cd 05-tarantool-cache
docker-compose up -d --build
docker-compose ps
```
Проверка вручную:
```sh
curl -i http://127.0.0.1:8080/time    # 1-й раз X-Cache: MISS
curl -i http://127.0.0.1:8080/time    # дальше X-Cache: HIT, тело то же
curl http://127.0.0.1/time            # nginx напрямую: ответ другой
```
В браузере: кэш `http://localhost:8080/`, nginx напрямую `http://localhost:20080/` (при пробросе портов VirtualBox из лабы 3).
Порт 80 на ВМ должен быть свободен.

## Тестер (curl)
```sh
docker-compose run --rm tester
```
Проверяет: первый запрос MISS, повторы HIT с тем же телом, nginx получил ровно один запрос
(по счётчику `stub_status`), разные адреса и query-строки кэшируются отдельно, 404 не кэшируется,
HEAD, метод DELETE даёт 405, статистика. Код возврата 0, если всё прошло.

Проверка истечения кэша (ждёт TTL; для быстрого прогона зададим 10 секунд):
```sh
CACHE_TTL=10 docker-compose up -d --build
WAIT_EXPIRE=1 CACHE_TTL=10 docker-compose run --rm tester
```
Тестер можно запустить и на самой ВМ (нужен curl: `apk add curl`):
```sh
sh tester/test.sh
```

## Остановка
```sh
docker-compose down       # данные кэша остаются в томе
docker-compose down -v    # вместе с данными
```

