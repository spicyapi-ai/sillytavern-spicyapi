/**
 * Moving pictures and clips between SillyTavern, the browser and SpicyAPI.
 *
 * Local reference pictures (an avatar or a chat image) are uploaded once through SpicyAPI's
 * direct-upload flow (`/api/v1/common/upload-url` -> PUT -> `/api/v1/files/{id}/commit`) and
 * cached by content hash as short `spicy://f/...` URIs, eliminating repeated ~1.33 MiB Base64
 * payloads across preview quote, exact quote and createTask. If direct upload is unavailable
 * (e.g. CORS or proxy restriction), it falls back cleanly to a resized inline data URI.
 */

import { SpicyApiError, hostOf } from './client.js';

// Inline data URI fallback limits (API accepts up to 1 MiB decoded, 8192 px per side, 8,388,608 px).
const INLINE_MAX_BYTES = 1_000_000;
const INLINE_MAX_SIDE = 2048;
const INLINE_MAX_PIXELS = 4_194_304;

// Direct image upload limit (API accepts JPEG, PNG, WebP, GIF up to 10 MiB).
const UPLOAD_MAX_BYTES = 9_500_000;
const UPLOAD_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const UPLOAD_FALLBACK_COOLDOWN_MS = 5 * 60_000;

/** Hosts where direct upload recently failed with a transport/endpoint error -> cooldown until ms. */
const uploadCooldownUntil = new Map();

const EXTENSION_BY_MIME = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/bmp': 'bmp',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'audio/mpeg': 'mp3',
    'audio/wav': 'wav',
    'audio/ogg': 'ogg',
};

/** File extension SillyTavern's upload endpoint accepts for a MIME type, or ''. */
export function extensionForMime(mime) {
    return EXTENSION_BY_MIME[String(mime || '').split(';')[0].trim().toLowerCase()] || '';
}

/** @param {string} mime */
export function mediaTypeForMime(mime) {
    const value = String(mime || '');
    if (value.startsWith('video/')) return 'video';
    if (value.startsWith('audio/')) return 'audio';
    return 'image';
}

/** Base64 (without the data: prefix) of a Blob. */
export async function blobToBase64(blob) {
    if (typeof FileReader === 'function') {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => {
                const result = String(reader.result || '');
                resolve(result.slice(result.indexOf(',') + 1));
            };
            reader.onerror = () => reject(reader.error || new Error('Could not read the file.'));
            reader.readAsDataURL(blob);
        });
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (typeof Buffer === 'function') return Buffer.from(bytes).toString('base64');
    let binary = '';
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
}

async function blobToDataUri(blob) {
    if (typeof FileReader === 'function') {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(reader.error || new Error('Could not read the file.'));
            reader.readAsDataURL(blob);
        });
    }
    const base64 = await blobToBase64(blob);
    return `data:${blob.type || 'application/octet-stream'};base64,${base64}`;
}

/**
 * Computes a deterministic content fingerprint for a binary buffer.
 * Uses WebCrypto SHA-256 when available (HTTPS, localhost, Node) and falls back to a
 * deterministic dual-FNV-1a digest over plain HTTP LAN origins where `crypto.subtle` is absent.
 * @param {Uint8Array} bytes
 * @returns {Promise<string>}
 */
export async function contentHashHex(bytes) {
    if (globalThis.crypto?.subtle?.digest) {
        try {
            const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
            return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
        } catch {
            // Fall through to pure-JS hash.
        }
    }
    // Dual 32-bit FNV-1a + length for plain-HTTP fallback (avoids collisions without WebCrypto).
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i];
        h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ ((b + i) & 0xff), 0x85ebca6b) >>> 0;
    }
    return `fnv-${bytes.length.toString(16)}-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

// Valid 1x1 PNG (67 bytes) used for quote calls when direct upload fell back to inline Base64,
// so a 1.33 MiB inline data URI is sent only once (on createTask) instead of three times.
export const QUOTE_PLACEHOLDER_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

export function isInlineDataUri(value) {
    return typeof value === 'string' && value.startsWith('data:image/');
}

/**
 * Replaces inline Base64 data URIs with a tiny valid 1x1 PNG for quote calls, while preserving
 * short `spicy://f/...` and `https://...` URLs verbatim.
 */
export function mediaForQuote(value) {
    return isInlineDataUri(value) ? QUOTE_PLACEHOLDER_PNG : value;
}

/** True when a SpicyApiError indicates an expired/purged cached `spicy://` upload rather than a model parameter error. */
export function isStaleUploadError(error) {
    return error instanceof SpicyApiError && error.status === 400 && (error.code === null || error.code === 400);
}

