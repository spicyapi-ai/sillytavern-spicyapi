import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    SpicyApiError,
    SpicyClient,
    SpicyTaskError,
    formatUsd,
    hostOf,
    normalizeBaseUrl,
    parseRetryAfter,
    proxyUrl,
    usdToNumber,
} from '../src/client.js';

function jsonResponse(body, status = 200, headers = {}) {
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

function envelope(data, code = 200, msg = 'success') {
    return { code, msg, data, request_id: 'req_test' };
}

/** A SillyTavern `providerRequests` stand-in that records calls and answers from a queue. */
function fakeProviderRequests(handlers, { hasKey = true, apiVersion = 1 } = {}) {
    const queue = Array.isArray(handlers) ? handlers.slice() : [handlers];
    const calls = [];
    const api = {
        apiVersion,
        hasKey: typeof hasKey === 'function' ? hasKey : () => hasKey,
        async send(request) {
            calls.push(request);
            const handler = queue.length > 1 ? queue.shift() : queue[0];
            return handler(request);
        },
        calls,
    };
    return api;
}

/** A fetch stand-in (for signed output downloads) that records calls and answers from a queue. */
function fakeFetch(...handlers) {
    const calls = [];
    const impl = async (url, init = {}) => {
        calls.push({ url: String(url), init });
        const handler = handlers.length > 1 ? handlers.shift() : handlers[0];
        return handler(String(url), init);
    };
    impl.calls = calls;
    return impl;
}

test('proxyUrl encodes the whole target so the query string survives', () => {
    const url = proxyUrl('http://127.0.0.1:8000/', 'https://files.example/x.png?sig=1&exp=2');
    assert.equal(url, 'http://127.0.0.1:8000/proxy/https%3A%2F%2Ffiles.example%2Fx.png%3Fsig%3D1%26exp%3D2');
    assert.equal(decodeURIComponent(url.split('/proxy/')[1]), 'https://files.example/x.png?sig=1&exp=2');
});

test('normalizeBaseUrl strips trailing slashes and API suffixes', () => {
    assert.equal(normalizeBaseUrl(''), 'https://api.spicyapi.ai');
    assert.equal(normalizeBaseUrl('https://api.spicyapi.ai/'), 'https://api.spicyapi.ai');
    assert.equal(normalizeBaseUrl('https://api.spicyapi.ai/v1'), 'https://api.spicyapi.ai');
    assert.equal(normalizeBaseUrl('https://api.spicyapi.ai/api/v1/'), 'https://api.spicyapi.ai');
    assert.equal(hostOf('https://API.SpicyAPI.ai:8443/v1'), 'api.spicyapi.ai:8443');
});

test('formatUsd keeps every significant digit and at least cents', () => {
    assert.equal(formatUsd('0.01'), '$0.01');
    assert.equal(formatUsd('0.0246078'), '$0.0246078');
    assert.equal(formatUsd('1.5'), '$1.50');
    assert.equal(formatUsd('2'), '$2.00');
    assert.equal(formatUsd('0.120000'), '$0.12');
    assert.equal(usdToNumber('0.045'), 0.045);
    assert.equal(usdToNumber('n/a'), null);
});

test('request uses providerRequests with bearer auth and never sets credential headers', async () => {
    const providerRequests = fakeProviderRequests(() => jsonResponse(envelope({ available: '1.50', held: '0', total: '1.50' })));
    const client = new SpicyClient({ providerRequests });
    const balance = await client.balance();
    assert.equal(balance.available, '1.50');
    assert.equal(providerRequests.calls.length, 1);
    const call = providerRequests.calls[0];
    assert.equal(call.url, 'https://api.spicyapi.ai/api/v1/chat/credit');
    assert.equal(call.method, 'GET');
    assert.deepEqual(call.auth, { mode: 'bearer' });
    assert.equal(call.body, undefined);
    assert.equal(call.headers.Accept, 'application/json');
    assert.equal('Authorization' in call.headers, false);
    assert.equal(client.lastRoute, 'server');
});

test('an API error keeps the server message, code and request id', async () => {
    const providerRequests = fakeProviderRequests(() => jsonResponse({ code: 40004, msg: 'resolution: 4k is not served', data: null, request_id: 'req_abc' }, 400));
    const client = new SpicyClient({ providerRequests });
    await assert.rejects(client.quote('m', { prompt: 'x' }), error => {
        assert.ok(error instanceof SpicyApiError);
        assert.equal(error.code, 40004);
        assert.equal(error.status, 400);
        assert.match(error.describe(), /resolution: 4k is not served/);
        assert.match(error.describe(), /request_id req_abc/);
        return true;
    });
    assert.equal(providerRequests.calls.length, 1, 'a 400 is not retried');
});

test('a 503 is retried and then succeeds', async () => {
    const providerRequests = fakeProviderRequests([
        () => jsonResponse({ code: 503, msg: 'busy', request_id: 'r' }, 503, { 'Retry-After': '0' }),
        () => jsonResponse(envelope({ items: [] })),
    ]);
    const client = new SpicyClient({ providerRequests });
    const items = await client.listModels({ modality: 'image', includeSchema: true });
    assert.deepEqual(items, []);
    assert.equal(providerRequests.calls.length, 2);
    assert.equal(providerRequests.calls[1].url, 'https://api.spicyapi.ai/api/v1/models?modality=image&includeSchema=1');
});

test('a 50302 failure is never retried', async () => {
    const providerRequests = fakeProviderRequests(() => jsonResponse({ code: 50302, msg: 'upstream failed', request_id: 'r2' }, 503));
    const client = new SpicyClient({ providerRequests });
    await assert.rejects(client.createTask('m', { prompt: 'p' }, { idempotencyKey: 'idem-1' }), error => {
        assert.ok(error instanceof SpicyApiError);
        assert.equal(error.code, 50302);
        return true;
    });
    assert.equal(providerRequests.calls.length, 1);
});

test('createTask passes the object body, idempotency key, quote and wait to providerRequests', async () => {
    const providerRequests = fakeProviderRequests(() => jsonResponse(envelope({ taskId: 'job_1', state: 'queued', estimatedCost: '0.01' })));
    const client = new SpicyClient({ providerRequests });
    await client.createTask('m', { prompt: 'p' }, { idempotencyKey: 'idem-1', quoteId: 'q', expectedCost: '0.01', waitSeconds: 20 });
    const call = providerRequests.calls[0];
    assert.equal(call.url, 'https://api.spicyapi.ai/api/v1/jobs/createTask?wait=20');
    assert.equal(call.method, 'POST');
    assert.equal(call.headers['Idempotency-Key'], 'idem-1');
    assert.deepEqual(call.body, { model: 'm', input: { prompt: 'p' }, quoteId: 'q', expectedCost: '0.01' });
    assert.deepEqual(call.auth, { mode: 'bearer' });
});

test('waitForTask polls until the task and its files are ready', async () => {
    const states = [
        { taskId: 'job_1', state: 'running' },
        { taskId: 'job_1', state: 'succeeded', output: { assets: [{ pending: true }] } },
        { taskId: 'job_1', state: 'succeeded', cost: '0.01', settled: true, output: { assets: [{ url: 'https://files.example/x.png', mime: 'image/png' }] } },
    ];
    const providerRequests = fakeProviderRequests(() => jsonResponse(envelope(states.shift())));
    const client = new SpicyClient({ providerRequests });
    const seen = [];
    const task = await client.waitForTask('job_1', { initial: { taskId: 'job_1', state: 'queued' }, intervalMs: 1, onUpdate: t => seen.push(t.state) });
    assert.equal(task.state, 'succeeded');
    assert.equal(task.output.assets[0].url, 'https://files.example/x.png');
    assert.deepEqual(seen, ['running', 'succeeded', 'succeeded']);
    assert.equal(providerRequests.calls[0].url, 'https://api.spicyapi.ai/api/v1/jobs/recordInfo?taskId=job_1');
});

test('a finished task returned by createTask needs no polling', async () => {
    const providerRequests = fakeProviderRequests(() => { throw new Error('should not poll'); });
    const client = new SpicyClient({ providerRequests });
    const done = { taskId: 'job_2', state: 'failed', errorCode: 'content_rejected', errorMessage: 'declined' };
    const task = await client.waitForTask('job_2', { initial: done });
    assert.equal(task.state, 'failed');
    const error = new SpicyTaskError(task);
    assert.match(error.describe(), /content_rejected: declined/);
    assert.match(error.describe(), /job_2/);
});

test('a missing server key is a configuration error, not a request', async () => {
    const providerRequests = fakeProviderRequests(() => { throw new Error('should not be called'); }, { hasKey: false });
    const client = new SpicyClient({ providerRequests });
    assert.equal(client.hasKey(), false);
    await assert.rejects(client.balance(), error => {
        assert.ok(error instanceof SpicyApiError);
        assert.equal(error.kind, 'config');
        assert.match(error.message, /No SpicyAPI key is saved for api\.spicyapi\.ai/);
        return true;
    });
    assert.equal(providerRequests.calls.length, 0);
});

test('missing providerRequests API reports that SillyTavern 1.20.0+ is required', async () => {
    const client = new SpicyClient({ providerRequests: null });
    assert.equal(client.supportsProviderRequests(), false);
    await assert.rejects(client.balance(), error => {
        assert.ok(error instanceof SpicyApiError);
        assert.equal(error.kind, 'unsupported');
        assert.match(error.message, /1\.20\.0/);
        return true;
    });
});

test('a server "No key is saved" error is surfaced as a configuration error', async () => {
    const providerRequests = fakeProviderRequests(() => { throw new Error('No key is saved for api.spicyapi.ai.'); });
    const client = new SpicyClient({ providerRequests });
    await assert.rejects(client.balance(), error => {
        assert.ok(error instanceof SpicyApiError);
        assert.equal(error.kind, 'config');
        assert.match(error.message, /Click API Key/);
        return true;
    });
});

test('download does not send the API key or call providerRequests', async () => {
    const providerRequests = fakeProviderRequests(() => { throw new Error('downloads do not use providerRequests'); });
    const fetch = fakeFetch(() => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'Content-Type': 'image/png' } }));
    const client = new SpicyClient({ providerRequests, transport: 'direct', fetch });
    const blob = await client.download('https://files.example/x.png?sig=1');
    assert.equal(blob.size, 3);
    assert.equal(fetch.calls[0].init.headers, undefined);
    assert.equal(client.lastRoute, 'direct');
});

