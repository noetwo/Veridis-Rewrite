import { applyPersonaUnit } from '../src/deepClean/apply/persona.js';
import { renderDeepCleanAiRequest } from '../src/deepClean/aiPlanning.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { initAppContext } from '../src/host/appContext.js';
import { defaultSettings, extensionName } from '../src/settings/defaults.js';
import { applyBranchUnit } from '../src/deepClean/apply/chat.js';
import { persistDeepCleanProposedBatch } from '../src/deepClean/apply/index.js';
import { executeDeepCleanAiRequests } from '../src/deepClean/aiProcessing.js';
import { planDeepCleanAiRequests } from '../src/deepClean/aiPlanning.js';
import { processDeepCleanProgramCandidates } from '../src/deepClean/programProcessing.js';
import { scanDeepCleanContentItems } from '../src/deepClean/scan.js';
import { bindDeepCleanEvents } from '../src/deepClean/events.js';
import { deepCleanRuntimeState } from '../src/deepClean/state.js';
import { getDeepCleanInitialSelection, requestDeepCleanStop, runDeepCleanScan, setDeepCleanFinalSelection, setDeepCleanLocalOption, startDeepCleanRun } from '../src/deepClean/lifecycle.js';
import { getDeepCleanReviewItemIndexes, resolveDeepCleanReviewedText, setDeepCleanReviewBlockText } from '../src/deepClean/review.js';
import { readLateShujukuV1Cells } from '../src/shujuku/deepClean/v1.js';
import initSqlJs from '../vendor/sql.js/sql-wasm.mjs';

const characterKey = 'fixture.png';
const chatId = 'fixture';
const jsonResponse = value => ({ ok: true, json: async () => structuredClone(value) });
function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}
function harness(t, messages = []) {
    const settings = structuredClone(defaultSettings);
    Object.assign(settings, { logLevel: 0, guidedTourSeen: { main: true, deepClean: true }, activePreset: 'Fixture',
        presets: { Fixture: { rules: [], aiRewrite: {} } } });
    const host = { chat: messages, characterId: 0, chatId, characters: [{ avatar: characterKey, name: 'Fixture' }],
        chatMetadata: {}, getRequestHeaders: () => ({}), getWorldInfoNames: () => [], powerUserSettings: {} };
    initAppContext({ chat: messages, extension_settings: { [extensionName]: settings }, saveSettingsDebounced() {},
        getSillyTavernContext: () => host, getWorldInfoState: () => ({}), getCurrentPersonaIdentity: () => '' });
    deepCleanRuntimeState.deepCleanPhase = null;
    deepCleanRuntimeState.deepCleanSelection = null;
    const previousFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = previousFetch;
        deepCleanRuntimeState.deepCleanPhase = null;
        deepCleanRuntimeState.deepCleanSelection = null;
    });
    return { host, settings };
}
function changeFor(kind, originalText, reviewedText, extra = {}) {
    return { itemIndex: 0, kind, originalText, reviewedText,
        locator: { characterKey, chatId, messageIndex: 1, ...extra } };
}
function savingFetch(duringSave, sourceBranch = null) {
    const saves = [];
    const fetchImpl = async (url, options) => {
        if (url === '/api/chats/get' && sourceBranch) return jsonResponse(sourceBranch);
        assert.equal(url, '/api/chats/save');
        const payload = JSON.parse(options.body);
        saves.push(payload.chat);
        await duringSave?.(payload.chat);
        return jsonResponse({ ok: true });
    };
    return { fetchImpl, saves };
}

for (const kind of ['user-message', 'assistant-swipe']) {
    test(`chat save preserves a concurrent ${kind} edit and reports the sync conflict`, async t => {
        const message = { is_user: kind === 'user-message', mes: 'old' };
        const { host } = harness(t, [message]);
        const change = changeFor(kind, 'old', 'cleaned', kind === 'assistant-swipe' ? { branch: 'main' } : {});
        const { fetchImpl, saves } = savingFetch(() => { message.mes = 'edited during save'; });
        const run = { contentItems: [change], programProposedResults: [{ itemIndex: 0, programCandidate: 'cleaned' }] };
        const result = await persistDeepCleanProposedBatch(run, [0], { fetchImpl, context: host });
        assert.equal(saves[0][1].mes, 'cleaned');
        assert.equal(message.mes, 'edited during save');
        assert.equal(result.unitResults[0].status, 'failed');
        assert.match(result.unitResults[0].error, /聊天已保存.*跳过内存同步/);
    });
}

test('chat save never synchronizes a neighbor shifted into the deleted target position', async t => {
    const target = { is_user: true, mes: 'old' };
    const neighbor = { is_user: true, mes: 'neighbor' };
    const { host } = harness(t, [target, neighbor]);
    const { fetchImpl } = savingFetch(() => { host.chat.splice(0, 1); });
    await assert.rejects(applyBranchUnit(fetchImpl, host, characterKey, chatId, [changeFor('user-message', 'old', 'cleaned')]), /跳过内存同步/);
    assert.deepEqual(host.chat, [neighbor]);
    assert.equal(neighbor.mes, 'neighbor');
});

test('chat save requires message identity even when a replacement has the same frozen text', async t => {
    const target = { is_user: true, mes: 'old' };
    const { host } = harness(t, [target]);
    const replacement = { is_user: true, mes: 'old' };
    const { fetchImpl } = savingFetch(() => { host.chat[0] = replacement; });
    await assert.rejects(applyBranchUnit(fetchImpl, host, characterKey, chatId, [changeFor('user-message', 'old', 'cleaned')]), /跳过内存同步/);
    assert.equal(replacement.mes, 'old');
});

