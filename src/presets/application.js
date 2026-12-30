/**
 * Owns application of a selected/effective Preset to authoritative Veridis settings,
 * including Rule snapshot application and persistence. Global AI settings stay independent. It does not own
 * Preset event registration.
 */
import { extensionName } from '../settings/defaults.js';
import { getAppContext } from '../host/appContext.js';
import { markRulesDataDirty } from '../rules/state.js';
import { presetsRuntimeState } from './state.js';
import { logger } from '../log.js';
import { getCurrentCharacterContext, getCurrentChatCompletionPresetName } from '../host/context.js';
import { deepClone, getPresetRules, normalizeSemanticRules } from './model.js';
import { renderSemanticSettings } from './semanticUi.js';
import { renderTags } from '../rules/view.js';
import { getPresetForCharacter, migrateCharacterBindings } from './bindings.js';
import { refreshCharacterBindingUI, updateToolbarUI } from './view.js';

export function hasActivePresetUnsavedChanges() {
    const { extension_settings } = getAppContext();
    const settings = extension_settings[extensionName];
    const active = settings.activePreset;
    if (!active) return false;
    const preset = settings.presets[active];
    return JSON.stringify(settings.rules || []) !== JSON.stringify(getPresetRules(preset))
        || JSON.stringify(settings.semanticRules || []) !== JSON.stringify(preset?.semanticRules || []);
}

export function applyPresetByName(name, options = {}) {
    const { extension_settings, saveSettingsDebounced } = getAppContext();
    const settings = extension_settings[extensionName];
    const presetName = String(name || '');
    const presetExists = !!(presetName && settings.presets?.[presetName]);
    const presetEntry = presetExists ? settings.presets[presetName] : null;
    settings.activePreset = presetExists ? presetName : '';
    settings.rules = presetExists ? deepClone(getPresetRules(presetEntry)) : [];
    settings.semanticRules = normalizeSemanticRules(presetEntry?.semanticRules);
    renderSemanticSettings(settings);
    markRulesDataDirty();
    saveSettingsDebounced();
    logger.info(`切换预设: ${presetName || '(临时规则)'}, 存在=${presetExists}`);
    if (!options.skipRender) {
        updateToolbarUI();
        renderTags();
    }
}

export function applyCharacterPresetBinding(force = false) {
    const { extension_settings } = getAppContext();
    const context = getCurrentCharacterContext();
    const chatCompletionPresetName = getCurrentChatCompletionPresetName();
    const bindingSignature = `${context.key || ''}\n${chatCompletionPresetName || ''}`;
    const bindingContextChanged = bindingSignature !== presetsRuntimeState.lastPresetBindingSignature;
    if (!force && !bindingContextChanged) return;
    presetsRuntimeState.lastPresetBindingSignature = bindingSignature;

    migrateCharacterBindings();
    const settings = extension_settings[extensionName];
    const presetName = getPresetForCharacter(context.key, { chatCompletionPresetName });
    if (presetName && presetName !== settings.activePreset) {
        const edited = settings.activePreset ? hasActivePresetUnsavedChanges() : settings.rules?.length || settings.semanticRules?.length;
        if (edited) {
            if (bindingContextChanged) globalThis.toastr?.warning?.('当前规则尚未存档，已保留修改并暂停自动切换预设。');
        } else {
            applyPresetByName(presetName);
            return;
        }
    }
    refreshCharacterBindingUI();
}
