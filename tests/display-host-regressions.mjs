import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { getAppContext, initAppContext } from '../src/host/appContext.js';
import { defaultSettings, extensionName } from '../src/settings/defaults.js';
import { cleanseMessageDataAtIndex, performIncrementalCleanse } from '../src/chat/cleanse.js';
import { queueIncrementalChatSave, saveCurrentChatNow } from '../src/chat/persistence.js';
import { markRegexDirty } from '../src/rules/state.js';
import { beginAtomicMessageDisplaySwap, getMessageDomNode, resolveMessageIndexFromDomNode } from '../src/dom/message.js';
import { bindHostLifecycleEvents, initRealtimeInterceptor } from '../src/host/lifecycleEvents.js';
import { generationLifecycle } from '../src/host/generationLifecycle.js';
import { streamingRuntimeState } from '../src/host/streamingState.js';
import { createRetryableBoot } from '../src/host/boot.js';

const globalKeys = ['document', 'window', '$', 'CultivationRuleRouter', 'getComputedStyle', 'setInterval', 'MutationObserver'];
let previousGlobals, previousContext, settings, host, refreshes, windowListeners;

beforeEach(() => {
    previousGlobals = new Map(globalKeys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    previousContext = { ...getAppContext() };
    globalThis.document = {
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        documentElement: { setAttribute() {} },
    };
    windowListeners = [];
    globalThis.window = {
        addEventListener(type, listener, options) {
            windowListeners.push({ type, listener, options });
        },
    };
    globalThis.$ = () => ({ length: 0 });
    globalThis.CultivationRuleRouter = {};
    globalThis.getComputedStyle = () => ({ zIndex: 'auto' });
    settings = structuredClone(defaultSettings);
    Object.assign(settings, {
        logLevel: 0,
        diffTrackedMessageLimit: 20,
        scopeTagMode: 'protect',
        scopeTags: [],
        rules: [{ name: '显示缓存回归', enabled: true, subRules: [
            { enabled: true, mode: 'text', rewriteMode: 'program', targets: ['old'], replacements: ['new'] },
        ] }],
    });
    refreshes = [];
    const chat = [];
    host = {
        chat,
        chatId: 'display-host-fixture',
        updateMessageBlock(index, message) { refreshes.push({ index, message }); },
    };
    initAppContext({
        chat,
        extension_settings: { [extensionName]: settings },
        saveSettingsDebounced() {},
        saveChat: async () => {},
        getSillyTavernContext: () => host,
        eventSource: null,
        event_types: {},
    });
    generationLifecycle.cancelActive('display-host-fixture');
    streamingRuntimeState.isStreamingGeneration = false;
    markRegexDirty();
});

afterEach(() => {
    generationLifecycle.cancelActive('display-host-fixture');
    streamingRuntimeState.isStreamingGeneration = false;
    initAppContext(previousContext);
    markRegexDirty();
    for (const [key, descriptor] of previousGlobals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
    }
});

function setChat(chat) {
    host.chat = chat;
    initAppContext({ chat });
}

test('explicit saves capture the active chat immediately and consume the pending timer', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const saved = [];
    host.saveChat = () => saved.push([host.chatId, host.chat[0].mes]);
    setChat([{ mes: '原文' }]);
    queueIncrementalChatSave();
    const save = saveCurrentChatNow();
    host.chatId = 'other-chat';
    host.chat.splice(0, 1, { mes: '另一段聊天' });
    await save;
    t.mock.timers.tick(1200);
    assert.deepEqual(saved, [['display-host-fixture', '原文']]);
});

test('background saves still coalesce until a pending host write finishes', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let release, count = 0;
    host.saveChat = () => ++count === 1 ? new Promise(resolve => { release = resolve; }) : undefined;
    const pending = saveCurrentChatNow();
    queueIncrementalChatSave();
    queueIncrementalChatSave();
    t.mock.timers.tick(600);
    assert.equal(count, 1);
    release();
    await pending;
    t.mock.timers.tick(600);
    assert.equal(count, 2);
});

function messageNode(attributes = {}) {
    const attrs = new Map(Object.entries(attributes).filter(([, value]) => value !== null));
    return {
        nodeType: 1,
        isConnected: true,
        style: { visibility: '', minHeight: '' },
        attributes: attrs,
        matches: selector => selector === '.mes',
        getAttribute: name => attrs.has(name) ? attrs.get(name) : null,
        setAttribute(name, value) { attrs.set(name, String(value)); },
        removeAttribute(name) { attrs.delete(name); },
        querySelector: () => null,
        querySelectorAll: () => [],
        getBoundingClientRect: () => ({ top: 10, left: 20, width: 300, height: 48 }),
    };
}

