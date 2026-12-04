import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initAppContext } from '../src/host/appContext.js';
import { getCurrentChatIdentity } from '../src/host/context.js';
import { generationLifecycle } from '../src/host/generationLifecycle.js';
import { streamingRuntimeState } from '../src/host/streamingState.js';
import { defaultSettings, defaultAiRewriteSettings, extensionName } from '../src/settings/defaults.js';
import { collectXmlCommentRanges, maskXmlCommentRanges } from '../src/aiRewrite/commentProtection.js';
import { collectAiXmlScopeSegments } from '../src/aiRewrite/matching.js';
import { applyAcceptedRewrites, applyProgramFallbackRewrites } from '../src/aiRewrite/apply.js';
import { bindAiSettingsEvents } from '../src/aiRewrite/settingsEvents.js';
import { buildAiRewriteTaskCheck, maybeNotifyAiRewriteReadyFromStreamingText, requestManualAiRewriteForMessage, resetAiRewriteRuntimeState, runAiRewriteForMessageNow } from '../src/aiRewrite/runtime.js';
import { getMessageDiffMeta, writeMessageDiffProgram } from '../src/diff/messageMeta.js';
import { clearAiCommunicationRecords, getAiCommunicationRecords } from '../src/aiRewrite/communicationMonitor.js';
import { clearAiRewriteDebugLog, getAiRewriteRuntimeLog, recordAiRewriteRuntimeDebug } from '../src/aiRewrite/debug.js';
import { bindComposerButtonAiRewriteEvent, composerButtonAiRewriteEvent } from '../src/aiRewrite/composerButton.js';

const documentStub = {
    getElementById: () => null,
    querySelector: () => null,
    documentElement: { setAttribute() {} },
    createDocumentFragment: () => ({ appendChild() {} }),
};

function harness(text, aiOverrides = {}) {
    globalThis.document = documentStub;
    globalThis.CultivationRuleRouter = {};
    resetAiRewriteRuntimeState();
    const settings = structuredClone(defaultSettings);
    Object.assign(settings, {
        logLevel: 0,
        diffTrackedMessageLimit: 20,
        scopeTagMode: 'protect',
        scopeTags: [],
        rules: [{ name: 'Fixture', enabled: true, subRules: [
            { enabled: true, mode: 'text', rewriteMode: 'ai', targets: ['极其'], replacements: [''], aiPromptTemplate: 'Preserve the source meaning.' },
        ] }],
        aiRewrite: { ...defaultAiRewriteSettings, enabled: true, autoTriggerEnabled: true,
            baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture-key', model: 'fixture-model',
            maxRetries: 0, xmlScopeTag: '', ...aiOverrides },
    });
    const msg = { is_user: false, mes: text };
    const chat = [msg];
    const host = { chat, chatId: 'ai-regressions', getRequestHeaders: () => ({ 'Content-Type': 'application/json' }), updateMessageBlock() {} };
    initAppContext({ chat, extension_settings: { [extensionName]: settings }, saveSettingsDebounced() {},
        saveChat: async () => {}, getSillyTavernContext: () => host });
    const build = () => {
        const check = buildAiRewriteTaskCheck(0, { manual: true });
        assert.ok(check.task, check.reason);
        return check.task;
    };
    return { settings, msg, chat, build };
}

test('unclosed XML comments remain protected through the final newline', () => {
    const source = '前文。<!--极其清晰。\n';
    const ranges = collectXmlCommentRanges(source);
    assert.deepEqual(ranges, [{ start: 3, end: source.length }]);
    assert.equal(maskXmlCommentRanges(source), '前文。' + ' '.repeat(source.length - 4) + '\n');
    const closed = '<!--甲。-->中间<!--乙。';
    assert.deepEqual(collectXmlCommentRanges(closed), [{ start: 0, end: 9 }, { start: 11, end: closed.length }]);
});

test('an XML close tag inside an unclosed streaming comment cannot schedule an AI request', () => {
    const partial = '<content>条目极其清晰。<!--极其认真。</content>';
    const h = harness(partial, { xmlScopeTag: 'content', protectXmlComments: true });
    const chatId = getCurrentChatIdentity();
    const session = generationLifecycle.startGeneration({ chatId, chat: h.chat, mode: 'normal' });
    streamingRuntimeState.isStreamingGeneration = true;
    try {
        maybeNotifyAiRewriteReadyFromStreamingText(0, partial, { generationId: session.generationId, chatId, hostCommitted: true });
        assert.equal(session.requestState, 'idle');
        assert.equal(session.contentIdentity, null);
        assert.deepEqual(collectAiXmlScopeSegments(partial, h.settings.aiRewrite), []);
        h.msg.mes += '--></content>';
        const task = h.build();
        assert.equal(task.items.length, 1);
        assert.equal(task.items[0].text, '条目极其清晰。');
    } finally {
        streamingRuntimeState.isStreamingGeneration = false;
        generationLifecycle.cancelActive('fixture-complete');
        resetAiRewriteRuntimeState();
    }
});

