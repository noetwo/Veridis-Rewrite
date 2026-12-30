import { clearAiRewriteDebugLog, getAiRewriteRuntimeLog, recordAiRewriteDebug } from '../src/aiRewrite/debug.js';
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { initAppContext } from '../src/host/appContext.js';
import { bindHostLifecycleEvents } from '../src/host/lifecycleEvents.js';
import { generationLifecycle } from '../src/host/generationLifecycle.js';
import { streamingRuntimeState } from '../src/host/streamingState.js';
import { extensionName, defaultSettings } from '../src/settings/defaults.js';
import { markRulesDataDirty } from '../src/rules/state.js';
import { buildStreamingFrame, compileProcessors, countScopedProcessorMatches, applyScopedCompiledReplacements } from '../src/rules/engine.js';
import { getMessageDiffMeta, writeMessageDiffAiStage } from '../src/diff/messageMeta.js';
import { parseSemanticResponse, validateAiRewriteResponse } from '../src/aiRewrite/response.js';
import { buildAiRewriteTaskCheck } from '../src/aiRewrite/task.js';
import { buildRewriteItems, collectAiMatches, collectAiXmlScopeSegments } from '../src/aiRewrite/matching.js';
import { resetAiRewriteRuntimeState, runAiRewriteForMessageNow } from '../src/aiRewrite/runtime.js';

const rule = (target, replacement, rewriteMode = 'program', mode = 'text') => ({
    enabled: true, mode, rewriteMode, targets: [target], replacements: replacement ? [replacement] : [],
});
let settings, host, chat, proc, emit, prompts, saves;
const stub = { length: 0 };
globalThis.$ = () => stub;
globalThis.document = { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [],
    documentElement: { setAttribute() {} }, createDocumentFragment: () => ({ appendChild() {} }) };
globalThis.window = { addEventListener() {} };

