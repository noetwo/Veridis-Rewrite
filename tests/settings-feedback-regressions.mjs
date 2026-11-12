import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { initAppContext } from '../src/host/appContext.js';
import { defaultSettings, defaultAiRewriteSettings, extensionName, modifiedExtensionName, legacyExtensionName } from '../src/settings/defaults.js';
import { bindPresetEvents } from '../src/presets/events.js';
import { buildPresetEntry } from '../src/presets/model.js';
import { bindZhEvents } from '../src/zh/events.js';
import { zhRuntimeState } from '../src/zh/state.js';
import { getZhDictionaryPackageStats, getZhDictionaryPackageStatus, isZhDictionaryReady, restoreZhDictionaryPackageFromCache } from '../src/zh/dictionary.js';
import { buildFeedbackPayload } from '../src/feedback/payload.js';
import { clearAiRewriteDebugLog, getAiRewriteRuntimeLog, recordAiRewriteDebug } from '../src/aiRewrite/debug.js';
import { parseAiResponse } from '../src/aiRewrite/response.js';

// Redirect only the two unavailable host imports; all extension modules run unchanged.
const migrationUrl = new URL('../src/settings/migration.js', import.meta.url).href;
const migrationHost = { extension_settings: {}, saveSettingsDebounced() {} };
const hostKey = Symbol.for('veridis.settings-feedback.testHost');
globalThis[hostKey] = migrationHost;
const hostHooks = registerHooks({
    resolve(specifier, context, nextResolve) {
        if (context.parentURL?.split('?')[0] === migrationUrl) {
            const field = specifier === '../../../../../extensions.js' ? 'extension_settings'
                : specifier === '../../../../../../script.js' ? 'saveSettingsDebounced' : '';
            if (field) return {
                url: 'data:text/javascript,' + encodeURIComponent(`export const ${field} = globalThis[Symbol.for('veridis.settings-feedback.testHost')].${field};`),
                shortCircuit: true,
            };
        }
        return nextResolve(specifier, context);
    },
});
const migration = await import(migrationUrl);
let boot = 0;

