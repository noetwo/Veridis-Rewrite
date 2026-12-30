import { getActiveSemanticRules } from '../aiRewrite/semantic.js';
import { getAppContext } from '../host/appContext.js';
import { safeHtml } from '../ui/html.js';
import { showResponsivePage } from '../ui/shell.js';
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

export function updateSemanticStatus(settings) {
    const ai = settings.aiRewrite;
    const count = getActiveSemanticRules(settings.semanticRules).length;
    const source = settings.activePreset || '临时规则';
    const status = !ai.enabled ? 'AI 改写已关闭' : ai.semanticMode === 'precise' ? '精准模式不巡检'
        : !count ? '无有效语义规则，沿用精准模式' : '使用全局巡检补充要求';
    $('#blai-semantic-status').text(`${source} · ${count} 条有效规则 · ${status}`);
    $('#blai-semantic-count').text(String(settings.semanticRules?.length || 0));
    $('#blai-prompt-compare').prop('disabled', !settings.presets?.[settings.activePreset]?.aiRewrite);
}

function selectRuleTab(semantic) {
    const tab = document.getElementById(semantic ? 'blai-semantic-tab' : 'blai-regular-tab');
    if (semantic && $('#blai-purifier-popup').hasClass('blai-is-batch-mode')) $('#blai-batch-toggle').trigger('click');
    for (const button of document.querySelectorAll('.blai-rule-tabs [role="tab"]')) {
        const active = button === tab;
        button.tabIndex = active ? 0 : -1;
        button.setAttribute('aria-selected', String(active));
        document.getElementById(button.getAttribute('aria-controls')).hidden = !active;
    }
    document.getElementById('blai-regular-tools').hidden = semantic;
    document.getElementById('blai-batch-operations').hidden = semantic;
    document.getElementById('blai-semantic-tools').hidden = !semantic;
    document.getElementById('blai-semantic-filter').hidden = !semantic;
    tab.closest('.page-panel').scrollTop = 0;
    tab.focus({ preventScroll: true });
}

function availableExamples(settings) {
    return examples.filter(example => !settings.semanticRules.some(rule =>
        rule.id === example.id || rule.instruction.trim() === example.instruction));
}

