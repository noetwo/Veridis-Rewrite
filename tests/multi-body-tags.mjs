import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initAppContext } from '../src/host/appContext.js';
import { getCurrentChatIdentity } from '../src/host/context.js';
import { generationLifecycle } from '../src/host/generationLifecycle.js';
import { streamingRuntimeState } from '../src/host/streamingState.js';
import { defaultSettings, defaultAiRewriteSettings, extensionName } from '../src/settings/defaults.js';
import { normalizeOptionalXmlTagListInput, parseXmlTagListInput, resolveXmlTagNames } from '../src/scope/model.js';
import { collectAiXmlScopeSegments, extractCurrentAiRewriteScope } from '../src/aiRewrite/matching.js';
import { applyAcceptedRewrites } from '../src/aiRewrite/apply.js';
import { buildAiRewriteTaskCheck, maybeNotifyAiRewriteReadyFromStreamingText, resetAiRewriteRuntimeState } from '../src/aiRewrite/runtime.js';
import { getDeepCleanItemAiScopeSettings } from '../src/deepClean/scan.js';

// AI 改写的正文标签（aiRewrite.xmlScopeTag）可以填多个。

const documentStub = {
    getElementById: () => null,
    querySelector: () => null,
    documentElement: { setAttribute() {} },
    createDocumentFragment: () => ({ appendChild() {} }),
};

function harness(text, xmlScopeTag) {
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
            maxRetries: 0, xmlScopeTag },
    });
    const msg = { is_user: false, mes: text };
    const chat = [msg];
    const host = { chat, chatId: 'multi-body-tags', getRequestHeaders: () => ({ 'Content-Type': 'application/json' }), updateMessageBlock() {} };
    initAppContext({ chat, extension_settings: { [extensionName]: settings }, saveSettingsDebounced() {},
        saveChat: async () => {}, getSillyTavernContext: () => host });
    return { settings, msg, chat };
}

// 模拟流式生成：返回事务，并保证测试结束后不会真的发出请求。
function startStreaming(t, h) {
    const chatId = getCurrentChatIdentity();
    const session = generationLifecycle.startGeneration({ chatId, chat: h.chat, mode: 'normal' });
    const previousFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = async () => { requests++; throw new Error('测试不应发出请求'); };
    streamingRuntimeState.isStreamingGeneration = true;
    t.after(async () => {
        streamingRuntimeState.isStreamingGeneration = false;
        generationLifecycle.cancelActive('fixture-complete');
        resetAiRewriteRuntimeState();
        await new Promise((resolve) => setTimeout(resolve, 5));
        globalThis.fetch = previousFetch;
        assert.equal(requests, 0);
    });
    const notify = (text) => maybeNotifyAiRewriteReadyFromStreamingText(0, text, {
        generationId: session.generationId, chatId, hostCommitted: true,
    });
    return { session, chatId, notify };
}

const bodies = (text, xmlScopeTag) => collectAiXmlScopeSegments(text, { xmlScopeTag })
    .map((segment) => text.slice(segment.start, segment.end));

test('正文标签输入接受多种分隔写法，并去掉重复项', () => {
    for (const input of ['<content>, <正文>', 'content 正文', 'content，正文', 'content、正文', 'content;正文', 'content；正文',
        'content|正文', '<content><正文>', 'content\n正文', ' <content> ,, 正文 , ',
        '<content>/<正文>', 'content/正文', 'content & 正文', 'content+正文']) {
        const parsed = parseXmlTagListInput(input);
        assert.equal(parsed.ok, true, input);
        assert.deepEqual(parsed.value.tagNames, ['content', '正文'], input);
        assert.equal(parsed.value.storedValue, 'content,正文', input);
    }
    assert.deepEqual(parseXmlTagListInput('content, Content, <CONTENT>, 正文').value.tagNames, ['content', '正文']);
    assert.deepEqual(parseXmlTagListInput('<content>//正文, story // 备注').value.tagNames, ['content', 'story']);
    assert.deepEqual(parseXmlTagListInput('content').value, { tagNames: ['content'], storedValue: 'content' });
});

