import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getEventListeners } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { initAppContext } from '../src/host/appContext.js';
import { extensionName, defaultSettings, defaultAiRewriteSettings } from '../src/settings/defaults.js';
import { buildAiRewriteTaskCheck, runAiRewriteForMessageNow, cancelAiRewriteTask, resetAiRewriteRuntimeState } from '../src/aiRewrite/runtime.js';
import { applyAcceptedRewrites, applyProgramFallbackRewrites } from '../src/aiRewrite/apply.js';
import { resolveManualProgramTail } from '../src/aiRewrite/task.js';
import { writeMessageDiffProgram, writeMessageDiffAiStage, getMessageDiffMeta, setMessageDiffReverted, revertMessageDiffResult, restoreMessageDiffResult } from '../src/diff/messageMeta.js';
import { renderDiffDocument } from '../src/diff/compare.js';
import { describeRewrite } from '../src/aiRewrite/summary.js';
import { captureFragmentEdit, applyFragmentEdit } from '../src/diff/fragmentEdit.js';
import { getDiffComparisonForMessage } from '../src/diff/state.js';
import { getMessageDiffBranchKey, setCurrentSwipeText } from '../src/chat/messageBranch.js';
import { applyScopedCompiledReplacements } from '../src/rules/engine.js';
import { getAiRewriteRuntimeLog, clearAiRewriteDebugLog } from '../src/aiRewrite/debug.js';
import { callTavernHelperGenerateRaw, requestAiRewrite } from '../src/aiRewrite/generation.js';
import { aiRewriteState } from '../src/aiRewrite/state.js';

const oldOriginal = '他极其认真地检查桌面——随后停下。';
const oldProgram = '他极其认真地检查桌面，随后停下。';
const edited = '他极其认真地检查柜子——随后离开。\n“保留对白。”他拿起两个杯子。';
const rewritten = '他认真地检查柜子，随后离开。';
globalThis.document = { getElementById: () => null, querySelector: () => null,
    documentElement: { setAttribute() {} } };
globalThis.CultivationRuleRouter = {};