for (const form of ['string', 'object']) {
    test(`${form} swipe selected during save supplies its own new current text`, async t => {
        const right = form === 'object' ? { mes: 'right', custom: 'keep' } : 'right';
        const message = { is_user: false, mes: 'left', swipe_id: 0, swipes: ['left', right] };
        const { host } = harness(t, [message]);
        const { fetchImpl, saves } = savingFetch(() => { message.swipe_id = 1; message.mes = 'right'; });
        await applyBranchUnit(fetchImpl, host, characterKey, chatId, [changeFor('assistant-swipe', 'right', 'right cleaned', { swipeIndex: 1 })]);
        assert.equal(saves[0][1].mes, 'left');
        assert.equal(message.mes, 'right cleaned');
        assert.equal(message.swipe_id, 1);
        assert.equal(form === 'object' ? message.swipes[1].mes : message.swipes[1], 'right cleaned');
        if (form === 'object') assert.deepEqual(message.swipes[1], { mes: 'right cleaned', custom: 'keep' });
    });

    test(`${form} current swipe preserves an unsaved live body edit`, async t => {
        const swipe = form === 'object' ? { mes: 'old', custom: 'keep' } : 'old';
        const message = { is_user: false, mes: 'old', swipe_id: 0, swipes: [swipe] };
        const { host } = harness(t, [message]);
        const { fetchImpl } = savingFetch(() => { message.mes = 'edited current body'; });
        await assert.rejects(applyBranchUnit(fetchImpl, host, characterKey, chatId,
            [changeFor('assistant-swipe', 'old', 'cleaned', { swipeIndex: 0 })]), /跳过内存同步/);
        assert.equal(message.mes, 'edited current body');
        assert.equal(form === 'object' ? message.swipes[0].mes : message.swipes[0], 'old');
    });
}

test('object swipes persist with sibling changes and preserve non-text object fields', async t => {
    const message = { is_user: false, mes: 'old', swipe_id: 0, swipes: [{ mes: 'old', custom: { value: 7 } }] };
    const user = { is_user: true, mes: 'other old' };
    const { host } = harness(t, [message, user]);
    const { fetchImpl, saves } = savingFetch(() => { message.swipes[0].custom.value = 8; });
    const other = changeFor('user-message', 'other old', 'other cleaned', { messageIndex: 2 });
    await applyBranchUnit(fetchImpl, host, characterKey, chatId,
        [changeFor('assistant-swipe', 'old', 'cleaned', { swipeIndex: 0 }), other]);
    assert.deepEqual(saves[0][1].swipes[0], { mes: 'cleaned', custom: { value: 7 } });
    assert.equal(saves[0][2].mes, 'other cleaned');
    assert.deepEqual(message.swipes[0], { mes: 'cleaned', custom: { value: 8 } });
    assert.equal(message.mes, 'cleaned');
    assert.equal(user.mes, 'other cleaned');
});

test('chat opened during save with an extra host runtime field is synchronized at completion', async t => {
    const message = { is_user: true, mes: 'old', send_date: 'fixture-date' };
    const branch = [{ chat_metadata: {} }, message];
    const { host } = harness(t);
    host.chatId = 'another';
    const { fetchImpl } = savingFetch(() => {
        host.chatId = chatId;
        host.chat = [{ ...structuredClone(message), hostRuntime: { loaded: true } }];
    }, branch);
    await applyBranchUnit(fetchImpl, host, characterKey, chatId, [changeFor('user-message', 'old', 'cleaned')]);
    assert.equal(host.chat[0].mes, 'cleaned');
    assert.deepEqual(host.chat[0].hostRuntime, { loaded: true });
});

const alreadyReviewedKinds = {
    'user-message': {
        create: () => ({ is_user: true, mes: 'old' }),
        change: () => changeFor('user-message', 'old', 'cleaned'),
        markCleaned: message => { message.mes = 'cleaned'; },
    },
    'assistant main': {
        create: () => ({ is_user: false, mes: 'old' }),
        change: () => changeFor('assistant-swipe', 'old', 'cleaned', { branch: 'main' }),
        markCleaned: message => { message.mes = 'cleaned'; },
    },
    'string swipe': {
        create: () => ({ is_user: false, mes: 'old', swipe_id: 0, swipes: ['old'] }),
        change: () => changeFor('assistant-swipe', 'old', 'cleaned', { swipeIndex: 0 }),
        markCleaned: message => { message.mes = 'cleaned'; message.swipes[0] = 'cleaned'; },
    },
    'object swipe': {
        create: () => ({ is_user: false, mes: 'old', swipe_id: 0, swipes: [{ mes: 'old', custom: { value: 7 } }] }),
        change: () => changeFor('assistant-swipe', 'old', 'cleaned', { swipeIndex: 0 }),
        markCleaned: message => { message.mes = 'cleaned'; message.swipes[0].mes = 'cleaned'; },
    },
};
for (const openInitially of [true, false]) {
    for (const [kind, fixture] of Object.entries(alreadyReviewedKinds)) {
        test(`${openInitially ? 'open' : 'newly opened'} chat already holding the reviewed ${kind} text synchronizes without a conflict`, async t => {
            const message = fixture.create();
            const { host } = harness(t, openInitially ? [message] : []);
            if (!openInitially) host.chatId = 'another';
            const { fetchImpl } = savingFetch(() => {
                if (openInitially) {
                    fixture.markCleaned(message);
                    return;
                }
                const opened = { ...structuredClone(message), hostRuntime: { loaded: true } };
                fixture.markCleaned(opened);
                host.chatId = chatId;
                host.chat = [opened];
            }, openInitially ? null : [{ chat_metadata: {} }, message]);
            await applyBranchUnit(fetchImpl, host, characterKey, chatId, [fixture.change()]);
            const synced = host.chat[0];
            if (openInitially) assert.equal(synced, message);
            else assert.deepEqual(synced.hostRuntime, { loaded: true });
            assert.equal(synced.mes, 'cleaned');
            if (kind === 'string swipe') assert.equal(synced.swipes[0], 'cleaned');
            if (kind === 'object swipe') assert.deepEqual(synced.swipes[0], { mes: 'cleaned', custom: { value: 7 } });
        });
    }
}

test('newly opened chat keeps an edit that differs from its frozen save source', async t => {
    const branch = [{ chat_metadata: {} }, { is_user: true, mes: 'old' }];
    const { host } = harness(t);
    host.chatId = 'another';
    const { fetchImpl } = savingFetch(() => {
        host.chatId = chatId;
        host.chat = [{ is_user: true, mes: 'opened and edited' }];
    }, branch);
    await assert.rejects(applyBranchUnit(fetchImpl, host, characterKey, chatId, [changeFor('user-message', 'old', 'cleaned')]), /跳过内存同步/);
    assert.equal(host.chat[0].mes, 'opened and edited');
});

