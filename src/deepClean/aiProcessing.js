import { buildAiRewriteGenerateRawConfig, callTavernHelperGenerateRaw } from '../aiRewrite/generation.js';
import { parseAiRewriteResponseObject, parseSemanticResponse, validateAiRewriteEntries } from '../aiRewrite/response.js';
import { validateRewriteScopes } from '../aiRewrite/semantic.js';
import { hasEditableBody } from '../aiRewrite/scope.js';
import { createDeepCleanMatcherSettings, getDeepCleanItemAiScopeSettings } from './scan.js';
import { getPresetAiRewriteSettings } from '../presets/model.js';
import { renderDeepCleanAiRequest } from './aiPlanning.js';

const deepCleanAiRequestTimeoutMs = 300_000;

async function callDeepCleanGenerateRaw(requestConfig, signal) {
    const controller = new AbortController();
    const abort = () => controller.abort('stopped');
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort('timeout'), deepCleanAiRequestTimeoutMs);
    try {
        return await callTavernHelperGenerateRaw(requestConfig, controller.signal);
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        controller.abort();
    }
}

function getFrozenAiSettings(run) {
    const presetSettings = getPresetAiRewriteSettings(run.input?.preset);
    if (!presetSettings) throw new Error('Deep Clean frozen preset has no AI Prompt settings');
    return {
        ...presetSettings,
        baseUrl: String(run.input?.aiConnection?.baseUrl || '').trim(),
        apiKey: String(run.input?.aiConnection?.apiKey || ''),
        model: String(run.input?.aiConnection?.model || '').trim(),
        excludedParameters: String(run.input?.aiConnection?.excludedParameters || ''),
        additionalParameters: String(run.input?.aiConnection?.additionalParameters || ''),
        streamingEnabled: run.input?.aiConnection?.streamingEnabled === true,
    };
}

function hasCompleteConnection(aiSettings) {
    return Boolean(aiSettings.baseUrl && aiSettings.apiKey && aiSettings.model);
}

function partitionResponseEntries(parsed, requestItems) {
    const entriesByItemIndex = new Map(requestItems.map((item) => [item.itemIndex, []]));
    for (const entry of Object.entries(parsed)) {
        const id = String(entry[0] || '');
        const ownerMatch = id.match(/^item-(\d+)(?:-|$)/);
        const itemIndex = ownerMatch ? Number(ownerMatch[1]) : -1;
        const ownedEntries = entriesByItemIndex.get(itemIndex);
        if (!ownedEntries) throw new Error(`Deep Clean AI returned unowned id: ${id || '(empty)'}`);
        ownedEntries.push(entry);
    }
    return entriesByItemIndex;
}

function getRewriteRange(requestItem, rewriteItem) {
    const sourceSegment = requestItem.sourceSegments?.[rewriteItem.segmentIndex];
    if (!sourceSegment) throw new Error(`Deep Clean AI target has no source segment: ${rewriteItem.id}`);
    const start = sourceSegment.start + rewriteItem.relativeStart;
    return { start, end: start + String(rewriteItem.text || '').length };
}

function applyAcceptedItemRewrites(effectiveSource, requestItem, accepted, fallback = []) {
    const replacements = requestItem.rewriteItems.filter(item => accepted.has(item.id)).map((rewriteItem) => {
        const range = getRewriteRange(requestItem, rewriteItem);
        if (effectiveSource.slice(range.start, range.end) !== String(rewriteItem.text || '')) {
            throw new Error(`Deep Clean AI target no longer matches source: ${rewriteItem.id}`);
        }
        return { ...range, rewritten: accepted.get(rewriteItem.id) };
    }).concat(fallback).sort((left, right) => right.start - left.start);

    for (let index = 1; index < replacements.length; index++) {
        const previous = replacements[index - 1];
        const current = replacements[index];
        if (current.end > previous.start
            || (current.start === previous.start && current.end === previous.end)) {
            return null;
        }
    }

    let candidate = effectiveSource;
    for (const replacement of replacements) {
        candidate = candidate.slice(0, replacement.start)
            + replacement.rewritten
            + candidate.slice(replacement.end);
    }
    return candidate;
}