test('全角括号、闭合标签、省略号和括号内多余空格都按标签名理解', () => {
    for (const input of ['《content》《正文》', '＜content＞，＜正文＞', '<content></content> <正文></正文>',
        '</content>, </正文>', '< content > < 正文 >', '< / content >、《正文》',
        '<content>...</content>, <正文> … </正文>']) {
        const parsed = parseXmlTagListInput(input);
        assert.equal(parsed.ok, true, input);
        assert.deepEqual(parsed.value.tagNames, ['content', '正文'], input);
    }
});

test('正文标签输入里有一项无效就整体拒绝', () => {
    const invalid = parseXmlTagListInput('content, <a b>');
    assert.equal(invalid.ok, false);
    assert.match(invalid.error.message, /“<a”无效/u);
    for (const input of ['content, <br/>', 'content, <a', 'content, -x', 'content, <a=b>', ' , ; ']) {
        assert.equal(parseXmlTagListInput(input).ok, false, input);
    }
});

test('已保存的正文标签：旧的单标签照常使用，无效项被跳过', () => {
    assert.deepEqual(resolveXmlTagNames('content'), ['content']);
    assert.deepEqual(resolveXmlTagNames('content,正文'), ['content', '正文']);
    assert.deepEqual(resolveXmlTagNames(['content', '正文']), ['content', '正文']);
    assert.deepEqual(resolveXmlTagNames(''), []);
    assert.deepEqual(resolveXmlTagNames('   '), []);
    assert.deepEqual(resolveXmlTagNames(undefined), ['content']);
    assert.deepEqual(resolveXmlTagNames('<<>>', '正文'), ['正文']);
    assert.deepEqual(resolveXmlTagNames('content,<<>>,正文'), ['content', '正文']);
    assert.equal(normalizeOptionalXmlTagListInput('<content>  <正文>'), 'content,正文');
    assert.equal(normalizeOptionalXmlTagListInput(''), '');
    assert.equal(normalizeOptionalXmlTagListInput(null), 'content');
});

test('多个正文标签按出现顺序各自成段', () => {
    const text = '前言<正文>甲。</正文>中间<content>乙。</content>尾<正文>丙。</正文>';
    assert.deepEqual(bodies(text, 'content,正文'), ['甲。', '乙。', '丙。']);
    assert.deepEqual(collectAiXmlScopeSegments(text, { xmlScopeTag: 'content,正文' }).map((segment) => segment.index), [0, 1, 2]);
    assert.deepEqual(bodies(text, '正文,content'), ['甲。', '乙。', '丙。']);
    // 只填一个标签时，行为和以前一样。
    assert.deepEqual(bodies(text, 'content'), ['乙。']);
    assert.deepEqual(bodies(text, '正文'), ['甲。', '丙。']);
    assert.deepEqual(bodies(text, ''), [text]);
});

test('正文标签嵌套时取外层，未闭合的标签不妨碍其他标签', () => {
    assert.deepEqual(bodies('<content>外<正文>内。</正文>尾。</content>', 'content,正文'), ['外<正文>内。</正文>尾。']);
    assert.deepEqual(bodies('<content>未闭合<正文>甲。</正文>', 'content,正文'), ['甲。']);
    assert.deepEqual(bodies('<正文>甲。</正文><content>未闭合', 'content,正文'), ['甲。']);
    assert.deepEqual(bodies('<content>都未闭合<正文>甲。', 'content,正文'), []);
});

test('一个标签名是另一个的前缀、大小写不同、带属性时都能认对', () => {
    assert.deepEqual(bodies('<content2>甲。</content2><content>乙。</content>', 'content,content2'), ['甲。', '乙。']);
    assert.deepEqual(bodies('<content2>甲。</content2><content>乙。</content>', 'content2,content'), ['甲。', '乙。']);
    assert.deepEqual(bodies('<content2>甲。</content2><content>乙。</content>', 'content'), ['乙。']);
    assert.deepEqual(bodies('<Content id="1">甲。</CONTENT>< 正文 >乙。</ 正文 >', 'content,正文'), ['甲。', '乙。']);
});

test('手动改写覆盖所有正文标签，标签外的命中不处理', () => {
    const source = '<正文>条目极其清晰。</正文>\n旁白极其多余。\n<content>下一项极其稳定。</content>';
    const h = harness(source, 'content,正文');
    const check = buildAiRewriteTaskCheck(0, { manual: true });
    assert.ok(check.task, check.reason);
    assert.deepEqual(check.task.items.map((item) => item.text), ['条目极其清晰。', '下一项极其稳定。']);
    assert.deepEqual(check.task.items.map((item) => item.segmentIndex), [0, 1]);
    const accepted = new Map(check.task.items.map((item) => [item.id, item.text.replace('极其', '')]));
    const result = applyAcceptedRewrites(check.task, accepted);
    assert.equal(result.committed, true, result.reason);
    assert.equal(h.msg.mes, '<正文>条目清晰。</正文>\n旁白极其多余。\n<content>下一项稳定。</content>');
});

