// Owns the local diagnostics workspace rendering: runtime log, AI context and Deep Clean diagnostics.
import { renderAiRewriteDebugLog } from '../aiRewrite/debug.js';
import { renderAiCommunicationMonitor } from '../aiRewrite/communicationMonitor.js';

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

export function renderRuntimeLog() {
    const content = document.getElementById('blai-feedback-workspace-content');
    if (!content) return;
    content.innerHTML = `
        <section class="blai-feedback-local-view">
            <header class="blai-feedback-local-heading">
                <div><h2>运行日志</h2><p>按改写分组查看当前保留的运行事件；组内按时间顺序排列。未能确定归属的事件单独列出。</p></div>
                <button id="blai-feedback-copy-log" type="button">复制日志</button>
            </header>
            <div id="blai-ai-debug-log" aria-live="polite"></div>
        </section>
    `;
    renderAiRewriteDebugLog();
}

export function renderAiContext() {
    const content = document.getElementById('blai-feedback-workspace-content');
    if (!content) return;
    content.innerHTML = `
        <section class="blai-feedback-local-view">
            <header class="blai-feedback-local-heading">
                <div><h2>AI 上下文</h2><p>按改写分组查看当前保留的请求上下文及返回结果（本地保存最近最多 10 次请求，空间不足时优先保留较新记录；清空会删除本地记录）。其中可能包含提示词、上下文和 AI 回复，仅在本地显示。</p></div>
                <button id="blai-ai-monitor-clear" type="button">清空</button>
            </header>
            <div id="blai-ai-monitor-output" aria-label="AI 上下文"></div>
        </section>
    `;
    renderAiCommunicationMonitor();
}

function diagnosticSummaryRows(record) {
    const summary = record?.summary || {};
    const rows = [
        ['时间', record?.endedAt],
        ['时长', Number.isFinite(record?.durationMs) ? `${record.durationMs} ms` : '—'],
        ['处理模式', record?.mode?.processingMode || '—'],
        ['终止阶段', record?.terminalStage || '—'],
        ['结果', record?.outcome || '—'],
    ];
    if (record?.failureCode) rows.push(['失败代码', record.failureCode]);
    rows.push(
        ['扫描项', summary.scannedItemCount ?? '—'],
        ['受影响项', summary.affectedItemCount ?? '—'],
        ['已应用项', summary.appliedItemCount ?? '—'],
        ['失败项', summary.failedItemCount ?? '—'],
    );
    if (Object.hasOwn(summary, 'failedAiRequestCount')) {
        rows.push(['AI 请求失败', summary.failedAiRequestCount]);
    }
    return rows;
}

function diagnosticSlot(slot, title, record) {
    if (!record) {
        return `
            <section class="blai-feedback-diagnostic-record" data-diagnostic-slot="${slot}">
                <h3>${escapeHtml(title)}</h3>
                <p class="blai-feedback-no-record">暂无记录</p>
            </section>
        `;
    }
    return `
        <section class="blai-feedback-diagnostic-record" data-diagnostic-slot="${slot}">
            <div class="blai-feedback-diagnostic-heading">
                <h3>${escapeHtml(title)}</h3>
                <button type="button" data-feedback-expand-diagnostic="${slot}" aria-expanded="false">展开安全 JSON</button>
            </div>
            <dl>
                ${diagnosticSummaryRows(record).map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join('')}
            </dl>
            <pre data-feedback-diagnostic-json="${slot}" tabindex="0" hidden></pre>
        </section>
    `;
}

export function renderDeepCleanDiagnostics(slots = {}) {
    const content = document.getElementById('blai-feedback-workspace-content');
    if (!content) return;
    content.innerHTML = `
        <div class="blai-feedback-diagnostics-view">
            <header class="blai-feedback-diagnostics-intro">
                <div>
                    <h2>Deep Clean 诊断</h2>
                    <p>仅显示本地保存的安全执行信息。</p>
                </div>
                <button id="blai-feedback-clear-deep-clean" type="button">清除本地 Deep Clean 诊断</button>
            </header>
            ${diagnosticSlot('latestFailure', '最近一次失败', slots.latestFailure)}
            ${diagnosticSlot('previousFailure', '上一次失败', slots.previousFailure)}
            ${diagnosticSlot('lastSuccess', '最近一次成功', slots.lastSuccess)}
        </div>
    `;
}

export function openFeedbackWorkspace(view) {
    const workspace = document.getElementById('blai-feedback-workspace');
    if (!workspace) return;
    workspace.setAttribute('aria-hidden', 'false');
    workspace.dataset.feedbackView = view;
    workspace.querySelectorAll('[data-feedback-view]').forEach((button) => {
        const active = button.dataset.feedbackView === view;
        button.classList.toggle('is-active', active);
        button.setAttribute('aria-pressed', String(active));
    });
}

export function closeFeedbackWorkspace() {
    document.getElementById('blai-feedback-workspace')?.setAttribute('aria-hidden', 'true');
}

export function showDeepCleanDiagnosticJson(slot, record, expanded) {
    const output = document.querySelector(`[data-feedback-diagnostic-json="${slot}"]`);
    const button = document.querySelector(`[data-feedback-expand-diagnostic="${slot}"]`);
    if (!output || !button) return;
    output.textContent = expanded ? JSON.stringify(record, null, 2) : '';
    output.hidden = !expanded;
    button.setAttribute('aria-expanded', String(expanded));
    button.textContent = expanded ? '收起安全 JSON' : '展开安全 JSON';
}
