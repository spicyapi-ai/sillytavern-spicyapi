import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
    DOCUMENTATION_URL,
    PROVIDER_ID,
    PROVIDER_LABEL,
    SUPPORT_URL,
    buildCustomProviderDefinition,
    isCustomProvidersSupported,
    isProviderRequestsSupported,
    scrubLegacySettings,
    validBaseUrl,
} from '../src/provider.js';

const models = JSON.parse(readFileSync(new URL('./fixtures/models.json', import.meta.url), 'utf8'));

test('capability checks require SillyTavern 1.20.0 API v1', () => {
    assert.equal(isProviderRequestsSupported(null), false);
    assert.equal(isProviderRequestsSupported({ providerRequests: { apiVersion: 2, send() {}, hasKey() {}, createKeyButton() {} } }), false);
    assert.equal(isProviderRequestsSupported({ providerRequests: { apiVersion: 1, send() {}, hasKey() {}, createKeyButton() {} } }), true);

    assert.equal(isCustomProvidersSupported(null), false);
    assert.equal(isCustomProvidersSupported({ customProviders: { apiVersion: 2, register() {} } }), false);
    assert.equal(isCustomProvidersSupported({ customProviders: { apiVersion: 1, register() {} } }), true);
});

test('validBaseUrl accepts clean HTTP(S) roots and rejects invalid or credentialed URLs', () => {
    assert.equal(validBaseUrl(''), 'https://api.spicyapi.ai');
    assert.equal(validBaseUrl('https://api.spicyapi.ai/v1/'), 'https://api.spicyapi.ai');
    assert.equal(validBaseUrl('http://127.0.0.1:8080/api/v1'), 'http://127.0.0.1:8080');
    assert.equal(validBaseUrl('file:///etc/passwd'), null);
    assert.equal(validBaseUrl('https://user:pass@api.spicyapi.ai'), null);
    assert.equal(validBaseUrl('https://api.spicyapi.ai?foo=bar'), null);
    assert.equal(validBaseUrl('not a url'), null);
});

test('buildCustomProviderDefinition produces a valid SillyTavern 1.20.0 definition', () => {
    const def = buildCustomProviderDefinition({ baseUrl: 'https://api.spicyapi.ai', models });
    assert.equal(PROVIDER_ID, 'spicyapi');
    assert.equal(def.label, PROVIDER_LABEL);
    assert.deepEqual(def.defaults, { custom_url: 'https://api.spicyapi.ai/v1' });
    assert.deepEqual(def.auth, { mode: 'bearer', required: true });
    assert.equal(def.models.mode, 'discover');
    assert.equal(def.documentationUrl, DOCUMENTATION_URL);
    assert.equal(def.supportUrl, SUPPORT_URL);
    assert.ok(def.note.includes('spicyapi.ai/console/keys'));
    assert.deepEqual(def.models.suggestions, [
        { id: 'deepseek/v4-flash/chat', label: 'DeepSeek V4 Flash · Chat' },
    ]);
});

test('buildCustomProviderDefinition only includes allowed top-level fields and falls back on bad URLs', () => {
    const allowed = new Set(['label', 'defaults', 'models', 'auth', 'controls', 'documentationUrl', 'supportUrl', 'note']);
    const def = buildCustomProviderDefinition({ baseUrl: 'ftp://bad.example' });
    for (const key of Object.keys(def)) {
        assert.ok(allowed.has(key), `unexpected field ${key}`);
    }
    assert.equal(def.defaults.custom_url, 'https://api.spicyapi.ai/v1');
    assert.deepEqual(def.models.suggestions, []);
});

test('scrubLegacySettings removes plaintext keys and legacy chat fields without touching other settings', () => {
    const legacy = {
        apiKey: 'sk-spicy-old',
        chatSecretId: 'sec_1',
        chatModel: 'deepseek/v4-flash/chat',
        imageModel: 'alibaba/z-image-turbo/text-to-image',
        confirmAbove: 0.25,
    };
    const result = scrubLegacySettings(legacy);
    assert.deepEqual(result, { hadApiKey: true, changed: true });
    assert.equal('apiKey' in legacy, false);
    assert.equal('chatSecretId' in legacy, false);
    assert.equal('chatModel' in legacy, false);
    assert.equal(legacy.imageModel, 'alibaba/z-image-turbo/text-to-image');
    assert.equal(legacy.confirmAbove, 0.25);

    const emptyLegacy = { apiKey: '', imageModel: '' };
    assert.deepEqual(scrubLegacySettings(emptyLegacy), { hadApiKey: false, changed: true });
    assert.equal('apiKey' in emptyLegacy, false);

    const clean = { imageModel: '' };
    assert.deepEqual(scrubLegacySettings(clean), { hadApiKey: false, changed: false });
});