test('final AI apply protects comments in stale tracked targets and falls back only outside comments', () => {
    const source = '条目极其清晰<!--极其保密。-->。\n下一项极其稳定。';
    const h = harness(source, { protectXmlComments: false });
    const task = h.build();
    assert.ok(task.items.some(item => item.text.includes('极其保密')));
    // Reproduce a legacy streamed target that was frozen before the comment guard recognized it.
    task.aiSettings.protectXmlComments = true;
    const accepted = new Map(task.items.map(item => [item.id, item.text.includes('下一项') ? '下一项稳定。' : '不应写入。']));
    const result = applyAcceptedRewrites(task, accepted);
    assert.equal(result.committed, true, result.reason);
    assert.ok(result.protectedCount > 0);
    assert.equal(h.msg.mes, '条目清晰<!--极其保密。-->。\n下一项稳定。');
    assert.equal(getMessageDiffMeta(h.msg, 'main').originalMes, source);
});

test('final Program fallback skips protected comment occurrences while cleaning ordinary text', () => {
    const source = '条目极其清晰。<!--极其保密。-->';
    const h = harness(source, { protectXmlComments: false });
    const task = h.build();
    task.aiSettings.protectXmlComments = true;
    assert.equal(applyProgramFallbackRewrites(task).committed, true);
    assert.equal(h.msg.mes, '条目清晰。<!--极其保密。-->');
});

test('comment protection keeps comments from AI but Program rules can still delete them', () => {
    const source = '条目极其清晰。\n<!--作者备注：极其保密。-->\n下一项。';
    const deleteComments = { enabled: true, mode: 'regex', rewriteMode: 'program', targets: ['[ \\t]*<!--[\\s\\S]*?-->[ \\t]*(?:\\r?\\n)?'], replacements: [] };
    for (const run of [
        task => applyAcceptedRewrites(task, new Map(task.items.map(item => [item.id, '条目清晰。']))),
        task => applyProgramFallbackRewrites(task),
    ]) {
        const h = harness(source, { protectXmlComments: true });
        h.settings.rules[0].subRules.push(deleteComments);
        const task = h.build();
        assert.deepEqual(task.items.map(item => item.text), ['条目极其清晰。']);
        assert.equal(run(task).committed, true);
        assert.equal(h.msg.mes, '条目清晰。\n下一项。');
    }
});

for (const [mode, target] of [['text', '极其'], ['simple', '{极其,极度}'], ['regex', '极[其度]']]) {
    test(`${mode} AI rule replacement $& keeps the matched text when falling back to Program`, () => {
        const h = harness('条目极其清晰。', {});
        Object.assign(h.settings.rules[0].subRules[0], { mode, targets: [target], replacements: ['[$&]'] });
        const task = h.build();
        assert.equal(applyProgramFallbackRewrites(task).committed, true);
        assert.equal(h.msg.mes, '条目[极其]清晰。');
    });
}

function installSettingsControls(t) {
    const previous = { $: globalThis.$, window: globalThis.window, Option: globalThis.Option, TavernHelper: globalThis.TavernHelper };
    const controls = new Map();
    const handlers = new Map();
    const control = selector => {
        const key = typeof selector === 'string' ? selector : selector === documentStub ? 'document' : `#${selector.id}`;
        if (controls.has(key)) return controls.get(key);
        const values = new Map();
        const field = { id: key.slice(1) };
        const chain = {
            length: 1,
            field,
            values,
            on(events, delegated, callback) {
                if (typeof delegated === 'function') return chain;
                for (const event of events.split(' ')) handlers.set(`${event}:${delegated}`, callback);
                return chain;
            },
            off() { return chain; },
            val(value) { if (arguments.length === 0) return values.get('value'); values.set('value', value); return chain; },
            prop(name, value) { if (arguments.length === 1) return values.get(name); values.set(name, value); return chain; },
            attr(name, value) { if (arguments.length === 1) return values.get(name); values.set(name, value); return chain; },
            text(value) { if (arguments.length === 0) return values.get('text'); values.set('text', value); return chain; },
            is() { return false; },
            find() { return chain; },
        };
        for (const name of ['empty', 'append', 'toggleClass', 'addClass', 'removeClass', 'appendTo', 'prependTo', 'insertAfter', 'trigger']) chain[name] = () => chain;
        controls.set(key, chain);
        return chain;
    };
    globalThis.$ = control;
    globalThis.window = { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) };
    globalThis.Option = class { constructor(text, value) { this.text = text; this.value = value; } };
    t.after(() => Object.assign(globalThis, previous));
    const trigger = (event, selector, value) => {
        const chain = control(selector);
        if (value !== undefined) chain.val(value);
        const match = [...handlers.entries()].find(([key]) => key.startsWith(`${event}:`) && key.slice(event.length + 1).split(', ').includes(selector));
        assert.ok(match, `Missing handler for ${event}:${selector}`);
        return match[1].call(chain.field, { preventDefault() {} });
    };
    return { control, trigger };
}