test('V1 migration path synchronizes a chat opened during its final save', async t => {
    await initSqlJs({ wasmBinary: await readFile(new URL('../vendor/sql.js/sql-wasm.wasm', import.meta.url)) });
    const state = { sheet_notes: { uid: 'sheet_notes', name: 'notes', sourceData: { ddl: 'CREATE TABLE notes (row_id INTEGER PRIMARY KEY, body TEXT);' },
        content: [['row_id', 'body'], ['1', 'old cell']] } };
    let branch = [{ chat_metadata: { TavernDB_ACU_InternalSheetGuide: { tags: { i: { templateScopeMode: 'chat_override', data: state } } } } },
        { is_user: false, mes: 'old body', TavernDB_ACU_IsolatedData: { i: { _acu_storage_version: 1, _acu_storage_mode: 'checkpoint', independentData: state } } }];
    const { host } = harness(t);
    host.chatId = 'another';
    host.extensionSettings = { __userscripts: { shujuku_v120__userscript_settings_v1: {
        shujuku_v120_profile_v1__i__settings: { skipUpdateFloors: 0 } } } };
    const [cell] = await readLateShujukuV1Cells(branch, { chatId, context: host });
    assert.ok(cell);
    const cellChange = { itemIndex: 1, kind: 'shujuku-cell', storageProtocol: 'v1', originalText: cell.originalText, reviewedText: 'cleaned cell',
        locator: { characterKey, chatId, isolationKey: cell.isolationKey, sheetKey: cell.sheetKey, rowId: cell.rowId, columnKey: cell.columnKey } };
    let saveCount = 0;
    const fetchImpl = async (url, options) => {
        if (url === '/api/chats/get') return jsonResponse(branch);
        assert.equal(url, '/api/chats/save');
        if (++saveCount === 2) {
            host.chatId = chatId;
            host.chat = structuredClone(branch.slice(1));
            host.chatMetadata = structuredClone(branch[0].chat_metadata);
        }
        branch = JSON.parse(options.body).chat;
        return jsonResponse({ ok: true });
    };
    await applyBranchUnit(fetchImpl, host, characterKey, chatId,
        [changeFor('assistant-swipe', 'old body', 'cleaned body', { branch: 'main' }), cellChange]);
    assert.equal(saveCount, 2);
    assert.equal(host.chat[0].mes, 'cleaned body');
    assert.deepEqual(host.chat[0].TavernDB_ACU_IsolatedData, branch[1].TavernDB_ACU_IsolatedData);
});