beforeEach(() => {
    settings = structuredClone(defaultSettings);
    settings.logLevel = 0;
    settings.rules = [{ name: 'test', enabled: true, subRules: [rule('极其', '', 'ai'), rule('普通', '已处理')] }];
    Object.assign(settings.aiRewrite, { enabled: true, autoTriggerEnabled: true, model: 'test', apiKey: 'test-key',
        baseUrl: 'https://fixture.invalid', xmlScopeTag: 'content', protectXmlComments: true, maxRetries: 0, promptTemplate: '{{annotatedSource}}' });
    prompts = []; saves = []; chat = [];
    host = { chat, chatId: 'A', updateMessageBlock() {}, saveChat() { saves.push({ id: this.chatId, text: chat.at(-1)?.mes }); } };
    const names = 'GENERATION_STARTED STREAM_TOKEN_RECEIVED GENERATION_ENDED GENERATION_STOPPED MESSAGE_RECEIVED MESSAGE_EDITED MESSAGE_SWIPED MESSAGE_DELETED MESSAGE_SWIPE_DELETED CHAT_CHANGED'.split(' ');
    const listeners = new Map();
    const on = (name, listener) => listeners.set(name, listener);
    emit = (name, ...args) => listeners.get(name)(...args);
    initAppContext({ chat, getStreamingProcessor: () => proc, getSillyTavernContext: () => host,
        extension_settings: { [extensionName]: settings }, eventSource: { on, makeFirst: on, makeLast: on },
        event_types: Object.fromEntries(names.map(name => [name, name])), saveSettingsDebounced() {} });
    markRulesDataDirty();
    bindHostLifecycleEvents();
    globalThis.TavernHelper = { async generateRaw(config) {
        const prompt = config.ordered_prompts[0].content;
        prompts.push(prompt);
        return JSON.stringify(Object.fromEntries([...prompt.matchAll(/<rewrite_target id="([^"]+)"/g)].map(m => [m[1], '改完。'])));
    } };
});
afterEach(() => {
    generationLifecycle.cancelActive('chat-changed');
    resetAiRewriteRuntimeState();
    streamingRuntimeState.isStreamingGeneration = false;
    delete globalThis.TavernHelper;
});

function start(text, mode = 'normal') {
    emit('GENERATION_STARTED', mode, {}, false);
    if (mode !== 'continue') chat.push({ mes: text, is_user: false, extra: {} });
    proc = { type: mode, async onProgressStreaming(i, value) { chat[i].mes = value; },
        async finalizeIntermediaryMessage(i, value) { await this.onProgressStreaming(i, value, true); } };
    emit('STREAM_TOKEN_RECEIVED');
    return chat.at(-1);
}
async function finish(text, stream = true) {
    if (stream) await proc.finalizeIntermediaryMessage(chat.length - 1, text, { deferEmit: true });
    emit('MESSAGE_RECEIVED', chat.length - 1, proc.type);
    emit('GENERATION_ENDED', chat.length);
    await delay(15);
}

for (const stream of [false, true]) for (const [enabled, auto] of [[false, false], [false, true], [true, false]]) {
    test(`AI disabled: stream=${stream}, enabled=${enabled}, auto=${auto}`, async () => {
        Object.assign(settings.aiRewrite, { enabled, autoTriggerEnabled: auto });
        const msg = start('<content>极其清晰。普通。</content>');
        await finish(msg.mes, stream);
        assert.equal(msg.mes, '<content>极其清晰。已处理。</content>');
        assert.deepEqual(prompts, []);
    });
}

test('streaming preview never commits AI matches outside the XML body', async () => {
    const msg = start('极其外部。<content>普通。</content>');
    await finish(msg.mes);
    assert.equal(msg.mes, '极其外部。<content>已处理。</content>');
    assert.deepEqual(prompts, []);
});

for (const early of [false, true]) test('full-source positions, protected parent and MVU: early=' + early, async () => {
    settings.scopeTags = [{ startTag: '<think>', endTag: '</think>', enabled: true }];
    const secret = '<think><content>极其保密。</content></think>';
    const variable = '<UpdateVariable>变量内容</UpdateVariable>';
    const original = secret + '<content>' + variable + '极其公开。普通。</content>';
    const msg = start(original);
    if (early) {
        await proc.onProgressStreaming(0, original, false);
        await delay(15);
        assert.equal(msg.mes, original);
    }
    await finish(original, early);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /极其公开/);
    assert.doesNotMatch(prompts[0], /极其保密|变量内容/);
    assert.equal(msg.mes, secret + '<content>' + variable + '改完。已处理。</content>');
    assert.equal(getMessageDiffMeta(msg)?.originalMes, original);
});

test('unclosed comment is fully redacted even if it ends in three characters', async () => {
    chat.push({ mes: '<content>极其清晰。</content><!--私密词', is_user: false });
    await runAiRewriteForMessageNow(0, { manual: true });
    assert.equal(prompts.length, 1);
    assert.doesNotMatch(prompts[0], /私密词/);
});

test('Luker truncated middle round is preview only, the merged text is committed once', async () => {
    settings.rules[0].subRules = [rule('old','old!')];
    const msg = start('old');
    await proc.finalizeIntermediaryMessage(0, 'old', { suppressEmit: true, deferEmit: true });
    assert.equal(msg.mes, 'old');
    assert.equal(getMessageDiffMeta(msg), null);
    assert.equal(saves.length, 0);
    start('oldtail', 'continue');
    await finish(msg.mes + 'tail');
    assert.equal(msg.mes, 'old!tail');
    assert.equal(getMessageDiffMeta(msg).originalMes, 'oldtail');
});

function targetsFor(text, cues, xmlScopeTag = '') {
    const settings = { scopeTags: [], scopeTagMode: 'protect', rules: [
        { subRules: cues.map(cue => ({ mode: 'text', rewriteMode: 'ai', targets: [cue], aiPromptTemplate: '改写' + cue })) },
    ] };
    const ai = { xmlScopeTag, protectXmlComments: true };
    const hits = collectAiMatches(text, settings, ai);
    return buildRewriteItems(text, hits, settings, ai);
}

for (const sentence of [
    '她的目光落在状态栏的“OFF”上。',
    '她的目光落在文件上的「已审核」印章上。',
    '他的目光落在[缴费指南](https://example.invalid/help?id=54)上。',
    '她的目光落在**第七封信**上。',
    '他的目光落在标签（批号 A. 3）上。',
    '她的目光落在按钮（要打开吗？）上。',
    '他移开目光，低声说：「你真的以为我不知道？」',
    '她移开目光问：“你看清了‘出口’吗？”',
    '她移开目光说："Time is up."',
    "她移开目光说：'Don't go.'",
    '她移开目光说：「我听到他说『快走！』」',
    '她移开目光说：「**快走！**」',
    '她移开目光说：「我去过。没人答应。」',
    '她移开目光，看着温度计上的 1.57。',
]) test('AI keeps the complete sentence: ' + sentence, () => {
    const text = '上一句。  ' + sentence + '下一句。';
    const items = targetsFor(text, ['目光']);
    assert.deepEqual(items.map(i => i.text), [sentence]);
    assert.equal(items[0].start, text.indexOf(sentence));
    assert.equal(items[0].matches[0].relativeStart, sentence.indexOf('目光'));
});

test('whole speech and attribution share one target with the applicable rules', () => {
    const sentence = '值班员低声说：「她在这儿等你。」';
    const items = targetsFor('「别问！」' + sentence + '「谢谢。」', ['低声', '：', '这儿']);
    assert.deepEqual(items.map(i => i.text), [sentence]);
    assert.deepEqual(items[0].matches.map(m => m.matchedText), ['低声', '：', '这儿']);
});

test('a colon cue alone includes the following speech, even in an XML body', () => {
    const sentence = '许遥说：「那把钥匙是我的。」';
    const items = targetsFor('旁白：<content>' + sentence + '下一句。</content>', ['：'], 'content');
    assert.deepEqual(items.map(i => i.text), [sentence]);
});

test('isolated passages, line breaks and protected data still bound AI targets', () => {
    const text = '<content>「极其清晰。」「下一句。」\r\n极其明亮<br/>别动。极其安静'
        + '<!--隐藏-->' + '不动。极其干净' + String.fromCharCode(96) + 'code' + String.fromCharCode(96)
        + '不动。极其柔软<UpdateVariable>极其隐私</UpdateVariable>结尾。</content>极其靠后。';
    assert.deepEqual(targetsFor(text, ['极其'], 'content').map(i => i.text),
        ['「极其清晰。」', '极其明亮', '极其安静', '极其干净', '极其柔软']);
});

test('unmatched quotes cannot swallow later sentences or paragraphs', () => {
    const text = '“她极其认真。下一句。\n「另一句。」他极其安静。';
    assert.deepEqual(targetsFor(text, ['极其']).map(i => i.text), ['“她极其认真。', '他极其安静。']);
});

test('a sentence in quotes may contain a protected entity without absorbing the other side', () => {
    const parts = targetsFor('旁白。她极其认真地说：「甲<UpdateVariable>保密</UpdateVariable>乙。」', ['极其']);
    assert.deepEqual(parts.map(item => item.text), ['她极其认真地说：「甲']);
});

test('nested identical XML names select the full outer body', () => {
    const text = '<content>甲。<content>乙。</content>丙。</content>';
    assert.deepEqual(collectAiXmlScopeSegments(text, settings.aiRewrite).map(s => text.slice(s.start,s.end)), ['甲。<content>乙。</content>丙。']);
});

test('whole-message AI rewrites preserve XML boundaries and attributes without final punctuation', async () => {
    settings.aiRewrite.xmlScopeTag = '';
    const text = '<content>他极其认真。</content><正文 id="a>b">极其清晰<br/>极其明亮</正文>';
    const msg = { mes: text, is_user: false };
    chat.push(msg);
    await runAiRewriteForMessageNow(0, { manual: true });
    assert.equal(msg.mes, '<content>改完。</content><正文 id="a>b">改完。<br/>改完。</正文>');
    assert.equal(getMessageDiffMeta(msg).originalMes, text);
    assert.match(prompts[0], /<content><rewrite_target [^>]+>他极其认真。<\/rewrite_target><\/content>/);
});

test('streaming AI leaves nested opening and closing tags in the source', async () => {
    const text = '<content>甲。<content id="a">极其清晰。</content>极其明亮。</content>';
    const msg = start(text);
    await proc.onProgressStreaming(0, text, false);
    await finish(text);
    assert.equal(prompts.length, 1);
    assert.equal(msg.mes, '<content>甲。<content id="a">改完。</content>改完。</content>');
});

test('a match in an XML attribute alone never triggers AI', () => {
    const text = "<label title='a > 极其'>内容</label><极其/>";
    assert.deepEqual(collectAiMatches(text, settings, { xmlScopeTag: '' }), []);
});

for (const [pattern, body] of [
    ['[^。—]+—+[^。]*', '🙂她转过身——下一句话却没有说出口'],
    ['[^。]*?不是[^。]*?而是[^。]*', '她不是因为害怕，而是因为天气太冷了'],
]) test('a broad leading class starts at each XML body: ' + pattern, () => {
    settings.rules[0].subRules = [rule(pattern, '', 'ai', 'regex')];
    const source = '开头<content>' + body + '。</content>旁白<content>' + body + '。</content>';
    const hits = collectAiMatches(source, settings, settings.aiRewrite);
    assert.deepEqual(hits.map(h => h.matchedText), [body, body]);
    assert.deepEqual(hits.map(h => h.start), [source.indexOf(body), source.lastIndexOf(body)]);
});
for (const mode of ['protect', 'cleanse-inside']) test('count, execution and AI use the same complete ranges after a broken tag: ' + mode, () => {
    settings.scopeTagMode = mode;
    settings.scopeTags = ['a','b'].map(n => ({ startTag: '<'+n+'>',endTag:'</'+n+'>',enabled:true }));
    settings.rules[0].subRules = [rule('秘密','公开'),rule('秘密','公开','ai')];
    const text = '<a>残缺<b>秘密</b>';
    const expected = mode === 'protect' ? 0 : 1;
    const processors = compileProcessors(settings.rules).dataProcessors;
    assert.equal(countScopedProcessorMatches(text, processors, settings), expected);
    assert.equal(applyScopedCompiledReplacements(text, processors, settings), expected ? text.replace('秘密','公开') : text);
    assert.equal(collectAiMatches(text, settings, {xmlScopeTag:''}).length, expected);
});
test('zero-width matches are never replacements, valid alternatives still work', () => {
    settings.rules[0].subRules = [rule('(?=他说)|真','很','program','regex')];
    const processors = compileProcessors(settings.rules).dataProcessors;
    assert.equal(applyScopedCompiledReplacements('他说真好',processors), '他说很好');
});
for (const target of ['甲|乙', '{甲*,乙}']) test('same wildcard grammar with or without the dictionary: '+target, () => {
    settings.rules[0].subRules = [rule(target,'X','program','simple')];
    const apply = useZhVariantCompat => applyScopedCompiledReplacements('甲说，乙',compileProcessors(settings.rules,{useZhVariantCompat}).dataProcessors);
    assert.equal(apply(true), apply(false));
});

test('Luker deferred receipt never saves before host append, even after an early AI answer', async () => {
    const msg = start('<content>极其清晰。普通。</content>');
    await proc.onProgressStreaming(0, msg.mes, false);
    await delay(20);
    assert.equal(generationLifecycle.getActive().requestState, 'waiting');
    await proc.finalizeIntermediaryMessage(0, msg.mes, { deferEmit: true });
    assert.deepEqual(saves, []);
    assert.equal(getMessageDiffMeta(msg), null);
    assert.equal(msg.mes, '<content>极其清晰。普通。</content>');
    emit('MESSAGE_RECEIVED', 0, 'normal');
    emit('MESSAGE_RECEIVED', 0, 'normal');
    assert.equal(msg.mes, '<content>改完。已处理。</content>');
    assert.deepEqual(saves, [{ id: 'A', text: msg.mes }]);
    assert.equal(prompts.length, 1);
});

test('a pending answer is discarded when the user disables AI before finalization', async () => {
    const msg = start('<content>极其清晰。普通。</content>');
    await proc.onProgressStreaming(0, msg.mes, false);
    await delay(15);
    settings.aiRewrite.enabled = false;
    await finish(msg.mes);
    assert.equal(msg.mes, '<content>极其清晰。已处理。</content>');
    assert.equal(prompts.length, 1);
    assert.equal(getMessageDiffMeta(msg).aiMes, null);
});

for (const event of ['MESSAGE_EDITED', 'MESSAGE_SWIPED', 'MESSAGE_DELETED', 'CHAT_CHANGED']) {
    test(event + ' discards late AI results without overwriting live text', async () => {
        let resolve;
        const pending = new Promise(done => { resolve = done; });
        let called = 0;
        globalThis.TavernHelper.generateRaw = () => { called++; return pending; };
        const msg = start('<content>极其清晰。</content>');
        await finish(msg.mes);
        assert.equal(called, 1);
        msg.mes = '手动修改';
        if (event === 'CHAT_CHANGED') host.chatId = 'B';
        if (event === 'MESSAGE_DELETED') chat.splice(0, 1);
        emit(event, 0);
        resolve('{"hit-1":"不应覆盖"}');
        await delay(10);
        assert.equal(msg.mes, '手动修改');
        assert.deepEqual(saves, []);
    });
}

test('a delayed response commits after the host receipt and preserves a later variable suffix', async () => {
    let resolve;
    const pending = new Promise(done => { resolve = done; });
    globalThis.TavernHelper.generateRaw = () => pending;
    const msg = start('<content>极其清晰。普通。</content>');
    await finish(msg.mes);
    const tail = '<UpdateVariable>状态</UpdateVariable><StatusPlaceHolderImpl/>';
    msg.mes += tail;
    resolve('{"hit-1":"清晰。"}');
    await delay(15);
    assert.equal(msg.mes, '<content>清晰。已处理。</content>' + tail);
    assert.equal(saves.length, 1);
});

test('a changed target never receives a stale AI result or drops an independent ordinary rule', async () => {
    const msg = start('<content>极其清晰。普通。</content>');
    await proc.onProgressStreaming(0, msg.mes, false);
    await delay(15);
    await finish('<content>换了一句。普通。</content>');
    assert.equal(msg.mes, '<content>换了一句。已处理。</content>');
    assert.equal(getMessageDiffMeta(msg).aiMes, null);
});

test('an unfinished protected parent never exposes a nested body in an early request', async () => {
    settings.scopeTags = [{ startTag: '<think>', endTag: '</think>', enabled: true }];
    const msg = start('<content>极其公开。</content><think><content>极其保密。</content>');
    await proc.onProgressStreaming(0, msg.mes, false);
    await delay(15);
    assert.equal(prompts.length, 1);
    assert.doesNotMatch(prompts[0], /保密/);
    await finish(msg.mes + '</think>');
    assert.equal(msg.mes, '<content>改完。</content><think><content>极其保密。</content></think>');
});

test('random ordinary choices stay stable while temporary AI marks never become the final text', async t => {
    settings.aiRewrite.enabled = false;
    settings.rules[0].subRules[1].replacements = ['甲', '乙'];
    const random = t.mock.method(Math, 'random', () => 0);
    const msg = start('普通极其');
    await proc.onProgressStreaming(0, msg.mes, false);
    assert.equal(generationLifecycle.getActive().streamingFrame.programText, '甲极其');
    random.mock.mockImplementation(() => 0.99);
    await finish(msg.mes);
    assert.equal(msg.mes, '甲极其');
});

test('a failed group retries alone; completed groups are not sent again', async () => {
    Object.assign(settings.aiRewrite, { maxItemsPerRequest: 1, maxRetries: 1 });
    chat.push({ is_user:false, mes:'<content>极其明亮。极其清晰。</content>' });
    const calls = [];
    globalThis.TavernHelper.generateRaw = async config => {
        const id = /rewrite_target id="([^"]+)"/.exec(config.ordered_prompts[0].content)[1];
        calls.push(id);
        if (calls.length === 2) throw Error('transient');
        return JSON.stringify({[id]:'改完。'});
    };
    await runAiRewriteForMessageNow(0, {manual:true});
    assert.deepEqual(calls, ['hit-1','hit-2','hit-2']);
    assert.equal(chat[0].mes, '<content>改完。改完。</content>');
});

