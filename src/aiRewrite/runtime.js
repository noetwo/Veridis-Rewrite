import { getAppContext } from '../host/appContext.js';
import { getCurrentChatIdentity } from '../host/context.js';
import { generationLifecycle } from '../host/generationLifecycle.js';
import { streamingRuntimeState } from '../host/streamingState.js';
import { performIncrementalCleanse } from '../chat/cleanse.js';
import { getMessageDiffBranchKey } from '../chat/messageBranch.js';
import { getMessageDiffMeta } from '../diff/messageMeta.js';
import { isAssistantMessage } from '../diff/tracking.js';
import { getVariableUpdateTail } from '../text/variableUpdates.js';
import { aiRewriteState as state, cancelAiRewriteTask } from './state.js';
import { buildAiRewriteTaskCheck, getAiSettings, getSettings, getAiRewriteMessageId, getTaskFreshnessIssue,
    isSameAiRewriteTask, resolveManualProgramTail } from './task.js';
import { applyAcceptedRewrites, applyProgramFallbackRewrites } from './apply.js';
import { analyzeAiScope, getAiXmlScopeTags, escapeRegExp } from './scope.js';
import { recordAiRewriteDebug } from './debug.js';
import { requestRewriteGroups } from './requests.js';
import { getChatSemanticRules } from './semantic.js';
import { describeRewrite } from './summary.js';
import { clearAiRewriteStatusToast, notifyAiRewriteStatus } from './status.js';
import { redactAiRequestCredentials } from './communicationMonitor.js';

export { buildAiRewriteTaskCheck, cancelAiRewriteTask };

export function resetAiRewriteRuntimeState(reason = 'reset') {
    cancelAiRewriteTask(reason);
    clearAiRewriteStatusToast();
    state.statusDismissedTask = null;
}

function liveTargets() {
    const session = generationLifecycle.getActive();
    const targets = state.runningTask ? [state.runningTask] : [];
    if (session?.contentIdentity && ['scheduled', 'running', 'waiting'].includes(session.requestState)) {
        targets.push({ index: session.messageId, messageRef: session.messageRef, branchKey: session.contentIdentity.branchKey });
    }
    return targets;
}

export function getActiveAiRewriteBranchKeyForMessage(msg) {
    return liveTargets().find(t => t.messageRef === msg)?.branchKey || '';
}

export function isLiveAiRewriteTargetMessage(msg) {
    return !!getActiveAiRewriteBranchKeyForMessage(msg);
}

export function hasInvalidAiRewriteTarget(chat) {
    return liveTargets().some(t => chat?.[t.index] !== t.messageRef);
}

function getManualPreservedTailNotice(task) {
    if (task?.automatic === true || task?.rebaseFromCurrentText === true) return '';
    const tailState = resolveManualProgramTail(String(task?.claimedMessageText ?? ''), task?.claimedMeta);
    // Appended variable updates and the MVU status placeholder are host data, not unprocessed prose.
    return tailState && getVariableUpdateTail(tailState.tail, '') === null
        ? '末尾新增内容未处理：按宿主追加内容原样保留。如需处理，请先撤回再改写。'
        : '';
}

function getManualPreservedTailNoticeForMessage(payload) {
    const { chat } = getAppContext();
    const msg = Array.isArray(chat) ? chat[getAiRewriteMessageId(payload)] : null;
    if (!isAssistantMessage(msg) || typeof msg.mes !== 'string') return '';
    return getManualPreservedTailNotice({
        claimedMessageText: msg.mes,
        claimedMeta: getMessageDiffMeta(msg, getMessageDiffBranchKey(msg)),
    });
}

function appendManualPreservedTailNotice(task, message) {
    const notice = getManualPreservedTailNotice(task);
    return notice ? `${message}\n\n${notice}` : message;
}

function automaticEnabled() {
    const ai = getAiSettings();
    return ai.enabled === true && ai.autoTriggerEnabled === true;
}