/** Clears per-host direct-upload cooldown state (useful on baseUrl change or tests). */
export function resetUploadFallbackState() {
    uploadCooldownUntil.clear();
}

function shouldFallbackFromUploadError(error) {
    if (!(error instanceof SpicyApiError)) return true;
    if (error.kind === 'aborted' || error.kind === 'config' || error.kind === 'unsupported') return false;
    if (error.status === 401 || error.status === 403) return false;
    return true;
}

function normalizeImageMime(type) {
    const clean = String(type || '').split(';')[0].trim().toLowerCase();
    if (clean === 'image/jpg') return 'image/jpeg';
    return clean;
}

function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve, reject) => {
        canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('Could not encode the picture.'))), type, quality);
    });
}

/** True when a URL points at this SillyTavern server (or is relative to it). */
export function isSameOrigin(url) {
    try {
        const base = globalThis.location?.href || 'http://127.0.0.1';
        return new URL(url, base).origin === new URL(base).origin;
    } catch {
        return false;
    }
}

/**
 * Prepares a local Blob for SpicyAPI: prefers direct upload + content-hash cache reuse to return
 * a compact `spicy://f/...` URI, falling back to a resized inline data URI only when direct upload
 * is not provided or unavailable.
 *
 * @param {Blob} blob
 * @param {{
 *   api?: {baseUrl: string, uploadBytes?: Function}|null,
 *   uploadCache?: {makeKey: Function, getOrUpload: Function}|null,
 *   accountScope?: string,
 *   usedCacheKeys?: Set<string>|null,
 *   signal?: AbortSignal,
 *   now?: () => number,
 * }} [options]
 * @returns {Promise<string>}
 */
export async function resolveBlobForApi(blob, { api = null, uploadCache = null, accountScope = '', usedCacheKeys = null, signal, now = () => Date.now() } = {}) {
    const uploadReady = await prepareBlobForUpload(blob);
    const canUpload = Boolean(api && typeof api.uploadBytes === 'function' && uploadReady);

    if (canUpload) {
        const host = hostOf(api.baseUrl);
        const cooledUntil = uploadCooldownUntil.get(host) || 0;
        if (cooledUntil <= now()) {
            try {
                const mime = normalizeImageMime(uploadReady.type) || 'image/jpeg';
                if (uploadCache) {
                    const bytes = new Uint8Array(await uploadReady.arrayBuffer());
                    const hash = await contentHashHex(bytes);
                    const cacheKey = uploadCache.makeKey(api.baseUrl, mime, hash, accountScope);
                    const { uri } = await uploadCache.getOrUpload(cacheKey, () => api.uploadBytes(uploadReady, mime, { signal }));
                    usedCacheKeys?.add(cacheKey);
                    return uri;
                }
                const committed = await api.uploadBytes(uploadReady, mime, { signal });
                return committed.uri;
            } catch (error) {
                if (!shouldFallbackFromUploadError(error)) throw error;
                uploadCooldownUntil.set(host, now() + UPLOAD_FALLBACK_COOLDOWN_MS);
                console.warn('[SpicyAPI] Direct upload unavailable; falling back to inline image data URI:', error?.message || error);
            }
        }
    }

    return blobForInlineDataUri(blob);
}

/**
 * A picture from SillyTavern (an avatar or a chat image) as a `spicy://f/...` reference when
 * direct upload is available, or as a resized inline data URI fallback.
 *
 * A picture hosted elsewhere on the web is returned as its https URL instead, which SpicyAPI
 * fetches itself.
 *
 * @param {string} url
 * @param {{
 *   api?: {baseUrl: string, uploadBytes?: Function}|null,
 *   uploadCache?: {makeKey: Function, getOrUpload: Function}|null,
 *   usedCacheKeys?: Set<string>|null,
 *   signal?: AbortSignal,
 *   fetch?: typeof fetch,
 * }} [options]
 * @returns {Promise<string>}
 */