test('credentials echoed by a failing helper never reach console or notifications', async t => {
    const output = [];
    settings.logLevel = 2;
    t.mock.method(console, 'warn', (...args) => output.push(args.map(String).join(' ')));
    t.after(() => { delete globalThis.toastr; });
    globalThis.toastr = { warning: value => output.push(value), error: value => output.push(value), info() {} };
    globalThis.TavernHelper.generateRaw = async cfg => { throw new Error('authentication: ' + cfg.custom_api.key); };
    chat.push({ is_user:false, mes:'<content>极其明亮。</content>' });
    await runAiRewriteForMessageNow(0, {manual:true});
    assert.ok(output.some(text => text.includes('[REDACTED]')));
    assert.ok(!output.join(' ').includes('test-key'));
});

test('non-streaming events do not save until the host has appended the first swipe', async () => {
    emit('GENERATION_STARTED', 'normal', {}, false);
    const msg = { mes:'<content>极其清晰。普通。</content>', is_user:false };
    chat.push(msg);
    emit('MESSAGE_RECEIVED', 0, 'normal');
    msg.swipe_id = 0;
    msg.swipes = [msg.mes];
    await delay(20);
    assert.equal(saves.length, 0, 'a host append is still pending');
    assert.equal(msg.mes, '<content>改完。已处理。</content>');
    assert.equal(msg.swipes[0], msg.mes);
    emit('GENERATION_ENDED', chat.length);
    assert.deepEqual(saves, [{id:'A', text:msg.mes}]);
});