function harness(kind = 'main', text = edited, previousAi = false) {
    resetAiRewriteRuntimeState();
    const settings = structuredClone(defaultSettings);
    Object.assign(settings, { logLevel: 0, diffTrackedMessageLimit: 20, scopeTagMode: 'protect', scopeTags: [],
        rules: [{ name: 'Fixture', enabled: true, subRules: [
            { enabled: true, mode: 'text', rewriteMode: 'ai', targets: ['极其'], replacements: [''], aiPromptTemplate: 'Remove excess intensity; preserve meaning.' },
            { enabled: true, mode: 'regex', rewriteMode: 'program', targets: ['—+'], replacements: ['，'] },
        ] }], aiRewrite: { ...defaultAiRewriteSettings, enabled: true, xmlScopeTag: '',
            baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture-key', model: 'fixture-model', maxRetries: 0 } });
    const neighbor = { is_user: false, mes: '其他楼层。', __blai_diff_branch_meta: { main: {
        originalMes: '其他楼层。', programMes: '其他楼层。', aiMes: null, reverted: false } } };
    const msg = { is_user: false, mes: text, extra: { fixture: true } };
    if (kind !== 'main') {
        msg.swipe_id = 1;
        msg.swipes = ['另一个分支。', kind === 'object' ? { mes: text, custom: 'preserve' } : text];
        writeMessageDiffProgram(msg, 'swipe:0', '另一个分支。', '另一个分支。');
    }
    const chat = [neighbor, msg];
    const host = { chat, chatId: 'fixture', getRequestHeaders: () => ({ 'Content-Type': 'application/json' }), updateMessageBlock() {} };
    initAppContext({ chat, extension_settings: { [extensionName]: settings }, saveSettingsDebounced() {},
        saveChat: async () => {}, getSillyTavernContext: () => host });
    const key = getMessageDiffBranchKey(msg);
    if (previousAi) writeMessageDiffAiStage(msg, key, oldOriginal, oldProgram, oldProgram);
    else writeMessageDiffProgram(msg, key, oldOriginal, oldProgram);
    const unchangedNeighbor = structuredClone(neighbor);
    const otherBranch = structuredClone(msg.__blai_diff_branch_meta['swipe:0']);
    const build = () => {
        const result = buildAiRewriteTaskCheck(1, { manual: true });
        assert.ok(result.task, result.reason);
        return result.task;
    };
    const reply = task => new Map(task.items.map(item => [item.id, rewritten]));
    const assertUntouched = () => {
        assert.deepEqual(neighbor, unchangedNeighbor);
        if (kind !== 'main') {
            assert.equal(msg.swipes[0], '另一个分支。');
            assert.deepEqual(msg.__blai_diff_branch_meta['swipe:0'], otherBranch);
            if (kind === 'object') assert.equal(msg.swipes[1].custom, 'preserve');
        }
    };
    return { msg, chat, settings, key, build, reply, assertUntouched, meta: () => getMessageDiffMeta(msg, key) };
}

for (const kind of ['main', 'string', 'object']) test(`${kind}: a quoted noun belongs to the same sentence through writeback`, () => {
    const target='纸面留下了极其清晰的、名为',tail='“确认”的印记。';
    const h=harness(kind,target+tail),task=h.build();
    assert.deepEqual(task.items.map(item => item.text), [target + tail]);
    const result=applyAcceptedRewrites(task,new Map([[task.items[0].id,'纸面留下了'+tail]]));
    assert.equal(result.committed,true,result.reason);
    assert.equal(h.msg.mes,'纸面留下了'+tail);
    assert.equal(h.meta().originalMes,target+tail);
    h.assertUntouched();
});

for (const kind of ['main', 'string', 'object']) test(`${kind}: contrast copy is removed without changing original negative facts or the next paragraph`, () => {
    const target='那不再是草稿，也不是副本。',tail='\n\n那是归档，是备份，是保留。';
    const h=harness(kind,target+tail);
    h.settings.rules[0].subRules[0].targets=['不再是'];
    const task=h.build();
    assert.equal(task.items.length,1);
    const result=applyAcceptedRewrites(task,new Map([[task.items[0].id,'那不再是草稿或副本，而是归档，是备份，是保留。']]));
    assert.equal(result.committed,true,result.reason);
    assert.equal(h.msg.mes,'那不再是草稿或副本。'+tail);
    assert.equal(h.meta().originalMes,target+tail);
    h.assertUntouched();
});

for (const kind of ['main', 'string', 'object']) test(`${kind}: unchanged onomatopoeia is not duplicated`, () => {
    const target='那只放在桌面的、带有金属搭扣的箱子，发出了轻微的',tail='“咔哒”声。';
    const h=harness(kind,target+tail);
    h.settings.rules[0].subRules[0].targets=['轻微'];
    const task=h.build();
    assert.equal(task.items.length,1);
    const result=applyAcceptedRewrites(task,new Map([[task.items[0].id,target+tail]]));
    assert.equal(result.committed,true,result.reason);
    assert.equal(h.msg.mes,target+tail);
    assert.equal(h.meta().originalMes,target+tail);
    h.assertUntouched();
});

for (const kind of ['main', 'string', 'object']) test(`${kind}: whole target includes the subject before a quoted sound`, () => {
    const prefix='架子上的铁盒“哐当”',target='一声掉在了地上，发出清脆的声响。',tail='\n\n管理员没有回头，也不需要回头。';
    const h=harness(kind,prefix+target+tail);
    h.settings.rules[0].subRules[0].targets=['一声'];
    const task=h.build();
    assert.equal(task.items.length,1);
    assert.equal(task.items[0].text, prefix + target);
    const result=applyAcceptedRewrites(task,new Map([[task.items[0].id,prefix+'掉在了地上，发出清脆的响声。']]));
    assert.equal(result.committed,true,result.reason);
    assert.equal(h.msg.mes,prefix+'掉在了地上，发出清脆的响声。'+tail);
    assert.equal(h.meta().originalMes,prefix+target+tail);
    h.assertUntouched();
});

for (const kind of ['main', 'string', 'object']) test(`${kind}: a quoted name can move inside its own sentence alongside independent edits`, () => {
    const target='面板上，有一行用激光刻下的、如今已与涂层融为一体的银色花体铭文，';
    const tail='“Archive”。\n他极其认真地记录。',original=target+tail;
    const h=harness(kind,original);
    h.settings.rules[0].subRules[0].targets=['铭文','极其'];
    const task=h.build();
    assert.equal(task.items.length,2);
    const replies=new Map(task.items.map(item=>[item.id,item.text.includes('铭文')
        ?'面板上有一行用激光刻下的银色花体铭文，“Archive”，已与涂层融为一体。':'他认真地记录。']));
    const result=applyAcceptedRewrites(task,replies);
    assert.equal(result.committed,true,result.reason);
    assert.equal(task.items[0].text, target + '“Archive”。');
    assert.equal(h.msg.mes, '面板上有一行用激光刻下的银色花体铭文，“Archive”，已与涂层融为一体。\n他认真地记录。');
    assert.equal(h.meta().originalMes,original);
    h.assertUntouched();
});

test('the model may rephrase around a term while preserving the entire speech', () => {
    const target='管理员的语气里甚至带上了一丝可以称之为';
    const quote='“好的。既然是读者的请求，我们当然会认真地、及时地回复。”';
    const tail='“亲切”的笑意，'+quote;
    const h=harness('main',target+tail);
    h.settings.rules[0].subRules[0].targets=['甚至'];
    const task=h.build();
    assert.equal(task.items.length,1);
    assert.equal(task.items[0].text, target + tail);
    const result=applyAcceptedRewrites(task,new Map([[task.items[0].id,'管理员的语气里带上了一丝'+tail]]));
    assert.equal(result.committed,true,result.reason);
    assert.equal(h.msg.mes,'管理员的语气里带上了一丝'+tail);
    assert.equal(h.meta().originalMes,target+tail);
    h.assertUntouched();
});

for (const kind of ['main', 'string', 'object']) {
    for (const previousAi of [false, true]) test(`${kind}: edits before request rebase ${previousAi ? 'AI' : 'Program'} history on successful commit`, () => {
        const h = harness(kind, edited, previousAi), previous = structuredClone(h.meta());
        const task = h.build();
        assert.equal(task.rebaseFromCurrentText, true);
        assert.equal(task.originalText, edited);
        assert.deepEqual(h.meta(), previous, 'building a request must not mutate history');
        const result = applyAcceptedRewrites(task, h.reply(task));
        assert.equal(result.committed, true, result.reason);
        assert.equal(h.msg.mes, rewritten + '\n“保留对白。”他拿起两个杯子。');
        assert.equal(h.meta().originalMes, edited);
        assert.equal(h.meta().programMes, h.msg.mes);
        if (kind !== 'main') assert.equal(typeof h.msg.swipes[1] === 'string' ? h.msg.swipes[1] : h.msg.swipes[1].mes, h.msg.mes);
        h.assertUntouched();
    });
}

test('unedited repeat request keeps retained Original and does not rebase', () => {
    const h = harness('main', oldProgram), task = h.build();
    assert.equal(task.rebaseFromCurrentText, false);
    assert.equal(task.originalText, oldOriginal);
    assert.equal(applyAcceptedRewrites(task, h.reply(task)).committed, true);
    assert.equal(h.meta().originalMes, oldOriginal);
});

for (const tail of ['<host-tail>unchanged</host-tail>', '\n\n<host-tail>unchanged</host-tail>']) {
    test('supported host tail survives without entering retained stage chain: ' + JSON.stringify(tail), () => {
        const h = harness('main', oldProgram + tail), task = h.build();
        assert.equal(task.rebaseFromCurrentText, false);
        assert.equal(applyAcceptedRewrites(task, h.reply(task)).committed, true);
        assert.equal(h.msg.mes, rewritten + tail);
        assert.equal(h.meta().programMes, rewritten);
    });
}
test('trimmed Program plus host suffix keeps native suffix semantics', () => {
    const previous = { originalMes: oldOriginal, aiMes: null, programMes: oldProgram + '\n', reverted: false };
    assert.deepEqual(resolveManualProgramTail(oldProgram + '\n\nHOST', previous), { tail: '\n\nHOST', trimProgramEnd: true });
    assert.equal(resolveManualProgramTail(edited, previous), null);
});

for (const [name, mutate, reason] of [
    ['edit while request pending', h => { h.msg.mes += '稍后编辑。'; }, 'message-text-changed'],
    ['swipe while request pending', h => { h.msg.swipe_id = 0; h.msg.mes = h.msg.swipes[0]; }, 'branch-changed'],
    ['message replacement', h => { h.chat[1] = structuredClone(h.msg); }, 'message-ref-changed'],
    ['revert protection', h => { setMessageDiffReverted(h.msg, true); }, 'message-reverted'],
    ['concurrent stage writer', h => { writeMessageDiffProgram(h.msg, h.key, '另一来源。', '另一结果。'); }, 'message-stage-changed'],
]) test(name + ' still rejects stale result', () => {
    const h = harness('string'), task = h.build(); mutate(h);
    const before = structuredClone(h.chat);
    assert.equal(applyAcceptedRewrites(task, h.reply(task)).reason, reason);
    assert.deepEqual(h.chat, before);
});

test('edited source without rule hits does not write metadata or resurrect old source', () => {
    const h = harness('main', '他检查柜子。'), before = structuredClone(h.chat);
    const result = buildAiRewriteTaskCheck(1, { manual: true });
    assert.equal(result.task, null); assert.match(result.reason, /未命中/);
    assert.deepEqual(h.chat, before);
});
test('new message without history still rewrites normally', () => {
    const h = harness(); delete h.msg.__blai_diff_branch_meta;
    const task = h.build(); assert.equal(task.rebaseFromCurrentText, false);
    assert.equal(task.originalText, edited);
    assert.equal(applyAcceptedRewrites(task, h.reply(task)).committed, true);
});
test('Program fallback on edited source preserves edits, dialogue, counts and applies normal cleanup', () => {
    const h = harness(), task = h.build();
    const result = applyProgramFallbackRewrites(task);
    assert.equal(result.committed, true, result.reason);
    assert.ok(h.msg.mes.includes('柜子')); assert.ok(!h.msg.mes.includes('桌面'));
    assert.ok(h.msg.mes.includes('“保留对白。”他拿起两个杯子。'));
    assert.equal(h.msg.mes.includes('—'), false);
    assert.equal(h.meta().aiSources, undefined);
    h.assertUntouched();
});

function renderAiDiff(meta, mode = 'snippet') {
    return renderDiffDocument([{ section: 'ai', oldText: meta.originalMes, newText: meta.aiMes, aiSources: meta.aiSources }], mode).join('');
}

test('Difference shows the actual rule names and guarded AI ranges across reload, edits and revert', async () => {
    const original = '他极其认真，极其仔细。她把事实收进小抽屉。灯亮了。';
    const h = harness('object', original);
    h.settings.aiRewrite.semanticMode = 'hybrid';
    h.settings.semanticRules = [{ id: 's', name: '<记忆>', instruction: '去掉比喻' }];
    const response = {
        'hit-1': { ruleId: 's', text: '他认真——仔细。' },
        s2: { ruleId: 's', text: '她记住了。' },
    };
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({
        choices: [{ message: { content: JSON.stringify(response) } }],
    }) });
    await runAiRewriteForMessageNow(1, { manual: true });
    assert.equal(h.msg.mes, '他认真，仔细。她记住了。灯亮了。');
    h.settings.rules[0].name = h.settings.semanticRules[0].name = '改名后';
    const meta = getMessageDiffMeta(JSON.parse(JSON.stringify(h.msg)));
    assert.deepEqual(meta.aiSources.map(s => [
        meta.originalMes.slice(s.start, s.end), meta.aiMes.slice(s.newStart, s.newEnd), s.rules, s.semantic,
    ]), [
        ['他极其认真，极其仔细。', '他认真——仔细。', ['Fixture'], ['<记忆>']],
        ['她把事实收进小抽屉。', '她记住了。', [], ['<记忆>']],
    ]);
    const html = renderAiDiff(meta);
    assert.match(html, /常规命中 · Fixture \/ 语义参与 · &lt;记忆&gt;/);
    assert.match(html, /data-blai-source="1" title="语义补改 · &lt;记忆&gt;"/);
    assert.doesNotMatch(html, /<记忆>|改名后|灯亮了|去掉比喻|<details|改后　/);
    assert.equal(meta.aiRun.mode, 'hybrid');
    assert.match(describeRewrite(meta.aiRun, meta.aiSources).detail, /常规改写 1 句（含语义 1 句） · 语义补改 1 句/);
    const draft = captureFragmentEdit(h.chat, h.msg, 'program', {
        oldStart: 3, oldEnd: 5, newStart: 3, newEnd: 4, deletedText: '——', insertedText: '，',
    });
    assert.equal(applyFragmentEdit(h.chat, draft, '而且'), true);
    assert.equal(renderAiDiff(h.meta()), html);
    assert.deepEqual(h.meta().aiRun, meta.aiRun);
    h.msg.mes += '手改。';
    assert.equal(getDiffComparisonForMessage(1, 'manual').newText, h.msg.mes);
    assert.equal(revertMessageDiffResult(h.msg), true);
    assert.equal(h.msg.mes, original);
    assert.equal(restoreMessageDiffResult(h.msg), true);
    assert.match(h.msg.mes, /手改。$/);
    assert.equal(renderAiDiff(h.meta()), html);
    assert.deepEqual(h.meta().aiRun, meta.aiRun);
    h.assertUntouched();
});

for (const mode of ['snippet', 'full']) test('AI headings use saved rules once per changed sentence in ' + mode, () => {
    const edits = [
        ['风极其轻，极其柔。', '风轻，柔。', ['程度副词', '修饰'], []],
        ['纯赘述。', '', [], ['空景']],
        ['他慢慢想起了。', '他记起了。', ['速度'], ['<记忆>']],
    ];
    let originalMes = '', aiMes = '';
    const aiSources = edits.map(([before, after, rules, semantic]) => {
        const start = originalMes.length, newStart = aiMes.length;
        originalMes += before;
        aiMes += after;
        return { start, end: originalMes.length, newStart, newEnd: aiMes.length, rules, semantic };
    });
    const html = renderAiDiff({ originalMes, aiMes, aiSources }, mode);
    assert.equal(html.match(/class="blai-diff-origins"/g).length, 3);
    assert.match(html, /常规命中<\/b>程度副词、修饰/);
    assert.match(html, /语义补改<\/b>空景/);
    assert.match(html, /常规命中<\/b>速度.*语义参与<\/b>&lt;记忆&gt;/);
    assert.doesNotMatch(html, /<记忆>/);
    const legacy = renderAiDiff({ originalMes, aiMes }, mode);
    assert.match(legacy, /来源未记录/);
    assert.doesNotMatch(legacy, /常规命中|语义补改/);
    const other = ['program','manual'].map(section => ({ section, oldText: originalMes, newText: aiMes, aiSources }));
    assert.doesNotMatch(renderDiffDocument(other, mode).join(''), /blai-diff-origins/);
});

test('AI source ranges skip unchanged targets and account for whole target deletion', () => {
    const h = harness('main', '极其长。极其短。极其好。'), task = h.build();
    const accepted = new Map(task.items.map((item, index) => [item.id, ['', item.text, '好。'][index]]));
    assert.equal(applyAcceptedRewrites(task, accepted).appliedCount, 2);
    const html = renderAiDiff(h.meta());
    assert.match(html, /data-blai-source="0"[^>]*>极其长。<\/del>/);
    assert.match(html, /data-blai-source="1"[^>]*>极其<\/del>好。/);
    assert.doesNotMatch(html, /极其短。/);
    assert.doesNotMatch(renderAiDiff({ ...h.meta(), aiSources: undefined }), /data-blai-source/);
});

for (const mode of ['full', 'snippet']) test('recorded AI edits stay on the correct duplicate in ' + mode, () => {
    const hidden = '<UpdateVariable>secret</UpdateVariable>';
    const originalMes = hidden + '相同。相同。';
    const aiMes = hidden + '相同。';
    const source = { start: hidden.length, end: hidden.length + 3, newStart: hidden.length, newEnd: hidden.length, rules: ['甲'], semantic: [] };
    const html = renderAiDiff({ originalMes, aiMes, aiSources: [source] }, mode);
    assert.match(html, new RegExp('data-blai-old-start="' + hidden.length + '"'));
    assert.match(html, /data-blai-position-ambiguous="true"/);
    assert.match(html, /data-blai-source="0"/);
    assert.doesNotMatch(html, /secret|<details/);
    const invalid = renderAiDiff({ originalMes, aiMes, aiSources: [{ ...source, newStart: -1 }] }, mode);
    assert.match(invalid, /来源无法核对/);
    assert.doesNotMatch(invalid, /data-blai-source|secret/);
});

test('full manual request, valid model response, rebase and native atomic writeback succeed together', async () => {
    const h = harness('object'); let requests = 0;
    globalThis.fetch = async () => { requests++; return { ok: true, status: 200, json: async () => ({ choices: [
        { message: { content: JSON.stringify({ 'hit-1': rewritten }) } } ] }) }; };
    await runAiRewriteForMessageNow(1, { manual: true });
    assert.equal(requests, 1); assert.ok(h.msg.mes.startsWith(rewritten));
    assert.equal(h.meta().originalMes, edited); h.assertUntouched();
});
test('cancelling an edited-body request preserves live text and old history', async () => {
    const h = harness(), before = structuredClone(h.chat);
    let started;
    const sent = new Promise(resolve => { started = resolve; });
    globalThis.fetch = (_url, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason || new DOMException('Aborted', 'AbortError')), { once: true }); started();
    });
    const running = runAiRewriteForMessageNow(1, { manual: true });
    await sent; cancelAiRewriteTask('fixture-cancel'); await running;
    assert.deepEqual(h.chat, before);
});

