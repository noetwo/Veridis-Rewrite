import { aiRewriteState, cancelAiRewriteTask } from './state.js';
import { isSameAiRewriteTask } from './task.js';
import { logger } from '../log.js';
import { recordAiRewriteDebug } from './debug.js';
import { redactAiRequestCredentials } from './communicationMonitor.js';

function getToastApi() {
    return globalThis?.toastr || (typeof window !== 'undefined' ? window.toastr : null);
}

function getToastElement(toast) {
    if (!toast) return null;
    if (typeof Element !== 'undefined' && toast instanceof Element) return toast;
    if (toast?.jquery) return toast[0] || null;
    if (typeof toast?.get === 'function') return toast.get(0);
    return null;
}

function removeToastElement(toastElement) {
    if (!toastElement) return;
    try {
        if (typeof toastElement.remove === 'function') {
            toastElement.remove();
            return;
        }
    } catch {
        // Fall through to parent removal.
    }
    if (toastElement.parentNode) {
        toastElement.parentNode.removeChild(toastElement);
    }
}

export function clearAiRewriteStatusToast(extraToastElement = null, reason = '') {
    const rewriteState = aiRewriteState;
    const clearedTask = rewriteState?.statusTask || null;
    const hadStatus = Boolean(rewriteState?.statusToast || clearedTask);
    const toastApi = getToastApi();
    const toastElement = getToastElement(rewriteState?.statusToast);
    if (rewriteState?.statusToast && toastApi && typeof toastApi.clear === 'function') {
        try {
            toastApi.clear(rewriteState.statusToast);
        } catch (err) {
            logger.warn('清理 AI 改写状态弹窗失败', err);
        }
    }
    if (rewriteState?.statusToast && toastApi && typeof toastApi.remove === 'function') {
        try {
            toastApi.remove(rewriteState.statusToast);
        } catch {
            // Fall through to DOM removal.
        }
    }
    removeToastElement(toastElement);
    if (extraToastElement && extraToastElement !== toastElement) removeToastElement(extraToastElement);
    if (rewriteState) {
        rewriteState.statusToast = null;
        rewriteState.statusTask = null;
    }
    if (hadStatus && reason) {
        recordAiRewriteDebug('popup-cleared', {
            generationId: clearedTask?.generationId || '',
            index: Number.isInteger(clearedTask?.index) ? clearedTask.index : null,
            reason: String(reason),
        });
    }
}

function dismissAiRewriteStatusToast(toastElement, task) {
    const rewriteState = aiRewriteState;
    const dismissedTask = task || rewriteState.statusTask || null;
    clearAiRewriteStatusToast(toastElement, 'user-dismissed');
    rewriteState.statusDismissedTask = dismissedTask;
    recordAiRewriteDebug('popup-dismissed', {
        generationId: dismissedTask?.generationId || '',
        index: Number.isInteger(dismissedTask?.index) ? dismissedTask.index : null,
        requestContinues: true,
    });
}

function attachAiRewriteDismissAction(toast, task) {
    const toastElement = getToastElement(toast);
    const closeButton = toastElement?.querySelector?.('.toast-close-button');
    if (!toastElement || !closeButton || closeButton.dataset?.blaiDismissBound === 'true') return;
    if (closeButton.dataset) closeButton.dataset.blaiDismissBound = 'true';
    closeButton.setAttribute('aria-label', '关闭提示');
    closeButton.setAttribute('title', '关闭提示（后台改写会继续）');
    closeButton.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        dismissAiRewriteStatusToast(toastElement, task);
    }, { capture: true });
}

function attachAiRewriteTerminateAction(toast, task) {
    if (typeof document === 'undefined') return;
    const toastElement = getToastElement(toast);
    if (!toastElement || !task || toastElement.querySelector('.blai-ai-toast-actions')) return;

    const actions = document.createElement('div');
    actions.className = 'blai-ai-toast-actions';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'blai-ai-toast-stop';
    button.textContent = '终止';
    button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        button.disabled = true;
        button.textContent = '终止中';
        if (aiRewriteState.statusTask !== task) return;
        cancelAiRewriteTask('user-terminated');
        clearAiRewriteStatusToast(toastElement, 'user-terminated');
        recordAiRewriteDebug('terminate-requested', { generationId: task.generationId, index: task.index }, 'warn');
    });
    actions.appendChild(button);
    toastElement.appendChild(actions);
}

export function notifyAiRewriteStatus(type, title, message, options = {}) {
    const method = ['success', 'error', 'warning', 'info'].includes(type) ? type : 'info';
    const safeTitle = String(title || 'AI 改写');
    const safeMessage = redactAiRequestCredentials(String(message || ''));
    const toastApi = getToastApi();
    if (toastApi && typeof toastApi[method] === 'function') {
        const sticky = options.sticky === true;
        const task = sticky ? options.task || null : null;
        if (sticky && task && isSameAiRewriteTask(aiRewriteState.statusDismissedTask, task)) return;
        if (options.replaceCurrent !== false) clearAiRewriteStatusToast(null, `status-${method}`);
        const toast = toastApi[method](safeMessage, safeTitle, {
            timeOut: sticky ? 0 : (options.timeOut ?? 5000),
            extendedTimeOut: sticky ? 0 : (options.extendedTimeOut ?? 10000),
            tapToDismiss: sticky ? false : (options.tapToDismiss ?? true),
            closeButton: options.closeButton ?? !sticky,
            preventDuplicates: false,
            escapeHtml: true,
        });
        const toastElement = getToastElement(toast);
        toastElement?.classList?.add('blai-ai-rewrite-toast');
        if (sticky) toastElement?.classList?.add('blai-ai-rewrite-progress-toast');
        aiRewriteState.statusToast = sticky ? toast : null;
        aiRewriteState.statusTask = task;
        if (sticky) attachAiRewriteDismissAction(toast, task);
        if (sticky && options.cancellable === true) {
            attachAiRewriteTerminateAction(toast, task);
        }
        return;
    }
}

function formatAiRewriteProgress(task, current, total, attempt = 1, maxAttempts = 1) {
    const sentenceTargetCount = Math.max(0, Array.isArray(task?.items) ? task.items.length : 0);
    const safeTotal = Math.max(1, Number(total) || 1);
    const safeCurrent = Math.min(safeTotal, Math.max(1, Number(current) || 1));
    const safeMaxAttempts = Math.max(1, Number(maxAttempts) || 1);
    const safeAttempt = Math.min(safeMaxAttempts, Math.max(1, Number(attempt) || 1));
    if (safeAttempt > 1) {
        return `句子目标 ${sentenceTargetCount} 处 · 正在重试 ${safeAttempt - 1}/${safeMaxAttempts - 1} · 处理 ${safeCurrent}/${safeTotal}…`;
    }
    const label = task?.aiSettings?.semanticRules?.length ? '巡检范围' : '句子目标';
    return `${label} ${sentenceTargetCount} 处 · 正在处理 ${safeCurrent}/${safeTotal}…`;
}

export function notifyAiRewriteProgress(task, current, total, attempt = 1, maxAttempts = 1) {
    const retrying = Number(attempt) > 1;
    notifyAiRewriteStatus('info', retrying ? 'AI 改写重试中' : 'AI 改写中', formatAiRewriteProgress(task, current, total, attempt, maxAttempts), {
        sticky: true,
        closeButton: true,
        cancellable: true,
        task,
    });
}