test('diagnostics batch storage writes and cancel the queued flush on clear', t => {
    const old = Object.getOwnPropertyDescriptor(globalThis,'localStorage');
    t.mock.timers.enable({apis:['setTimeout']});
    const writes = [];
    Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{
        setItem(key){writes.push(key)},removeItem(){},getItem(){return null},
    }});
    t.after(()=>{
        clearAiRewriteDebugLog();
        if(old) Object.defineProperty(globalThis,'localStorage',old);
        else delete globalThis.localStorage;
    });
    clearAiRewriteDebugLog();
    for (let i=0;i<100;i++) recordAiRewriteDebug('fetch-start', {index:i});
    assert.equal(getAiRewriteRuntimeLog().length,100);
    assert.equal(writes.length,0);
    t.mock.timers.tick(100);
    assert.equal(writes.length,2);
    recordAiRewriteDebug('fetch-response');
    clearAiRewriteDebugLog();
    t.mock.timers.tick(200);
    assert.equal(writes.length,2);
    assert.deepEqual(getAiRewriteRuntimeLog(),[]);
});

function inspect(mode = 'full', response = '{}') {
    settings.semanticRules = [{ id: 'sem-1', name: '记忆比喻', instruction: '去掉记忆收纳比喻', enabled: true }];
    Object.assign(settings.aiRewrite, { semanticMode: mode, promptTemplate: '旧协议只许返回所有目标',
        semanticPromptTemplate: '保持文风简洁' });
    globalThis.TavernHelper.generateRaw = async config => {
        const prompt = config.ordered_prompts[0].content;
        prompts.push(prompt);
        return typeof response === 'function' ? response(prompt) : response;
    };
}

const memory = '她把他不喝咖啡这件事收进脑中的小抽屉。';
const patch = { ruleId: 'sem-1', text: '她记住了他不喝咖啡。' };
const removeSentence = { ruleId: 'sem-1', text: '' };
const manual = () => runAiRewriteForMessageNow(0, { manual: true });