test('overlapping Program-projected AI targets fail safely and retain the Program-only candidate', async t => {
    harness(t);
    const previousRouter = globalThis.CultivationRuleRouter;
    globalThis.CultivationRuleRouter = {};
    t.after(() => { globalThis.CultivationRuleRouter = previousRouter; });
    const input = { processingMode: 'program-ai', messageAiScope: 'whole-message', processingSemantics: {},
        preset: { aiRewrite: {}, rules: [{ name: 'Fixture', enabled: true, subRules: [
            { enabled: true, mode: 'text', rewriteMode: 'ai', targets: ['Bad', 'Ugly'], replacements: [''], aiPromptTemplate: 'Rewrite neutrally.' },
            { enabled: true, mode: 'text', rewriteMode: 'program', targets: ['Bad. Ugly.'], replacements: ['Merged.'] },
        ] }] }, aiConnection: { baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture-key', model: 'fixture-model' } };
    const contentItems = [{ kind: 'user-message', originalText: 'Bad. Ugly.', programEligible: true, aiEligible: true }];
    const scanResult = await scanDeepCleanContentItems(input, contentItems);
    const programProposedResults = processDeepCleanProgramCandidates(input, contentItems, scanResult);
    const run = { input, contentItems, scanResult, programProposedResults };
    run.aiRequestPlan = planDeepCleanAiRequests(run);
    const [requestItem] = run.aiRequestPlan.requests[0].requestItems;
    assert.equal(requestItem.rewriteItems.length, 2);
    assert.deepEqual(requestItem.rewriteItems.map(item => [item.relativeStart, item.text]), [[0, 'Merged.'], [0, 'Merged.']]);
    const reply = Object.fromEntries(requestItem.rewriteItems.map((item, index) => [item.id, index ? 'BBBBBBBBBB' : 'AAAAAAAAAA']));
    globalThis.fetch = async () => jsonResponse({ choices: [{ message: { content: JSON.stringify(reply) } }] });
    const result = await executeDeepCleanAiRequests(run);
    assert.deepEqual(result.aiFailedItemIndexes, [0]);
    assert.deepEqual(result.aiProposedResults, []);
    assert.equal(result.programProposedResults[0].programCandidate, 'Merged.');
});

test('adjacent AI target ranges still apply without being classified as overlapping', async t => {
    harness(t);
    const previousRouter = globalThis.CultivationRuleRouter;
    globalThis.CultivationRuleRouter = {};
    t.after(() => { globalThis.CultivationRuleRouter = previousRouter; });
    const rewriteItems = [{ id: 'item-0-hit-1', segmentIndex: 0, relativeStart: 0, start: 0, end: 2, text: 'aa', matches: [] },
        { id: 'item-0-hit-2', segmentIndex: 0, relativeStart: 2, start: 2, end: 4, text: 'bb', matches: [] }];
    const requestItem = { itemIndex: 0, requestSource: 'aabb', sourceSegments: [{ start: 0, end: 4 }], rewriteItems };
    const run = { input: { preset: { aiRewrite: {} }, processingSemantics: {},
        aiConnection: { baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture-key', model: 'fixture-model' } },
        contentItems: [{ originalText: 'aabb' }], programProposedResults: [], aiRequestPlan: { requests: [{ requestItems: [requestItem] }] } };
    globalThis.fetch = async () => jsonResponse({ choices: [{ message: { content: JSON.stringify({ 'item-0-hit-1': 'AA', 'item-0-hit-2': 'BB' }) } }] });
    const result = await executeDeepCleanAiRequests(run);
    assert.deepEqual(result.aiFailedItemIndexes, []);
    assert.equal(result.aiProposedResults[0].aiCandidate, 'AABB');
});

function domHarness(t) {
    const previous = Object.fromEntries(['$', 'document', 'HTMLElement', 'Worker'].map(key => [key, globalThis[key]]));
    const handlers = new Map();
    const nodes = new Map();
    const editors = [];
    const workers = [];
    globalThis.document = { querySelector: () => null, getElementById: () => null };
    globalThis.HTMLElement = class {};
    globalThis.Worker = class {
        constructor() { workers.push(this); }
        postMessage(payload) { this.payload = payload; }
        terminate() { this.terminated = true; }
        complete() {
            const result = this.payload.pairs.map(({ oldText, newText }) => [
                { type: 'delete', text: oldText }, { type: 'insert', text: newText }]);
            this.onmessage({ data: { result } });
        }
    };
    const wrap = elements => {
        const api = { length: elements.length,
            off() { return api; }, on(event, selector, handler) { handlers.set(`${event}:${selector}`, handler); return api; },
            attr(name, value) {
                if (value === undefined) return elements[0]?.attrs?.[name];
                elements.forEach(element => { (element.attrs ||= {})[name] = value; });
                return api;
            },
            prop(name, value) {
                if (value === undefined) return elements[0]?.[name];
                elements.forEach(element => { element[name] = value; });
                return api;
            },
            val(value) { if (value === undefined) return elements[0]?.value || ''; elements.forEach(element => { element.value = value; }); return api; },
            html(value) { elements.forEach(element => { element.innerHTML = value; }); return api; },
            text(value) { elements.forEach(element => { element.textContent = value; }); return api; },
            addClass() { return api; }, removeClass() { return api; }, toggleClass() { return api; },
        };
        return api;
    };
    globalThis.$ = selector => {
        if (typeof selector !== 'string') return wrap([selector]);
        if (selector.startsWith('#blai-deep-clean-content ') && selector.includes('[contenteditable')) {
            const required = selector.match(/\[contenteditable="([^"]+)"\]/)?.[1];
            return wrap(editors.filter(editor => selector.includes(':not(')
                ? editor.attrs.contenteditable !== 'false'
                : !required || editor.attrs.contenteditable === required));
        }
        if (!nodes.has(selector)) nodes.set(selector, { attrs: {} });
        return wrap([nodes.get(selector)]);
    };
    t.after(() => { for (const [key, value] of Object.entries(previous)) globalThis[key] = value; });
    bindDeepCleanEvents();
    return { workers, editors,
        element: attrs => ({ attrs, classList: { contains: () => false } }),
        fire(event, selector, element = { attrs: {} }) {
            const handler = handlers.get(`${event}:${selector}`);
            assert.equal(typeof handler, 'function', selector);
            return handler.call(element, { preventDefault() {} });
        },
    };
}
function reviewFixture() {
    const session = { currentItemIndex: 0, reviewItemIndexes: [0, 1], viewMode: 'review',
        processedRun: { contentItems: [{ kind: 'user-message', originalText: 'old0', locator: {} }, { kind: 'user-message', originalText: 'old1', locator: {} }] },
        reviewItems: [0, 1].map(itemIndex => ({ itemIndex, blocks: [{ type: 'diff', active: 'new',
            oldRuns: [{ source: 'baseline', text: `old${itemIndex}` }], newRuns: [{ source: 'baseline', text: `new${itemIndex}` }] }] })) };
    const lifecycle = { currentReviewSession: session, stopRequested: false, lookahead: null };
    deepCleanRuntimeState.deepCleanPhase = 'review';
    deepCleanRuntimeState.deepCleanSelection = lifecycle;
    return session;
}

test('queued old-item branch selection cannot mutate the next review item after navigation', async t => {
    harness(t);
    const dom = domHarness(t);
    const session = reviewFixture();
    const editing = setDeepCleanReviewBlockText(session, 0, 0, 'edited0');
    const navigation = dom.fire('click', '[data-deep-clean-review-nav]', dom.element({ 'data-deep-clean-review-nav': 'next' }));
    dom.fire('click', '[data-deep-clean-review-block-branch]', dom.element({
        'data-deep-clean-review-block-index': '0', 'data-deep-clean-review-block-branch': 'old' }));
    dom.workers[0].complete();
    await editing;
    await navigation;
    assert.equal(session.currentItemIndex, 1);
    assert.equal(resolveDeepCleanReviewedText(session, 1), 'new1');
    assert.equal(resolveDeepCleanReviewedText(session, 0), 'edited0');
});

test('Apply synchronously locks plaintext-only editors before awaiting pending comparisons', async t => {
    harness(t);
    const dom = domHarness(t);
    const session = reviewFixture();
    const editor = { attrs: { contenteditable: 'plaintext-only' } };
    dom.editors.push(editor);
    const editing = setDeepCleanReviewBlockText(session, 0, 0, 'edited0');
    const applying = dom.fire('click', '#blai-deep-clean-apply');
    assert.equal(editor.attrs.contenteditable, 'false');
    requestDeepCleanStop();
    await editing;
    await applying;
});

test('late finalizer of a stopped scan cannot stop a newer Initial Selection', async t => {
    harness(t);
    const readStarted = deferred();
    const readFinished = deferred();
    globalThis.fetch = async url => {
        if (url === '/api/avatars/get' || url === '/api/characters/chats') return jsonResponse([]);
        assert.equal(url, '/api/characters/get');
        readStarted.resolve();
        return readFinished.promise;
    };
    await startDeepCleanRun();
    setDeepCleanFinalSelection('character', [characterKey]);
    const scanning = runDeepCleanScan();
    await readStarted.promise;
    assert.equal(requestDeepCleanStop(), 'stopped');
    const newerSelection = await startDeepCleanRun();
    readFinished.resolve(jsonResponse({ data: { description: 'old' } }));
    assert.equal(await scanning, null);
    assert.equal(deepCleanRuntimeState.deepCleanPhase, 'initial-selection');
    assert.equal(getDeepCleanInitialSelection(), newerSelection);
});

test('reopening Initial Selection retries a failed inventory request', async t => {
    harness(t);
    const dom = domHarness(t);
    let avatarRequests = 0;
    globalThis.fetch = async url => {
        if (url === '/api/avatars/get') return ++avatarRequests === 1 ? { ok: false } : jsonResponse([]);
        assert.equal(url, '/api/characters/chats');
        return jsonResponse([]);
    };
    await dom.fire('click', '#blai-deep-clean-btn');
    assert.equal(getDeepCleanInitialSelection(), null);
    assert.notEqual(deepCleanRuntimeState.deepCleanPhase, 'initial-selection');
    await dom.fire('click', '#blai-deep-clean-btn');
    assert.equal(avatarRequests, 2);
    assert.ok(getDeepCleanInitialSelection());
    assert.equal(deepCleanRuntimeState.deepCleanPhase, 'initial-selection');
});

test('Luker saves consecutive batches with the latest acknowledged integrity and clears old display caches', async t => {
    const message = { is_user: false, mes: 'a', swipe_id: 0, swipes: ['a','other'], extra: { display_text: 'a' },
        swipe_info: [{ extra: { display_text: 'a' } }, { extra: { display_text: 'other' } }] };
    const { host } = harness(t, [message]);
    host.chatMetadata.integrity = 'r0';
    const payloads = [];
    const save = async (url, options) => {
        assert.equal(url, '/api/chats/save');
        const { chat, force } = JSON.parse(options.body);
        assert.equal(force, false);
        assert.equal(chat[0].chat_metadata.integrity, 'r' + payloads.length);
        payloads.push(chat);
        return jsonResponse({ok: true, integrity: 'r' + payloads.length});
    };
    for (const [from,to] of [['a','b'],['b','c']]) {
        await applyBranchUnit(save, host, characterKey, chatId, [changeFor('assistant-swipe', from, to, {swipeIndex:0})]);
    }
    assert.equal(host.chatMetadata.integrity, 'r2');
    for (const m of [message,payloads[0][1],payloads[1][1]]) {
        assert.equal(m.extra.display_text, undefined);
        assert.equal(m.swipe_info[0].extra.display_text, undefined);
        assert.equal(m.swipe_info[1].extra.display_text, 'other');
    }
    assert.equal(message.mes, 'c');
});

test('a copied or edited active swipe with divergent mes never reaches storage', async t => {
    const { host } = harness(t, [{ is_user: false, mes: 'user edit', swipes: ['old'], swipe_id: 0 }]);
    const { fetchImpl, saves } = savingFetch();
    await assert.rejects(applyBranchUnit(fetchImpl, host, characterKey, chatId, [
        changeFor('assistant-swipe','old','new',{swipeIndex:0}),
    ]), /changed after Freeze/);
    assert.equal(saves.length, 0);
    assert.equal(host.chat[0].mes, 'user edit');
});

test('a late batch acknowledgement does not retarget a new chat', async t => {
    const { host } = harness(t, [{is_user:true, mes:'a'}]);
    host.chatMetadata.integrity = 'old';
    await applyBranchUnit(async () => {
        host.chatId = 'new';
        host.chatMetadata = { integrity: 'new' };
        host.chat = [{is_user:true, mes:'a'}];
        return jsonResponse({ok:true, integrity:'old-2'});
    }, host, characterKey, chatId, [changeFor('user-message','a','b')]);
    assert.equal(host.chatMetadata.integrity, 'new');
    assert.equal(host.chat[0].mes, 'a');
});

test('Luker Persona edits test and patch only selected fields without replacing unrelated settings', async t => {
    const { host } = harness(t);
    host.renderLukerTabs = () => {};
    const key = 'p~/1';
    const settings = { theme:'unrelated',user_avatar:key,power_user:{persona_description:'a',persona_descriptions:{[key]:{description:'a'}}}};
    host.powerUserSettings = structuredClone(settings.power_user);
    initAppContext({ getCurrentPersonaIdentity: () => key });
    let writes = 0;
    await applyPersonaUnit(async (url, options) => {
        if(url === '/api/settings/get') return jsonResponse({settings:JSON.stringify(settings)});
        assert.equal(url, '/api/settings/patch');
        const {operations} = JSON.parse(options.body);
        assert.deepEqual(operations.map(op=>op.op),['test','test','replace','test','replace']);
        assert.equal(operations[1].path,'/power_user/persona_descriptions/p~0~11/description');
        assert.ok(!options.body.includes('unrelated'));
        writes++;
        return jsonResponse({result:'ok'});
    }, host, [{locator:{personaKey:key},originalText:'a',reviewedText:'b'}]);
    assert.equal(writes,1);
    assert.equal(host.powerUserSettings.persona_description,'b');
});

test('Deep Clean body-only requests use full-source protection and stable offsets', async t => {
    harness(t);
    const input = { processingMode:'program-ai', messageAiScope:'body', processingSemantics:{
        aiXmlScopeTag:'content',scopeTags:[{startTag:'<think>',endTag:'</think>',enabled:true}],scopeTagMode:'protect',
    },preset:{aiRewrite:{promptTemplate:'{{annotatedSource}}'},rules:[{subRules:[
        {targets:['极其'],rewriteMode:'ai',mode:'text',enabled:true},
    ]}]}};
    const text='<think><content>极其保密。</content></think>不发送<content><UpdateVariable>变量</UpdateVariable>极其公开。</content>';
    const contentItems=[{kind:'assistant-swipe',originalText:text,aiEligible:true,programEligible:true}];
    const scanResult=await scanDeepCleanContentItems(input,contentItems);
    const programProposedResults=processDeepCleanProgramCandidates(input,contentItems,scanResult);
    const run={input,contentItems,scanResult,programProposedResults};
    const [request]=planDeepCleanAiRequests(run).requests;
    const {prompt}=renderDeepCleanAiRequest(run,request);
    assert.doesNotMatch(prompt,/保密|不发送|变量/);
    assert.match(prompt,/极其公开/);
    assert.equal(scanResult.aiHitCount,1);
});

test('Deep Clean whole-message targets contain prose only, even after a Program edit', async t => {
    harness(t);
    const input = { processingMode: 'program-ai', messageAiScope: 'whole-message', processingSemantics: {},
        preset: { aiRewrite: {}, rules: [{ subRules: [
            { mode: 'text', rewriteMode: 'ai', targets: ['极其'] },
            { mode: 'text', rewriteMode: 'program', targets: ['甲'], replacements: ['甲乙'] },
        ] }] } };
    const originalText = '甲<story name="极其">极其清晰</story>';
    const contentItems = [{ kind: 'assistant-swipe', originalText, aiEligible: true, programEligible: true }];
    const scanResult = await scanDeepCleanContentItems(input, contentItems);
    const programProposedResults = processDeepCleanProgramCandidates(input, contentItems, scanResult);
    const plan = planDeepCleanAiRequests({ input, contentItems, scanResult, programProposedResults });
    const [item] = plan.requests[0].requestItems;
    assert.equal(item.requestSource, '甲乙<story name="极其">极其清晰</story>');
    assert.deepEqual(item.rewriteItems.map(t => t.text), ['极其清晰']);
    assert.equal(scanResult.aiHitCount, 1);
});

test('Deep Clean rewrites a whole sentence around quoted terms after a length-changing Program edit', async t => {
    harness(t);
    const previousRouter = globalThis.CultivationRuleRouter;
    globalThis.CultivationRuleRouter = {};
    t.after(() => { globalThis.CultivationRuleRouter = previousRouter; });
    const input = {
        processingMode: 'program-ai', messageAiScope: 'body', processingSemantics: { aiXmlScopeTag: 'content' },
        preset: { aiRewrite: { promptTemplate: '{{annotatedSource}}' }, rules: [{ subRules: [
            { mode: 'text', rewriteMode: 'program', targets: ['甲'], replacements: ['甲乙丙'] },
            { mode: 'text', rewriteMode: 'ai', targets: ['目光落在'], aiPromptTemplate: '改写目光。' },
        ] }] },
        aiConnection: { baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture-key', model: 'fixture-model' },
    };
    const originalText = '外部<content>编号甲。她的目光落在“OFF”上。灯灭了。</content>';
    const contentItems = [{ kind: 'assistant-swipe', originalText, aiEligible: true, programEligible: true }];
    const scanResult = await scanDeepCleanContentItems(input, contentItems);
    const programProposedResults = processDeepCleanProgramCandidates(input, contentItems, scanResult);
    const run = { input, contentItems, scanResult, programProposedResults };
    run.aiRequestPlan = planDeepCleanAiRequests(run);
    const { prompt } = renderDeepCleanAiRequest(run, run.aiRequestPlan.requests[0]);
    assert.match(prompt, /编号甲乙丙。<rewrite_target [^>]+>她的目光落在“OFF”上。<\/rewrite_target>灯灭了。/);
    assert.doesNotMatch(prompt, /外部/);
    assert.ok(prompt.includes('未命中规则的对白逐字保留'));
    globalThis.fetch = async () => jsonResponse({ choices: [{ message: {
        content: JSON.stringify({ 'item-0-hit-1': '她看着“OFF”。' }),
    } }] });
    const result = await executeDeepCleanAiRequests(run);
    assert.deepEqual(result.aiFailedItemIndexes, []);
    assert.equal(result.aiProposedResults[0].aiCandidate, '外部<content>编号甲乙丙。她看着“OFF”。灯灭了。</content>');
    assert.equal(contentItems[0].originalText, originalText);
});

for (const semanticInspection of [false, true]) test('深度净化按变长后的坐标校验对白、排除词和回退，巡检=' + semanticInspection, async t => {
    harness(t);
    const router = globalThis.CultivationRuleRouter;
    globalThis.CultivationRuleRouter = {};
    t.after(() => { globalThis.CultivationRuleRouter = router; });
    const input = {
        processingMode: 'program-ai', messageAiScope: 'body', semanticInspection,
        processingSemantics: { aiXmlScopeTag: 'content' },
        preset: { aiRewrite: {}, semanticRules: [{ id: 's', name: '措辞', instruction: '保持原意' }], rules: [{ subRules: [
            { targets: ['甲'], replacements: ['甲乙丙'] },
            { targets: ['猛地'], textScope: 'dialogue', rewriteMode: 'ai', replacements: ['使劲'] },
            { targets: ['死命'], excludes: ['死命令'], rewriteMode: 'ai', replacements: ['用力'] },
        ] }] },
        aiConnection: { baseUrl: 'https://fixture.invalid/v1', apiKey: 'fixture', model: 'fixture' },
    };
    const originalText = '<content>甲猛地说：“别猛地推。”甲下了死命令，随后死命拉门。</content>';
    const contentItems = [{ kind: 'assistant-swipe', originalText, aiEligible: true, programEligible: true }];
    const scan = await scanDeepCleanContentItems(input, contentItems);
    assert.equal(scan.aiHitCount, 2);
    const run = { input, contentItems, programProposedResults: processDeepCleanProgramCandidates(input, contentItems, scan) };
    run.aiRequestPlan = planDeepCleanAiRequests(run);
    const { prompt } = renderDeepCleanAiRequest(run, run.aiRequestPlan.requests[0]);
    assert.match(prompt, /仅对白/);
    assert.match(prompt, /逐字保留原位置的.*死命令/);
    const respond = async (one, two) => {
        globalThis.fetch = async () => jsonResponse({ choices: [{ message: {
            content: JSON.stringify({ 'item-0-hit-1': one, 'item-0-hit-2': two }),
        } }] });
        const result = await executeDeepCleanAiRequests(run);
        assert.deepEqual(result.aiFailedItemIndexes, []);
        assert.equal(result.ignoredSemanticCount, 1);
        return result.aiProposedResults[0].aiCandidate;
    };
    assert.equal(await respond('甲乙丙说：“别推。”', '甲乙丙下了死命令，随后拉门。'),
        '<content>甲乙丙猛地说：“别猛地推。”甲乙丙下了死命令，随后拉门。</content>');
    assert.equal(await respond('甲乙丙猛地说：“别推。”', '甲乙丙下了严令，随后拉门。'),
        '<content>甲乙丙猛地说：“别推。”甲乙丙下了死命令，随后死命拉门。</content>');
    globalThis.fetch = async () => { throw new Error('offline'); };
    const failed = await executeDeepCleanAiRequests(run);
    assert.equal(failed.programProposedResults[0].programCandidate,
        '<content>甲乙丙猛地说：“别使劲推。”甲乙丙下了死命令，随后用力拉门。</content>');
    assert.equal(contentItems[0].originalText, originalText);
});

test('Program-only Deep Clean does not execute dormant AI deletion candidates', async t => {
    harness(t);
    const input = { processingMode: 'program', processingSemantics: {}, preset: { rules:[{ subRules:[
        { mode:'text', rewriteMode:'ai', targets:['极其'], replacements:[] },
        { mode:'text', rewriteMode:'program', targets:['普通'], replacements:['处理'] },
    ] }] } };
    const contentItems = ['极其清晰。', '极其清晰。普通。'].map(originalText => ({ kind:'persona-description', programEligible:true, originalText }));
    const scan = await scanDeepCleanContentItems(input, contentItems);
    assert.deepEqual(scan.affectedItemIndexes,[1]);
    assert.equal(scan.aiHitCount,0);
    assert.equal(processDeepCleanProgramCandidates(input,contentItems,scan)[0].programCandidate,'极其清晰。处理。');
});

async function inspectionRun(t, texts, settings = {}) {
    harness(t);
    const previousRouter = globalThis.CultivationRuleRouter;
    globalThis.CultivationRuleRouter = {};
    t.after(() => { globalThis.CultivationRuleRouter = previousRouter; });
    const input = {
        processingMode: 'program-ai', messageAiScope: 'body', semanticInspection: true,
        processingSemantics: { aiXmlScopeTag: 'content', aiProtectXmlComments: true },
        preset: {
            aiRewrite: { semanticPromptTemplate: '保留具体事实。', ...settings },
            semanticRules: [{ id: 'mem', name: '记忆比喻', instruction: '去掉记忆收纳比喻。', enabled: true }],
            rules: [{ subRules: [
                { mode: 'text', rewriteMode: 'program', targets: ['编号甲'], replacements: ['编号甲乙丙'] },
                { mode: 'text', rewriteMode: 'ai', targets: ['慢条斯理地'], replacements: [''], aiPromptTemplate: '改写速度。' },
            ] }],
        },
        aiConnection: { baseUrl: 'https://fixture.invalid', apiKey: 'fixture', model: 'model' },
    };
    const contentItems = texts.map(text => ({ kind: 'assistant-swipe', aiEligible: true, programEligible: true,
        ...(typeof text === 'string' ? { originalText: '<content>' + text + '</content>' } : text) }));
    const scanResult = await scanDeepCleanContentItems(input, contentItems);
    const programProposedResults = processDeepCleanProgramCandidates(input, contentItems, scanResult);
    const run = { input, contentItems, scanResult, programProposedResults };
    run.aiRequestPlan = planDeepCleanAiRequests(run);
    return run;
}

test('Deep Clean freezes its own opt-in and only selects the active assistant Swipe in the chosen chat', async t => {
    const { host, settings } = harness(t);
    host.loadWorldInfo = () => assert.fail('No world book was selected');
    settings.aiRewrite = { enabled: true, semanticMode: 'full' };
    settings.presets.Fixture.semanticRules = [{ id: 'r', name: '巡检', instruction: '保留事实。' }];
    globalThis.fetch = async url => {
        if (url === '/api/avatars/get' || url === '/api/characters/chats') return jsonResponse([]);
        assert.equal(url, '/api/chats/get');
        return jsonResponse([{ chat_metadata: {} }, { is_user: true, mes: '<content>用户。</content>' },
            { is_user: false, swipe_id: 1, mes: '<content>当前。</content>', swipes: ['<content>其他。</content>', '<content>当前。</content>'] }]);
    };
    const selection = await startDeepCleanRun();
    setDeepCleanFinalSelection('chat', [selection.inventory.current.chatKey]);
    setDeepCleanLocalOption('processingMode', 'program-ai');
    assert.equal(selection.semanticInspection, false);
    setDeepCleanLocalOption('semanticInspection', 'on');
    const run = await runDeepCleanScan();
    settings.presets.Fixture.semanticRules.length = 0;
    assert.equal(run.input.preset.semanticRules.length, 1);
    assert.deepEqual(run.scanResult.semanticItemIndexes, [2]);
    assert.deepEqual(run.scanResult.affectedItemIndexes, [2]);
    requestDeepCleanStop();
});

test('Deep Clean inspection is opt-in and limited to the selected assistant Swipe, with no changes for {}', async t => {
    const originalText = '<content>普通句子。</content>';
    const run = await inspectionRun(t, [
        '普通句子。', { aiEligible: false, originalText }, { protectionReason: 'ejs', originalText },
        { kind: 'user-message', originalText }, { kind: 'character-description', originalText },
        { kind: 'external-world-book-entry', originalText }, '<!--隐私--> `代码`', { originalText: '正文外。' },
    ]);
    assert.deepEqual(run.scanResult.affectedItemIndexes, [0]);
    assert.deepEqual(run.scanResult.semanticItemIndexes, [0]);
    assert.equal(run.aiRequestPlan.requests.length, 1);
    globalThis.fetch = async () => jsonResponse({ choices: [{ message: { content: '{}' } }] });
    const result = await executeDeepCleanAiRequests(run);
    assert.deepEqual(result.aiFailedItemIndexes, []);
    assert.deepEqual(getDeepCleanReviewItemIndexes({ ...run, ...result }, run.scanResult.affectedItemIndexes), []);
    for (const options of [{ semanticInspection: false }, { processingMode: 'program' },
        { preset: { ...run.input.preset, semanticRules: [] } }]) {
        const scan = await scanDeepCleanContentItems({ ...run.input, ...options }, run.contentItems);
        assert.deepEqual(scan.affectedItemIndexes, []);
    }
});

test('Deep Clean reviews a single projected result, omits hidden data and leaves omitted or unauthorized sentences alone', async t => {
    const originalText = '外部<content>编号甲。她慢条斯理地转动钥匙。她把记忆收进抽屉。灯亮了。<!--隐私-->`代码`<UpdateVariable>变量</UpdateVariable></content>';
    const run = await inspectionRun(t, [{ originalText }]);
    assert.equal(run.aiRequestPlan.requests.length, 1);
    const { prompt } = renderDeepCleanAiRequest(run, run.aiRequestPlan.requests[0]);
    assert.match(prompt, /保留具体事实。/);
    assert.match(prompt, /<s id="item-0-s1">编号甲乙丙。/);
    assert.match(prompt, /<s id="item-0-s3">她把记忆收进抽屉。/);
    assert.doesNotMatch(prompt.split('<source>').at(-1).split('</source>')[0], /外部|隐私|代码|变量/);
    const reply = { 'item-0-hit-1': '她转动钥匙。', 'item-0-s3': { ruleId: 'mem', text: '她记住了。' },
        'item-1-s4': { ruleId: 'mem', text: '越权' }, 'item-0-s4': { ruleId: 'unknown', text: '无效' } };
    globalThis.fetch = async () => jsonResponse({ choices: [{ message: { content: JSON.stringify(reply) } }] });
    const result = await executeDeepCleanAiRequests(run);
    assert.deepEqual(result.aiFailedItemIndexes, []);
    assert.equal(result.ignoredSemanticCount, 2);
    assert.deepEqual(result.aiProposedResults, [{ itemIndex: 0, semanticNames: ['记忆比喻'],
        aiCandidate: originalText.replace('编号甲', '编号甲乙丙').replace('慢条斯理地', '').replace('把记忆收进抽屉', '记住了') }]);
    assert.deepEqual(getDeepCleanReviewItemIndexes({ ...run, ...result }), [0]);
    assert.equal(run.contentItems[0].originalText, originalText);
});

for (const count of [8, 9, 20]) test(`Deep Clean applies all ${count} optional edits across windows`, async t => {
    const text = '她慢条斯理地开门。' + ('甲'.repeat(215) + '。').repeat(count);
    const run = await inspectionRun(t, [text], { maxContextChars: 1000 });
    const { requests } = run.aiRequestPlan;
    assert.ok(requests.length >= 2);
    let calls = 0;
    globalThis.fetch = async () => {
        const { rewriteItems } = requests[calls++].requestItems[0];
        const reply = Object.fromEntries(rewriteItems.map(item => [item.id, item.semantic ? { ruleId: 'mem', text: '乙。' } : '她开门。']));
        return jsonResponse({ choices: [{ message: { content: JSON.stringify(reply) } }] });
    };
    const result = await executeDeepCleanAiRequests(run);
    assert.equal(calls, requests.length);
    assert.equal(result.aiProposedResults.length, 1);
    assert.equal(result.ignoredSemanticCount, 0);
    const expected = '她开门。' + '乙。'.repeat(count);
    assert.equal(result.aiProposedResults[0].aiCandidate, '<content>' + expected + '</content>');
});

test('Deep Clean guards dialogue and the full editable body separately for each reply after all windows', async t => {
    const long = '赘'.repeat(610) + '。';
    const hidden = '<!--“注释-->`代码`<UpdateVariable>变量</UpdateVariable>';
    const originalText = '标题<content>' + long + hidden + '</content><content>' + long + '</content>尾注';
    const speech = '她说：「停下！」';
    const run = await inspectionRun(t, [{ originalText }, long + hidden + speech + long, '编号甲。赘述。', '她慢条斯理地说：“走。”赘述。'],
        { maxContextChars: 1000 });
    const { requests } = run.aiRequestPlan;
    assert.ok(requests.length >= 6);
    let calls = 0;
    globalThis.fetch = async () => {
        const { rewriteItems } = requests[calls++].requestItems[0];
        const reply = Object.fromEntries(rewriteItems.filter(item => !item.text.includes('编号甲'))
            .map(item => [item.id, item.semantic ? { ruleId: 'mem', text: '' } : '']));
        return jsonResponse({ choices: [{ message: { content: JSON.stringify(reply) } }] });
    };
    const result = await executeDeepCleanAiRequests(run);
    assert.equal(calls, requests.length);
    assert.deepEqual(result.aiFailedItemIndexes, []);
    assert.equal(result.ignoredSemanticCount, 4);
    assert.deepEqual(result.aiProposedResults, [hidden + speech, '编号甲乙丙。', '她慢条斯理地说：“走。”']
        .map((body, index) => ({ itemIndex: index + 1, aiCandidate: '<content>' + body + '</content>', semanticNames: ['记忆比喻'] })));
    assert.deepEqual(getDeepCleanReviewItemIndexes({ ...run, ...result }), [1, 2, 3]);
    assert.equal(run.contentItems[0].originalText, originalText);
});

test('Deep Clean skips an oversized sentence and inspects both sides', async t => {
    const run = await inspectionRun(t, ['甲。慢条斯理地' + '长'.repeat(1050) + '。乙。'], { maxContextChars: 1000 });
    assert.deepEqual(run.aiRequestPlan.oversizedItemIndexes, [0]);
    const windows = run.aiRequestPlan.requests.map(request => request.requestItems[0].rewriteItems);
    assert.deepEqual(windows.map(items => items.map(item => item.text)), [['甲。'], ['乙。']]);
    globalThis.fetch = async () => jsonResponse({ choices: [{ message: { content: '{}' } }] });
    const result = await executeDeepCleanAiRequests(run);
    assert.deepEqual(getDeepCleanReviewItemIndexes({ ...run, ...result }), []);
});

test('Deep Clean combines valid windows and failed required-target fallback without moving any other sentence', async t => {
    const run = await inspectionRun(t, ['她慢条斯理地开门。' + '长'.repeat(986) + '。她把记忆收进抽屉。'], { maxContextChars: 1000 });
    assert.equal(run.aiRequestPlan.requests.length, 2);
    let sent = 0;
    globalThis.fetch = async () => jsonResponse({ choices: [{ message: { content: sent++
        ? '{"item-0-s3":{"ruleId":"mem","text":"她记住了。"}}' : '{}' } }] });
    const result = await executeDeepCleanAiRequests(run);
    assert.equal(sent, 2);
    assert.deepEqual(result.aiFailedRequestIndexes, [0]);
    assert.equal(result.aiProposedResults[0].aiCandidate, '<content>她开门。' + '长'.repeat(986) + '。她记住了。</content>');
});

test('Deep Clean splits on rendered prompt length, keeping every sentence exactly once', async t => {
    const count = 1100;
    const run = await inspectionRun(t, [('甲'.repeat(29) + '。').repeat(count)], { maxContextChars: 40000 });
    const { requests, oversizedItemIndexes } = run.aiRequestPlan;
    assert.ok(requests.length > 1);
    assert.deepEqual(oversizedItemIndexes, []);
    assert.ok(requests.every(request => renderDeepCleanAiRequest(run, request).prompt.length <= 50000));
    const ids = requests.flatMap(request => request.requestItems[0].rewriteItems.map(item => item.id));
    assert.equal(ids.length, count);
    assert.equal(new Set(ids).size, count);
});

test('stop cancels only the active Deep Clean generation without proposing a fallback', async t => {
    harness(t);
    const controller = new AbortController(), previous = globalThis.TavernHelper;
    const stopped = [];
    let requested;
    globalThis.TavernHelper = {
        generateRaw(config) { requested = config.generation_id; return new Promise(() => {}); },
        stopGenerationById(id) { stopped.push(id); },
    };
    t.after(() => { globalThis.TavernHelper = previous; });
    const run = { input: { preset: {aiRewrite:{}}, aiConnection:{ baseUrl:'https://fixture.invalid', apiKey:'fixture', model:'x' } },
        contentItems: [], programProposedResults: [], aiRequestPlan: {requests:[{requestItems:[]}]} };
    const pending = executeDeepCleanAiRequests(run, {signal:controller.signal});
    assert.match(requested, /^veridis-deep-clean-/);
    controller.abort();
    const result = await pending;
    assert.ok(result.stopped);
    assert.deepEqual(stopped,[requested]);
    assert.deepEqual(result.aiFailedItemIndexes,[]);
});