function installMessageDom(nodes) {
    const snapshots = [];
    const bodyChildren = [];
    const chat = {
        querySelector(selector) {
            const match = /^\.mes\[([^=]+)="([^"]+)"\]$/.exec(selector);
            return match ? nodes.find(node => node.getAttribute(match[1]) === match[2]) || null : null;
        },
        querySelectorAll: selector => selector === '.mes' ? nodes : [],
    };
    for (const node of nodes) {
        node.cloneNode = () => {
            const snapshot = messageNode(Object.fromEntries(node.attributes));
            snapshot.style = { ...node.style };
            snapshot.removals = 0;
            snapshot.remove = () => {
                snapshot.removals++;
                snapshot.isConnected = false;
                const index = bodyChildren.indexOf(snapshot);
                if (index >= 0) bodyChildren.splice(index, 1);
            };
            snapshots.push(snapshot);
            return snapshot;
        };
    }
    globalThis.document = {
        getElementById: id => id === 'chat' ? chat : null,
        querySelector: () => null,
        querySelectorAll: () => [],
        documentElement: { setAttribute() {} },
        body: { appendChild(snapshot) { bodyChildren.push(snapshot); return snapshot; } },
    };
    return { snapshots, bodyChildren };
}

for (const kind of ['string', 'object']) {
    test(`Program 净化清除消息与 ${kind} swipe 的旧显示缓存并刷新宿主`, async (t) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const msg = {
            is_user: false,
            mes: 'AoldB',
            swipe_id: 1,
            swipes: ['其他分支', kind === 'object' ? { mes: 'AoldB', custom: '保留' } : 'AoldB'],
            extra: { display_text: 'AoldB', custom: '保留' },
            swipe_info: [{ extra: { display_text: '其他分支' } }, { extra: { display_text: 'AoldB', custom: '保留' } }],
        };
        setChat([msg]);
        try {
            const result = performIncrementalCleanse(0);
            assert.equal(msg.mes, 'AnewB');
            assert.equal(kind === 'object' ? msg.swipes[1].mes : msg.swipes[1], 'AnewB');
            assert.equal(Object.hasOwn(msg.extra, 'display_text'), false);
            assert.equal(Object.hasOwn(msg.swipe_info[1].extra, 'display_text'), false);
            assert.deepEqual(msg.extra, { custom: '保留' });
            assert.deepEqual(msg.swipe_info[1].extra, msg.extra);
            assert.notEqual(msg.swipe_info[1].extra, msg.extra);
            assert.equal(msg.swipes[0], '其他分支');
            assert.deepEqual(msg.swipe_info[0], { extra: { display_text: '其他分支' } });
            if (kind === 'object') assert.equal(msg.swipes[1].custom, '保留');
            assert.equal(result.dataChanged, true);
            assert.equal(result.messageTextChanged, true);
            assert.equal(result.displayedContentChanged, true);
            assert.equal(result.beforeText, 'AoldB');
            assert.equal(result.afterText, 'AnewB');
            assert.deepEqual(refreshes, [{ index: 0, message: msg }]);
        } finally {
            t.mock.timers.runAll();
            await Promise.resolve();
        }
    });
}

test('Program 未改变正文时保留消息与当前 swipe 的显示缓存', () => {
    const msg = {
        is_user: false,
        mes: 'AnewB',
        swipe_id: 0,
        swipes: ['AnewB'],
        extra: { display_text: '宿主显示缓存' },
        swipe_info: [{ extra: { display_text: '分支显示缓存' } }],
    };
    const swipeExtra = msg.swipe_info[0].extra;
    setChat([msg]);
    cleanseMessageDataAtIndex(0);
    assert.equal(msg.extra.display_text, '宿主显示缓存');
    assert.equal(msg.swipe_info[0].extra, swipeExtra);
    assert.equal(swipeExtra.display_text, '分支显示缓存');
});

