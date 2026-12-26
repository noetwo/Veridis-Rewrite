import { splitTextRangeIntoSentences } from '../text/sentences.js';
import { logger } from '../log.js';
import { compileProcessors, resolveProcessorReplacement } from '../rules/engine.js';
import { advanceRegexLastIndex } from '../rules/regex.js';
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
    const matchers = options.compiledMatchers ?? compileAiMatchers(settings, options);
    for (const matcher of matchers) {
        const { regex } = matcher;
        // A greedy prefix outside the body must not consume a match inside it.
        for (const segment of scope.segments) {
            regex.lastIndex = segment.start;
            let match;
            while ((match = regex.exec(source)) !== null && match.index < segment.end) {
                const matchedText = match[0];
                if (!matchedText) { advanceRegexLastIndex(regex, source); continue; }
                const start = match.index, end = start + matchedText.length;
                if (end > segment.end || !isEditableRange(scope, start, end)) continue;
                matches.push({ ...matcher, matchedText, captures: match.slice(1), groups: match.groups ?? null, start, end });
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

function addDelimitedSentenceWrappers(text, range, open, close, wrappers) {
    let cursor = range.start;
    while (cursor < range.end) {
        const openStart = text.indexOf(open, cursor);
        if (openStart < 0 || openStart >= range.end) break;
        const closeStart = text.indexOf(close, openStart + open.length);
        if (closeStart < 0 || closeStart >= range.end) break;
        wrappers.push({
            start: openStart,
            end: closeStart + close.length,
            interiorStart: openStart + open.length,
            interiorEnd: closeStart,
        });
        cursor = closeStart + close.length;
    }
}

function addAsteriskSentenceWrappers(text, range, marker, wrappers) {
    const markers = [];
    for (let cursor = range.start; cursor < range.end;) {
        const token = text.startsWith('**', cursor) ? '**' : text[cursor] === '*' ? '*' : '';
        if (!token) {
            cursor += 1;
            continue;
        }
        if (token === marker) markers.push(cursor);
        cursor += token.length;
    }
    for (let index = 0; index + 1 < markers.length; index += 2) {
        const openStart = markers[index];
        const closeStart = markers[index + 1];
        wrappers.push({
            start: openStart,
            end: closeStart + marker.length,
            interiorStart: openStart + marker.length,
            interiorEnd: closeStart,
        });
    }
}

function collectSentenceWrappers(text, range) {
    const wrappers = [];
    addDelimitedSentenceWrappers(text, range, '“', '”', wrappers);
    addDelimitedSentenceWrappers(text, range, '‘', '’', wrappers);
    addDelimitedSentenceWrappers(text, range, '「', '」', wrappers);
    addDelimitedSentenceWrappers(text, range, '『', '』', wrappers);
    addDelimitedSentenceWrappers(text, range, '（', '）', wrappers);
    addDelimitedSentenceWrappers(text, range, '(', ')', wrappers);
    addAsteriskSentenceWrappers(text, range, '*', wrappers);
    addAsteriskSentenceWrappers(text, range, '**', wrappers);
    return wrappers;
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

function getSentenceSpan(text, match, range, wrappers, cache) {
    const key = range.start + ':' + range.end;
    if (!cache.has(key)) cache.set(key, splitTextRangeIntoSentences(text, range));
    const sentences = cache.get(key);
    const first = sentenceAt(sentences, match.start);
    const last = sentenceAt(sentences, match.end - 1);
    if (!first || !last) return { start: match.start, end: match.end };

    let start = first.start;
    let advanced = true;
    while (advanced) {
        const precedingClosers = wrappers.filter((wrapper) => wrapper.interiorEnd === start);
        const nextStart = precedingClosers.length > 0 ? Math.max(...precedingClosers.map((wrapper) => wrapper.end)) : start;
        advanced = nextStart > start && nextStart <= match.start;
        if (advanced) start = nextStart;
    }

    let end = last.end;
    let extended = true;
    while (extended) {
        const targetClosers = wrappers.filter((wrapper) => wrapper.start >= start
            && wrapper.start < end
            && wrapper.interiorEnd === end);
        const nextEnd = targetClosers.length > 0 ? Math.max(...targetClosers.map((wrapper) => wrapper.end)) : end;
        extended = nextEnd > end;
        if (extended) end = nextEnd;
    }
    while (start < match.start && /\s/u.test(text[start])) start += 1;
    while (end > match.end && /\s/u.test(text[end - 1])) end -= 1;
    return { start, end };
}

function getTextUnitSentences(text, range) {
    return splitTextRangeIntoSentences(text, range)
        .filter((sentence) => text.slice(sentence.start, sentence.end)
            .replace(/[“”‘’「」『』（）()*]/gu, '')
            .trim() !== '');
}

function getRewriteTargetRange(text, match, editableRange, wrappers, cache) {
    const containing = wrappers
        .filter((wrapper) => match.start >= wrapper.interiorStart && match.end <= wrapper.interiorEnd)
        .map((wrapper) => ({
            wrapper,
            interiorRange: { start: wrapper.interiorStart, end: wrapper.interiorEnd },
        }));
    const multiSentenceWrapper = containing
        .map((entry) => ({
            ...entry,
            sentenceCount: entry.wrapper.sentenceCount ??= getTextUnitSentences(text, entry.interiorRange).length,
        }))
        .filter((entry) => entry.sentenceCount > 1)
        .sort((left, right) => (left.wrapper.end - left.wrapper.start) - (right.wrapper.end - right.wrapper.start))[0];
    const targetRange = { ...(multiSentenceWrapper?.interiorRange || editableRange) };
    // Neighboring wrapped prose is a separate unit, even without a sentence terminator.
    for (const wrapper of wrappers) {
        if (wrapper.end <= match.start) targetRange.start = Math.max(targetRange.start, wrapper.end);
        if (wrapper.start >= match.end) targetRange.end = Math.min(targetRange.end, wrapper.start);
    }

    return getSentenceSpan(text, match, targetRange, wrappers, cache);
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
    const wrappers = new Map(), sentences = new Map();
    const targets = [];

    for (const match of matches) {
        const editableRange = editable.find((range) => match.start >= range.start && match.end <= range.end);
        if (!editableRange) continue;
        if (!wrappers.has(editableRange)) wrappers.set(editableRange, collectSentenceWrappers(source, editableRange));
        const target = getRewriteTargetRange(source, match, editableRange, wrappers.get(editableRange), sentences);
        if (target.start > match.start || target.end < match.end || target.start >= target.end) continue;
        targets.push({ ...target, match });
    }

    return coalesceOverlappingRewriteTargets(targets)
        .map((target, index) => {
            const segment = segments.find((entry) => target.start >= entry.start && target.end <= entry.end);
            if (!segment) return null;
            return {
                id: typeof options.createId === 'function'
                    ? String(options.createId(index, target))
                    : `hit-${index + 1}`,
                segmentIndex: segment.index,
                start: target.start,
                end: target.end,
                relativeStart: target.start - segment.start,
                text: source.slice(target.start, target.end),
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