test('final Program processors still run on accepted AI output', () => {
    const h = harness(), task = h.build();
    const result = applyAcceptedRewrites(task, new Map(task.items.map(item => [item.id, '他检查柜子——随后离开。'])));
    assert.equal(result.committed, true);
    assert.equal(h.msg.mes, '他检查柜子，随后离开。\n“保留对白。”他拿起两个杯子。');
    assert.equal(applyScopedCompiledReplacements(h.meta().aiMes, task.programProcessors, task.settings), h.msg.mes);
});

test('only the speech in the matched sentence is editable', () => {
    const source='“别怕。”档案管理员的声音像是恶魔的低语，温柔地安抚着，“只是确认一下。”';
    const h=harness('string',source);
    h.settings.rules[0].subRules[0].targets=['像是恶魔的低语'];
    const task=h.build();assert.equal(task.items.length,1);
    assert.equal(task.items[0].text,'档案管理员的声音像是恶魔的低语，温柔地安抚着，“只是确认一下。”');
    const result=applyAcceptedRewrites(task,new Map([[task.items[0].id,'档案管理员说道，“只是确认一下。”']]));
    assert.equal(result.committed,true,result.reason);
    assert.equal(h.msg.mes,'“别怕。”档案管理员说道，“只是确认一下。”');
    assert.equal(h.meta().originalMes,source);assert.equal(h.meta().programMes,h.msg.mes);h.assertUntouched();
});