test('model fetch writes into current settings after another control replaces the settings object', async t => {
    const h = harness('普通条目。');
    const { control, trigger } = installSettingsControls(t);
    let resolveModels;
    globalThis.TavernHelper = { getModelList: () => new Promise(resolve => { resolveModels = resolve; }) };
    bindAiSettingsEvents();
    trigger('click', '#blai-ai-model-fetch');
    const captured = h.settings.aiRewrite;
    trigger('input', '#blai-ai-temperature', '0.35');
    assert.notEqual(h.settings.aiRewrite, captured);
    resolveModels(['model-a', 'model-a', 'model-b']);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.settings.aiRewrite.modelOptions, ['model-a', 'model-b']);
    assert.equal(h.settings.aiRewrite.temperature, 0.35);
    assert.equal(control('#blai-ai-connection-status').text(), '已拉取');
});

test('the XML scope field stores several body tags and keeps a rejected entry visible with its reason', t => {
    const h = harness('普通条目。', { xmlScopeTag: 'content' });
    const { control, trigger } = installSettingsControls(t);
    const field = control('#blai-ai-xml-scope'), error = control('#blai-ai-xml-scope-error');
    bindAiSettingsEvents();
    trigger('change', '#blai-ai-xml-scope', ' <content>， 正文 story ');
    assert.equal(h.settings.aiRewrite.xmlScopeTag, 'content,正文,story');
    assert.equal(field.val(), '<content>, <正文>, <story>');
    assert.equal(error.prop('hidden'), true);

    // A rejected entry stays in the field with its reason; the saved tags are untouched.
    trigger('change', '#blai-ai-xml-scope', 'content, <a b>');
    assert.equal(h.settings.aiRewrite.xmlScopeTag, 'content,正文,story');
    assert.equal(field.val(), 'content, <a b>');
    assert.equal(field.attr('aria-invalid'), 'true');
    assert.equal(error.prop('hidden'), false);
    assert.match(error.text(), /^没有保存，仍在使用原来的设置。“<a”无效/u);
    // Unrelated setting updates must not silently replace the rejected entry.
    trigger('input', '#blai-ai-temperature', '0.4');
    assert.equal(field.val(), 'content, <a b>');
    assert.equal(error.prop('hidden'), false);

    trigger('blur', '#blai-ai-xml-scope', '《content》/</正文>');
    assert.equal(h.settings.aiRewrite.xmlScopeTag, 'content,正文');
    assert.equal(field.val(), '<content>, <正文>');
    assert.equal(field.attr('aria-invalid'), 'false');
    assert.equal(error.prop('hidden'), true);
    assert.equal(error.text(), '');

    trigger('blur', '#blai-ai-xml-scope', '   ');
    assert.equal(h.settings.aiRewrite.xmlScopeTag, '');
    assert.equal(field.val(), '');
});

