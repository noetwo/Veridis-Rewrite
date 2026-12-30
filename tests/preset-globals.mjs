import { getPresetBindingInspection, updateBoundAvatar } from '../src/presets/bindings.js';
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { initAppContext } from '../src/host/appContext.js';
import { defaultSettings, defaultAiRewriteSettings, extensionName } from '../src/settings/defaults.js';
import { applyPresetByName, applyCharacterPresetBinding, hasActivePresetUnsavedChanges } from '../src/presets/application.js';
import { bindPresetEvents, buildPresetExportPayload } from '../src/presets/events.js';
import { buildPresetEntry, normalizeSemanticRules } from '../src/presets/model.js';
import { generalPreset, generalPresetName } from '../src/presets/general219.js';
import { compileProcessors } from '../src/rules/engine.js';
import { collectAiMatches } from '../src/aiRewrite/matching.js';
import { migrateOldData } from '../src/settings/migration.js';
import { presetsRuntimeState } from '../src/presets/state.js';

// Native event handlers, persistence and model functions; absent host UI is a chainable stub.
const handlers = new Map(), values = new Map();
function $(selector) {
    let proxy;
    proxy = new Proxy({ length: 0 }, { get(target, name) {
        if (name === 'length') return 0;
        if (name === 'on') return (event, delegated, fn) => {
            if (typeof delegated === 'string') handlers.set(event + ':' + delegated, fn);
            return proxy;
        };
        if (name === 'val') return (...args) => args.length ? (values.set(selector, args[0]), proxy) : values.get(selector);
        if (name === 'attr') return (...args) => args.length === 1 ? undefined : proxy;
        if (name === 'hasClass' || name === 'is') return () => false;
        if (name === 'get') return () => [];
        return () => proxy;
    } });
    return proxy;
}
globalThis.$ = $;
globalThis.document = { querySelector: () => null };
globalThis.confirm = () => true;
globalThis.alert = message => { throw Error(message); };

const rules = name => [{ name, enabled: true, subRules: [
    { enabled: true, mode: 'text', rewriteMode: 'ai', targets: ['示例'], replacements: [], aiPromptTemplate: '本条规则的要求保持原样。' },
    { enabled: false, mode: 'text', rewriteMode: 'program', targets: ['选开'], replacements: [''] },
] }];
let settings, initialAi, saves;
beforeEach(() => {
    handlers.clear(); values.clear(); saves = 0;
    settings = structuredClone(defaultSettings);
    settings.logLevel = 0;
    settings.aiRewrite = { ...defaultAiRewriteSettings, promptTemplate: '用户自己的全局提示词 {{annotatedSource}}',
        temperature: 0.65, topP: 0.81, topK: 31, maxTokens: 54321, timeoutMs: 87000,
        maxRetries: 4, maxContextChars: 43210, maxItemsPerRequest: 123, frequencyPenalty: 0.3,
        presencePenalty: 0.4, repetitionPenalty: 1.2, enabled: true, autoTriggerEnabled: false,
        baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture-secret', model: 'fixture-model', xmlScopeTag: 'content',
        excludedParameters: 'frequency_penalty\npresence_penalty', additionalParameters: '{"reasoning_effort":"none"}',
        streamingEnabled: true,
        apiPresets: { mine: { model: 'fixture-model', additionalParameters: '{"reasoning_effort":"none"}' } }, activeApiPreset: 'mine' };
    initialAi = structuredClone(settings.aiRewrite);
    settings.rules = rules('旧规则'); settings.activePreset = '旧';
    settings.presets = { 旧: buildPresetEntry(settings.rules, { ...defaultAiRewriteSettings, temperature: 1.9 }),
        新: buildPresetEntry(rules('新规则'), { ...defaultAiRewriteSettings, temperature: 0.1, promptTemplate: '不得覆盖用户的全局提示词' }) };
    initAppContext({ extension_settings: { [extensionName]: settings }, saveSettingsDebounced: () => { saves++; },
        getSillyTavernContext: () => ({ characterId: 0, characters: [{ name: 'Fixture' }] }) });
    presetsRuntimeState.lastPresetBindingSignature = '';
    presetsRuntimeState.importPresetDraft = { rules: rules('导入规则'), aiRewrite: { ...defaultAiRewriteSettings, temperature: 1.7, promptTemplate: '导入文件中的旧全局提示词' } };
    values.set('#blai-import-preset-name', '导入');
    bindPresetEvents();
});