for (const mode of ['precise', 'hybrid', 'full']) {
    for (const [scope, reply, valid] of [
        ['all', '他说：“别拉门。”', true],
        ['narration', '他说：“别猛地拉门。”', true],
        ['dialogue', '他猛地说：“别拉门。”', true],
        ['narration', '他说：“别拉门。”', false],
        ['dialogue', '他说：“别拉门。”', false],
        ['narration', '他说：“走。”“别猛地拉门。”', false],
        ['dialogue', '他猛地说：“别拉门。”她回答。', false],
    ]) test(mode + ' ' + scope + ' 写回权限 ' + reply, async () => {
        const source = '他猛地说：“别猛地拉门。”';
        settings.rules[0].subRules = [{ ...rule('猛地', '回退', 'ai'), textScope: scope }];
        inspect(mode, JSON.stringify({ 'hit-1': reply, 'hit-2': '抬头。' }));
        chat.push({ is_user: false, mes: '<content>' + source + '猛地抬头。</content>' });
        if (scope === 'dialogue') {
            settings.rules[0].subRules.push(rule('抬头', '回退', 'ai'));
        }
        await manual();
        assert.equal(prompts.length, 1);
        assert.equal(chat[0].mes, '<content>' + (valid ? reply : source) + '抬头。</content>');
        assert.equal(getMessageDiffMeta(chat[0]).aiSources.length, valid ? 2 : 1);
    });
}

test('全局命中单独触发对白，未命中的另一段对白保持原文', async () => {
    const second = '他说：“极其清楚”，又说：“等等。”';
    chat.push({ is_user: false, mes: '<content>“极其清楚。”' + second + '</content>' });
    inspect('precise', JSON.stringify({ 'hit-1': '“清楚。”', 'hit-2': '他说：“清楚”，又说：“走。”' }));
    await manual();
    assert.equal(chat[0].mes, '<content>“清楚。”' + second + '</content>');
});

test('全局与仅旁白按实际命中合并权限，单引号不冻结旁白', async () => {
    settings.rules[0].subRules = [{ ...rule('猛地', '', 'ai'), textScope: 'narration' }, rule('简直', '', 'ai')];
    inspect('precise', JSON.stringify({ 'hit-1': '他说：“不可理喻。”', 'hit-2': '他说：“别拉门。”', 'hit-3': '他写下‘已通过’。' }));
    chat.push({ is_user: false, mes: '<content>他猛地说：“简直不可理喻。”他猛地说：“别猛地拉门。”他猛地写下‘已审核’。</content>' });
    await manual();
    assert.equal(chat[0].mes, '<content>他说：“不可理喻。”他猛地说：“别猛地拉门。”他写下‘已通过’。</content>');
});

test('排除词只阻止本条子规则，常规命中和失败回退均使用有效位置', async () => {
    settings.rules[0].subRules = [{ ...rule('死命', '使劲', 'ai'), excludes: ['死命令'] }];
    const source = '下了死命令，随后死命拉门。';
    chat.push({ is_user: false, mes: '<content>' + source + '</content>' });
    inspect('precise', '{"hit-1":"下了严令，随后拉门。"}');
    await manual();
    assert.equal(chat[0].mes, '<content>' + source + '</content>');
    assert.equal(prompts.length, 1);
    inspect('precise', '{"hit-1":"下了死命令，随后拉门。"}');
    await manual();
    assert.equal(chat[0].mes, '<content>下了死命令，随后拉门。</content>');
    globalThis.TavernHelper.generateRaw = async () => { throw new Error('offline'); };
    await manual();
    assert.equal(chat[0].mes, '<content>下了死命令，随后使劲拉门。</content>');
});

test('仅剩排除词不触发混合，全文巡检仍可独立命中', async () => {
    settings.rules[0].subRules = [{ ...rule('死命', '', 'ai'), excludes: ['死命令'] }];
    chat.push({ is_user: false, mes: '<content>下了死命令。</content>' });
    inspect('hybrid');
    await manual();
    assert.equal(prompts.length, 0);
    inspect('full', JSON.stringify({ s1: { ...patch, text: '下了严令。' } }));
    await manual();
    assert.equal(prompts.length, 1);
    assert.equal(chat[0].mes, '<content>下了严令。</content>');
});

test('未闭合的预览不写回，完整帧只预览允许的命中，保留程序结果', () => {
    settings.rules[0].subRules = [
        { ...rule('甲', '乙'), textScope: 'narration' },
        { ...rule('甲', '丙', 'ai'), textScope: 'dialogue', excludes: ['甲方'] },
    ];
    const session = { streamingChoices: new Map() };
    const source = '<content>甲说：“甲方甲。”</content>';
    buildStreamingFrame(source.slice(0, source.indexOf('方')), session);
    assert.equal(buildStreamingFrame(source, session), '<content>乙说：“甲方丙。”</content>');
    assert.equal(session.streamingFrame.originalText, source);
    assert.equal(session.streamingFrame.programText, '<content>乙说：“甲方甲。”</content>');
});

test('多个正文块分别识别对白，不跨过隐藏文本匹配排除词', () => {
    settings.rules[0].subRules = [{ ...rule('甲', '', 'ai'), textScope: 'dialogue', excludes: ['甲方'] }];
    const source = '<content>“甲。</content>“甲”<content>甲”后说：“甲<UpdateVariable>方”</UpdateVariable>甲方。”</content>';
    const matches = collectAiMatches(source, settings, settings.aiRewrite);
    assert.deepEqual(matches.map(m => m.start), [source.indexOf('甲<')]);
});

test('精准越界不触发 AI 回退，独立的程序替换照常生效', async () => {
    settings.rules[0].subRules = [{ ...rule('甲', '回退', 'ai'), textScope: 'dialogue' }, rule('普通', '已处理')];
    chat.push({ is_user: false, mes: '<content>他说：“甲。”普通。</content>' });
    inspect('precise', '{"hit-1":"她说：“乙。”"}');
    await manual();
    assert.equal(chat[0].mes, '<content>他说：“甲。”已处理。</content>');
    assert.equal(prompts.length, 1);
});

