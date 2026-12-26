import { defaultAiRewriteSettings, normalizeAiSamplingSettings } from './defaults.js';
import { normalizeOptionalXmlTagListInput } from '../scope/model.js';

export function normalizeAiModelOptions(options) {
    if (!Array.isArray(options)) return [];
    return [...new Set(options.map(value => String(value || '').trim()).filter(Boolean))];
}

export function normalizeAiApiPresetEntry(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    return {
        baseUrl: String(value.baseUrl || '').trim(),
        apiKey: String(value.apiKey || ''),
        model: String(value.model || '').trim(),
        excludedParameters: String(value.excludedParameters || ''),
        additionalParameters: String(value.additionalParameters || ''),
        streamingEnabled: value.streamingEnabled === true,
        modelOptions: normalizeAiModelOptions(value.modelOptions),
        ...normalizeAiSamplingSettings(value),
        xmlScopeTag: normalizeOptionalXmlTagListInput(value.xmlScopeTag, defaultAiRewriteSettings.xmlScopeTag),
    };
}