test('native writeback removes the reported narration copy before punctuation cleanup, preserving actions and counts', () => {
    const sentence='档案管理员满意地看着这一切。';
    const source=sentence+'他极其认真地整理文件——随后拿起两个杯子。\n“保留对白。”';
    const h=harness('object',source),task=h.build();assert.equal(task.items.length,1);
    const result=applyAcceptedRewrites(task,new Map([[task.items[0].id,sentence+'他整理文件——随后拿起两个杯子。']]));
    assert.equal(result.committed,true,result.reason);
    assert.equal(h.msg.mes,sentence+'他整理文件，随后拿起两个杯子。\n“保留对白。”');
    assert.equal(h.meta().originalMes,source);assert.equal(h.meta().programMes,h.msg.mes);h.assertUntouched();
});

test('a hit following a quoted term includes the whole sentence and only the active page', () => {
    const source='他以身为“刀”最重要、最珍视的职责，守护着这里的所有人。';
    const h=harness('string',source);h.settings.rules[0].subRules[0].targets=['职责'];
    const task=h.build();assert.equal(task.items.length,1);
    assert.equal(task.items[0].text,source);
    const result=applyAcceptedRewrites(task,new Map([[task.items[0].id,'身为“刀”，他最重要的职责是守护这里的所有人。']]));
    assert.equal(result.committed,true,result.reason);
    assert.equal(h.msg.mes,'身为“刀”，他最重要的职责是守护这里的所有人。');
    assert.equal(h.meta().originalMes,source);h.assertUntouched();
});

