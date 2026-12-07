-- Кэш-прокси на Tarantool.
-- Клиент -> Tarantool (порт 8080) -> nginx. Ответы nginx с кодом 200 сохраняются в спейсе `cache`
-- на CACHE_TTL секунд (по умолчанию 300 = 5 минут) и отдаются клиенту из Tarantool,
-- пока не истекут. HTTP-сервер написан на встроенных модулях socket и http.client,
-- внешних rocks не нужно.
--
-- Заголовки ответа:  X-Cache: HIT | MISS | BYPASS | ERROR
--                    X-Cache-Age, X-Cache-Expires-In - секунд с момента сохранения / до истечения
-- Служебные адреса:  GET /_cache/stats,  POST /_cache/purge
local fiber = require('fiber')
local socket = require('socket')
local clock = require('clock')
local json = require('json')
local log = require('log')
local client = require('http.client')

local LISTEN_PORT = tonumber(os.getenv('LISTEN_PORT') or '8080')
local UPSTREAM = (os.getenv('UPSTREAM') or 'http://nginx:80'):gsub('/+$', '')
local TTL = tonumber(os.getenv('CACHE_TTL') or '300')
local MAX_BODY = tonumber(os.getenv('MAX_BODY') or tostring(512 * 1024))   -- крупнее не кэшируем

box.cfg{
    listen = 3301,
    work_dir = os.getenv('WORK_DIR') or '/var/lib/tarantool',
    memtx_memory = 128 * 1024 * 1024,
}

box.once('cache_schema_v1', function()
    local s = box.schema.space.create('cache')
    s:format({
        {name = 'key', type = 'string'},          -- 1: адрес запроса вместе с query-строкой
        {name = 'status', type = 'unsigned'},     -- 2: код ответа nginx
        {name = 'ctype', type = 'string'},        -- 3: Content-Type
        {name = 'body', type = 'string'},         -- 4: тело ответа
        {name = 'stored_at', type = 'number'},    -- 5: когда сохранено
        {name = 'expires_at', type = 'number'},   -- 6: когда истекает
    })
    s:create_index('pk', {parts = {'key'}})
    s:create_index('exp', {parts = {'expires_at'}, unique = false})
end)

local cache = box.space.cache
local stats = {hits = 0, misses = 0, bypass = 0, errors = 0}

local REASON = {
    [200] = 'OK', [301] = 'Moved Permanently', [302] = 'Found', [400] = 'Bad Request',
    [404] = 'Not Found', [405] = 'Method Not Allowed', [500] = 'Internal Server Error',
    [502] = 'Bad Gateway',
}

-- headers: массив пар {имя, значение}
local function send(s, status, headers, body, head_only)
    local lines = {'HTTP/1.1 ' .. status .. ' ' .. (REASON[status] or 'Status')}
    for _, h in ipairs(headers) do
        lines[#lines + 1] = h[1] .. ': ' .. tostring(h[2])
    end
    lines[#lines + 1] = 'Content-Length: ' .. #body
    lines[#lines + 1] = 'Connection: close'
    s:write(table.concat(lines, '\r\n') .. '\r\n\r\n' .. (head_only and '' or body))
end

local function age_headers(now, t)
    return {
        {'X-Cache-Age', tostring(math.floor(now - t[5]))},
        {'X-Cache-Expires-In', tostring(math.ceil(t[6] - now))},
    }
end

local function handle(s)
    local raw = s:read('\r\n\r\n', 10)
    if raw == nil or raw == '' then return end
    local method, uri = raw:match('^(%u+)%s+(%S+)%s+HTTP/')
    if method == nil then
        send(s, 400, {{'Content-Type', 'text/plain'}}, 'bad request\n')
        return
    end
    local path = uri:match('^[^?]*')

    -- служебные адреса
    if path == '/_cache/stats' and method == 'GET' then
        local body = json.encode({
            ttl = TTL, entries = cache:count(), hits = stats.hits,
            misses = stats.misses, bypass = stats.bypass, errors = stats.errors,
        })
        send(s, 200, {{'Content-Type', 'application/json'}}, body .. '\n')
        return
    end
    if path == '/_cache/purge' and method == 'POST' then
        local n = cache:count()
        cache:truncate()
        send(s, 200, {{'Content-Type', 'application/json'}}, json.encode({purged = n}) .. '\n')
        return
    end

    if method ~= 'GET' and method ~= 'HEAD' then
        send(s, 405, {{'Content-Type', 'text/plain'}, {'Allow', 'GET, HEAD'}}, 'method not allowed\n')
        return
    end
    local head_only = (method == 'HEAD')
    local now = clock.time()

    -- 1) есть в кэше и не истёк -> отдаём из Tarantool, к nginx не ходим
    local t = cache:get(uri)
    if t ~= nil and t[6] > now then
        stats.hits = stats.hits + 1
        local h = {{'Content-Type', t[3]}, {'X-Cache', 'HIT'}}
        for _, x in ipairs(age_headers(now, t)) do h[#h + 1] = x end
        send(s, t[2], h, t[4], head_only)
        return
    end

    -- 2) нет или истёк -> запрашиваем у nginx
    local ok, r = pcall(client.get, UPSTREAM .. uri, {timeout = 10, follow_location = false})
    if not ok or r == nil or r.status == nil or r.status >= 590 then
        stats.errors = stats.errors + 1
        send(s, 502, {{'Content-Type', 'text/plain'}, {'X-Cache', 'ERROR'}}, 'upstream error\n', head_only)
        return
    end
    local body = r.body or ''
    local ctype = (r.headers and r.headers['content-type']) or 'application/octet-stream'

    -- 3) успешный ответ запоминаем на TTL секунд, остальное (404, редиректы, ...) не кэшируем
    if r.status == 200 and #body <= MAX_BODY then
        cache:replace({uri, r.status, ctype, body, now, now + TTL})
        stats.misses = stats.misses + 1
        send(s, 200, {{'Content-Type', ctype}, {'X-Cache', 'MISS'},
                      {'X-Cache-Age', '0'}, {'X-Cache-Expires-In', tostring(math.ceil(TTL))}}, body, head_only)
    else
        stats.bypass = stats.bypass + 1
        local h = {{'Content-Type', ctype}, {'X-Cache', 'BYPASS'}}
        if r.headers and r.headers['location'] then h[#h + 1] = {'Location', r.headers['location']} end
        send(s, r.status, h, body, head_only)
    end
end

local function safe_handle(s)
    local ok, err = pcall(handle, s)
    if not ok then
        log.error('cache: %s', tostring(err))
        pcall(send, s, 500, {{'Content-Type', 'text/plain'}}, 'internal error\n')
    end
    pcall(function() s:close() end)
end

-- фоновая очистка истёкших записей
fiber.create(function()
    fiber.name('cache-gc')
    while true do
        fiber.sleep(math.min(TTL, 30))
        local now = clock.time()
        for _, t in ipairs(cache.index.exp:select({now}, {iterator = 'LT', limit = 1000})) do
            cache:delete(t[1])
        end
    end
end)

local server = socket.tcp_server('0.0.0.0', LISTEN_PORT, safe_handle)
if server == nil then
    error('не удалось открыть порт ' .. LISTEN_PORT)
end
log.info('cache proxy: порт %d, upstream %s, ttl %d с', LISTEN_PORT, UPSTREAM, TTL)