const indexAttributes = ['mesid', 'data-mesid', 'messageid', 'data-message-id'];
for (const [blankName, blank] of [['缺失', null], ['空值', ''], ['空白', ' \t\n ']]) {
    for (const attribute of indexAttributes) {
        test(`${attribute} 消息索引跳过此前${blankName}属性`, () => {
            const attrs = Object.fromEntries(indexAttributes.map(name => [name, blank]));
            attrs[attribute] = '7';
            const node = messageNode(attrs);
            installMessageDom([node]);
            assert.equal(resolveMessageIndexFromDomNode(node), 7);
            assert.equal(resolveMessageIndexFromDomNode({ nodeType: 1, closest: () => node }), 7);
            assert.equal(getMessageDomNode(7), node);
        });
    }
    test(`消息索引属性全部${blankName}时按 DOM 顺序回退`, () => {
        const node = messageNode(Object.fromEntries(indexAttributes.map(name => [name, blank])));
        installMessageDom([messageNode(), messageNode(), node]);
        assert.equal(resolveMessageIndexFromDomNode(node), 2);
        assert.equal(getMessageDomNode(2), node);
    });
}

test('消息索引属性均不是有效非负整数时按 DOM 顺序回退', () => {
    const node = messageNode({ mesid: 'invalid', 'data-mesid': '-1', messageid: '1.5', 'data-message-id': 'Infinity' });
    installMessageDom([messageNode(), node]);
    assert.equal(resolveMessageIndexFromDomNode(node), 1);
    assert.equal(getMessageDomNode(1), node);
});

for (const order of [[0, 1], [1, 0]]) {
    for (const initial of [{ visibility: '', minHeight: '' }, { visibility: 'collapse', minHeight: '19px' }]) {
        test(`重叠原子交换按 ${order.join('→')} 释放且恢复初始样式 ${JSON.stringify(initial)}`, () => {
            const node = messageNode({ mesid: '0', id: 'message-0' });
            Object.assign(node.style, initial);
            const { snapshots, bodyChildren } = installMessageDom([node]);
            const swaps = [beginAtomicMessageDisplaySwap(0), beginAtomicMessageDisplaySwap(0)];
            assert.ok(swaps.every(Boolean));
            assert.equal(node.style.visibility, 'hidden');
            assert.equal(node.style.minHeight, '48px');
            assert.equal(bodyChildren.length, 2);
            for (const snapshot of snapshots) {
                assert.equal(snapshot.getAttribute('id'), null);
                assert.equal(snapshot.getAttribute('mesid'), null);
                assert.equal(snapshot.getAttribute('data-blai-atomic-message-snapshot'), 'true');
                assert.equal(snapshot.style.visibility, 'visible');
            }
            swaps[order[0]].release();
            assert.equal(snapshots[order[0]].removals, 1);
            assert.equal(snapshots[order[1]].removals, 0);
            assert.equal(bodyChildren.length, 1);
            assert.equal(node.style.visibility, 'hidden');
            assert.equal(node.style.minHeight, '48px');
            swaps[order[0]].release();
            assert.equal(bodyChildren.length, 1);
            assert.equal(snapshots[order[0]].removals, 1);
            assert.equal(node.style.visibility, 'hidden');
            swaps[order[1]].release();
            assert.equal(bodyChildren.length, 0);
            assert.equal(node.style.visibility, initial.visibility);
            assert.equal(node.style.minHeight, initial.minHeight);
            swaps[order[1]].release();
            assert.deepEqual(snapshots.map(snapshot => snapshot.removals), [1, 1]);
            assert.equal(node.style.visibility, initial.visibility);
            assert.equal(node.style.minHeight, initial.minHeight);

            Object.assign(node.style, { visibility: 'visible', minHeight: '9px' });
            const nextSwap = beginAtomicMessageDisplaySwap(0);
            nextSwap.release();
            assert.equal(node.style.visibility, 'visible');
            assert.equal(node.style.minHeight, '9px');
            assert.equal(bodyChildren.length, 0);
            assert.deepEqual(snapshots.map(snapshot => snapshot.removals), [1, 1, 1]);
        });
    }
}