test('download auto mode falls back to SillyTavern proxy and remembers the file host', async () => {
    const fetch = fakeFetch(
        () => { throw new TypeError('Failed to fetch'); },
        () => new Response(new Uint8Array([1]), { status: 200, headers: { 'Content-Type': 'image/png' } }),
        () => new Response(new Uint8Array([2]), { status: 200, headers: { 'Content-Type': 'image/png' } }),
    );
    const client = new SpicyClient({
        transport: 'auto',
        origin: 'http://127.0.0.1:8765',
        stHeaders: () => ({ 'Content-Type': 'application/json', 'X-CSRF-Token': 'csrf' }),
        fetch,
    });
    await client.download('https://files.example/a.png?sig=1');
    assert.equal(fetch.calls.length, 2);
    assert.ok(fetch.calls[1].url.startsWith('http://127.0.0.1:8765/proxy/https%3A%2F%2Ffiles.example'));
    assert.equal(fetch.calls[1].init.headers['X-CSRF-Token'], 'csrf');
    assert.equal(fetch.calls[1].init.headers['Content-Type'], undefined, 'GET proxy request drops JSON content-type');
    assert.equal(client.lastRoute, 'proxy');
    assert.ok(client.proxiedHosts.has('files.example'));

    // Later downloads from the same host go straight to the proxy.
    await client.download('https://files.example/b.png?sig=2');
    assert.equal(fetch.calls.length, 3);
    assert.ok(fetch.calls[2].url.includes('/proxy/'));
});