for (const kind of ['main', 'string', 'object']) {
    for (const [name, original, program] of [
        ['empty Original and Program', '', ''],
        ['empty Original but nonempty Program', '', '<content>他极其认真地检查柜子。</content>'],
        ['nonempty Original but empty Program', '<content>他极其认真地检查旧桌面。</content>', ''],
        ['whitespace-only Original and Program', ' \n ', '\n\n'],
    ]) test(`${kind}: ${name} cannot hide saved current content before a manual rewrite`, () => {
        const current='<content>他极其认真地检查柜子。</content>\n“保留对白。”他拿起两个杯子。';
        const h=harness(kind,current);
        h.settings.aiRewrite.xmlScopeTag='content';
        writeMessageDiffProgram(h.msg,h.key,original,program);
        const before=structuredClone(h.chat),task=h.build();
        assert.equal(task.originalText,current);assert.equal(task.rebaseFromCurrentText,true);
        assert.equal(task.items.length,1);assert.deepEqual(h.chat,before);
        const result=applyAcceptedRewrites(task,new Map([[task.items[0].id,'他认真地检查柜子。']]));
        assert.equal(result.committed,true,result.reason);
        assert.equal(h.msg.mes,'<content>他认真地检查柜子。</content>\n“保留对白。”他拿起两个杯子。');
        assert.equal(h.meta().originalMes,current);assert.equal(h.meta().programMes,h.msg.mes);
        h.assertUntouched();
    });
}

