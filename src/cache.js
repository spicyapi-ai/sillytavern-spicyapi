/**
 * Bounded TTL caches with in-flight request deduplication for the model catalogue and
 * uploaded media references.
 *
 * Pure JS with injectable storage and clock so every path is unit-testable under Node.
 */

import { hostOf, normalizeBaseUrl } from './client.js';

export const CATALOG_CACHE_TTL_MS = 10 * 60_000;
export const UPLOAD_CACHE_TTL_MS = 12 * 60 * 60_000;
const UPLOAD_EXPIRY_SAFETY_MARGIN_MS = 10 * 60_000;
const DEFAULT_MAX_UPLOAD_ENTRIES = 100;

/**
 * Persistent TTL + single-flight cache for the model catalogue, keyed by normalized base URL.
 *
 * @param {{storage?: Storage|null, storageKey?: string, ttlMs?: number, now?: () => number}} [options]
 */
export function createCatalogCache({
    storage = null,
    storageKey = 'spicyapi_catalog_cache_v1',
    ttlMs = CATALOG_CACHE_TTL_MS,
    now = () => Date.now(),
} = {}) {
    /** @type {Map<string, {items: any[], fetchedAt: number}>} */
    const memory = new Map();
    /** @type {Map<string, Promise<any[]>>} */
    const inflight = new Map();
    /** @type {Map<string, number>} */
    const generations = new Map();

    function keyFor(baseUrl, accountScope = '') {
        return `${normalizeBaseUrl(baseUrl)}|${String(accountScope || '')}`;
    }

    function nextGen(key) {
        const g = (generations.get(key) || 0) + 1;
        generations.set(key, g);
        return g;
    }

    function readPersisted(key) {
        if (!storage) return null;
        try {
            const raw = storage.getItem(storageKey);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!parsed || parsed.version !== 2 || parsed.cacheKey !== key) return null;
            if (!Array.isArray(parsed.items) || parsed.items.length === 0) return null;
            if (typeof parsed.fetchedAt !== 'number' || !Number.isFinite(parsed.fetchedAt)) return null;
            if (now() - parsed.fetchedAt >= ttlMs) return null;
            return { items: parsed.items, fetchedAt: parsed.fetchedAt };
        } catch {
            return null;
        }
    }

    function writePersisted(key, entry) {
        if (!storage) return;
        try {
            storage.setItem(storageKey, JSON.stringify({
                version: 2,
                cacheKey: key,
                fetchedAt: entry.fetchedAt,
                items: entry.items,
            }));
        } catch {
            // Quota exceeded or blocked storage: memory cache still works for this session.
        }
    }

    function getFresh(baseUrl, accountScope = '') {
        const key = keyFor(baseUrl, accountScope);
        const mem = memory.get(key);
        if (mem && now() - mem.fetchedAt < ttlMs) {
            return mem.items;
        }
        const persisted = readPersisted(key);
        if (persisted) {
            memory.set(key, persisted);
            return persisted.items;
        }
        return null;
    }

    /**
     * Returns cached items when fresh, deduplicates concurrent fetches, and persists results.
     * Failures never overwrite an existing cached entry.
     * @param {{baseUrl: string, accountScope?: string, fetcher: () => Promise<any[]>, force?: boolean}} options
     */
    async function load({ baseUrl, accountScope = '', fetcher, force = false }) {
        const key = keyFor(baseUrl, accountScope);
        if (!force) {
            const fresh = getFresh(baseUrl, accountScope);
            if (fresh) return fresh;
            const pending = inflight.get(key);
            if (pending) return pending;
        } else {
            const pending = inflight.get(key);
            if (pending) return pending;
        }

        const gen = generations.get(key) || 0;
        const promise = (async () => {
            const items = await fetcher();
            const clean = Array.isArray(items) ? items : [];
            if ((generations.get(key) || 0) === gen) {
                const entry = { items: clean, fetchedAt: now() };
                memory.set(key, entry);
                if (clean.length > 0) writePersisted(key, entry);
            }
            return clean;
        })();

        inflight.set(key, promise);
        try {
            return await promise;
        } finally {
            if (inflight.get(key) === promise) {
                inflight.delete(key);
            }
        }
    }

    function invalidate(baseUrl, accountScope) {
        const prefix = baseUrl
            ? (accountScope !== undefined ? keyFor(baseUrl, accountScope) : `${normalizeBaseUrl(baseUrl)}|`)
            : null;
        const matches = (k) => {
            if (!prefix) return true;
            return accountScope !== undefined ? k === prefix : k.startsWith(prefix);
        };
        for (const k of [...memory.keys()]) {
            if (matches(k)) {
                nextGen(k);
                memory.delete(k);
            }
        }
        for (const k of [...inflight.keys()]) {
            if (matches(k)) {
                nextGen(k);
                inflight.delete(k);
            }
        }
        if (storage) {
            try {
                if (!prefix) {
                    storage.removeItem(storageKey);
                } else {
                    const raw = storage.getItem(storageKey);
                    if (raw) {
                        const parsed = JSON.parse(raw);
                        if (!parsed || typeof parsed.cacheKey !== 'string' || matches(parsed.cacheKey)) {
                            storage.removeItem(storageKey);
                        }
                    }
                }
            } catch {
                // Ignore storage errors.
            }
        }
    }

    return {
        getFresh,
        load,
        invalidate,
    };
}