function renderSemanticList(settings) {
    const list = document.getElementById('blai-semantic-list');
    const search = document.getElementById('blai-semantic-search').value.trim().toLowerCase();
    const sort = document.getElementById('blai-semantic-sort');
    sort.disabled = !!search || settings.semanticRules.length < 2;
    const sorting = !sort.disabled && sort.getAttribute('aria-pressed') === 'true';
    sort.setAttribute('aria-pressed', String(sorting));
    sort.textContent = sorting ? '完成排序' : '排序';
    const addExamples = document.getElementById('blai-semantic-examples');
    const missing = availableExamples(settings).length;
    addExamples.hidden = !missing || sorting;
    addExamples.textContent = `添加 ${missing} 条示例`;
    const byGroup = new Map();
    for (const rule of settings.semanticRules) {
        const key = rule.group.trim();
        if (!byGroup.has(key)) byGroup.set(key, []);
        byGroup.get(key).push(rule);
    }
    const groups = [...byGroup.values()];
    const save = () => {
        getAppContext().saveSettingsDebounced();
        updateSemanticStatus(settings);
        renderSemanticList(settings);
    };
    let shown = 0;
    const moveButtons = (i, size, name) => !sorting || size < 2 ? '' : [-1, 1].map(step => {
        const label = (step < 0 ? '上移' : '下移') + safeHtml(name);
        return `<button type="button" class="blai-semantic-move" data-step="${step}" title="${label}" aria-label="${label}" ${i + step < 0 || i + step >= size ? 'disabled' : ''}><i class="fas fa-chevron-${step < 0 ? 'up' : 'down'}" aria-hidden="true"></i></button>`;
    }).join('');
    list.innerHTML = groups.map((group, i) => {
        const title = group[0].group.trim() || '未分组';
        const enabled = group.filter(r => r.enabled).length;
        const rows = group.map((rule, j) => {
            const name = rule.name.trim() || '未命名规则';
            if (search && ![title, name, rule.instruction].some(s => s.toLowerCase().includes(search))) return '';
            shown++;
            return `<div class="blai-semantic-row" data-item="${j}">
                <label class="blai-home-enabled-control">
                    <input type="checkbox" aria-label="启用 ${safeHtml(name)}" ${rule.enabled ? 'checked' : ''}>
                    <span class="blai-home-enabled-indicator" aria-hidden="true"></span>
                </label>
                <button type="button" class="blai-semantic-edit" aria-label="编辑 ${safeHtml(name)}">
                    <strong>${safeHtml(name)}</strong>${sorting ? '' : ' <i class="fas fa-pen blai-semantic-pen" aria-hidden="true"></i>'}
                    <span>${safeHtml(rule.instruction.trim() || '缺少巡检指令，点击补充')}</span>
                </button>
                ${moveButtons(j, group.length, name)}
            </div>`;
        }).join('');
        return rows ? `<article class="blai-home-card" data-group="${i}">
            <header class="blai-home-card-header">
                <label class="blai-home-enabled-control">
                    <input type="checkbox" aria-label="启用整组 ${safeHtml(title)}" ${enabled === group.length ? 'checked' : ''} ${search ? 'disabled' : ''} ${enabled && enabled < group.length ? 'data-mixed' : ''}>
                    <span class="blai-home-enabled-indicator" aria-hidden="true"></span>
                    <span class="blai-home-card-title">${safeHtml(title)}</span>
                    <span class="blai-home-card-count">${enabled}/${group.length}</span>
                </label>
                <div class="blai-home-card-actions">${moveButtons(i, groups.length, title)}</div>
            </header>${rows}</article>` : '';
    }).join('') || `<div class="blai-home-empty-state"><strong>${search ? '没有匹配的语义规则' : '当前预设还没有语义规则'}</strong><span>${search ? '换个关键词或清空搜索框' : '新增一条巡检指令，或添加 6 条示例后按需编辑'}</span></div>`;
    for (const box of list.querySelectorAll('[data-mixed]')) box.indeterminate = true;
    document.getElementById('blai-semantic-result').textContent = search
        ? `找到 ${shown} 条，清空搜索可调整顺序` : `${groups.length} 组，${getActiveSemanticRules(settings.semanticRules).length} 条有效`;
    list.onchange = event => {
        const box = event.target;
        if (!box.matches('input[type=checkbox]')) return;
        const group = groups[box.closest('article').dataset.group];
        const row = box.closest('[data-item]');
        for (const rule of row ? [group[row.dataset.item]] : group) rule.enabled = box.checked;
        const inputs = [...list.querySelectorAll('input')];
        const index = inputs.indexOf(box);
        save();
        list.querySelectorAll('input')[index]?.focus({ preventScroll: true });
    };
    list.onclick = event => {
        const button = event.target.closest('button');
        if (!button) return;
        const i = Number(button.closest('article').dataset.group);
        const row = button.closest('[data-item]');
        const j = row ? Number(row.dataset.item) : i;
        const items = row ? groups[i] : groups;
        if (button.classList.contains('blai-semantic-edit')) return editSemanticRule(settings, items[j]);
        const step = Number(button.dataset.step);
        const next = j + step;
        if (!sorting || !items[next]) return;
        [items[j], items[next]] = [items[next], items[j]];
        settings.semanticRules = groups.flat();
        save();
        const target = row ? `[data-group="${i}"] [data-item="${next}"]` : `[data-group="${next}"] header`;
        const parent = list.querySelector(target);
        (parent.querySelector(`[data-step="${step}"]:enabled`) || parent.querySelector('button:enabled'))?.focus();
    };
}