function finish({ task, accepted, error }) {
    const issue = getTaskFreshnessIssue(task);
    if (issue) {
        recordAiRewriteDebug('run-stale', { reason: issue }, 'warn');
        clearAiRewriteStatusToast();
        return { status: 'stale' };
    }
    const session = task.automatic ? generationLifecycle.getSession(task.generationId) : null;
    if (session) session.requestState = 'finished';
    if (session && !automaticEnabled()) {
        clearAiRewriteStatusToast();
        performIncrementalCleanse(task.index);
        return { status: 'disabled' };
    }

    const notices = [];
    if (task.skippedOversized) notices.push(task.skippedOversized + ' 处超出正文或请求长度上限，已跳过');
    if (task.rejectedPatches) notices.push('忽略无效返回 ' + task.rejectedPatches + ' 处');
    if (task.scopeRejections) notices.push('已拦截越界改写 ' + task.scopeRejections + ' 处');
    if (accepted) task.aiRun = {
        mode: task.inspected ? task.aiSettings.semanticMode : task.aiSettings.semanticRules?.length ? 'skipped' : 'precise',
        partial: !!task.skippedOversized,
        ms: Math.max(0, Date.now() - task.startedAtMs),
    };
    const report = sources => {
        const { title, detail } = describeRewrite(task.aiRun, sources);
        notifyAiRewriteStatus(notices.length ? 'warning' : 'success', title,
            appendManualPreservedTailNotice(task, [detail, ...notices].join(' · ')));
    };
    if ((task.aiSettings.semanticRules?.length || (task.scopeRejections && task.claimedMeta)) && !task.automatic
        && !task.items.some(item => accepted?.has(item.id) && accepted.get(item.id) !== item.text)) {
        // A manual rerun can refer to the retained original. No patch must leave the live revision intact.
        if (error) notifyAiRewriteStatus('error', '巡检未完成', error);
        else report();
        return { status: error ? 'apply-failed' : 'no-change' };
    }
    if (accepted) {
        const result = applyAcceptedRewrites(task, accepted);
        if (result.reason === 'empty-body') {
            notices.push('改写会删空正文，已保留原文');
            report();
            return { status: 'no-change', applyResult: result };
        }
        if (result.rejectedCount) {
            notices.push('已保留受保护或有回抄风险的内容');
            report(result.aiSources);
            return { status: 'partial', applyResult: result };
        }
        if (result.committed || result.reason === 'no-text-change') {
            recordAiRewriteDebug('run-success', { generationId: task.generationId, appliedCount: result.appliedCount });
            report(result.aiSources);
            return { status: result.committed ? 'applied' : 'no-change', applyResult: result };
        }
        error = result.reason;
        recordAiRewriteDebug('run-apply-failed', { reason: error }, 'warn');
    }

    // An invalidated target must never be reconstructed from the old request.
    const fallback = applyProgramFallbackRewrites(task);
    if (fallback.committed || fallback.reason === 'no-text-change') {
        const detail = appendManualPreservedTailNotice(task, error || '命中内容已按程序规则处理。');
        notifyAiRewriteStatus('warning', 'AI 改写未完成，已改用程序替换', detail, { timeOut: 8000 });
        recordAiRewriteDebug('fallback-applied', { index: task.index, reason: error }, 'warn');
        return { status: 'fallback-applied', fallbackResult: fallback };
    }
    if (session && fallback.reason === 'item-locate-failed') performIncrementalCleanse(task.index);
    notifyAiRewriteStatus('error', 'AI 改写未写入', error || fallback.reason);
    return { status: 'apply-failed', fallbackResult: fallback };
}

async function runTask(task) {
    const session = task.automatic ? generationLifecycle.getSession(task.generationId) : null;
    if (getTaskFreshnessIssue(task)) return { status: 'stale' };
    if (isSameAiRewriteTask(state.runningTask, task)) return { status: 'deduped' };
    if (state.runningTask) cancelAiRewriteTask('superseded');
    if (session) session.requestState = 'running';
    state.runningTask = task;
    state.statusDismissedTask = null;
    task.startedAtMs = Date.now();
    recordAiRewriteDebug('run-start', { index: task.index, generationId: task.generationId,
        sentenceTargetCount: task.items.length, source: task.scheduleSource });
    const outcome = { task };
    try {
        outcome.accepted = await requestRewriteGroups(task);
    } catch (error) {
        outcome.error = redactAiRequestCredentials(error?.message || '请求未完成');
        recordAiRewriteDebug('run-error', { generationId: task.generationId, reason: outcome.error }, 'warn');
    }
    if (state.runningTask !== task) return { status: 'cancelled' };
    state.runningTask = null;
    if ((!outcome.accepted && !outcome.error) || getTaskFreshnessIssue(task)) {
        if (session) session.requestState = 'stale';
        clearAiRewriteStatusToast();
        return { status: 'stale' };
    }
    if (session?.phase === 'active') {
        session.requestState = 'waiting';
        session.pendingResult = outcome;
        recordAiRewriteDebug('apply-deferred', { generationId: task.generationId, index: task.index });
        return { status: 'deferred' };
    }
    return finish(outcome);
}