export function resolveDeepCleanFinalProposedText(run, itemIndex) {
    const aiResult = run.aiProposedResults?.find((entry) => entry?.itemIndex === itemIndex);
    if (aiResult) return String(aiResult.aiCandidate || '');
    const programResult = run.programProposedResults?.find((entry) => entry?.itemIndex === itemIndex);
    if (programResult) return String(programResult.programCandidate || '');
    return String(run.contentItems?.[itemIndex]?.originalText || '');
}

function replaceProgramCandidate(programProposedResults, itemIndex, programCandidate, originalText) {
    const nextResults = programProposedResults.filter((entry) => entry?.itemIndex !== itemIndex);
    if (programCandidate !== originalText) nextResults.push({ itemIndex, programCandidate });
    return nextResults;
}

function projectedFallbacks(requestItem) {
    const projectedMatches = requestItem.rewriteItems
        .flatMap((rewriteItem) => Array.isArray(rewriteItem.matches) ? rewriteItem.matches : [])
        .filter((match) => Number.isInteger(match?.projectedStart)
            && Number.isInteger(match?.projectedEnd))
        .sort((left, right) => right.projectedStart - left.projectedStart
            || right.projectedEnd - left.projectedEnd);
    const appliedRanges = [];
    for (const match of projectedMatches) {
        const start = match.projectedStart;
        const end = match.projectedEnd;
        if (start < 0
            || end < start
            || end > requestItem.requestSource.length
            || appliedRanges.some((range) => start < range.end && range.start < end)) {
            continue;
        }
        appliedRanges.push({ start, end, rewritten: String(match.programFallbackText ?? '') });
    }
    return appliedRanges;
}

