import { renderMultiItemPromptPure, renderPromptPure } from '../aiRewrite/planning.js';
import { completePromptLimit, getActiveSemanticRules, groupSemanticItems } from '../aiRewrite/semantic.js';
import { analyzeAiScope, isEditableRange } from '../aiRewrite/scope.js';
import { getPresetAiRewriteSettings } from '../presets/model.js';
import { getDeepCleanItemAiScopeSettings } from './scan.js';

const normalSourceLimit = 40_000;

function getFrozenPromptSettings(input) {
    const aiSettings = getPresetAiRewriteSettings(input.preset);
    if (!aiSettings) throw new Error('Deep Clean frozen preset has no AI Prompt settings');
    return {
        ...aiSettings,
        protectXmlComments: input.processingSemantics?.aiProtectXmlComments === true,
    };
}

function getPromptScopeSettings(input) {
    const semantics = input.processingSemantics || {};
    return {
        scopeTags: semantics.scopeTags || [],
        scopeTagBuiltinDismissed: semantics.scopeTagBuiltinDismissed || [],
        scopeTagMode: semantics.scopeTagMode === 'cleanse-inside' ? 'cleanse-inside' : 'protect',
    };
}

function createPlanningContext(run) {
    return {
        input: run.input,
        contentItems: run.contentItems,
        programResults: new Map((run.programProposedResults || []).map(result => [result.itemIndex, result])),
        promptSettings: getFrozenPromptSettings(run.input),
        promptScopeSettings: getPromptScopeSettings(run.input),
    };
}

function buildRequestItem(context, itemIndex) {
    const item = context.contentItems[itemIndex];
    if (!item || item.aiEligible !== true || item.protectionReason) return null;

    const programResult = context.programResults.get(itemIndex);
    const effectiveSource = String(programResult?.programCandidate ?? item.originalText ?? '');
    const programRewriteItems = Array.isArray(programResult?.rewriteItems) ? programResult.rewriteItems : [];
    if (programRewriteItems.length === 0) return null;

    // Retain the full source until redaction; a protected parent may surround a body tag.
    const aiSettings = getDeepCleanItemAiScopeSettings(context.input, item);
    const scope = analyzeAiScope(effectiveSource, context.promptScopeSettings, aiSettings);
    const inspection = programResult.semanticInspection === true && item.kind === 'assistant-swipe'
        && context.input.semanticInspection === true;
    const rewriteItems = [];
    for (const target of programRewriteItems) {
        if (!isEditableRange(scope, target.start, target.end) || (inspection && !target.text.trim())) continue;
        const segment = scope.segments.find(s => target.start >= s.start && target.end <= s.end);
        if (!segment) continue;
        const last = rewriteItems.at(-1);
        // A Program replacement may have collapsed several original sentences into one.
        if (inspection && last && last.end > target.start) {
            last.end = Math.max(last.end, target.end);
            last.text = effectiveSource.slice(last.start, last.end);
            if (last.semantic && !target.semantic) last.id = target.id;
            last.semantic = last.semantic && target.semantic;
            last.matches = [...last.matches, ...target.matches];
            if (target.exceptions) last.exceptions = [...(last.exceptions || []), ...target.exceptions];
        } else {
            rewriteItems.push({ ...target, segmentIndex: segment.index, relativeStart: target.start - segment.start });
        }
    }
    if (!rewriteItems.length) return null;
    return { itemIndex, requestSource: effectiveSource, xmlScopeTag: aiSettings.xmlScopeTag, rewriteItems,
        editable: scope.editable,
        ...(inspection ? { semanticRules: getActiveSemanticRules(context.input.preset.semanticRules) } : {}),
        sourceSegments: scope.segments };
}

function renderRequestItems(context, requestItems) {
    const item = requestItems[0];
    if (item?.semanticRules?.length) {
        return renderPromptPure(item.requestSource, item.rewriteItems, context.promptScopeSettings, {
            ...context.promptSettings, xmlScopeTag: item.xmlScopeTag, semanticRules: item.semanticRules,
            maxContextChars: item.maxContextChars,
        });
    }
    return renderMultiItemPromptPure(
        requestItems,
        context.promptScopeSettings,
        context.promptSettings,
        context.promptSettings.promptTemplate,
    );
}

export function renderDeepCleanAiRequest(run, request) {
    const context = createPlanningContext(run);
    const requestItems = Array.isArray(request?.requestItems) ? request.requestItems : [];
    return {
        prompt: renderRequestItems(context, requestItems),
        requestItems,
    };
}

export function planDeepCleanAiRequests(run, itemIndexes = null) {
    if (run.input?.processingMode !== 'program-ai') {
        throw new Error('Deep Clean AI planning requires Program + AI mode');
    }

    const context = createPlanningContext(run);
    const requests = [];
    const oversizedItemIndexes = [];
    const oversizedRequestItems = [];
    const requestItems = [];

    const planningItemIndexes = Array.isArray(itemIndexes)
        ? itemIndexes
        : context.contentItems.map((_, itemIndex) => itemIndex);
    for (const itemIndex of planningItemIndexes) {
        const requestItem = buildRequestItem(context, itemIndex);
        if (!requestItem) continue;
        if (requestItem.semanticRules?.length) {
            const before = oversizedRequestItems.length;
            const windowItem = group => ({ ...requestItem, maxContextChars: group.maxContextChars, rewriteItems: group.items });
            const groups = groupSemanticItems(requestItem.rewriteItems, context.promptSettings,
                group => renderRequestItems(context, [windowItem(group)]));
            for (const group of groups) {
                if (group.oversized) oversizedRequestItems.push(windowItem(group));
                else requests.push({ itemIndexes: [itemIndex], requestItems: [windowItem(group)] });
            }
            if (oversizedRequestItems.length > before) oversizedItemIndexes.push(itemIndex);
            continue;
        }

        const singlePrompt = renderRequestItems(context, [requestItem]);
        if (singlePrompt.length > completePromptLimit) {
            oversizedItemIndexes.push(itemIndex);
            oversizedRequestItems.push(requestItem);
            continue;
        }
        requestItems.push(requestItem);
    }

    let cursor = 0;
    while (cursor < requestItems.length) {
        const currentItems = [];
        let currentSourceLength = 0;
        while (cursor < requestItems.length) {
            const requestItem = requestItems[cursor];
            const nextSourceLength = currentSourceLength + requestItem.requestSource.length;
            if (currentItems.length > 0 && nextSourceLength > normalSourceLimit) break;
            currentItems.push(requestItem);
            currentSourceLength = nextSourceLength;
            cursor += 1;
            if (currentItems.length === 1 && currentSourceLength > normalSourceLimit) break;
        }

        let completePrompt = renderRequestItems(context, currentItems);
        while (currentItems.length > 1 && completePrompt.length > completePromptLimit) {
            currentItems.pop();
            cursor -= 1;
            completePrompt = renderRequestItems(context, currentItems);
        }

        if (completePrompt.length > completePromptLimit) {
            oversizedItemIndexes.push(currentItems[0].itemIndex);
            oversizedRequestItems.push(currentItems[0]);
            continue;
        }
        requests.push({
            itemIndexes: currentItems.map((item) => item.itemIndex),
            requestItems: currentItems,
        });
    }

    return { requests, oversizedItemIndexes, oversizedRequestItems };
}
