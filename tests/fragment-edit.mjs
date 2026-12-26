import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { renderDiffDocument } from '../src/diff/compare.js';
import { captureFragmentEdit, applyFragmentEdit } from '../src/diff/fragmentEdit.js';
import { getMessageDiffMeta, isMessageDiffReverted, pruneChatDiffMetadata, restoreMessageDiffResult, revertMessageDiffResult, setMessageDiffReverted, writeMessageDiffAiStage, writeMessageDiffProgram } from '../src/diff/messageMeta.js';
import { getMessageDiffBranchKey } from '../src/chat/messageBranch.js';
import { initAppContext } from '../src/host/appContext.js';
import { extensionName } from '../src/settings/defaults.js';
import { bindDiffEvents } from '../src/diff/events.js';
import { diffRuntimeState, getDiffComparisonForMessage } from '../src/diff/state.js';

const decode = value => value.replace(/&(amp|lt|gt|quot|#39);/g, (_match, key) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[key]);

// Read the coordinates and ambiguity marker actually emitted by the comparison renderer.
function renderedChanges(oldText, newText, section = 'program', mode = 'full') {
    const html = renderDiffDocument([{ oldText, newText, section }], mode).join('');
    const nodes = [...html.matchAll(/<(del|ins)\b([^>]*)>([\s\S]*?)<\/\1>/g)].map(match => {
        const attrs = Object.fromEntries([...match[2].matchAll(/([\w-]+)="([^"]*)"/g)].map(attr => [attr[1], decode(attr[2])]));
        return { nodeType: 1, tagName: match[1].toUpperCase(), textContent: decode(match[3]),
            start: match.index, end: match.index + match[0].length,
            getAttribute: name => attrs[name] ?? null,
            matches: () => true,
            closest() { return this; } };
    });
    nodes.forEach((node, index) => {
        const previous = nodes[index - 1], next = nodes[index + 1];
        node.previousSibling = previous?.end === node.start ? previous : null;
        node.nextSibling = next?.start === node.end ? next : null;
    });
    const changes = nodes.filter(node => !(node.tagName === 'INS' && node.previousSibling?.tagName === 'DEL')).map(node => {
        const deleted = node.tagName === 'DEL' ? node : null;
        const inserted = node.tagName === 'INS' ? node : (node.nextSibling?.tagName === 'INS' ? node.nextSibling : null);
        const oldNode = deleted || node, newNode = inserted || node;
        return { section, deletedText: deleted?.textContent ?? '', insertedText: inserted?.textContent ?? '',
            oldStart: Number(oldNode.getAttribute('data-blai-old-start')), oldEnd: Number(oldNode.getAttribute('data-blai-old-end')),
            newStart: Number(newNode.getAttribute('data-blai-new-start')), newEnd: Number(newNode.getAttribute('data-blai-new-end')),
            positionAmbiguous: [node, deleted, inserted].some(part => part?.getAttribute('data-blai-position-ambiguous') === 'true') };
    });
    return { html, nodes, changes };
}

function fixture(original = 'AoldB', program = 'AnewB', { kind = 'main', ai = null } = {}) {
    const msg = { is_user: false, mes: program, extra: { display_text: program, preserved: true } };
    if (kind !== 'main') {
        msg.swipe_id = 0;
        msg.swipes = [kind === 'object' ? { mes: program, custom: 'preserved' } : program, program];
        msg.swipe_info = [{ extra: { display_text: program } }, { extra: { other: true } }];
    }
    const chat = [msg], branch = getMessageDiffBranchKey(msg);
    writeMessageDiffAiStage(msg, branch, original, ai, program);
    if (kind !== 'main') writeMessageDiffAiStage(msg, 'swipe:1', original, ai, program);
    initAppContext({ chat, extension_settings: { [extensionName]: { diffTrackedMessageLimit: 20 } }, saveSettingsDebounced() {} });
    const rendered = renderedChanges(ai ?? original, program);
    assert.ok(rendered.changes.length);
    return { msg, chat, original, program, branch, ...rendered,
        capture: (change = rendered.changes[0]) => captureFragmentEdit(chat, msg, change.section, change) };
}

for (const mode of ['full', 'snippet']) test(`repeated text restores only the rendered occurrence (${mode})`, () => {
    const original = '🙂one red | two red | three red', program = '🙂one red | two tan | three red';
    const h = fixture(original, program);
    const [change] = renderedChanges(original, program, 'program', mode).changes;
    assert.equal(change.newStart, program.indexOf('tan'));
    const draft = h.capture(change);
    assert.ok(draft);
    assert.equal(applyFragmentEdit(h.chat, draft, draft.deletedText), true);
    assert.equal(h.msg.mes, original);
    assert.equal(getMessageDiffMeta(h.msg).programMes, original);
});

for (const [name, original, program] of [
    ['pure insertion', 'AB', 'AXB'],
    ['pure deletion', 'AXB', 'AB'],
]) test(`${name} restores through real comparison coordinates`, () => {
    const h = fixture(original, program), draft = h.capture();
    assert.ok(draft);
    assert.equal(applyFragmentEdit(h.chat, draft, draft.deletedText), true);
    assert.equal(h.msg.mes, original);
});

for (const kind of ['main', 'string', 'object']) test(`fragment save updates final stage and current branch only (${kind})`, () => {
    const h = fixture('ArawB', 'AnewB', { kind, ai: 'AoldB' });
    const otherBranch = kind === 'main' ? null : structuredClone(h.msg.__blai_diff_branch_meta['swipe:1']);
    const otherSwipeInfo = kind === 'main' ? null : structuredClone(h.msg.swipe_info[1]);
    const draft = h.capture();
    assert.ok(draft);
    assert.equal(applyFragmentEdit(h.chat, draft, 'custom'), true);
    assert.equal(h.msg.mes, 'AcustomB');
    assert.deepEqual(getMessageDiffMeta(h.msg), { originalMes: 'ArawB', aiMes: 'AoldB', programMes: 'AcustomB', reverted: false });
    assert.deepEqual(h.msg.extra, { preserved: true });
    if (kind !== 'main') {
        assert.equal(kind === 'object' ? h.msg.swipes[0].mes : h.msg.swipes[0], 'AcustomB');
        assert.equal(h.msg.swipes[1], h.program);
        assert.deepEqual(h.msg.swipe_info[0].extra, h.msg.extra);
        assert.deepEqual(h.msg.swipe_info[1], otherSwipeInfo);
        assert.deepEqual(h.msg.__blai_diff_branch_meta['swipe:1'], otherBranch);
        if (kind === 'object') assert.equal(h.msg.swipes[0].custom, 'preserved');
    }
});

test('Program-only fragment edits keep AI provenance absent', () => {
    const h = fixture(), draft = h.capture();
    assert.equal(applyFragmentEdit(h.chat, draft, 'custom'), true);
    assert.equal(getMessageDiffMeta(h.msg).aiMes, null);
});

for (const [name, mutate] of [
    ['text changed', h => { h.msg.mes += 'tail'; }],
    ['metadata changed', h => { writeMessageDiffProgram(h.msg, h.branch, 'Different source', h.program); }],
    ['message replaced', h => { h.chat[0] = structuredClone(h.msg); }],
    ['message reverted', h => { setMessageDiffReverted(h.msg, true); }],
    ['swipe branch changed', h => { h.msg.swipe_id = 1; }],
]) test(`stale fragment snapshot rejects ${name} without mutation`, () => {
    const h = fixture('AoldB', 'AnewB', { kind: 'object' }), draft = h.capture();
    assert.ok(draft);
    mutate(h);
    const before = structuredClone(h.chat), previousMessage = structuredClone(h.msg);
    assert.equal(applyFragmentEdit(h.chat, draft, 'custom'), false);
    assert.deepEqual(h.chat, before);
    assert.deepEqual(h.msg, previousMessage);
});

test('a replacement chat array cannot consume a captured fragment', () => {
    const h = fixture(), draft = h.capture(), otherChat = [...h.chat], before = structuredClone(h.chat);
    assert.equal(applyFragmentEdit(otherChat, draft, 'custom'), false);
    assert.deepEqual(h.chat, before);
});

test('capture rejects a final body changed since its recorded stage', () => {
    const h = fixture();
    h.msg.mes += 'tail';
    const before = structuredClone(h.chat);
    assert.equal(h.capture(), null);
    assert.deepEqual(h.chat, before);
});

test('AI intermediate-stage fragments cannot edit the final Program body', () => {
    const h = fixture('ArawB', 'AnewB', { ai: 'AoldB' });
    const [change] = renderedChanges(h.original, 'AoldB', 'ai').changes;
    const before = structuredClone(h.chat);
    assert.equal(captureFragmentEdit(h.chat, h.msg, 'ai', change), null);
    assert.deepEqual(h.chat, before);
});

const hidden = '<UpdateVariable>state</UpdateVariable>';
for (const [name, original, program] of [
    ['deletion before hidden block', `AX${hidden}B`, `A${hidden}B`],
    ['deletion after hidden block', `A${hidden}XB`, `A${hidden}B`],
    ['insertion before hidden block', `A${hidden}B`, `AX${hidden}B`],
    ['insertion after hidden block', `A${hidden}B`, `A${hidden}XB`],
    ['leading hidden block', `${hidden}XB`, `${hidden}B`],
    ['trailing hidden block', `AX${hidden}`, `A${hidden}`],
    ['only hidden content on zero-length side', `X${hidden}`, hidden],
]) for (const mode of ['full', 'snippet']) test(`ambiguous ${name} refuses single-fragment editing (${mode})`, () => {
    const h = fixture(original, program), before = structuredClone(h.chat);
    const [change] = renderedChanges(original, program, 'program', mode).changes;
    assert.ok(change.positionAmbiguous, 'the rendered run must retain its omitted-boundary marker');
    assert.equal(h.capture(change), null);
    assert.equal(applyFragmentEdit(h.chat, h.capture(change), 'X'), false);
    assert.deepEqual(h.chat, before);
});

test('a deletion away from an omitted boundary remains editable', () => {
    const h = fixture(`AXY${hidden}B`, `AY${hidden}B`), draft = h.capture();
    assert.ok(draft);
    assert.equal(applyFragmentEdit(h.chat, draft, draft.deletedText), true);
    assert.equal(h.msg.mes, h.original);
});

test('ambiguous fragment modal explains the refusal and offers whole-message revert', t => {
    const h = fixture(`AX${hidden}B`, `A${hidden}B`), handlers = new Map(), html = new Map();
    const oldGlobals = { $: globalThis.$, document: globalThis.document, Node: globalThis.Node };
    const oldState = { ...diffRuntimeState };
    t.after(() => {
        Object.assign(globalThis, oldGlobals);
        Object.assign(diffRuntimeState, oldState);
    });
    globalThis.document = {};
    globalThis.Node = { ELEMENT_NODE: 1 };
    globalThis.$ = selector => {
        const chain = {
            off() { return chain; },
            on(type, target, callback) { handlers.set(`${type}:${target}`, callback); return chain; },
            attr() { return chain; }, val() { return chain; }, text() { return chain; }, css() { return chain; },
            html(value) { html.set(selector, value); return chain; },
        };
        return chain;
    };
    bindDiffEvents();
    diffRuntimeState.currentMessage = h.msg;
    diffRuntimeState.diffRelatedRuleMode = false;
    const selector = '#blai-diff-modal-content del.blai-diff-change, #blai-diff-modal-content ins.blai-diff-change';
    handlers.get(`click:${selector}`).call(h.nodes[0], { preventDefault() {}, stopPropagation() {} });
    assert.match(html.get('#blai-diff-related-body'), /该片段紧挨隐藏内容，无法确定恢复位置/);
    assert.match(html.get('#blai-diff-related-body'), /可使用整条撤回/);
    assert.equal(html.get('#blai-diff-related-body').includes('textarea'), false);
});

test('related-rule ranking advances Unicode zero-width matches outside the selected fragment', () => {
    const [change] = renderedChanges('😀x', '😀y').changes;
    const moduleUrl = new URL('../src/diff/relatedRules.js', import.meta.url).href;
    const source = `
        import { findRelatedRulesForDiffChange } from ${JSON.stringify(moduleUrl)};
        const candidates = findRelatedRulesForDiffChange(
            ${JSON.stringify({ ...change, oldSourceText: '😀x', oldContext: '😀x' })},
            [{ enabled: true, subRules: [{ mode: 'regex', targets: ['/(?=😀)/gu'], replacements: [] }] }],
        );
        console.log(JSON.stringify(candidates.map(candidate => ({
            evidenceStrength: candidate.evidenceStrength, reasons: candidate.reasons,
        }))));
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [{ evidenceStrength: 10, reasons: ['正则命中前后文'] }]);
});

const variableTail = '\n\n<UpdateVariable>\n_.set(\'时间\', \'10:55\');\n</UpdateVariable>\n\n<StatusPlaceHolderImpl/>';

for (const kind of ['main', 'string', 'object']) test(`${kind}: full revert and restore include manual edits and appended data`, () => {
    const h = fixture('他极其认真。天色暗了。', '他认真。天黑了。', { kind, ai: '他极其认真。天黑了。' });
    const edited = '🙂手动重写正文。\n补写一句。' + variableTail;
    h.msg.mes = edited;
    if (kind !== 'main') h.msg.swipes[0] = kind === 'object' ? { mes: h.msg.mes, custom: 'preserved' } : h.msg.mes;
    const swipeText = () => (kind === 'main' ? h.msg.mes : (kind === 'object' ? h.msg.swipes[0].mes : h.msg.swipes[0]));
    const before = getMessageDiffMeta(h.msg);
    const other = structuredClone(h.msg.__blai_diff_branch_meta['swipe:1']);
    assert.equal(revertMessageDiffResult(h.msg), true);
    assert.equal(h.msg.mes, h.original);
    assert.equal(swipeText(), h.msg.mes);
    assert.equal(isMessageDiffReverted(h.msg), true);
    assert.equal(h.msg.extra.display_text, undefined);
    assert.equal(revertMessageDiffResult(h.msg), false);
    h.msg = JSON.parse(JSON.stringify(h.msg));
    assert.equal(restoreMessageDiffResult(h.msg), true);
    assert.equal(h.msg.mes, edited);
    assert.equal(swipeText(), h.msg.mes);
    assert.deepEqual(getMessageDiffMeta(h.msg), before);
    assert.deepEqual(h.msg.__blai_diff_branch_meta[h.branch], before);
    if (kind !== 'main') {
        assert.equal(h.msg.swipes[1], h.program);
        assert.deepEqual(h.msg.__blai_diff_branch_meta['swipe:1'], other);
        assert.deepEqual(h.msg.swipe_info[0].extra, h.msg.extra);
        if (kind === 'object') assert.equal(h.msg.swipes[0].custom, 'preserved');
    }
});

test('each full undo takes the latest live text, including an empty edit', () => {
    const h = fixture('AoldB', 'AnewB');
    for (const text of [h.program + '\n用户补写的一句。', '', h.program, '全新正文']) {
        h.msg.mes = text;
        assert.equal(revertMessageDiffResult(h.msg), true);
        assert.equal(h.msg.mes, h.original);
        assert.equal(restoreMessageDiffResult(h.msg), true);
        assert.equal(h.msg.mes, text);
    }
});

test('a missing branch or expired history must not overwrite the current text', () => {
    const h = fixture('原文', '净化', { kind: 'string' });
    h.msg.mes = '手改';
    h.msg.swipe_id = 2;
    assert.equal(revertMessageDiffResult(h.msg), false);
    assert.equal(h.msg.mes, '手改');
    h.msg.swipe_id = 0;
    assert.equal(revertMessageDiffResult(h.msg), true);
    assert.equal(pruneChatDiffMetadata(h.chat, []), 0);
    assert.deepEqual(h.msg.__blai_diff_branch_meta, { 'swipe:0': { reverted: true } });
    assert.equal(restoreMessageDiffResult(h.msg), false);
    assert.equal(h.msg.mes, '原文');
});

test('ordinary and legacy reverts do not need a second copy of the program text', () => {
    const h = fixture('原文', '净化');
    assert.equal(revertMessageDiffResult(h.msg), true);
    assert.equal(Object.hasOwn(h.msg.__blai_diff_branch_meta.main, 'restoreMes'), false);
    assert.equal(restoreMessageDiffResult(h.msg), true);
    assert.equal(h.msg.mes, '净化');
});

test('manual differences use the existing blue stage and stay out of rule selection', () => {
    const h = fixture('旧。甲。', '新。甲。');
    assert.equal(getDiffComparisonForMessage(0, 'manual'), null);
    h.msg.mes += variableTail;
    assert.equal(getDiffComparisonForMessage(0, 'manual'), null);
    h.msg.mes = '新。乙。' + variableTail;
    const pair = getDiffComparisonForMessage(0, 'manual');
    assert.deepEqual(pair, { oldText: h.program, newText: '新。乙。' });
    for (const mode of ['full', 'snippet']) {
        const html = renderDiffDocument([{ ...pair, section: 'manual' }], mode).join('');
        assert.match(html, /data-blai-diff-section="manual"/);
        assert.match(html, /乙/);
        assert.doesNotMatch(html, /blai-diff-change/);
    }
    revertMessageDiffResult(h.msg);
    assert.equal(getDiffComparisonForMessage(0, 'manual'), null);
});

test('manual snippets show body and appended edits without a blank card for the newline', () => {
    const blocks = renderDiffDocument([{
        section: 'manual', oldText: '<I>甲。</I>', newText: '<I>乙。</I>\n补写。',
        oldRanges: [{ start: 3, end: 5 }], newRanges: [{ start: 3, end: 5 }],
    }], 'snippet');
    assert.equal(blocks.length, 2);
    assert.match(blocks[0], /乙/);
    assert.match(blocks[1], /补写/);
    assert.doesNotMatch(blocks.join(''), /&lt;I&gt;/);
});

test('single-fragment restore keeps variable updates appended after the result', () => {
    const h = fixture('AoldB', 'AnewB');
    h.msg.mes = h.program + variableTail;
    const draft = h.capture();
    assert.ok(draft);
    assert.equal(applyFragmentEdit(h.chat, draft, draft.deletedText), true);
    assert.equal(h.msg.mes, 'AoldB' + variableTail);
    assert.equal(getMessageDiffMeta(h.msg).programMes, 'AoldB');
});

function scopedFixture(scopeTagMode, original, program, current) {
    const msg = { is_user: false, mes: current, swipe_id: 0, swipes: [current] };
    const chat = [msg];
    writeMessageDiffAiStage(msg, getMessageDiffBranchKey(msg), original, null, program);
    initAppContext({ chat, extension_settings: { [extensionName]: { diffTrackedMessageLimit: 20, scopeTagMode,
        scopeTags: [{ startTag: '<I>', endTag: '</I>', enabled: true }], scopeTagBuiltinDismissed: [] } }, saveSettingsDebounced() {} });
    return { msg, chat };
}

test('full revert and restore include later edits outside the tag', () => {
    const { msg } = scopedFixture('cleanse-inside', '状态一\n<I>他极其认真。</I>\n尾注', '状态一\n<I>他认真。</I>\n尾注',
        '状态二（其他插件改过）\n<I>他认真。</I>\n尾注已更新');
    assert.equal(revertMessageDiffResult(msg), true);
    assert.equal(msg.mes, '状态一\n<I>他极其认真。</I>\n尾注');
    assert.equal(msg.swipes[0], msg.mes);
    assert.equal(restoreMessageDiffResult(msg), true);
    assert.equal(msg.mes, '状态二（其他插件改过）\n<I>他认真。</I>\n尾注已更新');
});

test('full revert includes edits inside a protected tag', () => {
    const { msg } = scopedFixture('protect', '他极其认真。<I>状态一</I>', '他认真。<I>状态一</I>', '他认真。<I>状态二</I>');
    assert.equal(revertMessageDiffResult(msg), true);
    assert.equal(msg.mes, '他极其认真。<I>状态一</I>');
    assert.equal(restoreMessageDiffResult(msg), true);
    assert.equal(msg.mes, '他认真。<I>状态二</I>');
});

for (const [name, original, program, current] of [
    ['an edit inside the cleansed tag', '<I>他极其认真。</I>外', '<I>他认真。</I>外', '<I>他认真，手动补写。</I>外'],
    ['a removed tag', '<I>他极其认真。</I>外', '<I>他认真。</I>外', '他认真。外'],
    ['a record that also changed text outside the tag', '外极其<I>他极其认真。</I>', '外<I>他认真。</I>', '外改过<I>他认真。</I>'],
]) test(`full revert after ${name}`, () => {
    const { msg } = scopedFixture('cleanse-inside', original, program, current);
    assert.equal(revertMessageDiffResult(msg), true);
    assert.equal(msg.mes, original);
    assert.equal(restoreMessageDiffResult(msg), true);
    assert.equal(msg.mes, current);
});

test('single-fragment restore keeps later edits outside the cleansed tag', () => {
    const original = '状态一\n<I>他极其认真。</I>', program = '状态一\n<I>他认真。</I>';
    const { msg, chat } = scopedFixture('cleanse-inside', original, program, '状态二\n<I>他认真。</I>');
    const [change] = renderedChanges(original, program).changes;
    const draft = captureFragmentEdit(chat, msg, change.section, change);
    assert.ok(draft);
    assert.equal(applyFragmentEdit(chat, draft, draft.deletedText), true);
    assert.equal(msg.mes, '状态二\n<I>他极其认真。</I>');
    assert.equal(getMessageDiffMeta(msg).programMes, original);
});

test('full revert replaces the entire snapshot even when tagged sections were reordered', () => {
    const msg = { is_user: false, mes: '<J>x</J><I>x</I>', swipe_id: 0, swipes: ['<J>x</J><I>x</I>'] };
    writeMessageDiffAiStage(msg, getMessageDiffBranchKey(msg), '<I>one</I><J>two</J>', null, '<I>x</I><J>x</J>');
    initAppContext({ chat: [msg], extension_settings: { [extensionName]: { diffTrackedMessageLimit: 20, scopeTagMode: 'cleanse-inside',
        scopeTags: [{ startTag: '<I>', endTag: '</I>', enabled: true }, { startTag: '<J>', endTag: '</J>', enabled: true }],
        scopeTagBuiltinDismissed: [] } }, saveSettingsDebounced() {} });
    assert.equal(revertMessageDiffResult(msg), true);
    assert.equal(msg.mes, '<I>one</I><J>two</J>');
    assert.equal(restoreMessageDiffResult(msg), true);
    assert.equal(msg.mes, '<J>x</J><I>x</I>');
});