test('switching a saved preset preserves every live AI field and imports per-rule prompts and switches', () => {
    const ref = settings.aiRewrite;
    applyPresetByName('新', { skipRender: true });
    assert.equal(settings.aiRewrite, ref); assert.deepEqual(settings.aiRewrite, initialAi);
    assert.deepEqual(settings.rules, rules('新规则'));
    settings.rules[0].name = '临时编辑'; assert.equal(settings.presets.新.rules[0].name, '新规则');
});
test('switching legacy array preset or temporary empty selection preserves AI globals', () => {
    settings.presets.旧数组 = rules('数组规则');
    applyPresetByName('旧数组', { skipRender: true }); assert.deepEqual(settings.aiRewrite, initialAi);
    applyPresetByName('', { skipRender: true }); assert.deepEqual(settings.aiRewrite, initialAi); assert.deepEqual(settings.rules, []);
});
test('AI-only edits do not falsely mark rule preset dirty; rule edits still do', () => {
    assert.equal(hasActivePresetUnsavedChanges(), false);
    settings.aiRewrite.promptTemplate = '另一段全局提示词'; settings.aiRewrite.maxTokens = 123;
    assert.equal(hasActivePresetUnsavedChanges(), false);
    settings.rules[0].subRules[0].aiPromptTemplate += '规则内的修改';
    assert.equal(hasActivePresetUnsavedChanges(), true);
});
for (const choice of ['only', 'switch', 'preview']) test(`native import-${choice} click handler preserves global AI configuration`, () => {
    const oldRules = structuredClone(settings.rules);
    const imported = structuredClone(presetsRuntimeState.importPresetDraft.rules);
    const callback = handlers.get('click:#blai-import-' + choice); assert.equal(typeof callback, 'function'); callback();
    assert.deepEqual(settings.aiRewrite, initialAi);
    assert.ok(saves > 0);
    if (choice === 'only') { assert.deepEqual(settings.rules, oldRules); assert.equal(settings.activePreset, '旧'); }
    else { assert.deepEqual(settings.rules, imported); assert.equal(settings.activePreset, choice === 'switch' ? '导入' : ''); }
    if (choice !== 'preview') {
        assert.deepEqual(settings.presets.导入.rules, imported);
        assert.equal(settings.presets.导入.aiRewrite.temperature, 1.7, 'file snapshot retained for export compatibility');
        applyPresetByName('导入', { skipRender: true }); assert.deepEqual(settings.aiRewrite, initialAi);
    }
});
test('cancelled import leaves live rules, preset and globals untouched', () => {
    globalThis.confirm = () => false;
    const before = structuredClone(settings);
    handlers.get('click:#blai-import-preview')(); assert.deepEqual(settings, before);
    globalThis.confirm = () => true;
});
test('character binding and reload-style reapplication keep saved globals', () => {
    settings.characterBindings = { 'chid:0': '新' };
    applyCharacterPresetBinding(true);
    assert.equal(settings.activePreset, '新'); assert.deepEqual(settings.aiRewrite, initialAi);
    const reloaded = JSON.parse(JSON.stringify(settings));
    Object.assign(settings, reloaded);
    applyCharacterPresetBinding(true); assert.deepEqual(settings.aiRewrite, initialAi);
});

test('bindings follow the avatar after reorder, rename and deletion', () => {
    const host = { characterId: 0, characters: [{name:'甲',avatar:'a.png'}, {name:'乙',avatar:'b.png'}] };
    initAppContext({ getSillyTavernContext: () => host });
    settings.characterBindings = { 'chid:0': '新' };
    applyCharacterPresetBinding(true);
    assert.deepEqual(settings.characterBindings, { 'avatar:a.png': '新' });
    applyPresetByName('旧', {skipRender:true});
    host.characters.reverse();
    applyCharacterPresetBinding(true);
    assert.equal(settings.activePreset,'旧');
    assert.deepEqual(getPresetBindingInspection().characterBindings, [{name:'甲',presetName:'新'}]);
    updateBoundAvatar('a.png','c.png');
    host.characters[1].avatar = 'c.png';
    host.characterId = 1;
    applyCharacterPresetBinding(true);
    assert.equal(settings.activePreset,'新');
    updateBoundAvatar('c.png');
    assert.deepEqual(settings.characterBindings,{});
});
for (const active of ['旧','']) test('auto-switch keeps unsaved rules in ' + (active || 'temporary mode'), () => {
    settings.characterBindings = { 'chid:0':'新' };
    settings.activePreset = active;
    settings.rules = rules('正在修改');
    applyCharacterPresetBinding(true);
    assert.equal(settings.activePreset, active);
    assert.equal(settings.rules[0].name,'正在修改');
});