const variableOnlyTail = '\n\n<UpdateVariable>\n_.set(\'时间\', \'10:55\');\n</UpdateVariable>\n\n<StatusPlaceHolderImpl/>';
for (const tail of ['末项极其稳定。', '\n\n末项极其稳定。', ' \n ', variableOnlyTail]) {
    test('manual rewrite reports preserved appended text on apply and no-change: ' + JSON.stringify(tail), async t => {
        const original = '条目极其清晰。', program = '条目清晰。';
        const h = harness(program + tail);
        writeMessageDiffProgram(h.msg, 'main', original, program);
        const previous = { fetch: globalThis.fetch, toastr: globalThis.toastr };
        const notices = [];
        globalThis.toastr = Object.fromEntries(['info', 'success', 'warning', 'error'].map(method => [method, (message, title) => {
            notices.push({ method, message, title });
            return null;
        }]));
        let requests = 0;
        globalThis.fetch = async (_url, options) => {
            requests++;
            const prompt = JSON.parse(options.body).messages[0].content;
            assert.equal(prompt.includes('末项'), false);
            return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify({ 'hit-1': program }) } }] }) };
        };
        t.after(() => Object.assign(globalThis, previous));
        for (const expectedStatus of ['applied', 'no-change']) {
            notices.length = 0;
            const result = await runAiRewriteForMessageNow(0, { manual: true });
            assert.equal(result.status, expectedStatus);
            assert.equal(h.msg.mes, program + tail);
            const notice = notices.find(item => item.message.includes('末尾新增内容未处理'));
            assert.equal(Boolean(notice), tail !== variableOnlyTail && Boolean(tail.trim()));
            if (notice) assert.match(notice.message, /如需处理，请先撤回再改写/);
        }
        assert.equal(requests, 2);
        assert.equal(getMessageDiffMeta(h.msg, 'main').originalMes, original);
        assert.equal(getMessageDiffMeta(h.msg, 'main').programMes, program);
    });
}

test('manual requests skipped without retained rule hits still disclose a preserved appended tail', async t => {
    const original = '普通条目。', tail = '末项极其稳定。';
    const h = harness(original + tail);
    writeMessageDiffProgram(h.msg, 'main', original, original);
    const previous = globalThis.toastr, notices = [];
    globalThis.toastr = Object.fromEntries(['info', 'success', 'warning', 'error'].map(method => [method, message => {
        notices.push(message);
        return null;
    }]));
    t.after(() => { globalThis.toastr = previous; });
    await runAiRewriteForMessageNow(0, { manual: true });
    assert.ok(notices.some(message => message.includes('末尾新增内容未处理')));
    notices.length = 0;
    assert.equal(requestManualAiRewriteForMessage(0), false);
    assert.ok(notices.some(message => message.includes('末尾新增内容未处理')));
    assert.equal(h.msg.mes, original + tail);
    assert.equal(getMessageDiffMeta(h.msg, 'main').originalMes, original);
});

function installCredentialStorage(t) {
    const names = ['localStorage', 'document', 'CultivationRuleRouter', 'TavernHelper', 'parent', 'fetch', '__veridisAiRewriteLog'];
    const previous = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
    const values = new Map(), attributes = new Map();
    globalThis.localStorage = {
        getItem: key => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, String(value)),
        removeItem: key => values.delete(key),
    };
    globalThis.document = { ...documentStub, documentElement: {
        setAttribute: (name, value) => attributes.set(name, value),
        removeAttribute: name => attributes.delete(name),
    } };
    clearAiCommunicationRecords();
    clearAiRewriteDebugLog();
    t.after(() => {
        resetAiRewriteRuntimeState();
        clearAiCommunicationRecords();
        clearAiRewriteDebugLog();
        for (const [name, descriptor] of previous) {
            if (descriptor) Object.defineProperty(globalThis, name, descriptor);
            else delete globalThis[name];
        }
    });
    return { values, attributes };
}

test('helper error redaction uses request credentials even after settings change', { timeout: 5000 }, async t => {
    const key = 'fixture-helper-secret-$&[x].*';
    const h = harness('条目极其清晰。', { apiKey: key });
    const { values, attributes } = installCredentialStorage(t);
    globalThis.CultivationRuleRouter = undefined;
    globalThis.parent = undefined;
    let notifyStarted, rejectRequest, requests = 0;
    const started = new Promise(resolve => { notifyStarted = resolve; });
    globalThis.TavernHelper = { generateRaw(config) {
        requests++;
        assert.equal(config.custom_api.key, key);
        return new Promise((_resolve, reject) => { rejectRequest = reject; notifyStarted(); });
    } };
    const running = runAiRewriteForMessageNow(0, { manual: true });
    await started;
    h.settings.aiRewrite.apiKey = 'fixture-unused-key';
    const message = `Invalid Authorization: Bearer ${key}; repeated [prefix${key}suffix]`;
    const failure = new Error(message);
    failure.status = 401;
    rejectRequest(failure);
    await running;
    assert.equal(requests, 1);
    const records = getAiCommunicationRecords();
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'failed');
    assert.equal(records[0].error.status, 401);
    assert.equal(records[0].error.message, message.replaceAll(key, '[REDACTED]'));
    assert.equal(JSON.parse(records[0].requestJson).custom_api.key, '[REDACTED]');
    assert.deepEqual(JSON.parse(values.get(`${extensionName}_ai_communication_records`)), JSON.parse(JSON.stringify(records)));
    for (const stage of ['request-error', 'run-error']) {
        assert.equal(getAiRewriteRuntimeLog().find(event => event.stage === stage)?.details.reason, message.replaceAll(key, '[REDACTED]'));
    }
    const longReason = 'x'.repeat(590) + key + '尾部';
    const redacted = longReason.replaceAll(key, '[REDACTED]');
    const event = recordAiRewriteRuntimeDebug('credential-redaction-fixture', {
        reason: longReason, error: `前${key}后`, nested: { message: `另一处 ${key}` }, unaffected: '保留错误上下文',
    }, 'warn');
    assert.equal(event.details.reason, redacted.length > 600 ? redacted.slice(0, 600) + '...' : redacted);
    assert.equal(event.details.error, '前[REDACTED]后');
    assert.equal(event.details.nested.message, '另一处 [REDACTED]');
    assert.equal(event.details.unaffected, '保留错误上下文');
    for (const output of [JSON.stringify(getAiRewriteRuntimeLog()), JSON.stringify(globalThis.__veridisAiRewriteLog),
        [...attributes.values()].join('\n'), [...values.values()].join('\n')]) {
        assert.equal(output.includes(key), false);
    }
});