export async function pictureForApi(url, options = {}) {
    if (!url) throw new Error('No picture was given.');
    const fetchImpl = options.fetch || globalThis.fetch.bind(globalThis);
    if (url.startsWith('data:image/')) {
        const response = await fetchImpl(url);
        return resolveBlobForApi(await response.blob(), options);
    }
    if (!isSameOrigin(url)) {
        if (/^https:\/\//i.test(url)) return url;
        throw new Error('Only pictures stored in SillyTavern or public https links can be used.');
    }
    const response = await fetchImpl(url, { cache: 'force-cache' });
    if (!response.ok) {
        throw new Error(`Could not read the picture from SillyTavern (HTTP ${response.status}).`);
    }
    const blob = await response.blob();
    return resolveBlobForApi(blob, options);
}

/**
 * Ensures a Blob is a supported image type and within the direct upload size limit (10 MiB).
 * Re-encodes oversized or unsupported formats via canvas when running in a browser.
 * @param {Blob} blob
 * @returns {Promise<Blob|null>}
 */
async function prepareBlobForUpload(blob) {
    const type = normalizeImageMime(blob.type);
    const supported = UPLOAD_IMAGE_TYPES.has(type);
    if (supported && blob.size > 0 && blob.size <= UPLOAD_MAX_BYTES) {
        if (typeof createImageBitmap !== 'function') return blob;
        const bitmap = await createImageBitmap(blob);
        try {
            const { width, height } = bitmap;
            if (Math.max(width, height) <= 8192 && width * height <= 8_388_608) {
                return blob;
            }
            return await encodeBitmapWithinLimits(bitmap, {
                maxBytes: UPLOAD_MAX_BYTES,
                maxSide: INLINE_MAX_SIDE,
                maxPixels: INLINE_MAX_PIXELS,
            });
        } finally {
            bitmap.close?.();
        }
    }
    if (typeof createImageBitmap !== 'function') {
        return null;
    }
    const bitmap = await createImageBitmap(blob);
    try {
        return await encodeBitmapWithinLimits(bitmap, {
            maxBytes: UPLOAD_MAX_BYTES,
            maxSide: INLINE_MAX_SIDE,
            maxPixels: INLINE_MAX_PIXELS,
        });
    } finally {
        bitmap.close?.();
    }
}

/** @param {Blob} blob */
async function blobForInlineDataUri(blob) {
    const type = normalizeImageMime(blob.type);
    const passThrough = ['image/png', 'image/jpeg', 'image/webp'].includes(type);
    if (typeof createImageBitmap !== 'function') {
        if (passThrough && blob.size <= INLINE_MAX_BYTES) {
            return blobToDataUri(blob);
        }
        throw new Error('The picture could not be resized outside a browser context.');
    }
    const bitmap = await createImageBitmap(blob);
    try {
        const { width, height } = bitmap;
        const fits = Math.max(width, height) <= INLINE_MAX_SIDE && width * height <= INLINE_MAX_PIXELS;
        if (passThrough && fits && blob.size <= INLINE_MAX_BYTES) {
            return blobToDataUri(blob);
        }
        const encoded = await encodeBitmapWithinLimits(bitmap, {
            maxBytes: INLINE_MAX_BYTES,
            maxSide: INLINE_MAX_SIDE,
            maxPixels: INLINE_MAX_PIXELS,
        });
        return blobToDataUri(encoded);
    } finally {
        bitmap.close?.();
    }
}

async function encodeBitmapWithinLimits(bitmap, { maxBytes, maxSide, maxPixels }) {
    const { width, height } = bitmap;
    let scale = Math.min(1, maxSide / Math.max(width, height), Math.sqrt(maxPixels / (width * height)));
    for (let attempt = 0; attempt < 6; attempt++) {
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        const context = canvas.getContext('2d');
        // JPEG has no transparency: paint transparent areas white rather than black.
        context.fillStyle = '#ffffff';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        for (const quality of [0.92, 0.85, 0.75]) {
            const encoded = await canvasToBlob(canvas, 'image/jpeg', quality);
            if (encoded.size <= maxBytes) {
                return encoded;
            }
        }
        scale *= 0.75;
    }
    throw new Error('The picture could not be made small enough to send.');
}

/**
 * Saves a result into SillyTavern's user images folder and returns its local path.
 * @param {Blob} blob
 * @param {{folder: string, filename: string, headers: Record<string,string>}} target
 */
export async function saveToSillyTavern(blob, { folder, filename, headers }) {
    const format = extensionForMime(blob.type);
    if (!format) {
        throw new Error(`SillyTavern cannot store a ${blob.type || 'file of unknown type'}.`);
    }
    const image = await blobToBase64(blob);
    const response = await fetch('/api/images/upload', {
        method: 'POST',
        headers,
        body: JSON.stringify({
            image,
            format,
            ch_name: folder,
            filename: String(filename).replace(/\./g, '_'),
        }),
    });
    if (!response.ok) {
        const error = await response.json().catch(() => ({}));
        throw new Error(error.error || `SillyTavern could not save the file (HTTP ${response.status}).`);
    }
    const { path } = await response.json();
    return path;
}

/** A Blob whose type is set from the asset MIME when the server did not send one. */
export function withMime(blob, mime) {
    if (blob.type || !mime) return blob;
    return new Blob([blob], { type: mime });
}
