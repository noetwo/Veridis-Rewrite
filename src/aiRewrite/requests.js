import { defaultAiRewriteSettings } from '../settings/defaults.js';
import { getTaskFreshnessIssue } from './task.js';
import { aiRewriteState } from './state.js';
import { recordAiRewriteDebug } from './debug.js';
import { redactAiRequestCredentials } from './communicationMonitor.js';
import { isAiRewriteRequestFormatError, isBadRequestError, requestAiRewrite } from './generation.js';
import { groupRewriteItemsByPrompt, normalizeLimit, renderPrompt } from './planning.js';
import { isAiRewriteResponseFormatError, parseAiResponse, parseSemanticResponse } from './response.js';
import { groupSemanticItems, protectInspectionDialogue } from './semantic.js';
import { notifyAiRewriteProgress } from './status.js';

async function requestGroup(task, group, offset, total) {
    const { aiSettings, generationId } = task;
    const timeout = normalizeLimit(aiSettings.timeoutMs, defaultAiRewriteSettings.timeoutMs, 1000, 120000);
    const attempts = normalizeLimit(aiSettings.maxRetries, 2, 0, 5) + 1;
    const prompt = group.prompt ?? renderPrompt(task.snapshotText, group.items, task.settings, aiSettings, group.promptTemplate, task.scope);
    for (let attempt = 1; attempt <= attempts; attempt++) {
        if (aiRewriteState.runningTask !== task || getTaskFreshnessIssue(task)) return null;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort('timeout'), timeout);
        aiRewriteState.activeController = controller;
        aiRewriteState.activeTask = task;
        try {
            notifyAiRewriteProgress(task, offset + 1, total, attempt, attempts);
            recordAiRewriteDebug('request-group', { generationId, attempt, group: group.key, groupItemCount: group.items.length });
            const raw = await requestAiRewrite(prompt, aiSettings, controller.signal, task);
            if (getTaskFreshnessIssue(task)) return null;
            controller.signal.throwIfAborted();
            if (aiSettings.semanticRules?.length) {
                const result = parseSemanticResponse(raw, group.items, aiSettings.semanticRules);
                task.inspected = true;
                for (const [id, names] of result.sources) task.semanticSources.set(id, names);
                task.rejectedPatches += result.rejectedCount;
                return result.accepted;
            }
            return parseAiResponse(raw, new Map(group.items.map(item => [item.id, item])));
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
    const inspect = task.aiSettings.semanticRules?.length;
    const groups = inspect ? groupSemanticItems(task.items, task.aiSettings, group => {
        group.prompt = renderPrompt(task.snapshotText, group.items, task.settings,
            { ...task.aiSettings, maxContextChars: group.maxContextChars }, undefined, task.scope);
        return group.prompt;
    }) : groupRewriteItemsByPrompt(task.items, task.aiSettings);
    task.rejectedPatches = 0;
    task.skippedOversized = 0;
    const accepted = new Map();
    for (const [offset, group] of groups.entries()) {
        if (group.oversized) {
            task.skippedOversized += group.items.length;
            continue;
        }
        const result = await requestGroup(task, group, offset, groups.length);
        if (!result) return null;
        for (const [id, text] of result) accepted.set(id, text);
    }
    if (inspect) {
        task.protectedDialogue = protectInspectionDialogue(task.snapshotText, task.scope.editable,
            task.items, accepted, task.semanticSources);
        recordAiRewriteDebug('parse-result', {
            acceptedCount: accepted.size, rejectedCount: task.rejectedPatches + task.protectedDialogue,
            protectedDialogue: task.protectedDialogue,
            skippedCount: task.skippedOversized, semanticCount: task.semanticSources.size,
        });
    }
    return accepted;
}
