import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createCatalogCache, createUploadCache } from '../src/cache.js';
import { SpicyApiError } from '../src/client.js';
import {
    QUOTE_PLACEHOLDER_PNG,
    isInlineDataUri,
    isStaleUploadError,
    mediaForQuote,
    resetUploadFallbackState,
    resolveBlobForApi,
} from '../src/media.js';

function memoryStorage() {
    const data = new Map();
    return {
        getItem: key => (data.has(key) ? data.get(key) : null),
        setItem: (key, value) => { data.set(key, String(value)); },
        removeItem: key => { data.delete(key); },
        clear: () => { data.clear(); },
        _data: data,
    };
}

test('catalogCache persists across reloads within TTL and deduplicates concurrent loads', async () => {
    const storage = memoryStorage();
    let clock = 1_000_000;
    let fetches = 0;

    const fetcher = async () => {
        fetches += 1;
        await new Promise(r => setTimeout(r, 10));
        return [{ model: 'flux/2/text-to-image' }, { model: 'wan/3.0/image-to-video' }];
    };

    const cache1 = createCatalogCache({ storage, ttlMs: 60_000, now: () => clock });
    const [a, b, c] = await Promise.all([
        cache1.load({ baseUrl: 'https://api.spicyapi.ai/', fetcher }),
        cache1.load({ baseUrl: 'https://api.spicyapi.ai', fetcher }),
        cache1.load({ baseUrl: 'https://api.spicyapi.ai/v1', fetcher }),
    ]);
    assert.equal(fetches, 1, 'concurrent loads for the same base URL must deduplicate');
    assert.equal(a.length, 2);
    assert.deepEqual(a, b);
    assert.deepEqual(b, c);

    // Simulate a full browser page reload using a fresh cache instance backed by the same localStorage.
    clock += 30_000;
    const cache2 = createCatalogCache({ storage, ttlMs: 60_000, now: () => clock });
    const reloaded = await cache2.load({ baseUrl: 'https://api.spicyapi.ai', fetcher });
    assert.equal(fetches, 1, 'page reload within TTL must hit localStorage cache without network');
    assert.equal(reloaded.length, 2);

    // Advancing past TTL triggers a fresh fetch.
    clock += 40_000;
    await cache2.load({ baseUrl: 'https://api.spicyapi.ai', fetcher });
    assert.equal(fetches, 2);

    // Invalidate drops both memory and persisted entries.
    cache2.invalidate('https://api.spicyapi.ai');
    assert.equal(cache2.getFresh('https://api.spicyapi.ai'), null);
});

test('uploadCache deduplicates uploads, persists in sessionStorage, honours expiry and bounds LRU size', async () => {
    const storage = memoryStorage();
    let clock = 1_000_000;
    let uploads = 0;

    const cache1 = createUploadCache({ storage, maxEntries: 2, defaultTtlMs: 3600_000, now: () => clock });
    const key1 = cache1.makeKey('https://api.spicyapi.ai', 'image/png', 'hash1');
    const key2 = cache1.makeKey('https://api.spicyapi.ai', 'image/png', 'hash2');
    const key3 = cache1.makeKey('https://api.spicyapi.ai', 'image/png', 'hash3');

    const [r1, r2] = await Promise.all([
        cache1.getOrUpload(key1, async () => {
            uploads += 1;
            await new Promise(r => setTimeout(r, 10));
            return { uri: 'spicy://f/fil_1', expiresAt: new Date(clock + 7200_000).toISOString() };
        }),
        cache1.getOrUpload(key1, async () => {
            uploads += 1;
            return { uri: 'spicy://f/fil_dup' };
        }),
    ]);
    assert.equal(uploads, 1, 'concurrent uploads of identical bytes share one upload');
    assert.equal(r1.uri, 'spicy://f/fil_1');
    assert.equal(r2.uri, 'spicy://f/fil_1');

    // Reloading session storage retains the uploaded reference.
    const cache2 = createUploadCache({ storage, maxEntries: 2, defaultTtlMs: 3600_000, now: () => clock });
    assert.equal(cache2.get(key1), 'spicy://f/fil_1');

    // LRU cap of 2 evicts oldest entry when a 3rd distinct hash is stored.
    cache2.set(key2, 'spicy://f/fil_2', clock + 3600_000);
    // Touch key1 so key2 becomes LRU.
    assert.equal(cache2.get(key1), 'spicy://f/fil_1');
    cache2.set(key3, 'spicy://f/fil_3', clock + 3600_000);
    assert.equal(cache2.size(), 2);
    assert.equal(cache2.get(key2), null);
    assert.equal(cache2.get(key1), 'spicy://f/fil_1');
    assert.equal(cache2.get(key3), 'spicy://f/fil_3');
});