test('同一分句内的排除短语不能被互换或复制，另一个直接命中的子规则可以修改它', async () => {
    const original = '<content>甲一甲二甲。</content>';
    settings.rules[0].subRules = [{ ...rule('甲', '', 'ai'), excludes: ['甲一', '甲二'] }];
    chat.push({ is_user: false, mes: original });
    for (const text of ['甲二甲一。', '甲一甲二甲二。']) {
        inspect('precise', JSON.stringify({ 'hit-1': text }));
        await manual();
        assert.equal(chat[0].mes, original);
    }
    settings.rules[0].subRules.push(rule('甲二', '', 'ai'));
    markRulesDataDirty();
    inspect('precise', '{"hit-1":"甲一乙二。"}');
    await manual();
    assert.equal(chat[0].mes, '<content>甲一乙二。</content>');
});

for (const [mode, input, reply, title, detail] of [
    ['precise','极其清晰。', { 'hit-1':'清晰。' },'精准改写完成','常规改写 1 句'],
    ['full','极其清晰。', { 'hit-1':'清晰。' },'全文巡检完成','常规改写 1 句 · 语义补改 0 句'],
    ['hybrid','极其清晰。'+memory, { 'hit-1':'清晰。', s2:patch },'混合巡检完成','常规改写 1 句 · 语义补改 1 句'],
    ['full',memory, {},'全文巡检完成','常规改写 0 句 · 语义补改 0 句'],
    ['full','长'.repeat(1010)+'。', {},'本次未巡检','常规改写 0 句'],
    ['full','长'.repeat(1010)+'。'+memory, {s2:patch},'全文巡检部分完成','常规改写 0 句 · 语义补改 1 句'],
]) test('completion reports actual activity: '+title+' '+detail, async t => {
    const messages = [];
    const notify = (text, label) => { messages.push({text,label}); };
    globalThis.toastr = {success:notify,warning:notify,error:notify,info(){}};
    t.after(() => {delete globalThis.toastr;});
    inspect(mode, JSON.stringify(reply));
    settings.aiRewrite.maxContextChars = 1000;
    chat.push({is_user:false,mes:'<content>'+input+'</content>'});
    await manual();
    assert.equal(prompts.length,title==='本次未巡检'?0:1);
    assert.equal(messages.at(-1).label,title);
    assert.ok(messages.at(-1).text.startsWith(detail),messages.at(-1).text);
    assert.match(messages.at(-1).text,/用时 \d+\.\d 秒/);
    if(mode==='precise')assert.doesNotMatch(messages.at(-1).text,/语义/);
});

for (const mode of ['precise', 'hybrid', 'full']) {
    test(mode + ': only full inspects zero AI hits, including program-only messages', async () => {
        inspect(mode, JSON.stringify({ s1: patch }));
        const msg = start('<content>' + memory + '普通。</content>');
        await finish(msg.mes);
        assert.equal(prompts.length, mode === 'full' ? 1 : 0);
        assert.equal(msg.mes, '<content>' + (mode === 'full' ? patch.text : memory) + '已处理。</content>');
    });
}

for (const mode of ['hybrid', 'full']) test(mode + ': one final request owns early and late bodies once', async () => {
    inspect(mode, JSON.stringify({ 'hit-1': '清晰。', s2: patch }));
    const msg = start('<content>极其清晰。</content>');
    await proc.onProgressStreaming(0, msg.mes, false);
    await delay(10);
    assert.equal(prompts.length, 0);
    await finish(msg.mes + '<content>' + memory + '路灯亮了。</content>');
    emit('GENERATION_ENDED', chat.length);
    await delay(10);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /保持文风简洁/);
    assert.match(prompts[0], /<s id="s2">她把/);
    assert.doesNotMatch(prompts[0], /旧协议|键必须恰好/);
    assert.equal(msg.mes, '<content>清晰。</content><content>' + patch.text + '路灯亮了。</content>');
    assert.equal(saves.length, 1);
});

test('semantic rules are opt-in and protected content never leaves the editable scope', async () => {
    inspect();
    settings.scopeTags = [{ startTag: '<think>', endTag: '</think>', enabled: true }];
    const hidden = '<think>机密</think><!--机密--><UpdateVariable>机密</UpdateVariable>' + '\u0060机密\u0060';
    chat.push({ is_user: false, mes: '<content>' + hidden + '</content>' });
    assert.equal(buildAiRewriteTaskCheck(0, { manual: true }).task, null);
    chat[0].mes = '机密<content>' + hidden + '路灯亮了。</content>';
    settings.semanticRules[0].enabled = false;
    await manual();
    assert.equal(prompts.length, 0);
    settings.semanticRules[0].enabled = true;
    await manual();
    assert.equal(prompts.length, 1);
    assert.doesNotMatch(prompts[0], /机密/);
    assert.match(prompts[0], /<s id="s1">路灯亮了。<\/s>/);
});

test('empty and malformed manual inspections cannot roll back an earlier revision', async () => {
    const msg = { is_user: false, mes: '<content>改好。</content>' };
    chat.push(msg);
    writeMessageDiffAiStage(msg, 'main', '<content>原文。</content>', msg.mes, msg.mes);
    const before = structuredClone(msg);
    for (const response of ['{}', '{', '{"s1":""}', '{"s1":{"ruleId":"sem-1","text":""}}']) {
        inspect('full', response);
        await manual();
        assert.deepEqual(msg, before);
    }
    assert.equal(saves.length, 0);
});

test('an unchanged required sentence cannot overwrite a previous manual revision during inspection', async () => {
    const msg = { is_user: false, mes: '<content>清晰。</content>' };
    chat.push(msg);
    writeMessageDiffAiStage(msg, 'main', '<content>极其清晰。</content>', msg.mes, msg.mes);
    const before = structuredClone(msg);
    inspect('full', '{"hit-1":"极其清晰。"}');
    await manual();
    assert.deepEqual(msg, before);
    assert.equal(saves.length, 0);
});