export function renderSemanticSettings(settings) {
    if (!globalThis.document?.querySelector?.('#blai-semantic-list')) return;
    const editor = document.getElementById('blai-semantic-editor');
    if (editor.open) editor.close();
    document.getElementById('blai-semantic-search').value = '';
    document.getElementById('blai-semantic-sort').setAttribute('aria-pressed', 'false');
    updateSemanticStatus(settings);
    renderSemanticList(settings);
}

function editSemanticRule(settings, rule) {
    const editor = document.getElementById('blai-semantic-editor');
    const form = editor.querySelector('form');
    const rules = settings.semanticRules;
    const name = document.getElementById('blai-semantic-name');
    const group = document.getElementById('blai-semantic-group');
    const enabled = document.getElementById('blai-semantic-enabled');
    const instruction = document.getElementById('blai-semantic-instruction');
    const remove = document.getElementById('blai-semantic-delete');
    document.getElementById('blai-semantic-editor-title').textContent = rule ? '编辑语义规则' : '新增语义规则';
    const groups = [...new Set(rules.map(r => r.group).filter(Boolean))];
    document.getElementById('blai-semantic-groups').replaceChildren(...groups.map(g => new Option(g,g)));
    name.value = rule?.name || '';
    group.value = rule?.group || '';
    enabled.checked = rule?.enabled !== false;
    instruction.value = rule?.instruction || '';
    instruction.setCustomValidity('');
    instruction.oninput = () => instruction.setCustomValidity('');
    const commit = () => {
        editor.close();
        renderSemanticSettings(settings);
        getAppContext().saveSettingsDebounced();
    };
    form.onsubmit = event => {
        event.preventDefault();
        if (rules !== settings.semanticRules) return editor.close();
        if (!instruction.value.trim()) {
            instruction.setCustomValidity('请填写巡检指令');
            return instruction.reportValidity();
        }
        const fields = { name: name.value.trim(), group: group.value.trim(), enabled: enabled.checked, instruction: instruction.value.trim() };
        if (rule) Object.assign(rule, fields);
        else settings.semanticRules = normalizeSemanticRules([...rules, fields]);
        commit();
    };
    remove.hidden = !rule;
    remove.onclick = () => {
        if (!rule || rules !== settings.semanticRules || !confirm(`删除语义规则「${rule.name || rule.id}」？`)) return;
        settings.semanticRules = rules.filter(r => r !== rule);
        commit();
    };
    document.getElementById('blai-semantic-cancel').onclick = () => editor.close();
    editor.showModal();
}

export function bindSemanticSettings(settings) {
    const { saveSettingsDebounced } = getAppContext();
    renderSemanticSettings(settings);
    const tabs = '.blai-rule-tabs [role=tab]';
    $(document).off('click', tabs).on('click', tabs, function() { selectRuleTab(this.id === 'blai-semantic-tab'); });
    $(document).off('keydown', tabs).on('keydown', tabs, function(event) {
        if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
        event.preventDefault();
        selectRuleTab(event.key === 'End' || (event.key !== 'Home' && this.id !== 'blai-semantic-tab'));
    });
    $(document).off('click', '#blai-semantic-manage').on('click', '#blai-semantic-manage', () => {
        showResponsivePage('overview');
        selectRuleTab(true);
    });
    $(document).off('input', '#blai-semantic-search').on('input', '#blai-semantic-search', () => renderSemanticList(settings));
    $(document).off('click', '#blai-semantic-sort').on('click', '#blai-semantic-sort', function() {
        this.setAttribute('aria-pressed', String(this.getAttribute('aria-pressed') !== 'true'));
        renderSemanticList(settings);
    });
    $(document).off('click', '#blai-semantic-add').on('click', '#blai-semantic-add', () => editSemanticRule(settings));
    $(document).off('click', '#blai-semantic-examples').on('click', '#blai-semantic-examples', () => {
        const added = availableExamples(settings);
        if (!added.length) return showToast('示例已在清单中');
        settings.semanticRules.push(...normalizeSemanticRules(added));
        renderSemanticSettings(settings);
        saveSettingsDebounced();
        showToast(`已添加 ${added.length} 条示例，请保存当前规则集`);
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
