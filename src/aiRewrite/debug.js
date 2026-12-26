/**
 * Owns AI rewrite diagnostic storage, export, and logging.
 */
import { extensionName } from '../settings/defaults.js';
import { logger } from '../log.js';
import { formatLocalLogTime } from './logTime.js';
import { renderLogRecords } from '../feedback/logRecords.js';
import { redactAiRequestCredentials } from './communicationMonitor.js';

const debugLogStorageKey = `${extensionName}_ai_rewrite_debug_events`;
const criticalDebugLogStorageKey = `${extensionName}_ai_rewrite_critical_debug_events`;
const debugLogLimit = 60;
const criticalDebugLogLimit = 160;
const criticalDebugStages = new Set([
    'generation-created',
    'task-ready',
    'run-start',
    'fetch-start',
    'fetch-response',
    'apply-deferred',
    'request-error',
    'run-error',
    'apply-start',
    'apply-success',
    'fallback-applied',
    'apply-skip',
    'task-cancelled',
    'popup-cleared',
]);
const debugDisplayLabels = {
    generationId: '生成 ID',
    messageId: '消息 ID',
    requestState: '请求状态',
    source: '来源',
    chatId: '会话 ID',
    validationMode: '校验模式',
    validationReason: '校验原因',
    mode: '模式',
    phase: '阶段',
    reason: '原因',
    status: '状态',
    attempt: '尝试次数',
    task: '任务',
    itemCount: '项目数',
    matchedAiRuleCount: '匹配 AI 规则',
    rawAiMatchCount: 'AI 原始匹配',
    sentenceTargetCount: '句子目标',
    index: '消息 ID',
    changedTargets: '写回目标',
    changedSwipeCount: 'Swipe 修改',
    targetCount: '候选单元格',
    changedCount: '实际修改',
    persistenceTargetCount: '持久化目标',
    newEntryCount: '新增日志项',
    operationKindCounts: '操作类型计数',
    rowUpsertCount: '行写入操作',
    candidateCellCount: '结构候选单元格',
    beforeLength: '修改前长度',
    afterLength: '修改后长度',
    appliedCount: '应用项目',
    skippedCount: '跳过项目',
    result: '结果',
    hasPending: '有等待目标',
    active: '正在处理',
};
const debugStageDisplayLabels = {
    'program-commit': '程序净化完成',
    'apply-success': 'AI 改写完成',
    'shujuku-program-commit': 'Shujuku 净化完成',
    'shujuku-program-check': 'Shujuku 净化检查',
    'shujuku-pending-armed': 'Shujuku 等待目标已建立',
    'shujuku-callback-received': 'Shujuku 更新回调',
};
const debugSourceDisplayLabels = {
    'message-cleanse': '普通消息',
    'manual-recleanse': '手动重净化',
    'ai-finalization': 'AI 终稿内程序净化',
    'ai-fallback': 'AI 回退程序净化',
    'shujuku-auto': '自动回调',
};
const compactDebugStageFields = {
    'program-commit': ['source', 'messageId', 'changedTargets', 'changedSwipeCount', 'beforeLength', 'afterLength'],
    'apply-success': ['index', 'appliedCount', 'skippedCount'],
    'shujuku-program-commit': ['source', 'messageId', 'targetCount', 'changedCount'],
    'shujuku-program-check': [
        'source',
        'messageId',
        'persistenceTargetCount',
        'newEntryCount',
        'operationKindCounts',
        'rowUpsertCount',
        'candidateCellCount',
        'targetCount',
        'changedCount',
        'result',
    ],
    'shujuku-pending-armed': ['source', 'messageId'],
    'shujuku-callback-received': ['hasPending', 'active', 'messageId'],
};
const debugResultDisplayLabels = {
    'no-targets': '未取得候选单元格',
    'no-changes': '候选无需修改',
};
const firstDebugDisplayFields = ['generationId', 'messageId', 'requestState', 'source'];
const validationDebugDisplayFields = ['validationMode', 'validationReason'];

function sanitizeDebugValue(value, depth = 0) {
    if (depth > 3) return '[depth-limit]';
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
        const redacted = redactAiRequestCredentials(value);
        return redacted.length > 600 ? `${redacted.slice(0, 600)}...` : redacted;
    }
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) return value.slice(0, 20).map(item => sanitizeDebugValue(item, depth + 1));
    if (typeof value === 'object') {
        const output = {};
        Object.entries(value).forEach(([key, item]) => {
            if (/^(prompt|promptTemplate|aiPromptTemplate|rewritten|originalMessage|messageText|text)$/i.test(key)
                || /api.?key|authorization/i.test(key)) {
                output[key] = '[redacted]';
                return;
            }
            output[key] = sanitizeDebugValue(item, depth + 1);
        });
        return output;
    }
    return redactAiRequestCredentials(String(value));
}

