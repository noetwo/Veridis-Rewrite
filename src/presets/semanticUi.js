import { getActiveSemanticRules } from '../aiRewrite/semantic.js';
import { getAppContext } from '../host/appContext.js';
import { showToast } from '../ui/notifications.js';
import { getPresetAiRewriteSettings, normalizeSemanticRules } from './model.js';
import { generalPreset } from './general219.js';
import { builtInPromptVersion, defaultAiRewriteSettings } from '../settings/defaults.js';

function showRule(settings) {
    const id = $('#blai-semantic-list').val();
    const rule = settings.semanticRules?.find(item => item.id === id);
    $('#blai-semantic-editor').prop('hidden', !rule);
    if (!rule) return;
    $('#blai-semantic-enabled').prop('checked', rule.enabled);
    for (const key of ['name', 'group', 'instruction']) $('#blai-semantic-' + key).val(rule[key]);
}

export function updateSemanticStatus(settings) {
    const ai = settings.aiRewrite;
    const mode = ai.semanticMode;
    const count = getActiveSemanticRules(settings.semanticRules).length;
    const source = settings.activePreset || '临时规则';
    const status = !ai.enabled ? 'AI 改写已关闭' : mode === 'precise' ? '使用全局精准提示词'
        : !count ? '无有效语义规则，使用全局精准提示词' : '使用巡检协议和全局巡检补充要求';
    $('#blai-semantic-status').text(`${source} · ${count} 条有效规则 · ${status}`);
    $('#blai-prompt-compare').prop('disabled', !settings.presets?.[settings.activePreset]?.aiRewrite);
}

export function renderSemanticSettings(settings, selected) {
    const list = globalThis.document?.querySelector?.('#blai-semantic-list');
    if (!list) return;
    const previous = selected || list.value;
    const groups = new Map();
    list.replaceChildren();
    for (const rule of settings.semanticRules || []) {
        const name = rule.group.trim() || '未分组';
        if (!groups.has(name)) {
            const group = document.createElement('optgroup');
            group.label = name;
            groups.set(name, group);
            list.append(group);
        }
        const label = !rule.enabled ? '停用' : rule.instruction.trim() ? '启用' : '缺少指令';
        groups.get(name).append(new Option(`[${label}] ${rule.name || rule.id}`, rule.id));
    }
    if (!list.options.length) list.append(new Option('尚无语义规则', ''));
    if (settings.semanticRules?.some(rule => rule.id === previous)) list.value = previous;
    showRule(settings);
    updateSemanticStatus(settings);
}

export function bindSemanticSettings(settings) {
    const { saveSettingsDebounced } = getAppContext();
    const save = id => {
        renderSemanticSettings(settings, id);
        saveSettingsDebounced();
    };
    renderSemanticSettings(settings);
    $(document).off('change', '#blai-semantic-list').on('change', '#blai-semantic-list', () => showRule(settings));
    $(document).off('click', '#blai-semantic-add').on('click', '#blai-semantic-add', () => {
        settings.semanticRules = normalizeSemanticRules([...settings.semanticRules, { instruction: '' }]);
        save(settings.semanticRules.at(-1).id);
        $('#blai-semantic-name').trigger('focus');
    });
    $(document).off('click', '#blai-semantic-examples').on('click', '#blai-semantic-examples', () => {
        const added = generalPreset.semanticRules.filter(example => !settings.semanticRules.some(rule =>
            rule.id === example.id || rule.instruction.trim() === example.instruction));
        if (!added.length) return showToast('示例已在清单中');
        settings.semanticRules.push(...normalizeSemanticRules(added));
        save(added[0].id);
        showToast(`已添加 ${added.length} 条示例，请保存当前规则集`);
    });
    $(document).off('click', '#blai-semantic-delete').on('click', '#blai-semantic-delete', () => {
        const id = $('#blai-semantic-list').val();
        const rule = settings.semanticRules.find(item => item.id === id);
        if (!rule || !confirm(`删除语义规则「${rule.name || id}」？`)) return;
        settings.semanticRules = settings.semanticRules.filter(item => item !== rule);
        save();
    });
    const fields = '#blai-semantic-editor [data-semantic-field]';
    $(document).off('input change', fields).on('input change', fields, function(event) {
        const id = $('#blai-semantic-list').val();
        const rule = settings.semanticRules.find(item => item.id === id);
        if (!rule) return;
        rule[this.dataset.semanticField] = this.type === 'checkbox' ? this.checked : this.value;
        if (event.type === 'change') save(id);
        else {
            updateSemanticStatus(settings);
            saveSettingsDebounced();
        }
    });
    $(document).off('click', '#blai-prompt-compare').on('click', '#blai-prompt-compare', () => comparePrompts(settings, { manual: true }));
    $(document).off('click', '#blai-prompt-default').on('click', '#blai-prompt-default', () => comparePrompts(settings, { manual: true, builtIn: true }));
}

