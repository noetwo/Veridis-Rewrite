import { splitTextRangeIntoSentences } from '../text/sentences.js';
import { defaultAiRewriteSettings } from '../settings/defaults.js';

export function getActiveSemanticRules(rules) {
    const active = new Map();
    for (const rule of Array.isArray(rules) ? rules : []) {
        if (rule?.enabled === false || typeof rule?.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(rule.id)
            || typeof rule.instruction !== 'string' || !rule.instruction.trim() || active.has(rule.id)) continue;
        active.set(rule.id, { id: rule.id, name: String(rule.name || rule.id), instruction: rule.instruction.trim() });
    }
    return [...active.values()];
}

export function getChatSemanticRules(settings) {
    return ['hybrid', 'full'].includes(settings.aiRewrite?.semanticMode)
        ? getActiveSemanticRules(settings.semanticRules) : [];
}

// Regular targets are already sorted and may span several sentences.
export function buildSemanticItems(text, scope, items, prefix = '') {
    const result = [];
    let hit = 0, segmentIndex = 0;
    for (const range of scope.editable) {
        while (scope.segments[segmentIndex].end <= range.start) segmentIndex++;
        const segment = scope.segments[segmentIndex];
        for (let { start, end } of splitTextRangeIntoSentences(text, range, { groupInline: true })) {
            while (start < end && /\s/u.test(text[start])) start++;
            while (end > start && /\s/u.test(text[end - 1])) end--;
            while (hit < items.length && items[hit].start < end) result.push(items[hit++]);
            if (start === end || result.at(-1)?.end > start) continue;
            result.push({
                id: prefix + 's' + (result.length + 1), semantic: true, matches: [],
                start, end, text: text.slice(start, end), segmentIndex, relativeStart: start - segment.start,
            });
        }
    }
    return result.concat(items.slice(hit));
}

export const completePromptLimit = 50_000;

export function groupSemanticItems(items, aiSettings, renderWindow) {
    const sourceLimit = Math.max(1000, Math.min(60000, Number(aiSettings.maxContextChars) || defaultAiRewriteSettings.maxContextChars));
    const requiredLimit = Math.max(1, Number(aiSettings.maxItemsPerRequest) || defaultAiRewriteSettings.maxItemsPerRequest);
    const groups = [];
    function plan(targets, maxContextChars) {
        let start = 0;
        while (start < targets.length) {
            let end = start, required = 0;
            while (end < targets.length) {
                const next = targets[end];
                if (end > start && (next.end - targets[start].start > maxContextChars
                    || (!next.semantic && required >= requiredLimit))) break;
                if (!next.semantic) required++;
                end++;
            }
            const batch = targets.slice(start, end);
            start = end;
            const group = { key: 'batch-' + (groups.length + 1), items: batch, maxContextChars };
            if (batch[0].text.length > maxContextChars) group.oversized = true;
            else if (renderWindow(group).length > completePromptLimit) {
                // Short sentences can cost more in markers than in prose. Shrink before sending.
                const smaller = batch.reduce((size, item) => Math.max(size, item.text.length),
                    Math.max(1000, Math.floor(maxContextChars / 2)));
                if (smaller < maxContextChars) {
                    plan(batch, smaller);
                    continue;
                }
                group.oversized = true;
            }
            groups.push(group);
        }
    }
    plan(items, sourceLimit);
    return groups;
}

export const semanticPatchLimit = 8;

// Count after all windows have returned. Keep every valid required rewrite.
export function limitSemanticPatches(items, accepted, sources) {
    const patches = items.filter(item => item.semantic && accepted.has(item.id));
    if (patches.length <= semanticPatchLimit) return 0;
    for (const { id } of patches) {
        accepted.delete(id);
        sources.delete(id);
    }
    return patches.length;
}
