import { extensionName } from '../settings/defaults.js';
import { getAppContext } from '../host/appContext.js';
import { programRuntimeState } from './state.js';
import { logger } from '../log.js';
import { advanceRegexLastIndex } from './regex.js';
import { collectMvuStatusPlaceholderRanges } from '../scope/model.js';
import { getEditableScopeRanges } from './scopeTags.js';
import { getZhVariantCompatOptions, isZhDictionaryReady } from '../zh/dictionary.js';
import { compileProcessors } from './compile.js';
import { collectDialogueRanges, createMatchFilter } from './matchScope.js';

export { compileProcessors };

export function getCompiledRules(settings = getAppContext().extension_settings[extensionName]) {
    const cache = programRuntimeState;
    if (!cache.isRegexDirty && cache.rules === settings.rules) return cache.compiled;
    cache.compiled = compileProcessors(settings.rules, {
        useZhVariantCompat: settings.zhVariantCompatEnabled === true && isZhDictionaryReady(settings),
        zhVariantOptions: getZhVariantCompatOptions(settings),
        warn: message => logger.warn(message),
    });
    cache.rules = settings.rules;
    cache.isRegexDirty = false;
    return cache.compiled;
}

function pickReplacement(replacements) {
    if (!Array.isArray(replacements) || replacements.length === 0) return '';
    const randIndex = Math.floor(Math.random() * replacements.length);
    return replacements[randIndex];
}

function splitReplaceCallbackArgs(args) {
    const hasNamedGroups = typeof args[args.length - 1] === 'object' && args[args.length - 1] !== null;
    const trailingMetaCount = hasNamedGroups ? 3 : 2;
    const captureCount = Math.max(0, args.length - trailingMetaCount);
    return { captures: args.slice(0, captureCount), groups: hasNamedGroups ? args[args.length - 1] : null };
}

function renderRegexReplacementTemplate(template, matchedText, { captures, groups }) {
    const source = String(template ?? '');
    let output = '';

    for (let index = 0; index < source.length; index++) {
        const char = source[index];

        if (char === '\\') {
            const nextChar = source[index + 1];
            if (nextChar === undefined) {
                output += '\\';
                continue;
            }
            if (nextChar === 'n') output += '\n';
            else if (nextChar === 'r') output += '\r';
            else if (nextChar === 't') output += '\t';
            else if (nextChar === '\\') output += '\\';
            else if (nextChar === '$') output += '$';
            else output += `\\${nextChar}`;
            index++;
            continue;
        }

        if (char === '$') {
            const nextChar = source[index + 1];
            if (nextChar === '&') {
                output += matchedText;
                index++;
                continue;
            }
            if (/[1-9]/.test(nextChar || '')) {
                let captureDigits = nextChar;
                const secondDigit = source[index + 2];
                if (/\d/.test(secondDigit || '')) captureDigits += secondDigit;
                const captureIndex = Number(captureDigits) - 1;
                output += captures[captureIndex] ?? '';
                index += captureDigits.length;
                continue;
            }
            const nameEnd = nextChar === '<' && groups ? source.indexOf('>', index + 2) : -1;
            if (nameEnd > index + 2) {
                output += groups[source.slice(index + 2, nameEnd)] ?? '';
                index = nameEnd;
                continue;
            }
        }

        output += char;
    }

    return output;
}

// Reuse only a choice made at the same position for the same match of the preceding frame.
function pickProgramCandidate(replacements, processor, match, options) {
    if (replacements.length <= 1) return replacements[0] ?? '';
    const choices = options.streamingChoices;
    if (!choices) return pickReplacement(replacements);
    const key = [options.scopeStart, options.occurrenceStart, match].join(':');
    const value = choices.previous.get(processor)?.get(key) ?? pickReplacement(replacements);
    if (!choices.next.has(processor)) choices.next.set(processor, new Map());
    choices.next.get(processor).set(key, value);
    return value;
}

export function buildStreamingFrame(originalText, session) {
    const settings = getAppContext().extension_settings[extensionName];
    const rules = getCompiledRules(settings);
    const choices = { previous: session.streamingChoices, next: new Map() };
    const options = { streamingChoices: choices };
    const programText = applyScopedCompiledReplacements(originalText, rules.dataProcessors, settings, options);
    const previewText = applyScopedCompiledReplacements(programText, rules.previewProcessors, settings, options);
    session.streamingChoices = choices.next;
    session.streamingFrame = { originalText, programText, processors: rules.dataProcessors };
    return previewText;
}