const semantic = { id: 'sem-memory', group: '比喻', name: '记忆', enabled: true, instruction: '只改收纳比喻。' };
test('semantic presets round-trip without replacing global prompts, leaking connection settings or enabling inspection', () => {
    const draft = presetsRuntimeState.importPresetDraft;
    draft.rules = [];
    draft.semanticRules = [{ ...semantic, apiKey: 'discard' }];
    draft.aiRewrite.semanticPromptTemplate = '保留叙述视角';
    draft.aiRewrite.semanticMode = 'full';
    draft.aiRewrite.promptProtocolVersion = 7;
    handlers.get('click:#blai-import-switch')();
    assert.deepEqual(settings.aiRewrite, initialAi);
    assert.equal(settings.aiRewrite.semanticMode, 'precise');
    assert.deepEqual(settings.semanticRules, [semantic]);
    assert.equal(hasActivePresetUnsavedChanges(), false);
    settings.semanticRules[0].enabled = false;
    assert.equal(hasActivePresetUnsavedChanges(), true);
    assert.equal(settings.presets.导入.semanticRules[0].enabled, true);
    handlers.get('click:#blai-preset-save')();
    const payload = buildPresetExportPayload(settings);
    assert.deepEqual(payload.semanticRules, [{ ...semantic, enabled: false }]);
    assert.equal(payload.aiRewrite.promptTemplate, draft.aiRewrite.promptTemplate);
    assert.equal(payload.aiRewrite.promptProtocolVersion, 7);
    assert.equal(payload.aiRewrite.semanticPromptTemplate, '保留叙述视角');
    assert.equal(payload.aiRewrite.semanticMode, undefined);
    assert.equal(payload.aiRewrite.apiKey, undefined);
    assert.equal(payload.aiRewrite.model, undefined);
    settings.aiRewrite.semanticMode = 'full';
    Object.assign(settings, JSON.parse(JSON.stringify(settings)));
    migrateOldData();
    assert.deepEqual(buildPresetExportPayload(settings), payload);
    assert.equal(settings.aiRewrite.semanticMode, 'full');
    applyPresetByName('旧', { skipRender: true });
    assert.deepEqual(settings.semanticRules, []);
    applyPresetByName('导入', { skipRender: true });
    assert.deepEqual(settings.semanticRules, payload.semanticRules);
});

test('semantic-only edits block automatic binding and temporary preview never changes global prompts', () => {
    settings.characterBindings = { 'chid:0': '新' };
    settings.semanticRules = [{ ...semantic }];
    applyCharacterPresetBinding(true);
    assert.equal(settings.activePreset, '旧');
    presetsRuntimeState.importPresetDraft.semanticRules = [{ ...semantic, name: '临时' }];
    handlers.get('click:#blai-import-preview')();
    assert.equal(settings.semanticRules[0].name, '临时');
    assert.deepEqual(settings.presets.旧.semanticRules, [semantic]);
    assert.deepEqual(settings.aiRewrite, initialAi);
    applyCharacterPresetBinding(true);
    assert.equal(settings.activePreset, '');
});

test('semantic IDs remain unique and stable after normalization and invalid modes fall back to precise', () => {
    const list = normalizeSemanticRules([semantic, { ...semantic, enabled: false }, { ...semantic, id: 'bad id' }, null, {}]);
    assert.equal(list.length, 3);
    assert.equal(new Set(list.map(rule => rule.id)).size, 3);
    assert.deepEqual(normalizeSemanticRules(list), list);
    settings.aiRewrite.semanticMode = 'other';
    migrateOldData();
    assert.equal(settings.aiRewrite.semanticMode, 'precise');
});

const loadBuiltIn = () => handlers.get('click:#blai-preset-builtin')();