export function comparePrompts(settings, { manual = false, builtIn = false } = {}) {
    if (builtIn && !manual && settings.promptUpdateSeen === builtInPromptVersion) return false;
    const dialog = globalThis.document?.querySelector?.('#blai-prompt-dialog');
    const name = settings.activePreset;
    const entry = settings.presets?.[name];
    const stored = builtIn ? defaultAiRewriteSettings : getPresetAiRewriteSettings(entry);
    if (!dialog || dialog.open || !stored) return false;
    const ai = settings.aiRewrite;
    const changed = [];
    const promptFields = { promptTemplate: '精准提示词', semanticPromptTemplate: '巡检补充要求' };
    const fields = dialog.querySelector('.blai-prompt-fields');
    fields.replaceChildren();
    for (const [key, label] of Object.entries(promptFields)) {
        const current = ai[key] || '';
        const next = stored[key];
        const left = current.split(/\r?\n/);
        const right = (next ?? '').split(/\r?\n/);
        let line = 0;
        while (line < left.length && left[line] === right[line]) line++;
        if (line === left.length && line === right.length) continue;
        if (next !== undefined) changed.push(key);
        for (const [source, text] of [['当前全局', current], [builtIn ? '新版内置' : '预设', next]]) {
            const field = document.createElement('label');
            field.textContent = source + ' · ' + label + (next === undefined ? '' : `（首处差异在第 ${line + 1} 行）`);
            const input = document.createElement('textarea');
            input.readOnly = true;
            input.value = text ?? '';
            input.rows = Math.min(9, Math.max(2, Math.ceil(input.value.length / 22), input.value.split('\n').length));
            input.placeholder = text === undefined ? '此预设未提供，保留当前内容' : '（空）';
            field.append(input);
            fields.append(field);
        }
    }
    if (!fields.childElementCount) {
        if (manual) showToast(builtIn ? '已在使用新版内置提示词' : '当前全局与预设提示词相同');
        return false;
    }
    if (!manual && !changed.length) return false;
    $('#blai-prompt-dialog-title').text(builtIn ? `词汇映射 ${builtInPromptVersion} · 更换全局提示词？`
        : `提示词对比 · ${name}（预设协议 ${stored.promptProtocolVersion}）`);
    $('#blai-prompt-description').text(builtIn
        ? '新版更强调保留台词原话、否定含义和动作先后。只更换下方有差异的全局提示词，规则集和接口设置不变。以后可在 AI 页重新选择。'
        : '下方只列出有差异的提示词。普通聊天使用全局设置，深度净化使用所选预设。同步不会修改连接、参数或开关。');
    $('#blai-prompt-use').text(builtIn ? '使用新版提示词' : '使用预设提示词').prop('disabled', !changed.length);
    $('#blai-prompt-write').prop('hidden', builtIn || !manual);
    dialog.returnValue = '';
    dialog.onclose = () => {
        if (!builtIn && (settings.activePreset !== name || settings.presets[name] !== entry)) return;
        if (builtIn && ['keep', 'use'].includes(dialog.returnValue)) settings.promptUpdateSeen = builtInPromptVersion;
        if (dialog.returnValue === 'use') {
            for (const key of changed) settings.aiRewrite[key] = stored[key];
            $('#blai-ai-prompt, #blai-ai-prompt-expanded').val(settings.aiRewrite.promptTemplate);
            $('#blai-ai-semantic-prompt').val(settings.aiRewrite.semanticPromptTemplate);
        } else if (!builtIn && manual && dialog.returnValue === 'write') {
            for (const key of Object.keys(promptFields)) entry.aiRewrite[key] = ai[key];
            entry.aiRewrite.promptProtocolVersion = ai.promptProtocolVersion;
        } else if (!builtIn || dialog.returnValue !== 'keep') return;
        getAppContext().saveSettingsDebounced();
        if (dialog.returnValue !== 'keep') showToast(dialog.returnValue === 'use' ? '已更新全局提示词' : '已更新预设提示词');
    };
    dialog.showModal();
    dialog.scrollTop = fields.scrollTop = 0;
    return true;
}