export async function executeDeepCleanAiRequests(run, { onProgress, shouldStop, signal } = {}) {
    const stopped = () => signal?.aborted || shouldStop?.();
    const requests = Array.isArray(run.aiRequestPlan?.requests) ? run.aiRequestPlan.requests : [];
    const aiSettings = getFrozenAiSettings(run);
    const aiProposedResults = [];
    let programProposedResults = Array.isArray(run.programProposedResults) ? [...run.programProposedResults] : [];
    const failedItemIndexes = new Set();
    const failedRequestIndexes = [];
    const inspections = new Map();
    let ignoredSemanticCount = 0;
    function collectWindow(item, result) {
        let entry = inspections.get(item.itemIndex);
        if (!entry) {
            entry = { ...item, rewriteItems: [], accepted: new Map(), sources: new Map(), fallback: [] };
            inspections.set(item.itemIndex, entry);
        }
        if (!result) {
            entry.fallback.push(...projectedFallbacks(item));
            return;
        }
        entry.rewriteItems.push(...item.rewriteItems);
        for (const [id, text] of result.accepted) entry.accepted.set(id, text);
        for (const [id, names] of result.sources) entry.sources.set(id, names);
        ignoredSemanticCount += result.rejectedCount;
    }
    function fallback(item) {
        if (item.semanticRules?.length) return collectWindow(item);
        const candidate = applyAcceptedItemRewrites(item.requestSource, item, new Map(), projectedFallbacks(item));
        if (candidate !== null) programProposedResults = replaceProgramCandidate(programProposedResults, item.itemIndex,
            candidate, run.contentItems[item.itemIndex].originalText);
    }
    const stoppedResult = () => ({
        aiProposedResults,
        programProposedResults,
        aiFailedItemIndexes: [...failedItemIndexes].sort((left, right) => left - right),
        aiFailedRequestIndexes: [...failedRequestIndexes],
        stopped: true,
    });
    for (const requestItem of run.aiRequestPlan?.oversizedRequestItems || []) {
        if (!requestItem.semanticRules?.length) fallback(requestItem);
    }
    onProgress?.({ completed: 0, planned: requests.length });

    let completed = 0;
    for (let requestIndex = 0; requestIndex < requests.length; requestIndex++) {
        const request = requests[requestIndex];
        if (stopped()) return stoppedResult();
        const reconstructed = renderDeepCleanAiRequest(run, request);
        try {
            if (!hasCompleteConnection(aiSettings)) throw new Error('Deep Clean AI connection is incomplete');
            const requestConfig = buildAiRewriteGenerateRawConfig(reconstructed.prompt, aiSettings,
                'veridis-deep-clean-' + Date.now() + '-' + requestIndex);
            const response = await callDeepCleanGenerateRaw(requestConfig, signal);
            if (stopped()) return stoppedResult();
            const responseText = typeof response === 'string' ? response : String(response ?? '');
            if (!responseText) throw new Error('Deep Clean AI returned an empty response');
            const inspection = reconstructed.requestItems[0]?.semanticRules;
            const entriesByItemIndex = inspection?.length ? null
                : partitionResponseEntries(parseAiRewriteResponseObject(responseText), reconstructed.requestItems);

            for (const requestItem of reconstructed.requestItems) {
                if (inspection?.length) {
                    collectWindow(requestItem, parseSemanticResponse(responseText, requestItem.rewriteItems, inspection));
                    continue;
                }
                try {
                    const itemById = new Map(requestItem.rewriteItems.map((item) => [item.id, item]));
                    const accepted = validateAiRewriteEntries(
                        entriesByItemIndex.get(requestItem.itemIndex) || [],
                        itemById,
                    );
                    const originalSource = String(run.contentItems?.[requestItem.itemIndex]?.originalText || '');
                    const programSource = String(run.programProposedResults
                        ?.find((entry) => entry?.itemIndex === requestItem.itemIndex)
                        ?.programCandidate ?? originalSource);
                    ignoredSemanticCount += validateRewriteScopes(programSource, { editable: requestItem.editable, segments: requestItem.sourceSegments },
                        requestItem.rewriteItems, accepted);
                    const aiCandidate = applyAcceptedItemRewrites(programSource, requestItem, accepted);
                    if (aiCandidate === null) {
                        failedItemIndexes.add(requestItem.itemIndex);
                        continue;
                    }
                    if (aiCandidate !== programSource) {
                        aiProposedResults.push({ itemIndex: requestItem.itemIndex, aiCandidate });
                    }
                } catch {
                    failedItemIndexes.add(requestItem.itemIndex);
                    fallback(requestItem);
                }
            }
        } catch {
            if (stopped()) return stoppedResult();
            failedRequestIndexes.push(requestIndex);
            reconstructed.requestItems.forEach((requestItem) => {
                failedItemIndexes.add(requestItem.itemIndex);
                fallback(requestItem);
            });
        }
        if (stopped()) return stoppedResult();
        completed += 1;
        onProgress?.({ completed, planned: requests.length });
    }

    // All windows use the same Program coordinates. Apply once so length changes cannot shift later IDs.
    for (const item of inspections.values()) {
        const { itemIndex, requestSource, rewriteItems, accepted, sources, fallback } = item;
        ignoredSemanticCount += validateRewriteScopes(requestSource, { editable: item.editable, segments: item.sourceSegments },
            rewriteItems, accepted, sources);
        const aiCandidate = applyAcceptedItemRewrites(requestSource, item, accepted, fallback);
        if (aiCandidate === null) failedItemIndexes.add(itemIndex);
        else if (aiCandidate !== requestSource) {
            if (!hasEditableBody(aiCandidate, createDeepCleanMatcherSettings(run.input),
                getDeepCleanItemAiScopeSettings(run.input, run.contentItems[itemIndex]))) {
                ignoredSemanticCount += accepted.size + fallback.length;
                continue;
            }
            if (accepted.size) aiProposedResults.push({ itemIndex, aiCandidate, semanticNames: [...new Set([...sources.values()].flat())] });
            else programProposedResults = replaceProgramCandidate(programProposedResults, itemIndex,
                aiCandidate, run.contentItems[itemIndex].originalText);
        }
    }
    return {
        aiProposedResults,
        ignoredSemanticCount,
        programProposedResults,
        aiFailedItemIndexes: [...failedItemIndexes].sort((left, right) => left - right),
        aiFailedRequestIndexes: failedRequestIndexes,
    };
}