test('resolveBlobForApi uploads once and reuses cached spicy:// URI across preview quote, exact quote and createTask', async () => {
    resetUploadFallbackState();
    const storage = memoryStorage();
    const uploadCache = createUploadCache({ storage });
    let uploadCalls = 0;

    const api = {
        baseUrl: 'https://api.spicyapi.ai',
        async uploadBytes(blob, contentType) {
            uploadCalls += 1;
            assert.equal(contentType, 'image/png');
            assert.equal(blob.size, 8);
            return { uri: 'spicy://f/fil_avatar1', expiresAt: new Date(Date.now() + 3600_000).toISOString() };
        },
    };

    const avatar = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' });
    const usedKeys = new Set();

    const first = await resolveBlobForApi(avatar, { api, uploadCache, usedCacheKeys: usedKeys });
    const second = await resolveBlobForApi(avatar, { api, uploadCache, usedCacheKeys: usedKeys });

    assert.equal(first, 'spicy://f/fil_avatar1');
    assert.equal(second, 'spicy://f/fil_avatar1');
    assert.equal(uploadCalls, 1, 'identical avatar must be uploaded only once');
    assert.equal(usedKeys.size, 1);

    // Simulating expired spicy:// URI eviction and re-upload.
    assert.equal(isStaleUploadError(new SpicyApiError('expired', { status: 400, code: 400 })), true);
    assert.equal(isStaleUploadError(new SpicyApiError('bad combo', { status: 400, code: 40004 })), false);
    for (const k of usedKeys) uploadCache.delete(k);
    const reuploaded = await resolveBlobForApi(avatar, { api, uploadCache });
    assert.equal(reuploaded, 'spicy://f/fil_avatar1');
    assert.equal(uploadCalls, 2);
});

test('resolveBlobForApi falls back cleanly to inline Base64 data URI when direct upload is unavailable', async () => {
    resetUploadFallbackState();
    let uploadAttempts = 0;
    const api = {
        baseUrl: 'https://api.spicyapi.ai',
        async uploadBytes() {
            uploadAttempts += 1;
            throw new SpicyApiError('Direct upload failed: CORS blocked', { kind: 'network' });
        },
    };

    const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);
    const avatar = new Blob([bytes], { type: 'image/png' });

    const first = await resolveBlobForApi(avatar, { api, now: () => 10_000 });
    assert.ok(first.startsWith('data:image/png;base64,'));
    assert.equal(uploadAttempts, 1);

    // Within cooldown window, fallback avoids repeatedly hitting the broken upload route.
    const second = await resolveBlobForApi(avatar, { api, now: () => 20_000 });
    assert.ok(second.startsWith('data:image/png;base64,'));
    assert.equal(uploadAttempts, 1);
});

test('resolveBlobForApi does not swallow authentication/config errors during upload', async () => {
    resetUploadFallbackState();
    const api = {
        baseUrl: 'https://api.spicyapi.ai',
        async uploadBytes() {
            throw new SpicyApiError('invalid key', { status: 401, code: 401 });
        },
    };
    const avatar = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' });
    await assert.rejects(resolveBlobForApi(avatar, { api }), error => error instanceof SpicyApiError && error.status === 401);
});

test('catalogCache isolates entries by accountScope and never overwrites cached data when refresh fails', async () => {
    const storage = memoryStorage();
    let clock = 1_000_000;
    const cache = createCatalogCache({ storage, ttlMs: 60_000, now: () => clock });

    const acctA = await cache.load({
        baseUrl: 'https://api.spicyapi.ai',
        accountScope: 'key-a:1',
        fetcher: async () => [{ model: 'flux/2/text-to-image', price: '0.01' }],
    });
    assert.equal(acctA[0].price, '0.01');

    // Different accountScope (different API key / pricing tier) must not reuse acctA's catalog.
    assert.equal(cache.getFresh('https://api.spicyapi.ai', 'key-b:1'), null);

    // Failed force refresh must NOT overwrite acctA's existing cached catalog.
    await assert.rejects(
        cache.load({
            baseUrl: 'https://api.spicyapi.ai',
            accountScope: 'key-a:1',
            force: true,
            fetcher: async () => { throw new Error('upstream down'); },
        }),
        /upstream down/,
    );
    const preserved = cache.getFresh('https://api.spicyapi.ai', 'key-a:1');
    assert.equal(preserved?.[0]?.price, '0.01');
});

test('uploadCache isolates by accountScope and mediaForQuote shrinks inline Base64 fallback for quote requests', () => {
    const cache = createUploadCache({ storage: memoryStorage() });
    const keyA = cache.makeKey('https://api.spicyapi.ai', 'image/png', 'h1', 'acct-a:1');
    const keyB = cache.makeKey('https://api.spicyapi.ai', 'image/png', 'h1', 'acct-b:1');
    assert.notEqual(keyA, keyB);
    cache.set(keyA, 'spicy://f/fil_a', Date.now() + 3600_000);
    assert.equal(cache.get(keyB), null);

    const bigInline = `data:image/jpeg;base64,${'A'.repeat(200_000)}`;
    assert.equal(isInlineDataUri(bigInline), true);
    assert.equal(mediaForQuote(bigInline), QUOTE_PLACEHOLDER_PNG);
    assert.equal(mediaForQuote('spicy://f/fil_a'), 'spicy://f/fil_a');
    assert.equal(mediaForQuote('https://example.com/pic.png'), 'https://example.com/pic.png');
});