test('truly empty current message and empty history remain unsent without an API call or metadata changes', async () => {
    const h=harness('string','');writeMessageDiffProgram(h.msg,h.key,'','');
    clearAiRewriteDebugLog();
    const before=structuredClone(h.chat);let requests=0;
    globalThis.fetch=async()=>{requests++;throw new Error('Empty source must not be sent');};
    assert.equal(buildAiRewriteTaskCheck(1,{manual:true}).reason,'目标消息为空');
    await runAiRewriteForMessageNow(1,{manual:true});
    assert.equal(requests,0);assert.deepEqual(h.chat,before);
    const event=getAiRewriteRuntimeLog().find(item=>item.stage==='task-source-empty');
    assert.ok(event);assert.equal(event.details.index,1);assert.equal(event.details.currentTextLength,0);
    assert.equal(event.details.retainedOriginalLength,0);assert.equal(event.details.currentHasText,false);
    assert.equal(event.details.messageTextType,'string');
});

test('legitimately empty Program keeps nonempty retained Original when the live message is also empty', () => {
    const h=harness('string','');
    writeMessageDiffProgram(h.msg,h.key,oldOriginal,'');
    const task=h.build();assert.equal(task.rebaseFromCurrentText,false);assert.equal(task.originalText,oldOriginal);
});

test('a nonempty current body with stale empty history still requires a complete configured XML scope', () => {
    const h=harness('string','他极其认真地检查柜子。');
    h.settings.aiRewrite.xmlScopeTag='content';writeMessageDiffProgram(h.msg,h.key,'','');
    const before=structuredClone(h.chat),check=buildAiRewriteTaskCheck(1,{manual:true});
    assert.equal(check.task,null);assert.match(check.reason,/未找到完整 <content>/u);assert.deepEqual(h.chat,before);
});

for (const previousAi of [false,true]) test(`single Swipe 0: empty ${previousAi?'AI':'Program'} history rewrites current saved content through the complete manual request`, async () => {
    const current='<content>他极其认真地检查柜子。</content>\n“保留对白。”他拿起两个杯子。';
    const h=harness('main',current),priorMain=structuredClone(h.meta());
    h.settings.aiRewrite.xmlScopeTag='content';h.msg.swipe_id=0;h.msg.swipes=[current];
    if(previousAi)writeMessageDiffAiStage(h.msg,'swipe:0','','','');
    else writeMessageDiffProgram(h.msg,'swipe:0','','');
    let requests=0;
    globalThis.fetch=async(_url,options)=>{
        requests++;const body=JSON.parse(options.body);
        assert.ok(body.messages[0].content.includes('检查柜子'));assert.ok(!body.messages[0].content.includes('检查桌面'));
        return{ok:true,status:200,json:async()=>({choices:[{message:{content:JSON.stringify({'hit-1':'他认真地检查柜子。'})}}]})};
    };
    await runAiRewriteForMessageNow(1,{manual:true});
    assert.equal(requests,1);
    assert.equal(h.msg.mes,'<content>他认真地检查柜子。</content>\n“保留对白。”他拿起两个杯子。');
    assert.equal(h.msg.swipes[0],h.msg.mes);
    assert.equal(getMessageDiffMeta(h.msg,'swipe:0').originalMes,current);
    assert.deepEqual(getMessageDiffMeta(h.msg,'main'),priorMain);h.assertUntouched();
});

test('hits before and after a quoted term merge into a single editable sentence',()=>{
    const first='他像机器一样执行着',tail='的命令，每一次都用尽全力，将手中的两个零件，紧紧地固定在底座上。';
    const source=first+'“检查”'+tail,h=harness('object',source);
    h.settings.rules[0].subRules[0].targets=['像','每一次'];
    const task=h.build();
    assert.deepEqual(task.items.map(item => item.text), [source]);
    assert.deepEqual(task.items[0].matches.map(m => m.matchedText), ['像','每一次']);
    const cleaned='的命令，每一次都用尽全力，将手中的两个零件紧紧固定在底座上。';
    const accepted=new Map([[task.items[0].id,'他执行着“检查”'+cleaned]]);
    const result=applyAcceptedRewrites(task,accepted);
    assert.equal(result.committed,true,result.reason);assert.equal(h.msg.mes,'他执行着“检查”'+cleaned);
    assert.equal(h.meta().originalMes,source);assert.equal(h.meta().programMes,h.msg.mes);h.assertUntouched();
});

for(const kind of ['main','string','object']) test(`${kind}: preceding speech copied after cleaned narration is trimmed before punctuation and atomic writeback`,()=>{
    const quote='“管理员甲，放下它！”',target='档案管理员的声音里第一次出现了罕见的、近乎严厉的急切。';
    const tail='他拿来两个杯子——然后关上门。\n“保留后面的对白。”',source=quote+target+tail;
    const h=harness(kind,source);h.settings.rules[0].subRules[0].targets=['近乎严厉'];
    const task=h.build();assert.equal(task.items.length,1);assert.equal(task.items[0].text,target);
    const cleaned='档案管理员的声音里第一次出现了罕见的急切。';
    const result=applyAcceptedRewrites(task,new Map([[task.items[0].id,cleaned+'：'+quote]]));
    assert.equal(result.committed,true,result.reason);
    assert.equal(h.msg.mes,quote+cleaned+tail.replace('——','，'));
    assert.equal(h.meta().originalMes,source);assert.equal(h.meta().aiMes,quote+cleaned+tail);
    assert.equal(h.meta().programMes,h.msg.mes);h.assertUntouched();
});

