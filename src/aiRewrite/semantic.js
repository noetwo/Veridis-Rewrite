import { splitTextRangeIntoSentences } from '../text/sentences.js';
import { defaultAiRewriteSettings } from '../settings/defaults.js';
import { collectDialogueRanges } from '../rules/matchScope.js';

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

function preservesExceptions(item, text) {
    if (!item.exceptions?.length) return true;
    const separator = /[，,；;。！？!?“”「」『』"＂\n]/u;
    const positions = new Map();
    let previous = -1;
    for (const { start, end } of [...item.exceptions].sort((a, b) => a.start - b.start)) {
        const from = start - item.start;
        const phrase = item.text.slice(from, end - item.start);
        if (!phrase) continue;
        if (!positions.has(phrase)) {
            const mapped = new Map();
            let next = -1;
            for (let at = item.text.indexOf(phrase); at >= 0; at = item.text.indexOf(phrase, at + 1)) {
                next = text.indexOf(phrase, next + 1);
                if (next < 0) return false;
                mapped.set(at, next);
            }
            if (text.includes(phrase, next + 1)) return false;
            positions.set(phrase, mapped);
        }
        const at = positions.get(phrase).get(from);
        if (at === undefined || at < previous
            || text.slice(0, at).split(separator).length !== item.text.slice(0, from).split(separator).length) return false;
        previous = at;
    }
    return true;
}

function respectsScope(item, text, quotes) {
    if (text === item.text) return true;
    if (!preservesExceptions(item, text)) return false;
    const onlySpeech = item.matches.length && item.matches.every(m => m.textScope === 'dialogue');
    if (!quotes.length && !onlySpeech && !item.matches.some(m => m.textScope === 'narration')) return true;
    // Compare the spaces between delimiters too, including empty leading/trailing narration.
    const delimiter = /([“”「」『』"＂])/u;
    const original = item.text.split(delimiter), result = text.split(delimiter);
    if (original.length !== result.length || !text.trim() && quotes.length) return false;
    let offset = item.start;
    for (const [index, part] of original.entries()) {
        const start = offset;
        offset += part.length;
        if (part === result[index]) continue;
        if (index % 2) return false;
        const quote = quotes.find(q => q.start < start && offset < q.end);
        if (!quote) {
            if (onlySpeech) return false;
            continue;
        }
        if (!item.matches.some(match => {
            const from = match.projectedStart ?? item.start + match.relativeStart;
            const to = match.projectedEnd ?? from + match.matchedText.length;
            return match.textScope !== 'narration' && from < quote.end - 1 && to > quote.start + 1 && from < to;
        })) return false;
    }
    return true;
}

// Use the whole editable source, since a quote can cross lines, protected gaps and request windows.
export function validateRewriteScopes(source, scope, items, accepted, sources) {
    if (!accepted.size) return 0;
    const quotes = collectDialogueRanges(source, scope);
    let first = 0, blocked = 0;
    for (const item of items) {
        const text = accepted.get(item.id);
        if (text === undefined) continue;
        while (first < quotes.length && quotes[first].end <= item.start) first++;
        let last = first;
        while (last < quotes.length && quotes[last].start < item.end) last++;
        if (respectsScope(item, text, quotes.slice(first, last))) continue;
        accepted.delete(item.id);
        sources?.delete(item.id);
        blocked++;
    }
    return blocked;
}