// Replacements may reuse the whole match with `$&`; regex replacements also accept `$1` and `$<name>`.
export function resolveProcessorReplacement(proc, match, args = [], options = {}) {
    const matchedText = String(match ?? '');
    if (proc?.kind === 'regex') {
        const reps = proc.replacements;
        if (!reps || reps.length === 0) return '';
        const rep = pickProgramCandidate(reps, proc, match, options);
        return renderRegexReplacementTemplate(rep, matchedText, splitReplaceCallbackArgs(args));
    }

    const reps = proc.replacements;
    if (!reps || reps.length === 0) return '';
    const rep = pickProgramCandidate(reps, proc, match, options);
    return String(rep ?? '').replaceAll('$&', () => matchedText);
}

function projectTrackedRangesThroughReplacement(ranges, start, end, replacementLength) {
    const delta = replacementLength - (end - start);
    return ranges.map((range) => {
        if (range.end <= start) return range;
        if (range.start >= end) return { ...range, start: range.start + delta, end: range.end + delta };

        return {
            ...range,
            start: range.start < start ? range.start : start,
            end: end < range.end
                ? start + replacementLength + (range.end - end)
                : start + replacementLength,
        };
    });
}

function* processorMatches(text, proc, allowed) {
    const regex = new RegExp(proc.regex.source, proc.regex.flags);
    let result;
    while ((result = regex.exec(text)) !== null) {
        const start = result.index, match = result[0];
        if (!match) { advanceRegexLastIndex(regex, text); continue; }
        if (proc.kind !== 'text') {
            if (allowed(proc.filter, start, start + match.length)) {
                const args = [...result.slice(1), start, text];
                if (result.groups) args.push(result.groups);
                yield { start, match, candidate: proc, args };
            }
            continue;
        }
        // A rejected longer literal must not consume a shorter valid target.
        regex.lastIndex = start;
        for (let length = match.length; length; length--) {
            const word = match.slice(0, length);
            const eligible = entry => allowed(entry.filter, start, start + length);
            let candidate = proc.replacerMap.get(word)?.find(eligible);
            if (!candidate) {
                for (const entry of proc.targetEntriesByLength.get(length) || []) {
                    if (entry.matchRegex.test(word)) candidate = entry.candidates.find(eligible);
                    if (candidate) break;
                }
            }
            if (candidate) {
                regex.lastIndex = start + length;
                yield { start, match: word, candidate };
                break;
            }
        }
        if (regex.lastIndex === start) advanceRegexLastIndex(regex, text);
    }
}

export function applyCompiledReplacementsWithTrackedRanges(originalText, processors = [], ranges = [], options = {}) {
    const source = String(originalText ?? '');
    if (!source) return { text: source, ranges: [...ranges], valid: true };

    let text = source;
    let trackedRanges = (Array.isArray(ranges) ? ranges : []).map((range) => ({ ...range }));
    let protectedRanges = [
        ...collectMvuStatusPlaceholderRanges(source),
        ...(options.protectedRanges || []).map((range) => ({ ...range })),
    ];
    let valid = trackedRanges.every((range) => Number.isInteger(range.start)
        && Number.isInteger(range.end)
        && range.start >= 0
        && range.end >= range.start
        && range.end <= source.length);
    if (!valid) return { text: source, ranges: trackedRanges, valid: false };

    let quotes = options.quotes;
    let allowed = createMatchFilter(text, null, quotes);
    for (const proc of Array.isArray(processors) ? processors : []) {
        if (!proc?.regex) continue;
        let output = '', cursor = 0;
        for (const { start: sourceStart, match, candidate, args } of processorMatches(text, proc, allowed)) {
            const start = sourceStart + output.length - cursor;
            const end = start + match.length;
            if (protectedRanges.some(range => start < range.end && range.start < end)) continue;
            const replacement = String(resolveProcessorReplacement(candidate, match, args, {
                ...options,
                occurrenceStart: sourceStart,
            }) ?? '');
            if (protectedRanges.length) protectedRanges = projectTrackedRangesThroughReplacement(protectedRanges, start, end, replacement.length);
            if (quotes?.length) quotes = projectTrackedRangesThroughReplacement(quotes, start, end, replacement.length);
            if (trackedRanges.length) trackedRanges = projectTrackedRangesThroughReplacement(trackedRanges, start, end, replacement.length);
            output += text.slice(cursor, sourceStart) + replacement;
            cursor = sourceStart + match.length;
        }
        if (cursor) {
            text = output + text.slice(cursor);
            allowed = createMatchFilter(text, null, quotes);
        }
    }
    return { text, ranges: trackedRanges, valid };
}

