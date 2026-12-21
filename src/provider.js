/**
 * SillyTavern 1.20.0 provider integration helpers: the Custom chat provider definition,
 * capability checks and removal of legacy plaintext keys from older extension settings.
 *
 * Pure functions only, so they can be tested under Node.
 */

import { fitsKind } from './catalog.js';
import { DEFAULT_BASE_URL, normalizeBaseUrl } from './client.js';

export const PROVIDER_ID = 'spicyapi';
export const PROVIDER_LABEL = 'SpicyAPI';
export const DOCUMENTATION_URL = 'https://docs.spicyapi.ai/docs/sillytavern';
export const SUPPORT_URL = 'https://github.com/spicyapi-ai/sillytavern-spicyapi/issues';

const LEGACY_SECRET_FIELDS = ['apiKey', 'chatSecretId', 'chatModel'];

/** True when SillyTavern exposes keyed provider requests (API v1, SillyTavern 1.20.0+). */
export function isProviderRequestsSupported(context) {
    const api = context?.providerRequests;
    return Boolean(
        api
        && api.apiVersion === 1
        && typeof api.send === 'function'
        && typeof api.hasKey === 'function'
        && typeof api.createKeyButton === 'function',
    );
}

/** True when SillyTavern exposes Custom chat providers (API v1, SillyTavern 1.20.0+). */
export function isCustomProvidersSupported(context) {
    const api = context?.customProviders;
    return Boolean(
        api
        && api.apiVersion === 1
        && typeof api.register === 'function',
    );
}

/** Validates an HTTP(S) base URL without embedded credentials, query string or fragment. */
export function validBaseUrl(value) {
    const normalized = normalizeBaseUrl(value);
    try {
        const parsed = new URL(normalized);
        if (!['http:', 'https:'].includes(parsed.protocol)) return null;
        if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
        return normalized;
    } catch {
        return null;
    }
}

/**
 * Builds the `CustomProviderDefinition` registered with `SillyTavern.getContext().customProviders`.
 * It describes the OpenAI-compatible chat connection without storing or reading any key.
 * @param {{baseUrl?: string, models?: any[]}} [options]
 */
export function buildCustomProviderDefinition({ baseUrl = DEFAULT_BASE_URL, models = [] } = {}) {
    const root = validBaseUrl(baseUrl) || DEFAULT_BASE_URL;
    const suggestions = (Array.isArray(models) ? models : [])
        .filter(model => fitsKind(model, 'chat') && typeof model.model === 'string' && model.model.trim())
        .sort((a, b) => String(a.displayName || a.model).localeCompare(String(b.displayName || b.model)))
        .map(model => {
            const entry = { id: model.model.trim() };
            if (typeof model.displayName === 'string' && model.displayName.trim()) {
                entry.label = model.displayName.trim();
            }
            return entry;
        });

    return {
        label: PROVIDER_LABEL,
        defaults: {
            custom_url: `${root}/v1`,
        },
        models: {
            mode: 'discover',
            suggestions,
        },
        auth: {
            mode: 'bearer',
            required: true,
        },
        documentationUrl: DOCUMENTATION_URL,
        supportUrl: SUPPORT_URL,
        note: 'Create an API key at spicyapi.ai/console/keys. Pick a model ending in /chat.',
    };
}

/**
 * Removes fields that older versions (0.1.0–0.2.0) stored in `extensionSettings.spicyapi`,
 * including the plaintext `apiKey`. Mutates `store` in place.
 * @param {Record<string, any>} store
 * @returns {{hadApiKey: boolean, changed: boolean}}
 */
export function scrubLegacySettings(store) {
    if (!store || typeof store !== 'object') {
        return { hadApiKey: false, changed: false };
    }
    const hadApiKey = typeof store.apiKey === 'string' && store.apiKey.trim().length > 0;
    let changed = false;
    for (const field of LEGACY_SECRET_FIELDS) {
        if (Object.hasOwn(store, field)) {
            delete store[field];
            changed = true;
        }
    }
    return { hadApiKey, changed };
}