test('cancelling a zero-hit inspection prevents later windows and any write', async () => {
    const text = '<content>' + ('等'.repeat(600) + '。').repeat(3) + '</content>';
    chat.push({ is_user: false, mes: text });
    inspect('full', () => {
        resetAiRewriteRuntimeState('user-terminated');
        return JSON.stringify({ s1: patch });
    });
    settings.aiRewrite.maxContextChars = 1000;
    await manual();
    assert.equal(prompts.length, 1);
    assert.equal(chat[0].mes, text);
    assert.equal(saves.length, 0);
});

test('an inspection snapshot retains its own rule names and only makes the original request', async () => {
    inspect('full', () => {
        settings.semanticRules[0].name = '后来改名';
        settings.semanticRules[0].enabled = false;
        return JSON.stringify({ 'hit-1': { ...patch, text: '极其明亮。' } });
    });
    chat.push({ is_user: false, mes: '<content>极其清晰。</content>' });
    await manual();
    assert.equal(prompts.length, 1);
    assert.equal(chat[0].mes, '<content>极其明亮。</content>');
    assert.deepEqual(getMessageDiffMeta(chat[0]).aiSources[0].semantic, ['记忆比喻']);
});

test('semantic responses keep valid required items and reject unknown, disabled and out-of-window patches', () => {
    inspect();
    const items = [{ id: 'hit-1' }, { id: 's2', semantic: true }];
    const parse = obj => parseSemanticResponse(JSON.stringify(obj), items, settings.semanticRules);
    assert.throws(() => parse({ s2: patch }), /未返回/);
    assert.throws(() => parse({ 'hit-1': null }), /格式/);
    for (const value of ['wrong', '', null, { text: '' }, { ...removeSentence, ruleId: 'other' }, { ...patch, text: '</content>' },
        { ...patch, text: '  ' }, { ...patch, text: '\u200b' }, { ...patch, text: '\ufe0f' }]) {
        const result = parse({ 'hit-1': '', s2: value, s3: patch });
        assert.deepEqual([...result.accepted], [['hit-1', '']]);
        assert.equal(result.rejectedCount, 2);
    }
    assert.deepEqual([...parse({ 'hit-1': patch }).sources], [['hit-1', ['记忆比喻']]]);
    assert.deepEqual([...parse({ 'hit-1': '留下。', s2: removeSentence }).accepted], [['hit-1', '留下。'], ['s2', '']]);
    assert.deepEqual([...parse({ 'hit-1': ' \u200b', s2: removeSentence }).accepted], [['s2', '']]);
    assert.throws(() => parseSemanticResponse('{"hit-1":"A","hit-1":""}', items, []), /重复/);
    assert.throws(() => validateAiRewriteResponse('{"a":"A","\\u0061":""}', new Map([['a', {}]])), /重复/);
    const text = '他说：“{}”，又写了 "a": 的示例。';
    assert.equal(validateAiRewriteResponse(JSON.stringify({ a: text }), new Map([['a', {}]])).get('a'), text);
});

test('windows keep every valid patch beyond eight and never resend the rewritten text', async () => {
    inspect('full', prompt => {
        const entries = [...prompt.matchAll(/<s id="([^"]+)">/g)].map(m => [m[1], patch]);
        if (prompt.includes('id="hit-1"')) entries.push(['hit-1', '明亮。']);
        return JSON.stringify(Object.fromEntries(entries));
    });
    Object.assign(settings.aiRewrite, { maxContextChars: 1000, maxItemsPerRequest: 1 });
    const body = ('甲'.repeat(215) + '。').repeat(9);
    chat.push({ is_user: false, mes: '<content>极其明亮。' + body + '</content>' });
    await manual();
    assert.equal(prompts.length, 3);
    assert.equal(new Set(prompts.flatMap(p => [...p.matchAll(/<s id="([^"]+)">/g)].map(m => m[1]))).size, 9);
    assert.ok(prompts.every(p => !p.includes(patch.text)));
    assert.equal(chat[0].mes, '<content>明亮。' + patch.text.repeat(9) + '</content>');
    assert.equal(getMessageDiffMeta(chat[0]).aiSources.length, 10);
    assert.equal(saves.length, 1);
});

test('one response can delete nine optional sentences while invalid deletions are skipped individually', async () => {
    const changes = Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['s' + (i + 1), removeSentence]));
    inspect('full', JSON.stringify({ ...changes, s10: { ruleId: 'other', text: '' }, s11: '', s12: { ...patch, text: ' ' } }));
    chat.push({ is_user: false, mes: '<content>' + '赘述。'.repeat(9) + '保留。保留。保留。</content>' });
    await manual();
    assert.equal(prompts.length, 1);
    assert.equal(chat[0].mes, '<content>保留。保留。保留。</content>');
    assert.equal(getMessageDiffMeta(chat[0]).aiSources.length, 9);
});

test('automatic inspection can delete narration and keeps provenance without changing saved style', async () => {
    inspect('hybrid', JSON.stringify({ 'hit-1': '清晰。', s2: removeSentence, s3: removeSentence }));
    const style = '保留语气。按原文事实改写。';
    settings.aiRewrite.semanticPromptTemplate = style;
    const msg = start('<content>极其清晰。赘述。她说：「别动！」</content>');
    await finish(msg.mes);
    assert.equal(msg.mes, '<content>清晰。她说：「别动！」</content>');
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].includes(style));
    assert.match(prompts[0], /"text":""/);
    assert.doesNotMatch(prompts[0], /最多补改|完整非空/);
    assert.equal(settings.aiRewrite.semanticPromptTemplate, style);
    const { aiSources, originalMes } = getMessageDiffMeta(msg);
    assert.equal(aiSources.length, 2);
    assert.deepEqual(aiSources[1].semantic, ['记忆比喻']);
    assert.equal(originalMes.slice(aiSources[1].start, aiSources[1].end), '赘述。');
    assert.equal(aiSources[1].newStart, aiSources[1].newEnd);
    assert.equal(saves.length, 1);
});