test('a disabled proxy on download is reported with how to enable it', async () => {
    const fetch = fakeFetch(() => new Response('CORS proxy is disabled. Enable it in config.yaml or use the --corsProxy flag.', { status: 404 }));
    const client = new SpicyClient({ transport: 'proxy', origin: 'http://localhost:8000', fetch });
    await assert.rejects(client.download('https://files.example/x.png?sig=1'), error => {
        assert.equal(error.kind, 'proxy-disabled');
        assert.match(error.message, /enableCorsProxy/);
        return true;
    });
});

test('direct download explains a CORS or network failure', async () => {
    const fetch = fakeFetch(() => { throw new TypeError('Failed to fetch'); });
    const client = new SpicyClient({ transport: 'direct', fetch });
    await assert.rejects(client.download('https://files.example/x.png?sig=1'), error => {
        assert.equal(error.kind, 'network');
        assert.match(error.message, /CORS/);
        return true;
    });
    assert.equal(fetch.calls.length, 1);
});

test('parseRetryAfter parses both delta-seconds and HTTP-date values', () => {
    const now = Date.UTC(2026, 11, 26, 12, 0, 0);
    assert.equal(parseRetryAfter('12', now), 12);
    assert.equal(parseRetryAfter('1.5', now), 1.5);
    assert.equal(parseRetryAfter('0', now), 0);
    assert.equal(parseRetryAfter('Sat, 26 Dec 2026 12:00:45 GMT', now), 45);
    assert.equal(parseRetryAfter('Sat, 26 Dec 2026 11:59:00 GMT', now), 0);
    assert.equal(parseRetryAfter('not-a-date', now), null);
    assert.equal(parseRetryAfter('', now), null);
});