test('找不到任何正文标签时，提示里列出全部标签', () => {
    harness('没有标签的条目极其清晰。', 'content,正文');
    const check = buildAiRewriteTaskCheck(0, { manual: true });
    assert.equal(check.task, null);
    assert.equal(check.reason, '未找到完整 <content>...</content> 或 <正文>...</正文>');

    harness('<正文>普通条目。</正文>', 'content,正文');
    assert.equal(buildAiRewriteTaskCheck(0, { manual: true }).reason, '<content>、<正文> 内未命中 AI 改写规则');
});

test('流式输出时，任一正文标签闭合都会触发改写', (t) => {
    const text = '<正文>条目极其清晰。</正文>';
    const h = harness(text, 'content,正文');
    const { session, notify } = startStreaming(t, h);
    notify('<正文>条目极其清晰。');
    assert.equal(session.requestState, 'idle');
    notify(text);
    assert.equal(session.requestState, 'scheduled');
    assert.ok(session.contentIdentity);
});

test('流式输出时，外层正文标签未闭合就先不触发', (t) => {
    const partial = '<content>外层极其冗长。<正文>条目极其清晰。</正文>';
    const h = harness(partial, 'content,正文');
    const { session, notify } = startStreaming(t, h);
    const scope = extractCurrentAiRewriteScope(partial, h.settings.aiRewrite);
    assert.deepEqual([scope.ok, scope.settled, scope.text], [true, false, '<正文>条目极其清晰。</正文>']);
    notify(partial);
    assert.equal(session.requestState, 'idle');
    assert.equal(session.contentIdentity, null);

    // 外层闭合后区间稳定，这时才冻结并发出请求。
    h.msg.mes += '尾声。</content>';
    assert.equal(extractCurrentAiRewriteScope(h.msg.mes, h.settings.aiRewrite).settled, true);
    notify(h.msg.mes);
    assert.equal(session.requestState, 'scheduled');
    assert.ok(session.contentIdentity);
});

test('流式提前改写的结果，在后面又出现别的正文标签后仍能写回原位置', (t) => {
    const first = '<正文>条目极其清晰。</正文>';
    const h = harness(first, 'content,正文');
    const { session, chatId } = startStreaming(t, h);
    assert.equal(generationLifecycle.bindMessage(0, {
        generationId: session.generationId, chatId, chat: h.chat, source: 'streaming',
    }).ok, true);
    const check = buildAiRewriteTaskCheck({
        automatic: true, generationId: session.generationId, chatId, messageId: 0,
        snapshotText: extractCurrentAiRewriteScope(first, h.settings.aiRewrite).text, streamingSnapshot: true, source: 'streaming',
    });
    assert.ok(check.task, check.reason);
    assert.deepEqual(check.task.items.map((item) => item.text), ['条目极其清晰。']);

    h.msg.mes = '<思考>略</思考>' + first + '\n<content>下一项极其稳定。</content>';
    const result = applyAcceptedRewrites(check.task, new Map([[check.task.items[0].id, '条目清晰。']]));
    assert.equal(result.committed, true, result.reason);
    // 触发时还没出现的标签块不在这次改写范围内。
    assert.equal(h.msg.mes, '<思考>略</思考><正文>条目清晰。</正文>\n<content>下一项极其稳定。</content>');
});

test('Deep Clean 的消息正文范围沿用多个正文标签', () => {
    const item = { kind: 'assistant-swipe' };
    const semantics = { aiXmlScopeTag: 'content,正文' };
    assert.deepEqual(getDeepCleanItemAiScopeSettings({ messageAiScope: 'body', processingSemantics: semantics }, item),
        { protectXmlComments: false, xmlScopeTag: 'content,正文' });
    assert.equal(getDeepCleanItemAiScopeSettings({ messageAiScope: 'whole-message', processingSemantics: semantics }, item).xmlScopeTag, '');
});