test('不同消息节点的原子交换独立持有和恢复样式', () => {
    const nodes = [messageNode({ mesid: '0' }), messageNode({ mesid: '1' })];
    nodes[0].style.minHeight = '11px';
    nodes[1].style.minHeight = '22px';
    const { bodyChildren } = installMessageDom(nodes);
    const first = beginAtomicMessageDisplaySwap(0);
    const second = beginAtomicMessageDisplaySwap(1);
    first.release();
    assert.equal(nodes[0].style.visibility, '');
    assert.equal(nodes[0].style.minHeight, '11px');
    assert.equal(nodes[1].style.visibility, 'hidden');
    assert.equal(nodes[1].style.minHeight, '48px');
    assert.equal(bodyChildren.length, 1);
    second.release();
    assert.equal(nodes[1].style.visibility, '');
    assert.equal(nodes[1].style.minHeight, '22px');
    assert.equal(bodyChildren.length, 0);
});

function eventSource() {
    const listeners = new Map();
    const list = type => {
        if (!listeners.has(type)) listeners.set(type, []);
        return listeners.get(type);
    };
    return {
        on(type, listener) { list(type).push(listener); },
        makeFirst(type, listener) {
            const current = list(type);
            const index = current.indexOf(listener);
            if (index >= 0) current.splice(index, 1);
            current.unshift(listener);
        },
        makeLast(type, listener) {
            const current = list(type);
            const index = current.indexOf(listener);
            if (index >= 0) current.splice(index, 1);
            current.push(listener);
        },
        listenerCount: type => list(type).length,
        async emit(type, ...args) {
            for (const listener of [...list(type)]) await listener(...args);
        },
    };
}

function installLifecycleSource() {
    const source = eventSource();
    const names = [
        'MESSAGE_EDITED', 'GENERATION_STARTED', 'STREAM_TOKEN_RECEIVED', 'GENERATION_ENDED',
        'GENERATION_STOPPED', 'MESSAGE_RECEIVED', 'MESSAGE_SWIPED', 'MESSAGE_SWIPE_DELETED',
        'MESSAGE_DELETED', 'PRESET_CHANGED', 'CHAT_CHANGED',
    ];
    const types = Object.fromEntries(names.map(name => [name, name]));
    initAppContext({ eventSource: source, event_types: types });
    return { source, types };
}

test('CHAT_CHANGED 取消真实活动生成会话并关闭流式生成标志', async () => {
    setChat([{ is_user: true, mes: '生成新回复' }]);
    const { source, types } = installLifecycleSource();
    bindHostLifecycleEvents();
    await source.emit(types.GENERATION_STARTED, 'normal', {}, false);
    const session = generationLifecycle.getActive();
    assert.ok(session);
    assert.equal(session.phase, 'active');
    assert.equal(streamingRuntimeState.isStreamingGeneration, true);
    host.chatId = 'different-chat';
    await source.emit(types.CHAT_CHANGED);
    assert.equal(generationLifecycle.getActive(), null);
    assert.equal(session.phase, 'cancelled');
    assert.equal(session.cancelReason, 'chat-changed');
    assert.equal(session.requestState, 'cancelled');
    assert.equal(streamingRuntimeState.isStreamingGeneration, false);
});

test('同一事件源重复绑定不重复注册生命周期或 beforeunload 监听', () => {
    const { source, types } = installLifecycleSource();
    bindHostLifecycleEvents();
    bindHostLifecycleEvents();
    for (const type of Object.values(types)) assert.equal(source.listenerCount(type), 1, type);
    assert.equal(windowListeners.filter(({ type }) => type === 'beforeunload').length, 1);

    const next = installLifecycleSource();
    bindHostLifecycleEvents();
    for (const type of Object.values(next.types)) assert.equal(next.source.listenerCount(type), 1, type);
    assert.equal(windowListeners.filter(({ type }) => type === 'beforeunload').length, 2);
    for (const type of Object.values(types)) assert.equal(source.listenerCount(type), 1, type);
});

