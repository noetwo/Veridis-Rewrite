import { getActiveSemanticRules } from '../aiRewrite/semantic.js';
import { getAppContext } from '../host/appContext.js';
import { showToast } from '../ui/notifications.js';
import { getPresetAiRewriteSettings, normalizeSemanticRules } from './model.js';

const examples = [
    ['memory', '叙事比喻', '记忆收纳', '旁白把记忆写成归档、收纳或机械操作时，直述人物记住的事实。保留真实的存取、整理和档案操作。'],
    ['emotion', '重复解释', '动作重复解释情绪', '动作已写明情绪时，删去紧接着重复解释该情绪的身体反应。保留唯一的情绪线索、转折和影响后续的动作。'],
    ['dialogue', '重复解释', '复述台词', '旁白只把上一句台词换词重复一遍时，去掉复述。保留台词、说话人、言外之意和新信息。'],
    ['force', '动作修饰', '用力套话', '在动作已体现力度时，删去狠命、死命等同义的多余用力修饰。保留决定动作结果的程度和真实命令。'],
    ['pause', '动作修饰', '停顿叠写', '同一处停顿被多个近义短语反复描写时，只保留最具体的一处。保留有先后区别的动作、时长和节奏变化。'],
    ['silence', '叙事比喻', '沉默实体化', '旁白把沉默写成有重量、质地或流动的物体时，直述谁没有说话。主语不明时不要猜测，保留真实的物理变化。'],
].map(([id, group, name, instruction]) => ({ id: 'example-' + id, group, name, instruction, enabled: true }));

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
        const added = examples.filter(example => !settings.semanticRules.some(rule =>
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
    $(document).off('click', '#blai-prompt-compare').on('click', '#blai-prompt-compare', () => comparePresetPrompts(settings, true));
}

export function comparePresetPrompts(settings, manual = false) {
    const dialog = globalThis.document?.querySelector?.('#blai-prompt-dialog');
    const name = settings.activePreset;
    const entry = settings.presets[name];
    const stored = getPresetAiRewriteSettings(entry);
    if (!dialog || !stored) return;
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
        for (const [source, text] of [['当前全局', current], ['预设', next]]) {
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
        if (manual) showToast('当前全局与预设提示词相同');
        return;
    }
    if (!manual && !changed.length) return;
    $('#blai-prompt-dialog-title').text(`提示词对比 · ${name}（预设协议 ${stored.promptProtocolVersion}）`);
    $('#blai-prompt-use').prop('disabled', !changed.length);
    $('#blai-prompt-write').prop('hidden', !manual);
    dialog.returnValue = '';
    dialog.onclose = () => {
        if (settings.activePreset !== name || settings.presets[name] !== entry) return;
        if (dialog.returnValue === 'use') {
            for (const key of changed) settings.aiRewrite[key] = stored[key];
            $('#blai-ai-prompt, #blai-ai-prompt-expanded').val(settings.aiRewrite.promptTemplate);
            $('#blai-ai-semantic-prompt').val(settings.aiRewrite.semanticPromptTemplate);
        } else if (dialog.returnValue === 'write') {
            for (const key of Object.keys(promptFields)) entry.aiRewrite[key] = ai[key];
            entry.aiRewrite.promptProtocolVersion = ai.promptProtocolVersion;
        } else return;
        getAppContext().saveSettingsDebounced();
        showToast(dialog.returnValue === 'use' ? '已更新全局提示词' : '已更新预设提示词');
    };
    dialog.showModal();
    dialog.scrollTop = 0;
}