test('built-in copy contains the full 2.19 rules without connection settings and uses the two default prompts', () => {
    const previous = structuredClone(settings.presets);
    const data = structuredClone(generalPreset);
    loadBuiltIn();
    assert.equal(settings.activePreset, '通用 2.19');
    assert.deepEqual(settings.presets[generalPresetName], buildPresetEntry(data.rules, data.aiRewrite, data.semanticRules));
    assert.deepEqual(settings.rules, data.rules);
    assert.deepEqual(settings.semanticRules, data.semanticRules);
    assert.deepEqual(settings.presets.旧, previous.旧);
    assert.deepEqual(settings.aiRewrite, initialAi);
    assert.equal(settings.rules.length, 19);
    const subs = settings.rules.flatMap(r => r.subRules);
    assert.equal(subs.length, 85);
    assert.equal(subs.flatMap(s => s.targets).length, 153);
    assert.equal(subs.filter(s => s.rewriteMode === 'program').length, 8);
    assert.equal(new Set(settings.semanticRules.map(r => r.id)).size, 9);
    assert.equal(settings.semanticRules.filter(r => r.enabled).length, 9);
    const warnings = [];
    compileProcessors(settings.rules.map(r => ({ ...r, enabled: true, subRules: r.subRules.map(s => ({ ...s, enabled: true })) })),
        { warn: message => warnings.push(message) });
    assert.deepEqual(warnings, []);
    assert.doesNotMatch(JSON.stringify(data), /"apiKey"|"baseUrl"|"model"|"apiPresets"|"semanticMode"/);
    assert.equal(data.aiRewrite.promptTemplate, defaultAiRewriteSettings.promptTemplate);
    assert.equal(data.aiRewrite.semanticPromptTemplate, defaultAiRewriteSettings.semanticPromptTemplate);
    for (const key of ['{{annotatedSource}}', '{{rewriteRulesJson}}']) assert.equal(data.aiRewrite.promptTemplate.split(key).length, 2);
    const text = '<content>下了死命令，随后死命拉门。</content>';
    assert.deepEqual(collectAiMatches(text, settings, settings.aiRewrite).map(m => m.start), [text.lastIndexOf('死命')]);
    loadBuiltIn();
    assert.equal(Object.keys(settings.presets).length, 3);
    settings.rules[0].name = '编辑后';
    settings.semanticRules[0].enabled = false;
    assert.deepEqual(generalPreset, data);
    assert.deepEqual(settings.presets[generalPresetName].rules, data.rules);
});

test('one-click load keeps same-name edits, saves pending work on approval and reuses the intact numbered copy', () => {
    loadBuiltIn();
    settings.rules[0].name = '自己改的规则';
    settings.semanticRules[0].instruction = '自定义指令';
    const before = structuredClone(settings);
    globalThis.confirm = () => false;
    loadBuiltIn();
    assert.deepEqual(settings, before);
    globalThis.confirm = () => true;
    loadBuiltIn();
    assert.equal(settings.activePreset, generalPresetName + ' (2)');
    assert.equal(settings.presets[generalPresetName].rules[0].name, '自己改的规则');
    assert.equal(settings.presets[generalPresetName].semanticRules[0].instruction, '自定义指令');
    assert.deepEqual(settings.rules, generalPreset.rules);
    assert.deepEqual(settings.semanticRules, generalPreset.semanticRules);
    Object.assign(settings, JSON.parse(JSON.stringify(settings)));
    migrateOldData();
    applyPresetByName('旧', { skipRender: true });
    loadBuiltIn();
    assert.equal(settings.activePreset, generalPresetName + ' (2)');
    assert.equal(Object.keys(settings.presets).length, 4);
});

test('one-click load preserves temporary rules and semantic-only drafts or cancels without switching', () => {
    settings.activePreset = '';
    settings.rules = [];
    settings.semanticRules = [{ ...semantic }];
    settings.presets.临时规则 = settings.presets.旧;
    const before = structuredClone(settings);
    globalThis.confirm = () => false;
    loadBuiltIn();
    assert.deepEqual(settings, before);
    globalThis.confirm = () => true;
    loadBuiltIn();
    assert.equal(settings.activePreset, generalPresetName);
    assert.deepEqual(settings.presets['临时规则 (2)'].semanticRules, [semantic]);
    assert.deepEqual(settings.presets.临时规则, before.presets.临时规则);
    assert.deepEqual(settings.aiRewrite, initialAi);
});
