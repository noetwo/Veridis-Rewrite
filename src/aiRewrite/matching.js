import { splitTextRangeIntoSentences } from '../text/sentences.js';
import { logger } from '../log.js';
import { compileProcessors, resolveProcessorReplacement } from '../rules/engine.js';
import { advanceRegexLastIndex } from '../rules/regex.js';
import { createMatchFilter } from '../rules/matchScope.js';
import { getZhVariantCompatOptions, isZhDictionaryReady } from '../zh/dictionary.js';
import { analyzeAiScope, collectAiXmlScopeSegments, isEditableRange } from './scope.js';

export { getAiXmlScopeTags, collectAiXmlScopeSegments, extractCurrentAiRewriteScope, escapeRegExp } from './scope.js';

export function compileAiMatchers(settings, options = {}) {
    return compileProcessors(settings.rules, {
        useZhVariantCompat: options.useZhVariantCompat ?? (settings.zhVariantCompatEnabled === true && isZhDictionaryReady(settings)),
        zhVariantOptions: options.zhVariantOptions || getZhVariantCompatOptions(settings),
        warn: message => logger.warn(message),
    }).aiMatchers;
}

export function collectAiMatches(text, settings, aiSettings, options = {}) {
    const source = String(text || '');
    const scope = options.scope ?? analyzeAiScope(source, settings, options.messageScoped === false
        ? { ...aiSettings, xmlScopeTag: '' } : aiSettings);
    if (!scope.editable.length) return [];
    const matches = [];
    const allowed = createMatchFilter(source, scope);
    const excluded = new Map();
    const matchers = options.compiledMatchers ?? compileAiMatchers(settings, options);
    for (const matcher of matchers) {
        const { regex, filter } = matcher;
        if (filter?.patterns.length && !excluded.has(filter)) excluded.set(filter, new Set());
        const skipped = excluded.get(filter);
        // A greedy prefix outside the body must not consume a match inside it.
        for (const segment of scope.segments) {
            regex.lastIndex = segment.start;
            let match;
            while ((match = regex.exec(source)) !== null && match.index < segment.end) {
                const matchedText = match[0];
                if (!matchedText) { advanceRegexLastIndex(regex, source); continue; }
                const start = match.index, end = start + matchedText.length;
                if (end > segment.end || !isEditableRange(scope, start, end)) continue;
                if (!allowed(filter, start, end, skipped)) {
                    if (matcher.mode === 'text') {
                        regex.lastIndex = start;
                        advanceRegexLastIndex(regex, source);
                    }
                    continue;
                }
                matches.push({ ...matcher, skipped, matchedText, captures: match.slice(1), groups: match.groups ?? null, start, end });
            }
        }
    }

    return matches.sort((a, b) => a.start - b.start || a.end - b.end);
}

function getAiProgramFallbackReplacement(match, sourceText = '') {
    const replacements = Array.isArray(match?.replacements) ? match.replacements : [];
    if (replacements.length === 0) return '';

    if (match.mode === 'regex') {
        const args = [
            ...(Array.isArray(match.captures) ? match.captures : []),
            Number(match.start) || 0,
            String(sourceText || ''),
        ];
        if (match.groups && typeof match.groups === 'object') args.push(match.groups);
        return resolveProcessorReplacement({ kind: 'regex', replacements }, String(match.matchedText || ''), args);
    }

    return resolveProcessorReplacement({ kind: 'simple', replacements }, String(match.matchedText || ''));
}

export function getOccurrenceProgramFallbackText(occurrence, sourceText) {
    // Automatic tasks select only on fallback; retain even deletion for later finalization.
    if (occurrence.programFallbackText === undefined) {
        occurrence.programFallbackText = getAiProgramFallbackReplacement(occurrence, sourceText);
    }
    return occurrence.programFallbackText;
}