for (const custom of [false, true]) test('one request returns the complete sentence, custom prompt=' + custom, async () => {
    const first = '面板上有一行极其清晰的银色铭文，“Archive”。';
    const second = '管理员极其认真地记录。';
    const h = harness('string', first + '\n' + second);
    if (custom) h.settings.aiRewrite.promptTemplate = '自定义要求 {{annotatedSource}}';
    const template = h.settings.aiRewrite.promptTemplate;
    const sent = [];
    const answer = { 'hit-1': '面板上的银色铭文“Archive”清晰可见。', 'hit-2': '管理员认真地记录。' };
    globalThis.fetch = async (_url, options) => {
        sent.push(JSON.parse(options.body).messages[0].content);
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(answer) } }] }) };
    };
    const result = await runAiRewriteForMessageNow(1, { manual: true });
    assert.equal(result.status, 'applied');
    assert.equal(sent.length, 1);
    assert.ok(sent[0].includes(first + '</rewrite_target>'));
    assert.ok(sent[0].includes('未命中规则的对白逐字保留'));
    if (custom) assert.ok(sent[0].startsWith('自定义要求'));
    assert.equal(h.settings.aiRewrite.promptTemplate, template);
    assert.equal(h.msg.mes, Object.values(answer).join('\n'));
    assert.equal(h.meta().originalMes, first + '\n' + second);
    h.assertUntouched();
});

for (const mode of ['cancel', 'stale', 'invalid-json', 'missing-id', 'bad-value']) test('whole-sentence request respects ' + mode, async () => {
    const source = '那里有极其清晰的铭文，“确认”。';
    const h = harness('main', source);
    let requests = 0;
    globalThis.fetch = async () => {
        requests++;
        if (mode === 'stale') h.msg.mes = '用户新写的正文。';
        if (mode === 'cancel') cancelAiRewriteTask('user-terminated');
        const content = mode === 'invalid-json' ? 'bad JSON' : mode === 'missing-id' ? '{}'
            : JSON.stringify({ 'hit-1': mode === 'bad-value' ? null : '那里写着“确认”。' });
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) };
    };
    const result = await runAiRewriteForMessageNow(1, { manual: true });
    assert.equal(requests, 1);
    if (mode === 'stale') assert.equal(h.msg.mes, '用户新写的正文。');
    else if (mode === 'cancel') assert.equal(h.msg.mes, source);
    else {
        assert.equal(result.status, 'fallback-applied');
        assert.equal(h.msg.mes, source.replace('极其', ''));
    }
    h.assertUntouched();
});

for (const stop of ['missing', 'pending']) test(`helper timeout rejects a never-settling generateRaw with stop=${stop}`, async (t) => {
    const h = harness(), router = globalThis.CultivationRuleRouter, helper = globalThis.TavernHelper;
    const controller = new AbortController(), stopped = [];
    let generationId;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    delete globalThis.CultivationRuleRouter;
    globalThis.TavernHelper = {
        generateRaw(config) { generationId = config.generation_id; return new Promise(() => {}); },
        ...(stop === 'pending' ? { stopGenerationById(id) { stopped.push(id); return new Promise(() => {}); } } : {}),
    };
    try {
        const pending = requestAiRewrite('改写测试正文。', h.settings.aiRewrite, controller.signal);
        const rejected = assert.rejects(pending, { name: 'AbortError', message: '请求已取消' });
        setTimeout(() => controller.abort('timeout'), 25);
        t.mock.timers.tick(25);
        assert.equal(await Promise.race([rejected.then(() => true), nextTurn().then(() => false)]), true,
            'helper timeout must settle before the next event-loop turn');
        assert.equal(controller.signal.reason, 'timeout');
        assert.deepEqual(stopped, stop === 'pending' ? [generationId] : []);
        assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    } finally {
        globalThis.CultivationRuleRouter = router;
        if (helper === undefined) delete globalThis.TavernHelper;
        else globalThis.TavernHelper = helper;
    }
});

test('helper timeout releases runningTask so the same message can be requested again', async (t) => {
    const h = harness('string', '他极其认真地检查柜子。');
    const router = globalThis.CultivationRuleRouter, helper = globalThis.TavernHelper;
    const stopped = [];
    let requests = 0, firstGenerationId;
    h.settings.aiRewrite.timeoutMs = 1000;
    clearAiRewriteDebugLog();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    delete globalThis.CultivationRuleRouter;
    globalThis.TavernHelper = {
        generateRaw(config) {
            requests++;
            if (requests === 1) {
                firstGenerationId = config.generation_id;
                return new Promise(() => {});
            }
            return Promise.resolve(JSON.stringify({ 'hit-1': '他认真地检查柜子。' }));
        },
        stopGenerationById(id) { stopped.push(id); },
    };
    try {
        const running = runAiRewriteForMessageNow(1, { manual: true });
        assert.equal(requests, 1);
        assert.equal(aiRewriteState.runningTask?.messageRef, h.msg);
        t.mock.timers.tick(1000);
        assert.equal(await Promise.race([running.then(() => true), nextTurn().then(() => false)]), true,
            'runtime timeout must settle before the next event-loop turn');
        assert.deepEqual(stopped, [firstGenerationId]);
        assert.equal(aiRewriteState.runningTask, null);
        assert.equal(aiRewriteState.activeTask, null);
        assert.equal(aiRewriteState.activeController, null);
        assert.ok(getAiRewriteRuntimeLog().some(entry => entry.stage === 'run-error' && entry.details.reason === '请求超时'));
        const result = await runAiRewriteForMessageNow(1, { manual: true });
        assert.equal(requests, 2);
        assert.equal(result.status, 'applied');
        assert.equal(h.msg.mes, '他认真地检查柜子。');
        assert.equal(aiRewriteState.runningTask, null);
        assert.equal(getAiRewriteRuntimeLog().some(entry => entry.stage === 'run-skip' && entry.details.reason === 'already-pending'), false);
        h.assertUntouched();
    } finally {
        resetAiRewriteRuntimeState();
        globalThis.CultivationRuleRouter = router;
        if (helper === undefined) delete globalThis.TavernHelper;
        else globalThis.TavernHelper = helper;
    }
});