test('proxy errors redact the credential captured from actual Authorization headers', async t => {
    const key = 'fixture-proxy-secret-$&[y].*';
    const h = harness('条目极其清晰。', { apiKey: key });
    const { values } = installCredentialStorage(t);
    const message = `Provider echoed prefix${key}suffix; Bearer ${key}`;
    let requests = 0;
    globalThis.fetch = async (_url, options) => {
        requests++;
        const body = JSON.parse(options.body);
        assert.equal(JSON.parse(body.custom_include_headers).Authorization, `Bearer ${key}`);
        h.settings.aiRewrite.apiKey = 'fixture-proxy-unused-key';
        throw new Error(message);
    };
    await runAiRewriteForMessageNow(0, { manual: true });
    assert.equal(requests, 1);
    const records = getAiCommunicationRecords();
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'failed');
    assert.equal(JSON.parse(records[0].requestJson).custom_include_headers, '[REDACTED]');
    assert.equal(records[0].error.message, message.replaceAll(key, '[REDACTED]'));
    assert.equal(getAiRewriteRuntimeLog().find(event => event.stage === 'request-error')?.details.reason,
        message.replaceAll(key, '[REDACTED]'));
    for (const output of [JSON.stringify(records), JSON.stringify(getAiRewriteRuntimeLog()), [...values.values()].join('\n')]) {
        assert.equal(output.includes(key), false);
    }
});

test('retrying composer event binding dispatches exactly one manual rewrite per source', () => {
    harness('条目极其清晰。');
    let requests = 0;
    const listeners = [];
    const eventSource = { on(event, listener) {
        assert.equal(event, composerButtonAiRewriteEvent);
        listeners.push(listener);
    } };
    const rewrite = index => { assert.equal(index, 0); requests++; };
    bindComposerButtonAiRewriteEvent(eventSource, rewrite);
    bindComposerButtonAiRewriteEvent(eventSource, rewrite);
    listeners.forEach(listener => listener());
    assert.equal(requests, 1);
    const secondListeners = [];
    bindComposerButtonAiRewriteEvent({ on: (_event, listener) => secondListeners.push(listener) }, rewrite);
    secondListeners.forEach(listener => listener());
    assert.equal(requests, 2);
});

test('retrying settings binding keeps only the current responsive layout listener', t => {
    harness('普通条目。');
    const { control } = installSettingsControls(t);
    const mediaQueries = [];
    globalThis.window.matchMedia = () => {
        const listeners = new Set();
        const media = {
            matches: false,
            addEventListener(event, listener) { assert.equal(event, 'change'); listeners.add(listener); },
            removeEventListener(event, listener) { assert.equal(event, 'change'); listeners.delete(listener); },
            dispatch() { listeners.forEach(listener => listener()); },
        };
        mediaQueries.push(media);
        return media;
    };
    let projections = 0;
    const generation = control('#blai-ai-generation-section');
    generation.appendTo = () => { projections++; return generation; };
    bindAiSettingsEvents();
    bindAiSettingsEvents();
    assert.equal(projections, 2, 'rebuilt controls still receive their initial layout');
    projections = 0;
    mediaQueries.forEach(media => media.dispatch());
    assert.equal(projections, 1, 'old layout callbacks are removed');
});