function sentenceAt(sentences, offset) {
    let left = 0, right = sentences.length;
    while (left < right) {
        const mid = (left + right) >>> 1;
        if (sentences[mid].end <= offset) left = mid + 1;
        else right = mid;
    }
    return sentences[left]?.start <= offset ? sentences[left] : null;
}

function getSentenceSpan(text, match, range, cache) {
    if (!cache.has(range)) {
        cache.set(range, splitTextRangeIntoSentences(text, range, { groupInline: true }));
    }
    const sentences = cache.get(range);
    const first = sentenceAt(sentences, match.start);
    const last = sentenceAt(sentences, match.end - 1);
    let start = first?.start ?? match.start;
    let end = last?.end ?? match.end;
    while (start < match.start && /\s/u.test(text[start])) start++;
    while (end > match.end && /\s/u.test(text[end - 1])) end--;
    return { start, end };
}

function coalesceOverlappingRewriteTargets(targets) {
    const coalesced = [];
    for (const target of [...targets].sort((left, right) => left.start - right.start || left.end - right.end)) {
        const previous = coalesced.at(-1);
        if (previous && target.start < previous.end) {
            previous.end = Math.max(previous.end, target.end);
            previous.matches.push(target.match);
            continue;
        }
        coalesced.push({ start: target.start, end: target.end, matches: [target.match] });
    }
    return coalesced;
}

function copyRawOccurrence(match, sentenceStart, sourceText, options) {
    return {
        ruleIndex: Number(match.ruleIndex),
        subRuleIndex: Number(match.subRuleIndex),
        textScope: match.filter?.textScope ?? 'all',
        aiPromptTemplate: String(match.aiPromptTemplate || ''),
        matchedText: String(match.matchedText || ''),
        relativeStart: match.start - sentenceStart,
        // Keep automatic fallback inputs without selecting a candidate on the AI path.
        ...(options.includeProgramFallback !== false
            ? { programFallbackText: getAiProgramFallbackReplacement(match, sourceText) }
            : {
                mode: match.mode,
                replacements: [...match.replacements],
                captures: match.captures,
                groups: match.groups,
                start: match.start,
            }),
    };
}

export function buildRewriteItems(text, matches, settings, aiSettings, options = {}) {
    const source = String(text || '');
    if (!Array.isArray(matches) || matches.length === 0) return [];
    const { segments, editable } = options.scope ?? analyzeAiScope(source, settings, aiSettings);
    const sentences = new Map();
    const targets = [];

    for (const match of matches) {
        const editableRange = editable.find((range) => match.start >= range.start && match.end <= range.end);
        if (!editableRange) continue;
        const target = getSentenceSpan(source, match, editableRange, sentences);
        if (target.start > match.start || target.end < match.end || target.start >= target.end) continue;
        targets.push({ ...target, match });
    }

    return coalesceOverlappingRewriteTargets(targets)
        .map((target, index) => {
            const segment = segments.find((entry) => target.start >= entry.start && target.end <= entry.end);
            if (!segment) return null;
            const exceptions = [];
            for (const skipped of new Set(target.matches.map(m => m.skipped).filter(Boolean))) {
                for (const range of skipped) {
                    if (range.start >= target.end || range.end <= target.start) continue;
                    if (target.matches.some(m => m.start < range.end && range.start < m.end)) continue;
                    exceptions.push({ start: Math.max(target.start, range.start), end: Math.min(target.end, range.end) });
                }
            }
            return {
                id: typeof options.createId === 'function'
                    ? String(options.createId(index, target))
                    : `hit-${index + 1}`,
                segmentIndex: segment.index,
                start: target.start,
                end: target.end,
                relativeStart: target.start - segment.start,
                text: source.slice(target.start, target.end),
                ...(exceptions.length ? { exceptions } : {}),
                matches: target.matches
                    .sort((left, right) => left.start - right.start || left.end - right.end)
                    .map((match) => copyRawOccurrence(match, target.start, source, options)),
            };
        })
        .filter(Boolean);
}

