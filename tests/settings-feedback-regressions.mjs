import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initAppContext } from '../src/host/appContext.js';
import { builtInPromptVersion, defaultSettings, extensionName, modifiedExtensionName, legacyExtensionName, protocol7AiRewritePrompt } from '../src/settings/defaults.js';
import { bindPresetEvents } from '../src/presets/events.js';
import { buildPresetEntry } from '../src/presets/model.js';
import { bindZhEvents } from '../src/zh/events.js';
import { zhRuntimeState } from '../src/zh/state.js';
import { getZhDictionaryPackageStats, getZhDictionaryPackageStatus, isZhDictionaryReady, restoreZhDictionaryPackageFromCache } from '../src/zh/dictionary.js';

const migrationUrl = new URL('../src/settings/migration.js', import.meta.url).href;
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
    const extension_settings = { [extensionName]: shared, [modifiedExtensionName]: modified, [legacyExtensionName]: legacy };
    initAppContext({ extension_settings, saveSettingsDebounced() {} });
    zhRuntimeState.zhVariantDictionary = null;
    return extension_settings;
}

test('fresh settings and existing matching prompts do not offer a global prompt update', () => {
    for (const aiRewrite of [undefined, {}, { ...defaultSettings.aiRewrite,
        promptTemplate: defaultSettings.aiRewrite.promptTemplate.replaceAll('\n', '\r\n') }]) {
        const settings = { ...makeSettings(), aiRewrite };
        migrationHarness(settings);
        migration.migrateOldData();
        assert.equal(settings.promptUpdateSeen, builtInPromptVersion);
        assert.equal(settings.aiRewrite.promptTemplate.replaceAll('\r\n', '\n'), defaultSettings.aiRewrite.promptTemplate);
        assert.equal(settings.aiRewrite.semanticPromptTemplate, defaultSettings.aiRewrite.semanticPromptTemplate);
    }
});

test('upgrades preserve both old prompts until a choice is made, regardless of an earlier migration decision', () => {
    for (const [promptTemplate, semanticPromptTemplate] of [
        [protocol7AiRewritePrompt, undefined], ['自定义精准', '自定义巡检'],
        [defaultSettings.aiRewrite.promptTemplate, ''], ['旧精准', defaultSettings.aiRewrite.semanticPromptTemplate],
    ]) {
        const settings = makeSettings();
        Object.assign(settings.aiRewrite, { promptTemplate, semanticPromptTemplate, globalPromptMigrationDecisionMade: true });
        if (semanticPromptTemplate === undefined) delete settings.aiRewrite.semanticPromptTemplate;
        migrationHarness(settings);
        migration.migrateOldData();
        assert.notEqual(settings.promptUpdateSeen, builtInPromptVersion);
        assert.equal(settings.aiRewrite.promptTemplate, promptTemplate);
        assert.equal(settings.aiRewrite.semanticPromptTemplate, semanticPromptTemplate ?? '');
        settings.promptUpdateSeen = builtInPromptVersion;
        const reload = JSON.parse(JSON.stringify(settings));
        migrationHarness(reload);
        migration.migrateOldData();
        assert.equal(reload.promptUpdateSeen, builtInPromptVersion);
        assert.equal(reload.aiRewrite.promptTemplate, promptTemplate);
        assert.equal(reload.aiRewrite.semanticPromptTemplate, semanticPromptTemplate ?? '');
    }
});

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

// Keep hooks alive through fresh-boot imports, then release their test-only host fixture.
test('upgrading a saved disabled AI configuration never silently re-enables it', () => {
    const shared = makeSettings();
    shared.aiRewrite = { enabled: false, autoTriggerEnabled: true, model: 'previous' };
    migrationHarness(shared);
    migration.migrateOldData();
    assert.equal(shared.aiRewrite.enabled, false);
    assert.equal(shared.aiRewrite.model, 'previous');
});