function loadEvents(key, limit) {
    try {
        const data = JSON.parse(globalThis.localStorage?.getItem(key) || '[]');
        return Array.isArray(data) ? data.filter(item => typeof item?.time === 'string' && typeof item?.stage === 'string').slice(-limit) : [];
    } catch { return []; }
}

const recent = loadEvents(debugLogStorageKey, debugLogLimit);
const critical = loadEvents(criticalDebugLogStorageKey, criticalDebugLogLimit);
let flushTimer = null;

function getMergedAiRewriteDebugEvents() {
    const events = new Map();
    // Start with the complete sequence so events sharing one millisecond keep their insertion order.
    for (const event of [...recent, ...critical]) {
        const id = [event.time, event.stage, JSON.stringify(event.details)].join('|');
        events.set(id, event);
    }
    const sorted = Array.from(events.values()).sort((a, b) => a.time.localeCompare(b.time));
    try { globalThis.__veridisAiRewriteLog = sorted; } catch { /* Optional debugging surface. */ }
    return sorted;
}

function flushLogs() {
    if (flushTimer === null) return;
    clearTimeout(flushTimer);
    flushTimer = null;
    try {
        globalThis.localStorage?.setItem(debugLogStorageKey, JSON.stringify(recent));
        globalThis.localStorage?.setItem(criticalDebugLogStorageKey, JSON.stringify(critical));
    } catch { /* In-memory records remain available when storage is full or disabled. */ }
    refreshMountedDebugDisplay(getMergedAiRewriteDebugEvents());
}

globalThis.addEventListener?.('pagehide', flushLogs);

export function recordAiRewriteDebug(stage, details = {}, level = 'info') {
    const event = {
        time: new Date().toISOString(),
        stage: redactAiRequestCredentials(String(stage || 'unknown')),
        details: sanitizeDebugValue(details),
    };
    recent.push(event);
    if (recent.length > debugLogLimit) recent.shift();
    if (criticalDebugStages.has(event.stage)) {
        critical.push(event);
        if (critical.length > criticalDebugLogLimit) critical.shift();
    }
    if (flushTimer === null) flushTimer = setTimeout(flushLogs, 100);
    logger[level]?.('[改写诊断] ' + event.stage, event.details);
    return event;
}

export { recordAiRewriteDebug as recordAiRewriteRuntimeDebug };

function formatDebugDisplayValue(value, field = '') {
    if (value === '') return '—';
    if (typeof value === 'string') {
        const displayValue = field === 'source'
            ? debugSourceDisplayLabels[value] || value
            : field === 'result'
                ? debugResultDisplayLabels[value] || value
                : value;
        return displayValue.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
    }
    if (typeof value === 'object' && value !== null) return JSON.stringify(value);
    return String(value);
}

function formatDebugDisplayFields(details, fields) {
    return fields
        .filter(field => Object.hasOwn(details, field))
        .map(field => `${debugDisplayLabels[field]}=${formatDebugDisplayValue(details[field], field)}`)
        .join(' | ');
}

function formatDebugDisplayEvent(event) {
    const details = event?.details && typeof event.details === 'object' ? event.details : {};
    const stage = String(event?.stage || '');
    const lines = [`[${formatLocalLogTime(event?.time)}] ${debugStageDisplayLabels[stage] || stage}`];
    const compactFields = compactDebugStageFields[stage];
    if (compactFields) {
        const compactLine = formatDebugDisplayFields(details, compactFields);
        if (compactLine) lines.push(`  ${compactLine}`);
        return lines.join('\n');
    }
    const renderedFields = [...firstDebugDisplayFields, 'chatId', ...validationDebugDisplayFields];
    const firstLine = formatDebugDisplayFields(details, firstDebugDisplayFields);
    const chatLine = formatDebugDisplayFields(details, ['chatId']);
    const validationLine = formatDebugDisplayFields(details, validationDebugDisplayFields);
    const remainingLine = Object.keys(details)
        .filter(field => !renderedFields.includes(field))
        .map(field => `${debugDisplayLabels[field] || field}=${formatDebugDisplayValue(details[field], field)}`)
        .join(' | ');
    [firstLine, chatLine, validationLine, remainingLine].filter(Boolean).forEach(line => lines.push(`  ${line}`));
    return lines.join('\n');
}