/**
 * Bounded LRU cache (memory + optional sessionStorage) mapping uploaded file content hashes
 * per API host to their `spicy://f/...` URIs, with concurrent upload deduplication.
 *
 * @param {{storage?: Storage|null, storageKey?: string, maxEntries?: number, defaultTtlMs?: number, now?: () => number}} [options]
 */
export function createUploadCache({
    storage = null,
    storageKey = 'spicyapi_upload_cache_v1',
    maxEntries = DEFAULT_MAX_UPLOAD_ENTRIES,
    defaultTtlMs = UPLOAD_CACHE_TTL_MS,
    now = () => Date.now(),
} = {}) {
    /** @type {Map<string, {uri: string, expiresAt: number}>} */
    const entries = new Map();
    /** @type {Map<string, Promise<string>>} */
    const inflight = new Map();
    let hydrated = false;

    function hydrate() {
        if (hydrated) return;
        hydrated = true;
        if (!storage) return;
        try {
            const raw = storage.getItem(storageKey);
            if (!raw) return;
            const parsed = JSON.parse(raw);
            if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) return;
            const current = now();
            for (const item of parsed.entries) {
                if (
                    Array.isArray(item)
                    && typeof item[0] === 'string'
                    && item[1]
                    && typeof item[1].uri === 'string'
                    && typeof item[1].expiresAt === 'number'
                    && item[1].expiresAt > current
                ) {
                    entries.set(item[0], { uri: item[1].uri, expiresAt: item[1].expiresAt });
                }
            }
            pruneOverflow();
        } catch {
            // Ignore corrupt or blocked storage.
        }
    }

    function persist() {
        if (!storage) return;
        try {
            const current = now();
            const list = [];
            for (const [k, v] of entries) {
                if (v.expiresAt > current) list.push([k, v]);
            }
            storage.setItem(storageKey, JSON.stringify({ version: 1, entries: list }));
        } catch {
            // Ignore storage quota errors.
        }
    }

    function pruneOverflow() {
        while (entries.size > maxEntries) {
            const oldestKey = entries.keys().next().value;
            if (oldestKey === undefined) break;
            entries.delete(oldestKey);
        }
    }

    function makeKey(baseUrl, contentType, hash, accountScope = '') {
        return `${hostOf(normalizeBaseUrl(baseUrl))}|${String(accountScope || '')}|${String(contentType || '').toLowerCase()}|${hash}`;
    }

    function get(key) {
        hydrate();
        const item = entries.get(key);
        if (!item) return null;
        if (item.expiresAt <= now()) {
            entries.delete(key);
            persist();
            return null;
        }
        // Refresh LRU order.
        entries.delete(key);
        entries.set(key, item);
        return item.uri;
    }

    function set(key, uri, serverExpiresAt) {
        hydrate();
        const current = now();
        let expiresAt = current + defaultTtlMs;
        if (typeof serverExpiresAt === 'string' && serverExpiresAt) {
            const parsed = Date.parse(serverExpiresAt);
            if (Number.isFinite(parsed)) {
                const safeExpiry = parsed - UPLOAD_EXPIRY_SAFETY_MARGIN_MS;
                expiresAt = Math.min(expiresAt, safeExpiry > current ? safeExpiry : parsed);
            }
        } else if (typeof serverExpiresAt === 'number' && Number.isFinite(serverExpiresAt)) {
            expiresAt = Math.min(expiresAt, serverExpiresAt);
        }
        if (expiresAt <= current) return;
        entries.delete(key);
        entries.set(key, { uri, expiresAt });
        pruneOverflow();
        persist();
    }

    function remove(key) {
        hydrate();
        const existed = entries.delete(key);
        inflight.delete(key);
        if (existed) persist();
        return existed;
    }

    function clear() {
        hydrated = true;
        entries.clear();
        inflight.clear();
        if (storage) {
            try {
                storage.removeItem(storageKey);
            } catch {
                // Ignore storage errors.
            }
        }
    }

    /**
     * Looks up a cached URI or deduplicates concurrent uploads for the same key.
     * @param {string} key
     * @param {() => Promise<{uri: string, expiresAt?: string|number}>} uploader
     * @returns {Promise<{uri: string, fromCache: boolean}>}
     */
    async function getOrUpload(key, uploader) {
        const cached = get(key);
        if (cached) return { uri: cached, fromCache: true };

        const pending = inflight.get(key);
        if (pending) {
            const uri = await pending;
            return { uri, fromCache: true };
        }

        const promise = (async () => {
            const result = await uploader();
            if (!result?.uri) throw new Error('Upload response did not include a file URI.');
            set(key, result.uri, result.expiresAt);
            return result.uri;
        })();

        inflight.set(key, promise);
        try {
            const uri = await promise;
            return { uri, fromCache: false };
        } finally {
            if (inflight.get(key) === promise) {
                inflight.delete(key);
            }
        }
    }

    return {
        makeKey,
        get,
        set,
        delete: remove,
        clear,
        getOrUpload,
        size: () => {
            hydrate();
            return entries.size;
        },
    };
}