test('inspection preserves speech in mixed sentences and still permits trimming the narration', async () => {
    inspect('full', JSON.stringify({ 'hit-1': '', s2: { ...patch, text: '她说。' },
        s3: { ...patch, text: '他说：“走吧。”' }, s4: removeSentence }));
    chat.push({ is_user: false, mes: '<content>她极其认真地说：「停！」她说："Wait!"他淡淡地说：“走吧。”赘述。</content>' });
    await manual();
    assert.equal(chat[0].mes, '<content>她极其认真地说：「停！」她说："Wait!"他说：“走吧。”</content>');
    assert.equal(getMessageDiffMeta(chat[0]).aiSources.length, 2);
});

test('regular hits may edit targeted dialogue, while narration hits cannot drop speech', async () => {
    inspect('hybrid', JSON.stringify({ 'hit-1': '她说：“清楚。”', 'hit-2': '他说。', s3: removeSentence }));
    chat.push({ is_user: false, mes: '<content>她说：“极其清楚。”他极其认真地说：“别走。”赘述。</content>' });
    await manual();
    assert.equal(chat[0].mes, '<content>她说：“清楚。”他极其认真地说：“别走。”</content>');
});

test('an empty window is allowed but deleting every body across windows is blocked', async () => {
    const long = '甲'.repeat(600) + '。';
    const hidden = '<!--注释--><UpdateVariable>变量</UpdateVariable>\u0060代码\u0060<think>隐私</think>';
    const original = '标题<content> ' + long + hidden + '</content><content>\n' + long + ' </content>尾注';
    settings.scopeTags = [{ startTag: '<think>', endTag: '</think>', enabled: true }];
    settings.aiRewrite.maxContextChars = 1000;
    chat.push({ is_user: false, mes: original });
    inspect('full', prompt => JSON.stringify({ [prompt.match(/<s id="([^"]+)"/)[1]]: removeSentence }));
    await manual();
    assert.equal(prompts.length, 2);
    assert.equal(chat[0].mes, original);
    assert.equal(saves.length, 0);
    inspect('full', prompt => prompt.includes('<s id="s1"') ? JSON.stringify({ s1: removeSentence }) : '{}');
    await manual();
    assert.equal(prompts.length, 4);
    assert.equal(chat[0].mes, original.replace(long, ''));
    assert.equal(saves.length, 1);
});

test('dialogue protection crosses windows and ignores stray quotes inside hidden text', async () => {
    const speech = '“第一行。\n' + '乙'.repeat(650) + '。\n' + '丙'.repeat(650) + '。\n最后一行。”';
    const kept = '<content><!--「-->' + speech + '<UpdateVariable>“</UpdateVariable>';
    chat.push({ is_user: false, mes: kept + "don't。赘述。</content>" });
    settings.aiRewrite.maxContextChars = 1000;
    inspect('full', p => JSON.stringify(Object.fromEntries([...p.matchAll(/<s id="([^"]+)"/g)].map(m => [m[1], removeSentence]))));
    await manual();
    assert.ok(prompts.length >= 2);
    assert.equal(chat[0].mes, kept + '</content>');
});

test('mandatory and optional deletions cannot jointly erase an automatic reply', async () => {
    inspect('hybrid', JSON.stringify({ 'hit-1': '', s2: removeSentence }));
    const original = '<content>极其多余。赘述。</content><UpdateVariable>状态</UpdateVariable>';
    const msg = start(original);
    await finish(msg.mes);
    assert.equal(msg.mes, original);
    assert.equal(prompts.length, 1);
    assert.equal(saves.length, 0);
});

test('empty-body guard includes the final program stage and excludes text outside cleanse-inside', async () => {
    settings.aiRewrite.xmlScopeTag = '';
    settings.scopeTagMode = 'cleanse-inside';
    settings.scopeTags = [{ startTag: '<story>', endTag: '</story>', enabled: true }];
    settings.rules[0].subRules.push(rule('待删。', ''));
    markRulesDataDirty();
    const original = '标题<story>赘述。待删。</story>尾注';
    chat.push({ is_user: false, mes: original });
    inspect('full', JSON.stringify({ s1: removeSentence }));
    const result = await manual();
    assert.equal(result.applyResult.reason, 'empty-body');
    assert.equal(chat[0].mes, original);
    assert.equal(saves.length, 0);
});

test('only punctuation, zero-width space and protected content cannot stand in for the body', async () => {
    const original = '<content>赘述。<!--秘密-->…\u200b</content>';
    chat.push({ is_user: false, mes: original });
    inspect('full', JSON.stringify({ s1: removeSentence }));
    await manual();
    assert.equal(chat[0].mes, original);
    assert.equal(saves.length, 0);
});

test('a single oversized sentence is left intact while subsequent short sentences are inspected', async () => {
    inspect('full', JSON.stringify({ s2: patch }));
    settings.aiRewrite.maxContextChars = 1000;
    const long = '长'.repeat(1100) + '。';
    chat.push({ is_user: false, mes: '<content>' + long + memory + '</content>' });
    await manual();
    assert.equal(prompts.length, 1);
    assert.equal(chat[0].mes, '<content>' + long + patch.text + '</content>');
});

test('dense inspection markers respect the rendered prompt limit without losing candidates', async () => {
    inspect();
    settings.aiRewrite.maxContextChars = 40000;
    const body = '路灯亮了。'.repeat(3000);
    chat.push({ is_user: false, mes: '<content>' + body + '</content>' });
    await manual();
    assert.ok(prompts.length > 1 && prompts.every(prompt => prompt.length <= 50000));
    const ids = prompts.flatMap(prompt => [...prompt.matchAll(/<s id="([^"]+)">/g)].map(m => m[1]));
    assert.equal(ids.length, 3000);
    assert.equal(new Set(ids).size, 3000);
    assert.equal(saves.length, 0);
});

test('inspection leaves a manual edit intact when the response arrives late', async () => {
    inspect('full', () => {
        chat[0].mes = '<content>手改。</content>';
        return JSON.stringify({ s1: patch });
    });
    chat.push({ is_user: false, mes: '<content>' + memory + '</content>' });
    await manual();
    assert.equal(chat[0].mes, '<content>手改。</content>');
    assert.equal(saves.length, 0);
});