export function countProcessorMatches(originalText, processors = [], quotes) {
    if (typeof originalText !== 'string' || !originalText) return 0;
    let hitCount = 0;
    const protectedRanges = collectMvuStatusPlaceholderRanges(originalText);
    const allowed = createMatchFilter(originalText, null, quotes);

    (Array.isArray(processors) ? processors : []).forEach((processor) => {
        if (!processor?.regex) return;
        for (const { start, match } of processorMatches(originalText, processor, allowed)) {
            if (!protectedRanges.some(range => start < range.end && range.start < start + match.length)) hitCount++;
        }
    });

    return hitCount;
}

function programScopes(text, settings, processors) {
    const editable = getEditableScopeRanges(text, settings);
    if (editable.length < 2 || settings.scopeTagMode === 'cleanse-inside' || !processors.some(p => p.scoped)) return editable;
    // Quotation marks can surround a protected block. Ignore its contents but keep the outer pair.
    const quotes = collectDialogueRanges(text, { editable });
    for (const range of editable) {
        const local = quotes.filter(q => q.start < range.end && range.start < q.end);
        if (local.some(q => q.start < range.start || q.end > range.end)) {
            range.quotes = local.map(q => ({ start: q.start - range.start, end: q.end - range.start }));
        }
    }
    return editable;
}

export function countScopedProcessorMatches(text, processors = [], settings = {}) {
    if (!text || !processors.length) return 0;
    let hits = 0;
    for (const { start, end, quotes } of programScopes(text, settings, processors)) {
        hits += countProcessorMatches(text.slice(start, end), processors, quotes);
    }
    return hits;
}

export function applyScopedReplacements(text, options = {}) {
    const settings = options.scopeSettings ?? getAppContext().extension_settings[extensionName];
    return applyScopedCompiledReplacements(text, getCompiledRules().dataProcessors, settings, options);
}

export function applyScopedCompiledReplacements(text, processors, settings = {}, options = {}) {
    if (!text || !processors?.length) return text;
    return applyScopedCompiledReplacementsWithTrackedRanges(text, processors, settings, [], options).text;
}

export function applyScopedCompiledReplacementsWithTrackedRanges(originalText, processors = [], settings = {}, ranges = [], options = {}) {
    const source = String(originalText ?? '');
    let valid = ranges.every(range => Number.isInteger(range?.start) && Number.isInteger(range?.end)
        && range.start >= 0 && range.end >= range.start && range.end <= source.length);
    if (!source || !valid || !processors.length) return { text: source, ranges: [...ranges], valid };

    const tracked = [];
    let cursor = 0, text = '';
    const append = (start, end, editable, quotes) => {
        if (end <= start) return;
        const local = ranges.filter(r => r.start >= start && r.end <= end)
            .map(r => ({ ...r, start: r.start - start, end: r.end - start }));
        const segment = source.slice(start, end);
        const result = editable
            ? applyCompiledReplacementsWithTrackedRanges(segment, processors, local, {
                ...options, scopeStart: start, quotes,
                protectedRanges: options.protectedRanges?.filter(r => r.start < end && r.end > start)
                    .map(r => ({ start: Math.max(r.start - start, 0), end: Math.min(r.end, end) - start })),
            })
            : { text: segment, ranges: local, valid: true };
        valid &&= result.valid;
        for (const range of result.ranges) tracked.push({ ...range, start: text.length + range.start, end: text.length + range.end });
        text += result.text;
    };
    for (const { start, end, quotes } of programScopes(source, settings, processors)) {
        append(cursor, start, false);
        append(start, end, true, quotes);
        cursor = end;
    }
    append(cursor, source.length, false);
    // A tracked range crossing a scope boundary cannot be safely projected.
    return { text, ranges: tracked, valid: valid && tracked.length === ranges.length };
}