// Derive groups from existing lifecycle IDs; never change the stored events.
export function groupDebugDisplayEvents(events) {
    const groups = [];
    const latest = new Map();
    let previous = null;
    let pending = [];
    let manual = null;
    const make = (id, chatId = '') => {
        const group = { id, chatId, events: [], order: 0 };
        groups.push(group);
        return group;
    };
    let other = null;
    let ignored = null;
    const addOther = (items) => {
        if (!items.length) return;
        other ||= make('');
        other.events.push(...items);
    };
    for (const event of Array.isArray(events) ? events : []) {
        const d = event.details || {};
        const id = d.generationId;
        if (event.stage === 'generation-start-ignored') {
            if (event.details?.dryRun === true || event.details?.reason === 'dry-run') {
                ignored ||= make('');
                ignored.label = '试运行已忽略';
                ignored.events.push(event);
            } else addOther([event]);
            continue;
        }
        if (!id) {
            if (event.stage === 'task-built' || event.stage === 'run-start' && !manual) {
                addOther(pending); pending = [];
                manual = make('手动改写', d.chatId || '');
                previous = manual;
            }
            if (manual) {
                manual.events.push(event);
                if (['run-success', 'run-cancelled', 'run-error', 'task-cancelled'].includes(event.stage)) manual = null;
            } else pending.push(event);
            continue;
        }
        manual = null;
        let group = latest.get(id);
        // IDs restart after page reload; a creation boundary must start a new group.
        if (!group || event.stage === 'generation-created' || d.chatId && group.chatId && d.chatId !== group.chatId) {
            group = make(id, d.chatId || '');
            latest.set(id, group);
        }
        if (d.chatId) group.chatId = d.chatId;
        for (const item of pending) {
            const start = item.stage === 'generation-start-observed' && event.stage === 'generation-created';
            const sameChat = !item.details?.chatId || item.details.chatId === group.chatId;
            if (sameChat && (previous === group || start)) group.events.push(item);
            else addOther([item]);
        }
        pending = [];
        group.events.push(event);
        previous = group;
    }
    addOther(pending);
    const positions = new Map((events || []).map((event, index) => [event, index]));
    return groups.filter(group => group.events.length).map(group => {
        group.events.sort((a, b) => positions.get(a) - positions.get(b));
        const first = group.events[0];
        const last = group.events.at(-1);
        return {
            title: `${group.id ? `改写记录 · ${group.id}` : (group.label || '历史记录缺少归属信息')} · ${formatLocalLogTime(first.time)}`,
            text: group.events.map(formatDebugDisplayEvent).join('\n\n'),
            order: positions.get(last),
        };
    }).sort((a, b) => b.order - a.order);
}

function formatDebugDisplayEvents(events) {
    return groupDebugDisplayEvents(events)
        .map(group => `━━━━━━━━━━━━━━━━━━━━━━━━\n【${group.title}】\n\n${group.text}`)
        .join('\n\n');
}

export function renderAiRewriteDebugLog(documentRef = globalThis.document) {
    const output = documentRef?.getElementById?.('blai-ai-debug-log');
    if (output) renderLogRecords(output, groupDebugDisplayEvents(getMergedAiRewriteDebugEvents()), '暂无运行记录。');
}

function refreshMountedDebugDisplay(events) {
    try {
        const element = document?.getElementById?.('blai-ai-debug-log');
        const workspace = element?.closest?.('#blai-feedback-workspace');
        if (workspace?.getAttribute?.('aria-hidden') === 'false'
            && workspace?.dataset?.feedbackView === 'runtime-log') {
            renderLogRecords(element, groupDebugDisplayEvents(events), '暂无运行记录。');
        }
    } catch {
        // Ignore absent or unavailable DOM; runtime/storage logging still works.
    }
}

export function getAiRewriteDebugDisplayText() {
    return formatDebugDisplayEvents(getMergedAiRewriteDebugEvents());
}

export function getAiRewriteDebugLogText() {
    return JSON.stringify(getMergedAiRewriteDebugEvents(), null, 2);
}

export function getAiRewriteRuntimeLog() {
    return getMergedAiRewriteDebugEvents();
}

export function clearAiRewriteDebugLog() {
    clearTimeout(flushTimer);
    flushTimer = null;
    recent.length = critical.length = 0;
    refreshMountedDebugDisplay(getMergedAiRewriteDebugEvents());
    try {
        globalThis.localStorage?.removeItem(debugLogStorageKey);
        globalThis.localStorage?.removeItem(criticalDebugLogStorageKey);
    } catch { /* Storage may be disabled. */ }
}