test('waitForTask backs off exponentially on 429/5xx, honours Retry-After, and never locks at initial interval', async () => {
    const sleeps = [];
    let clock = 1_000_000;
    const sleep = async ms => {
        sleeps.push(ms);
        clock += ms;
    };

    // Fail 3 times on getTask (429 with HTTP-date Retry-After, 503, 429 with 45s Retry-After),
    // then succeed. Notice request() stops inline retrying when Retry-After > 30s so waitForTask
    // handles it cleanly instead of spinning.
    const responses = [
        // Poll 1: 429 with Retry-After > 30s (immediate handoff to waitForTask)
        () => jsonResponse({ code: 429, msg: 'slow down' }, 429, { 'Retry-After': '45' }),
        // Poll 2: 503 with non-JSON, exhausts inline retries only when retry is short; simulate via getTask override below
    ];
    const client = new SpicyClient({
        providerRequests: fakeProviderRequests(responses),
    });

    const getTaskErrors = [
        new SpicyApiError('rate limited', { status: 429, code: 429, retryAfterSeconds: 45 }),
        new SpicyApiError('bad gateway', { status: 502, code: 502 }),
        new SpicyApiError('service busy', { status: 503, code: 503 }),
        new SpicyApiError('still busy', { status: 503, code: 503 }),
    ];
    let pollCount = 0;
    client.getTask = async () => {
        pollCount += 1;
        if (getTaskErrors.length) throw getTaskErrors.shift();
        return { taskId: 'job_backoff', state: 'succeeded', output: { assets: [{ url: 'https://files.example/ok.png' }] } };
    };

    const task = await client.waitForTask('job_backoff', {
        intervalMs: 2000,
        timeoutMs: 10 * 60_000,
        sleep,
        random: () => 0.5, // deterministic positive jitter (+10% on Retry-After, +12.5% on backoff)
        isHidden: () => false,
        now: () => clock,
    });

    assert.equal(task.state, 'succeeded');
    assert.equal(pollCount, 5);
    assert.equal(sleeps.length, 4);
    // 1st error: Retry-After 45s with +10% positive jitter = 49,500ms (>= 45,000ms)
    assert.equal(sleeps[0], 49_500);
    // 2nd error: errorStreak=2 => 2000 * 2^1 = 4000 * 1.125 = 4500ms
    assert.equal(sleeps[1], 4_500);
    // 3rd error: errorStreak=3 => 2000 * 2^2 = 8000 * 1.125 = 9000ms
    assert.equal(sleeps[2], 9_000);
    // 4th error: errorStreak=4 => 2000 * 2^3 = 16000 * 1.125 = 18000ms (strictly increasing, never stuck at 2s)
    assert.equal(sleeps[3], 18_000);
});

test('waitForTask waits before first poll after non-terminal ?wait=20 response and slows down when tab is hidden', async () => {
    const sleeps = [];
    let clock = 0;
    let hidden = false;
    const sleep = async ms => {
        sleeps.push({ ms, hidden });
        clock += ms;
    };

    const states = [
        { taskId: 'job_wait', state: 'running' },
        { taskId: 'job_wait', state: 'running' },
        { taskId: 'job_wait', state: 'succeeded', output: { assets: [{ url: 'https://files.example/a.png' }] } },
    ];
    const client = new SpicyClient({
        providerRequests: fakeProviderRequests(() => jsonResponse(envelope(states.shift()))),
    });

    let pollIndex = 0;
    const origGetTask = client.getTask.bind(client);
    client.getTask = async (...args) => {
        const res = await origGetTask(...args);
        pollIndex += 1;
        // Simulate user switching away from the tab after the first poll.
        if (pollIndex === 1) hidden = true;
        return res;
    };

    const task = await client.waitForTask('job_wait', {
        initial: { taskId: 'job_wait', state: 'queued' },
        intervalMs: 2000,
        timeoutMs: 10 * 60_000,
        sleep,
        random: () => 0.4, // +10% positive jitter
        isHidden: () => hidden,
        now: () => clock,
    });

    assert.equal(task.state, 'succeeded');
    // Must sleep BEFORE the first poll (no sleep(0) immediate shot after ?wait=20)
    assert.equal(sleeps.length, 3);
    assert.equal(sleeps[0].ms, 2200);
    assert.equal(sleeps[0].hidden, false);
    // While hidden, poll interval floors to >= 15,000ms
    assert.ok(sleeps[1].ms >= 15_000, `expected >= 15000ms when hidden, got ${sleeps[1].ms}`);
    assert.equal(sleeps[1].hidden, true);
});

