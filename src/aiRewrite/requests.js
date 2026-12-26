import { defaultAiRewriteSettings } from '../settings/defaults.js';
import { getTaskFreshnessIssue } from './task.js';
import { aiRewriteState } from './state.js';
import { recordAiRewriteDebug } from './debug.js';
import { redactAiRequestCredentials } from './communicationMonitor.js';
import { getBoundaryRepairItems, repairBoundaryCopies } from './boundaryRepair.js';
import { isAiRewriteRequestFormatError, isBadRequestError, requestAiRewrite } from './generation.js';
import { groupRewriteItemsByPrompt, normalizeLimit, renderPrompt } from './planning.js';
import { isAiRewriteResponseFormatError, parseAiResponse } from './response.js';
import { notifyAiRewriteProgress } from './status.js';

async function requestGroup(task, group, offset, total) {
    const { aiSettings, generationId } = task;
    const timeout = normalizeLimit(aiSettings.timeoutMs, defaultAiRewriteSettings.timeoutMs, 1000, 120000);
    const attempts = normalizeLimit(aiSettings.maxRetries, 2, 0, 5) + 1;
    const prompt = renderPrompt(task.snapshotText, group.items, task.settings, aiSettings, group.promptTemplate, task.scope);
    let repairTried = false;
    for (let attempt = 1; attempt <= attempts; attempt++) {
        if (aiRewriteState.runningTask !== task || getTaskFreshnessIssue(task)) return null;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort('timeout'), timeout);
        aiRewriteState.activeController = controller;
        aiRewriteState.activeTask = task;
        const send = value => requestAiRewrite(value, aiSettings, controller.signal, task);
        try {
            notifyAiRewriteProgress(task, offset + 1, total, attempt, attempts);
            recordAiRewriteDebug('request-group', { generationId, attempt, group: group.key, groupItemCount: group.items.length });
            const raw = await send(prompt);
            if (getTaskFreshnessIssue(task)) return null;
            const accepted = parseAiResponse(raw, new Map(group.items.map(item => [item.id, item])));
            if (!repairTried && getBoundaryRepairItems(task, group.items, accepted).length) {
                repairTried = true;
                try {
                    const repairedCount = await repairBoundaryCopies(task, group, accepted, send);
                    recordAiRewriteDebug('boundary-repair-result', { generationId, repairedCount });
                } catch (error) {
                    if (controller.signal.aborted) throw error;
                    recordAiRewriteDebug('boundary-repair-failed', { reason: error?.message }, 'warn');
                }
            }
            controller.signal.throwIfAborted();
            return accepted;
        } catch (error) {
            const { signal } = controller;
            if (signal.aborted && signal.reason !== 'timeout') {
                recordAiRewriteDebug('request-aborted', { generationId, reason: signal.reason });
                return null;
            }
            const reason = signal.aborted ? '请求超时' : redactAiRequestCredentials(error?.message || '请求未完成');
            recordAiRewriteDebug('request-error', { generationId, attempt, group: group.key, reason }, 'warn');
            if (attempt === attempts || isBadRequestError(error) || isAiRewriteResponseFormatError(error)
                || isAiRewriteRequestFormatError(error)) throw new Error(reason);
            recordAiRewriteDebug('retry', { generationId, nextAttempt: attempt + 1, reason }, 'warn');
        } finally {
            clearTimeout(timer);
            if (aiRewriteState.activeController === controller) {
                aiRewriteState.activeController = null;
                aiRewriteState.activeTask = null;
            }
        }
    }
}

// Retries belong to the failing group. Never send a completed group twice.
export async function requestRewriteGroups(task) {
    const groups = groupRewriteItemsByPrompt(task.items, task.aiSettings);
    const accepted = new Map();
    for (const [offset, group] of groups.entries()) {
        const result = await requestGroup(task, group, offset, groups.length);
        if (!result) return null;
        for (const [id, text] of result) accepted.set(id, text);
    }
    return accepted;
}