function deferred() {
    let resolve, reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

test('启动异步失败只报告一次并返回 false，并发共享启动且成功重试后不再初始化', async () => {
    const attempts = [deferred(), deferred()];
    const errors = [];
    let initializations = 0;
    const boot = createRetryableBoot(() => attempts[initializations++].promise, error => errors.push(error));
    const first = boot();
    const concurrentFailure = boot();
    assert.equal(first, concurrentFailure);
    await Promise.resolve();
    assert.equal(initializations, 1);
    const error = new Error('异步宿主初始化失败');
    attempts[0].reject(error);
    assert.deepEqual(await Promise.all([first, concurrentFailure]), [false, false]);
    assert.deepEqual(errors, [error]);

    const retry = boot();
    const concurrentRetry = boot();
    assert.equal(retry, concurrentRetry);
    await Promise.resolve();
    assert.equal(initializations, 2);
    attempts[1].resolve();
    assert.deepEqual(await Promise.all([retry, concurrentRetry]), [true, true]);
    assert.equal(await boot(), true);
    assert.equal(await boot(), true);
    assert.equal(initializations, 2);
    assert.deepEqual(errors, [error]);
});

test('生命周期绑定后的晚期启动失败可重试且不重复注册监听', async () => {
    const { source, types } = installLifecycleSource();
    const errors = [];
    const failure = new Error('生命周期绑定后的晚期初始化失败');
    let initializations = 0;
    const boot = createRetryableBoot(async () => {
        initializations++;
        bindHostLifecycleEvents();
        await Promise.resolve();
        if (initializations === 1) throw failure;
    }, error => errors.push(error));
    const assertSingleBinding = () => {
        for (const type of Object.values(types)) assert.equal(source.listenerCount(type), 1, type);
        assert.equal(windowListeners.filter(({ type }) => type === 'beforeunload').length, 1);
    };

    assert.equal(await boot(), false);
    assert.equal(initializations, 1);
    assert.deepEqual(errors, [failure]);
    assertSingleBinding();

    assert.equal(await boot(), true);
    assert.equal(initializations, 2);
    assert.deepEqual(errors, [failure]);
    assertSingleBinding();

    assert.equal(await boot(), true);
    assert.equal(initializations, 2);
    assertSingleBinding();
});

test('实时拦截器在 DOM 观察器初始化失败后仅重试未完成部分', () => {
    const intervals = [];
    const inputListeners = [];
    const observers = [];
    const observations = [];
    const chatNode = {};
    const failure = new Error('首次 DOM 观察器构造失败');
    let observerAttempts = 0;
    const lifecycleConfiguration = {
        getCurrentChatId: generationLifecycle.getCurrentChatId,
        getCurrentChat: generationLifecycle.getCurrentChat,
        onLog: generationLifecycle.onLog,
    };
    globalThis.setInterval = (callback, delay) => {
        intervals.push({ callback, delay });
        return intervals.length;
    };
    globalThis.document.getElementById = id => id === 'chat' ? chatNode : null;
    globalThis.document.addEventListener = (type, listener, options) => {
        inputListeners.push({ type, listener, options });
    };
    globalThis.MutationObserver = class {
        constructor(callback) {
            observerAttempts++;
            if (observerAttempts === 1) throw failure;
            this.callback = callback;
            observers.push(this);
        }
        observe(target, options) { observations.push({ target, options }); }
        takeRecords() { return []; }
    };
    const beforeunloadCount = () => windowListeners.filter(({ type }) => type === 'beforeunload').length;
    const assertCompletedOnce = () => {
        assert.deepEqual(intervals.map(({ delay }) => delay), [1000, 800]);
        assert.equal(observerAttempts, 2);
        assert.equal(observers.length, 1);
        assert.deepEqual(observations, [{
            target: chatNode,
            options: { childList: true, subtree: true, characterData: true },
        }]);
        assert.equal(inputListeners.length, 1);
        assert.equal(inputListeners[0].type, 'input');
        assert.equal(inputListeners[0].options, true);
        assert.equal(beforeunloadCount(), 2);
    };

    try {
        assert.throws(() => initRealtimeInterceptor(), error => error === failure);
        assert.deepEqual(intervals.map(({ delay }) => delay), [1000]);
        assert.equal(observerAttempts, 1);
        assert.equal(observers.length, 0);
        assert.equal(inputListeners.length, 0);
        assert.equal(beforeunloadCount(), 1);

        initRealtimeInterceptor();
        assertCompletedOnce();
        initRealtimeInterceptor();
        assertCompletedOnce();
    } finally {
        Object.assign(generationLifecycle, lifecycleConfiguration);
    }
});

test('a queued background save cannot run against a different chat with the same backing array', t => {
    t.mock.timers.enable({ apis:['setTimeout'] });
    const saved = [];
    host.saveChat = () => saved.push(host.chatId);
    queueIncrementalChatSave();
    host.chatId = 'B';
    t.mock.timers.tick(600);
    assert.deepEqual(saved, []);
    queueIncrementalChatSave();
    t.mock.timers.tick(600);
    assert.deepEqual(saved, ['B']);
});