function isValidTrackedRange(range, sourceLength) {
    return Number.isInteger(range?.start)
        && Number.isInteger(range?.end)
        && range.start >= 0
        && range.end >= range.start
        && range.end <= sourceLength;
}

export function resolveRewriteTrackedRanges(sourceText, items, aiSettings, segments = collectAiXmlScopeSegments(sourceText, aiSettings)) {
    const source = String(sourceText || '');
    const ranges = [];

    for (const item of Array.isArray(items) ? items : []) {
        const itemId = String(item?.id || '');
        const segment = Number.isInteger(item?.segmentIndex) ? segments[item.segmentIndex] : null;
        const relativeStart = Number(item?.relativeStart);
        const itemText = String(item?.text || '');
        const start = segment && Number.isInteger(relativeStart) ? segment.start + relativeStart : -1;
        const end = start + itemText.length;
        if (!segment
            || start < segment.start
            || end > segment.end
            || source.slice(start, end) !== itemText) {
            return { valid: false, ranges: [], failedItemId: itemId };
        }

        ranges.push({
            itemId,
            rangeType: 'sentence',
            start,
            end,
        });
        for (const range of item.exceptions || []) {
            ranges.push({ itemId, rangeType: 'exception', start: start + range.start - item.start, end: start + range.end - item.start });
        }
        for (const [occurrenceIndex, occurrence] of (item.matches || []).entries()) {
            const occurrenceStart = start + Number(occurrence?.relativeStart);
            const matchedText = String(occurrence?.matchedText || '');
            const occurrenceEnd = occurrenceStart + matchedText.length;
            if (!Number.isInteger(occurrenceStart)
                || !Number.isInteger(occurrenceEnd)
                || occurrenceStart < start
                || occurrenceEnd > end
                || occurrenceEnd <= occurrenceStart
                || source.slice(occurrenceStart, occurrenceEnd) !== matchedText) {
                return { valid: false, ranges: [], failedItemId: itemId };
            }
            ranges.push({
                itemId,
                occurrenceIndex,
                rangeType: 'occurrence',
                start: occurrenceStart,
                end: occurrenceEnd,
            });
        }
    }

    return { valid: true, ranges, failedItemId: '' };
}

export function materializeProjectedRewriteItems(programText, items, projectedRanges) {
    const source = String(programText || '');
    const ranges = Array.isArray(projectedRanges) ? projectedRanges : [];
    const materialized = [];

    for (const item of Array.isArray(items) ? items : []) {
        const itemId = String(item?.id || '');
        const sentenceRange = ranges.find((range) => range?.rangeType === 'sentence' && range.itemId === itemId);
        if (!isValidTrackedRange(sentenceRange, source.length)) {
            return { valid: false, items: [], failedItemId: itemId };
        }
        const projectedMatches = [];
        for (const [occurrenceIndex, occurrence] of (item.matches || []).entries()) {
            const occurrenceRange = ranges.find((range) => range?.rangeType === 'occurrence'
                && range.itemId === itemId
                && range.occurrenceIndex === occurrenceIndex);
            if (!isValidTrackedRange(occurrenceRange, source.length)
                || occurrenceRange.start < sentenceRange.start
                || occurrenceRange.end > sentenceRange.end) {
                return { valid: false, items: [], failedItemId: itemId };
            }
            projectedMatches.push({
                ...occurrence,
                projectedStart: occurrenceRange.start,
                projectedEnd: occurrenceRange.end,
            });
        }
        materialized.push({
            ...item,
            ...(item.exceptions ? { exceptions: ranges.filter(r => r.itemId === itemId && r.rangeType === 'exception') } : {}),
            start: sentenceRange.start,
            end: sentenceRange.end,
            text: source.slice(sentenceRange.start, sentenceRange.end),
            matches: projectedMatches,
        });
    }

    return { valid: true, items: materialized, failedItemId: '' };
}

export function countMatchedAiRules(matches = []) {
    return new Set(matches.map(match => `${match.ruleIndex}:${match.subRuleIndex}`)).size;
}