function makeUi() {
    const handlers = new Map(), fields = new Map();
    function $(selector) {
        const field = fields.get(selector) || {};
        fields.set(selector, field);
        let proxy;
        proxy = new Proxy({ length: 0 }, { get(_target, key) {
            if (key === 'length') return 0;
            if (key === 'on') return (event, delegated, handler) => {
                if (typeof delegated === 'string') handlers.set(event + ':' + delegated, handler);
                return proxy;
            };
            if (key === 'val') return (...args) => args.length ? (field.value = args[0], proxy) : field.value;
            if (key === 'prop' || key === 'attr' || key === 'css') return (...args) => args.length === 1
                ? field[args[0]] : (field[args[0]] = args[1], proxy);
            if (key === 'hasClass' || key === 'is') return () => false;
            if (key === 'get') return () => [];
            return () => proxy;
        } });
        return proxy;
    }
    globalThis.$ = $;
    globalThis.document = { querySelector: () => null, documentElement: { setAttribute() {} } };
    globalThis.window = { localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
    globalThis.localStorage = window.localStorage;
    globalThis.confirm = () => true;
    globalThis.alert = message => { throw new Error(message); };
    return { handlers, fields };
}

const rules = name => [{ name, enabled: true, subRules: [
    { enabled: true, mode: 'text', rewriteMode: 'program', targets: ['sample'], replacements: ['replacement'] },
] }];
function makeSettings() {
    const settings = structuredClone(defaultSettings);
    settings.logLevel = 0;
    return settings;
}
function presetHarness(active = false) {
    const ui = makeUi(), settings = makeSettings();
    settings.rules = rules('working');
    if (active) {
        settings.activePreset = 'saved';
        settings.presets.saved = buildPresetEntry(settings.rules, settings.aiRewrite);
    }
    let saves = 0;
    initAppContext({ extension_settings: { [extensionName]: settings }, saveSettingsDebounced: () => { saves++; },
        getSillyTavernContext: () => ({}) });
    globalThis.prompt = () => 'created';
    bindPresetEvents();
    return { settings, click: () => ui.handlers.get('click:#blai-preset-new')(), saves: () => saves };
}
function migrationHarness(shared = makeSettings(), modified = {}, legacy = {}) {
    makeUi();
    Object.keys(migrationHost.extension_settings).forEach(key => delete migrationHost.extension_settings[key]);
    Object.assign(migrationHost.extension_settings, { [extensionName]: shared, [modifiedExtensionName]: modified, [legacyExtensionName]: legacy });
    initAppContext({ extension_settings: migrationHost.extension_settings, saveSettingsDebounced() {} });
    zhRuntimeState.zhVariantDictionary = null;
    return migrationHost.extension_settings;
}
function readers(baseUrl = 'https://fixture.invalid/v1', runtimeLog = []) {
    return {
        getPluginVersion: () => 'fixture', getSillyTavernVersion: () => 'fixture',
        getRuntime: () => 'SillyTavern', getPlatform: () => 'desktop', getMvuSignal: () => 'not_detected',
        getAiRewriteDiagnosticConfig: () => ({ ...defaultAiRewriteSettings, baseUrl }),
        getRuntimeLog: () => runtimeLog,
    };
}
const form = { type: 'Bug', area: ['Settings / API'], title: 'Synthetic report', details: 'Synthetic details' };

test('new preset saves temporary rules without replacing the live working list', () => {
    const h = presetHarness();
    const liveRules = h.settings.rules, before = structuredClone(liveRules);
    h.click();
    assert.equal(h.settings.activePreset, 'created');
    assert.equal(h.settings.rules, liveRules);
    assert.deepEqual(h.settings.rules, before);
    assert.deepEqual(h.settings.presets.created.rules, before);
    h.settings.rules[0].name = 'edited';
    assert.equal(h.settings.presets.created.rules[0].name, 'working');
    assert.equal(h.saves(), 1);
});

test('new blank preset asks before discarding unsaved active rules and cancel changes nothing', () => {
    const h = presetHarness(true);
    h.settings.rules[0].name = 'unsaved';
    const before = structuredClone(h.settings);
    let confirmations = 0;
    globalThis.confirm = message => { confirmations++; assert.match(message, /未保存/); return false; };
    h.click();
    assert.equal(confirmations, 1);
    assert.deepEqual(h.settings, before);
    assert.equal(h.saves(), 0);
});

test('accepted unsaved warning creates a blank preset and retains the previous saved copy', () => {
    const h = presetHarness(true);
    h.settings.rules[0].name = 'unsaved';
    let confirmations = 0;
    globalThis.confirm = () => { confirmations++; return true; };
    h.click();
    assert.equal(confirmations, 1);
    assert.deepEqual(h.settings.rules, []);
    assert.deepEqual(h.settings.presets.created.rules, []);
    assert.equal(h.settings.presets.saved.rules[0].name, 'working');
});

test('new preset from an unchanged active preset remains blank without a warning', () => {
    const h = presetHarness(true);
    globalThis.confirm = () => { throw new Error('Unexpected confirmation'); };
    h.click();
    assert.deepEqual(h.settings.rules, []);
    assert.deepEqual(h.settings.presets.created.rules, []);
});

test('shared legacy word list is not overwritten by modified namespace import', () => {
    const shared = makeSettings();
    shared.bannedWords = ['shared-word'];
    const settings = migrationHarness(shared, { rules: rules('modified') });
    assert.equal(migration.maybeImportModifiedSettingsIntoSharedNamespace(), false);
    migration.migrateOldData();
    assert.equal(settings[extensionName], shared);
    assert.deepEqual(shared.rules[0].subRules[0].targets, ['shared-word']);
    assert.equal(shared.rules.some(rule => rule.name === 'modified'), false);
});

test('legacy namespace word list is copied and converted exactly once', () => {
    const settings = migrationHarness(makeSettings(), {}, { bannedWords: ['legacy-word'] });
    migration.maybeCopyLegacySettings();
    migration.migrateOldData();
    const current = settings[extensionName];
    assert.equal(current.legacySettingsCopied, true);
    assert.deepEqual(current.rules[0].subRules[0].targets, ['legacy-word']);
    assert.equal(Object.hasOwn(current, 'bannedWords'), false);
    migration.maybeCopyLegacySettings();
    migration.migrateOldData();
    assert.equal(current.rules.length, 1);
});

test('import completion survives an empty saved state and a fresh migration module boot', async () => {
    const settings = migrationHarness(makeSettings(), { rules: rules('modified') });
    assert.equal(migration.maybeImportModifiedSettingsIntoSharedNamespace(), true);
    const current = settings[extensionName];
    assert.deepEqual(current.rules, rules('modified'));
    current.rules = []; current.presets = {}; current.activePreset = '';
    settings[extensionName] = JSON.parse(JSON.stringify(current));
    const nextBoot = await import(`${migrationUrl}?boot=${++boot}`);
    nextBoot.ensureSettingsShape();
    assert.equal(nextBoot.modifiedSettingsImportedThisBoot, false);
    assert.equal(nextBoot.maybeImportModifiedSettingsIntoSharedNamespace(), false);
    assert.deepEqual(settings[extensionName].rules, []);
    assert.equal(settings[extensionName].modifiedSettingsImportDecisionMade, true);
});

test('nonempty shared settings persist the decision to skip modified import across boots', async () => {
    const shared = makeSettings(); shared.rules = rules('shared');
    const settings = migrationHarness(shared, { rules: rules('modified') });
    assert.equal(migration.maybeImportModifiedSettingsIntoSharedNamespace(), false);
    shared.rules = [];
    settings[extensionName] = JSON.parse(JSON.stringify(shared));
    const nextBoot = await import(`${migrationUrl}?boot=${++boot}`);
    assert.equal(nextBoot.maybeImportModifiedSettingsIntoSharedNamespace(), false);
    assert.deepEqual(settings[extensionName].rules, []);
});

test('missing local dictionary cache exposes the reinstall entry despite saved verified metadata', () => {
    const ui = makeUi(), settings = makeSettings(), stats = getZhDictionaryPackageStats();
    settings.zhVariantDictionary = { ...stats, status: 'verified', verifiedAt: 1, digest: 'synthetic-digest' };
    settings.zhVariantCompatEnabled = true;
    zhRuntimeState.zhVariantDictionary = null;
    initAppContext({ extension_settings: { [extensionName]: settings }, saveSettingsDebounced() {} });
    assert.equal(isZhDictionaryReady(settings), false);
    assert.equal(getZhDictionaryPackageStatus(settings).ready, false);
    assert.equal(restoreZhDictionaryPackageFromCache(settings), false);
    bindZhEvents();
    assert.equal(ui.fields.get('#blai-zh-dict-install-open').hidden, false);
    assert.equal(ui.fields.get('#blai-zh-compat-toggle').hidden, true);
    ui.handlers.get('click:#blai-zh-dict-install-open')({ preventDefault() {} });
    assert.equal(ui.fields.get('#blai-zh-dictionary-modal').display, 'flex');
});

test('installed local runtime remains usable without persisted dictionary metadata', () => {
    makeUi();
    const settings = makeSettings();
    zhRuntimeState.zhVariantDictionary = { ready: true, packageVersion: getZhDictionaryPackageStats().packageVersion,
        verifiedAt: 1, digest: 'synthetic-digest' };
    assert.equal(isZhDictionaryReady(settings), true);
    assert.equal(getZhDictionaryPackageStatus(settings).ready, true);
    zhRuntimeState.zhVariantDictionary = null;
});

for (const [raw, safe] of [
    ['https://user:password@fixture.invalid:8443/v1/chat?token=secret#fragment', 'https://fixture.invalid:8443/v1/chat'],
    ['https://user:password@fixture.invalid:443/v1?token=secret', 'https://fixture.invalid:443/v1'],
    ['https://fixture.invalid/v1?token=secret', 'https://fixture.invalid/v1'],
    ['//user:password@fixture.invalid:8080/v1?token=secret#fragment', '//fixture.invalid:8080/v1'],
    ['user:password@fixture.invalid:8080/v1?token=secret#fragment', 'fixture.invalid:8080/v1'],
    ['https://user:password@invalid host:8080/v1#fragment?token=secret', 'https://invalid host:8080/v1'],
    ['https://fixture.invalid/v1/route@segment?token=secret', 'https://fixture.invalid/v1/route@segment'],
]) test('feedback base URL removes credentials and suffixes: ' + raw, () => {
    const payload = buildFeedbackPayload(form, {}, readers(raw));
    assert.equal(payload.environment.aiRewrite.baseUrl, safe);
});

test('feedback runtime log removes parse-failure reply preview and parser snippets without changing local logs', () => {
    makeUi();
    initAppContext({ extension_settings: { [extensionName]: makeSettings() } });
    clearAiRewriteDebugLog();
    const secret = 'SYNTHETIC_REPLY_BODY';
    assert.throws(() => parseAiResponse(secret, new Map([['item', {}]])));
    assert.throws(() => parseAiResponse('{"item":' + secret + '}', new Map([['item', {}]])));
    const local = getAiRewriteRuntimeLog(), before = structuredClone(local);
    assert.ok(local.some(event => event.details.preview?.includes(secret)));
    const payload = buildFeedbackPayload(form, { runtimeLog: true }, readers(undefined, local));
    assert.equal(JSON.stringify(payload.diagnostics.aiRewrite).includes(secret), false);
    assert.deepEqual(local, before);
    assert.deepEqual(getAiRewriteRuntimeLog(), before);
    assert.ok(payload.diagnostics.aiRewrite.some(event => event.stage === 'parse-failed' && event.details.rawLength > 0));
});

test('feedback strips response-derived errors across request and lifecycle logs but keeps reason codes', () => {
    makeUi();
    initAppContext({ extension_settings: { [extensionName]: makeSettings() } });
    clearAiRewriteDebugLog();
    const secret = 'SYNTHETIC_UNKNOWN_REPLY_KEY';
    let responseError;
    try { parseAiResponse(JSON.stringify({ [secret]: 'Synthetic reply' }), new Map([['item', {}]])); }
    catch (error) { responseError = error; }
    assert.ok(responseError?.message.includes(secret));
    const stages = ['boundary-repair-failed', 'request-error', 'retry', 'run-error',
        'fetch-failure', 'fetch-failure-ignored', 'streaming-processor-install-failed'];
    stages.forEach(stage => recordAiRewriteDebug(stage, { reason: responseError.message, attempt: 1 }));
    recordAiRewriteDebug('apply-skip', { reason: 'unchanged', itemCount: 2 });
    const local = getAiRewriteRuntimeLog(), before = structuredClone(local);
    const payload = buildFeedbackPayload(form, { runtimeLog: true }, readers(undefined, local));
    const projected = payload.diagnostics.aiRewrite;
    assert.equal(JSON.stringify(projected).includes(secret), false);
    stages.forEach(stage => {
        const event = projected.find(event => event.stage === stage);
        assert.equal(Object.hasOwn(event.details, 'reason'), false);
        assert.equal(event.details.attempt, 1);
    });
    assert.equal(projected.find(event => event.stage === 'apply-skip').details.reason, 'unchanged');
    assert.deepEqual(local, before);
    assert.deepEqual(getAiRewriteRuntimeLog(), before);
});

// Keep hooks alive through fresh-boot imports, then release their test-only host fixture.
after(() => { hostHooks.deregister(); delete globalThis[hostKey]; });