test('request stops inline retrying when Retry-After exceeds 30s and preserves retryAfterSeconds on SpicyApiError', async () => {
    const future = new Date(Date.now() + 60_000).toUTCString();
    const providerRequests = fakeProviderRequests(() => jsonResponse({ code: 429, msg: 'quota window' }, 429, { 'Retry-After': future }));
    const client = new SpicyClient({ providerRequests });
    await assert.rejects(client.getTask('job_rl'), error => {
        assert.ok(error instanceof SpicyApiError);
        assert.equal(error.status, 429);
        assert.ok(error.retryAfterSeconds >= 50 && error.retryAfterSeconds <= 65);
        return true;
    });
    assert.equal(providerRequests.calls.length, 1, 'must not block inline for a 60s Retry-After');
});

test('uploadBytes performs upload-url -> direct PUT without API key -> file commit', async () => {
    const providerRequests = fakeProviderRequests([
        req => {
            assert.equal(req.url, 'https://api.spicyapi.ai/api/v1/common/upload-url');
            assert.deepEqual(req.body, { contentType: 'image/png', bytes: 4 });
            return jsonResponse(envelope({
                fileId: 'fil_abc123',
                key: 'spicy://f/fil_abc123',
                uploadUrl: 'https://uploads.example/put/fil_abc123?sig=1',
                method: 'PUT',
                headers: { 'Content-Type': 'image/png', 'x-amz-meta-test': '1' },
                expiresAt: '2026-12-27T12:00:00Z',
                maxBytes: 10_485_760,
            }));
        },
        req => {
            assert.equal(req.url, 'https://api.spicyapi.ai/api/v1/files/fil_abc123/commit');
            assert.equal(req.method, 'POST');
            return jsonResponse(envelope({
                fileId: 'fil_abc123',
                status: 'ready',
                bytes: 4,
                contentType: 'image/png',
                sha256: 'a'.repeat(64),
                uri: 'spicy://f/fil_abc123',
                expiresAt: '2026-12-27T12:00:00Z',
            }));
        },
    ]);
    const fetch = fakeFetch((url, init) => {
        assert.equal(url, 'https://uploads.example/put/fil_abc123?sig=1');
        assert.equal(init.method, 'PUT');
        assert.equal(init.headers['Content-Type'], 'image/png');
        assert.equal(init.headers['x-amz-meta-test'], '1');
        assert.equal('Authorization' in init.headers, false);
        return new Response('', { status: 200 });
    });

    const client = new SpicyClient({ providerRequests, fetch });
    const committed = await client.uploadBytes(new Uint8Array([1, 2, 3, 4]), 'image/png');
    assert.equal(committed.uri, 'spicy://f/fil_abc123');
    assert.equal(providerRequests.calls.length, 2);
    assert.equal(fetch.calls.length, 1);
});

test('waitForTask disables inner request retries so transient 503 does not multiply retry loops', async () => {
    const sleeps = [];
    let clock = 0;
    const providerRequests = fakeProviderRequests([
        () => jsonResponse({ code: 503, msg: 'busy' }, 503),
        () => jsonResponse(envelope({ taskId: 'job_single_layer', state: 'succeeded', output: { assets: [{ url: 'https://files.example/x.png' }] } })),
    ]);
    const client = new SpicyClient({ providerRequests });

    const task = await client.waitForTask('job_single_layer', {
        intervalMs: 2000,
        timeoutMs: 60_000,
        sleep: async ms => {
            sleeps.push(ms);
            clock += ms;
        },
        random: () => 0,
        isHidden: () => false,
        now: () => clock,
    });

    assert.equal(task.state, 'succeeded');
    // Exactly 1 failed HTTP attempt + 1 succeeded HTTP attempt (NOT 4 + 1 from inner MAX_RETRIES).
    assert.equal(providerRequests.calls.length, 2);
    assert.deepEqual(sleeps, [2000]);
});