function schedule(session, task) {
    if (session.requestState !== 'idle') return false;
    session.requestState = 'scheduled';
    session.timer = setTimeout(() => {
        session.timer = null;
        if (generationLifecycle.getActive() !== session || session.requestState !== 'scheduled') return;
        if (!automaticEnabled() || getTaskFreshnessIssue(task)) {
            session.requestState = 'cancelled';
            if (session.finalSource && !getTaskFreshnessIssue(task)) performIncrementalCleanse(task.index);
            return;
        }
        void runTask(task);
    }, 0);
    return true;
}

// The final host receipt and the network response can arrive in either order.
export function markAiRewriteFinalCleanseReady(payload) {
    const session = generationLifecycle.getSession(payload.generationId);
    if (!session || !automaticEnabled()) {
        if (session) cancelAiRewriteTask('disabled');
        clearAiRewriteStatusToast();
        return false;
    }
    if (session.pendingResult) {
        const outcome = session.pendingResult;
        session.pendingResult = null;
        return finish(outcome).status !== 'stale';
    }
    if (session.requestState !== 'idle') return ['scheduled', 'running', 'finished'].includes(session.requestState);
    const { task, fallbackTask, reason } = buildAiRewriteTaskCheck(payload);
    if (task) return schedule(session, task);
    if (!fallbackTask) return false;
    return finish({ task: fallbackTask, error: reason }).status === 'fallback-applied';
}

export function maybeNotifyAiRewriteReadyFromStreamingText(index, text, lifecycle = {}) {
    if (!text || !lifecycle.hostCommitted || !automaticEnabled() || !streamingRuntimeState.isStreamingGeneration) return;
    const session = generationLifecycle.getSession(lifecycle.generationId);
    if (session?.phase !== 'active' || session.requestState !== 'idle') return;
    const settings = getSettings();
    const ai = settings.aiRewrite;
    if (getChatSemanticRules(settings).length) return;
    const { wholeMessage, tagNames } = getAiXmlScopeTags(ai);
    if (wholeMessage) return;
    const key = tagNames.join(',');
    if (session.xmlScan?.key !== key) session.xmlScan = {
        key, checked: 0, end: new RegExp('<\\s*/\\s*(?:' + tagNames.map(escapeRegExp).join('|') + ')\\s*>', 'iu'),
    };
    const scan = session.xmlScan;
    const offset = text.length <= scan.checked ? 0 : Math.max(0, scan.checked - Math.max(64, key.length + 8));
    scan.checked = text.length;
    if (!scan.end.test(text.slice(offset))) return;
    const bound = generationLifecycle.bindMessage(index, {
        generationId: session.generationId, chatId: getCurrentChatIdentity(), chat: getAppContext().chat, source: 'streaming',
    });
    if (!bound.ok || typeof bound.message.mes !== 'string') return;
    const scope = analyzeAiScope(bound.message.mes, settings, ai, { streaming: true });
    if (!scope.settled || !scope.editable.length) return;
    const payload = { automatic: true, generationId: session.generationId, chatId: session.chatId, messageId: index, source: 'streaming' };
    const { task } = buildAiRewriteTaskCheck(payload, { scope });
    if (task) schedule(session, task);
}

function manualTask(payload) {
    const { task, reason } = buildAiRewriteTaskCheck(payload, { manual: true });
    if (task) return task;
    const tail = getManualPreservedTailNoticeForMessage(payload);
    recordAiRewriteDebug('not-sent', { reason });
    notifyAiRewriteStatus('warning', 'AI 改写未发送', tail ? reason + '\n\n' + tail : reason);
    return null;
}

export async function runAiRewriteForMessageNow(payload, options = {}) {
    const task = options.manual ? manualTask(payload) : buildAiRewriteTaskCheck(payload).task;
    if (task) return runTask(task);
}

export function requestManualAiRewriteForMessage(payload) {
    const task = manualTask(payload);
    if (!task || isSameAiRewriteTask(state.runningTask, task)) return false;
    void runTask(task);
    return true;
}
