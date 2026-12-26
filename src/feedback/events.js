// Owns action binding for the local diagnostics workspace (runtime log, AI context, Deep Clean diagnostics).
import {
    clearDeepCleanDiagnostics,
    getDeepCleanDiagnosticSlots,
} from '../deepClean/diagnostics.js';
import {
    closeFeedbackWorkspace,
    openFeedbackWorkspace,
    renderAiContext,
    renderDeepCleanDiagnostics,
    renderRuntimeLog,
    showDeepCleanDiagnosticJson,
} from './view.js';
import { getAiRewriteDebugLogText } from '../aiRewrite/debug.js';
import { clearAiCommunicationRecords } from '../aiRewrite/communicationMonitor.js';
import { logger } from '../log.js';
import { showToast } from '../ui/notifications.js';

function showWorkspaceView(view) {
    if (view === 'ai-context') {
        openFeedbackWorkspace(view);
        renderAiContext();
    } else if (view === 'diagnostics') {
        openFeedbackWorkspace(view);
        renderDeepCleanDiagnostics(getDeepCleanDiagnosticSlots());
    } else {
        openFeedbackWorkspace('runtime-log');
        renderRuntimeLog();
    }
}

export function bindFeedbackEvents() {
    $(document).off('click', '#blai-tools-feedback-open').on('click', '#blai-tools-feedback-open', () => {
        showWorkspaceView('runtime-log');
    });
    $(document).off('click', '#blai-feedback-close').on('click', '#blai-feedback-close', () => {
        closeFeedbackWorkspace();
    });
    $(document).off('click', '#blai-feedback-workspace [data-feedback-view]').on('click', '#blai-feedback-workspace [data-feedback-view]', function() {
        showWorkspaceView(String($(this).attr('data-feedback-view') || 'runtime-log'));
    });

    $(document).off('click', '#blai-feedback-copy-log, [data-feedback-copy-record]').on('click', '#blai-feedback-copy-log, [data-feedback-copy-record]', async function() {
        const logText = this.hasAttribute('data-feedback-copy-record')
            ? this.closest('.blai-log-record')?.querySelector('pre')?.textContent
            : getAiRewriteDebugLogText();
        if (!logText || logText === '[]') {
            return;
        }
        try {
            const tavernHelper = globalThis.TavernHelper || globalThis.parent?.TavernHelper;
            if (typeof tavernHelper?.builtin?.copyText !== 'function') throw new Error('TavernHelper.builtin.copyText 不可用');
            await tavernHelper.builtin.copyText(logText);
            showToast('日志已复制', '已复制所选记录。');
        } catch (error) {
            logger.warn('复制日志失败', error);
            showToast('复制日志失败', '请重试或手动复制。');
        }
    });

    $(document).off('click', '#blai-ai-monitor-clear').on('click', '#blai-ai-monitor-clear', () => {
        clearAiCommunicationRecords();
    });

    $(document).off('click', '[data-feedback-expand-diagnostic]').on('click', '[data-feedback-expand-diagnostic]', function() {
        const slot = String($(this).attr('data-feedback-expand-diagnostic') || '');
        const record = getDeepCleanDiagnosticSlots()[slot];
        if (!record) return;
        const expanded = $(this).attr('aria-expanded') !== 'true';
        showDeepCleanDiagnosticJson(slot, record, expanded);
    });

    $(document).off('click', '#blai-feedback-clear-deep-clean').on('click', '#blai-feedback-clear-deep-clean', () => {
        if (!confirm('仅清除本地 Deep Clean 诊断记录？')) return;
        clearDeepCleanDiagnostics();
        renderDeepCleanDiagnostics(getDeepCleanDiagnosticSlots());
    });
}