test('helper cancellation discards late results and removes abort listeners', async () => {
    const h = harness(), router = globalThis.CultivationRuleRouter, helper = globalThis.TavernHelper;
    const controller = new AbortController(), stopped = [];
    let finish, generationId;
    clearAiRewriteDebugLog();
    delete globalThis.CultivationRuleRouter;
    globalThis.TavernHelper = {
        generateRaw(config) {
            generationId = config.generation_id;
            return new Promise(resolve => { finish = resolve; });
        },
        stopGenerationById(id) { stopped.push(id); },
    };
    try {
        const pending = requestAiRewrite('改写测试正文。', h.settings.aiRewrite, controller.signal);
        const rejected = assert.rejects(pending, { name: 'AbortError', message: '请求已取消' });
        controller.abort('fixture-cancel');
        assert.equal(await Promise.race([rejected.then(() => true), nextTurn().then(() => false)]), true);
        assert.equal(controller.signal.reason, 'fixture-cancel');
        assert.deepEqual(stopped, [generationId]);
        assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
        finish('不应接收的晚到结果。');
        await nextTurn();
        assert.equal(getAiRewriteRuntimeLog().some(entry => entry.stage === 'fetch-response'), false);
    } finally {
        globalThis.CultivationRuleRouter = router;
        if (helper === undefined) delete globalThis.TavernHelper;
        else globalThis.TavernHelper = helper;
    }
});

test('successful helper requests remove abort listeners and do not stop after completion', async () => {
    const h = harness(), router = globalThis.CultivationRuleRouter, helper = globalThis.TavernHelper;
    const controller = new AbortController(), stopped = [];
    delete globalThis.CultivationRuleRouter;
    globalThis.TavernHelper = {
        generateRaw: async () => '改写完成。',
        stopGenerationById(id) { stopped.push(id); },
    };
    try {
        assert.equal(await requestAiRewrite('改写测试正文。', h.settings.aiRewrite, controller.signal), '改写完成。');
        assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
        controller.abort('after-completion');
        assert.deepEqual(stopped, []);
    } finally {
        globalThis.CultivationRuleRouter = router;
        if (helper === undefined) delete globalThis.TavernHelper;
        else globalThis.TavernHelper = helper;
    }
});

test('pre-aborted helper requests reject promptly without starting generateRaw', async () => {
    const helper = globalThis.TavernHelper;
    const controller = new AbortController();
    let requests = 0;
    controller.abort('fixture-pre-aborted');
    globalThis.TavernHelper = {
        generateRaw() { requests++; return new Promise(() => {}); },
    };
    try {
        const rejected = assert.rejects(
            callTavernHelperGenerateRaw({}, controller.signal, 'tavern-helper-custom-api'),
            { name: 'AbortError', message: '请求已取消' },
        );
        assert.equal(await Promise.race([rejected.then(() => true), nextTurn().then(() => false)]), true,
            'a pre-aborted helper request must settle before the next event-loop turn');
        assert.equal(requests, 0);
        assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    } finally {
        if (helper === undefined) delete globalThis.TavernHelper;
        else globalThis.TavernHelper = helper;
    }
});

test('a failed AI request that falls back to Program replaces its sticky progress toast with a result notice', async () => {
    const h = harness('main', '他极其认真地检查柜子。');
    const toastr = globalThis.toastr;
    const live = new Set();
    const shown = [];
    const make = type => (message, title, options) => {
        const toast = { type, title, message, sticky: options?.timeOut === 0, get: () => ({ remove: () => live.delete(toast) }) };
        live.add(toast);
        shown.push(toast);
        return toast;
    };
    globalThis.toastr = { info: make('info'), warning: make('warning'), error: make('error'), success: make('success'),
        clear: toast => live.delete(toast), remove: toast => live.delete(toast) };
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{}' } }] }) });
    try {
        await runAiRewriteForMessageNow(1, { manual: true });
        assert.equal(h.msg.mes, '他认真地检查柜子。');
        assert.ok(shown.some(toast => toast.sticky), 'the request must have shown a progress toast');
        assert.deepEqual([...live].filter(toast => toast.sticky), []);
        assert.ok(shown.some(toast => toast.type === 'warning' && toast.title === 'AI 改写未完成，已改用程序替换'));
    } finally {
        if (toastr === undefined) delete globalThis.toastr;
        else globalThis.toastr = toastr;
    }
});
