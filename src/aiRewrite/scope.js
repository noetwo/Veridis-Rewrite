import { collectVariableUpdateRanges, omitVariableUpdates } from '../text/variableUpdates.js';
import { collectScopeRanges, getEditableScopeRanges } from '../rules/scopeTags.js';
import { collectMvuStatusPlaceholderRanges, resolveXmlTagNames } from '../scope/model.js';
import { collectXmlCommentRanges, maskXmlCommentRanges } from './commentProtection.js';

export function getAiXmlScopeTags(aiSettings) {
    const tagNames = resolveXmlTagNames(aiSettings?.xmlScopeTag, 'content');
    return { wholeMessage: tagNames.length === 0, tagNames };
}

export function escapeRegExp(value = '') {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Quoted attribute values may contain '>'. Keep the delimiters in the source, outside AI targets.
const xmlTagPattern = /<\s*(\/\s*)?([\p{L}\p{N}_:][\p{L}\p{N}\p{M}_.:~-]*)(?:\s(?:[^"'<>]|"[^"]*"|'[^']*')*)?\/?>/gu;

function scanSegments(source, aiSettings, includeEmpty) {
    const { wholeMessage, tagNames } = getAiXmlScopeTags(aiSettings);
    const selected = new Set(tagNames.map(name => name.toLowerCase()));
    const delimiters = [], opened = [], stacks = new Map();
    for (const match of source.matchAll(xmlTagPattern)) {
        const end = match.index + match[0].length;
        delimiters.push({ start: match.index, end });
        const name = match[2].toLowerCase();
        if (!selected.has(name)) continue;
        if (match[1]) {
            const entry = stacks.get(name)?.pop();
            if (entry) Object.assign(entry, { end: match.index, outerEnd: end });
        } else if (!/\/\s*>$/u.test(match[0])) {
            const entry = { outerStart: match.index, start: end };
            if (!stacks.has(name)) stacks.set(name, []);
            stacks.get(name).push(entry);
            opened.push(entry);
        }
    }
    if (wholeMessage) return { delimiters, settled: true, segments: source ? [{
        index: 0, start: 0, end: source.length, outerStart: 0, outerEnd: source.length,
    }] : [] };

    let previousEnd = 0, incomplete = false, settled = true;
    const segments = [];
    for (const entry of opened) {
        if (entry.outerStart < previousEnd) continue;
        if (entry.end === undefined) { incomplete = true; continue; }
        if (incomplete) settled = false;
        if (includeEmpty || entry.end > entry.start) segments.push({ ...entry, index: segments.length });
        previousEnd = entry.outerEnd;
    }
    return { segments, settled, delimiters };
}

function scanSource(text, aiSettings, options) {
    const variables = collectVariableUpdateRanges(text);
    const comments = aiSettings?.protectXmlComments === true ? collectXmlCommentRanges(text) : [];
    const excluded = [...variables, ...comments].sort((a, b) => a.start - b.start);
    const masked = maskXmlCommentRanges(text, excluded);
    const scope = scanSegments(masked, aiSettings, options?.includeEmpty);
    return { ...scope, masked, variables, comments, excluded };
}

export function collectAiXmlScopeSegments(text, aiSettings, options) {
    return scanSource(String(text ?? ''), aiSettings, options).segments;
}

export function extractCurrentAiRewriteScope(text, aiSettings) {
    const source = String(text ?? '');
    const { segments, settled } = scanSource(source, aiSettings);
    const visible = segments.map(s => omitVariableUpdates(source.slice(s.outerStart, s.outerEnd))).join('\n');
    return { ok: segments.length > 0, settled, text: visible, tailLength: Math.max(0, source.length - visible.length),
        reason: segments.length ? '' : 'content-scope-missing' };
}

function rangeOverlaps(aStart, aEnd, bStart, bEnd) {
    return aStart < bEnd && bStart < aEnd;
}

function rangeOverlapsAny(start, end, ranges) {
    return ranges.some((range) => rangeOverlaps(start, end, range.start, range.end));
}

function intersectRanges(leftRanges, rightRanges) {
    const intersections = [];
    for (const left of leftRanges) {
        for (const right of rightRanges) {
            const start = Math.max(left.start, right.start);
            const end = Math.min(left.end, right.end);
            if (start < end) intersections.push({ start, end });
        }
    }
    return intersections.sort((left, right) => left.start - right.start || left.end - right.end);
}

function subtractRanges(sourceRanges, excludedRanges) {
    const excluded = [...excludedRanges]
        .filter((range) => Number.isInteger(range?.start) && Number.isInteger(range?.end) && range.start < range.end)
        .sort((left, right) => left.start - right.start || left.end - right.end);
    const remaining = [];

    for (const sourceRange of sourceRanges) {
        let cursor = sourceRange.start;
        for (const excludedRange of excluded) {
            if (excludedRange.end <= cursor) continue;
            if (excludedRange.start >= sourceRange.end) break;
            if (excludedRange.start > cursor) {
                remaining.push({ start: cursor, end: Math.min(excludedRange.start, sourceRange.end) });
            }
            cursor = Math.max(cursor, excludedRange.end);
            if (cursor >= sourceRange.end) break;
        }
        if (cursor < sourceRange.end) remaining.push({ start: cursor, end: sourceRange.end });
    }

    return remaining;
}

function collectCodeRanges(text) {
    const ranges = [];
    const fenceRegex = /```[\s\S]*?```/g;
    let fenceMatch;
    while ((fenceMatch = fenceRegex.exec(text)) !== null) {
        ranges.push({ start: fenceMatch.index, end: fenceMatch.index + fenceMatch[0].length });
        if (fenceMatch[0].length === 0) fenceRegex.lastIndex += 1;
    }

    for (let index = 0; index < text.length; index++) {
        if (text[index] !== '`' || text[index - 1] === '$' || rangeOverlapsAny(index, index + 1, ranges)) continue;
        const endIndex = text.indexOf('`', index + 1);
        if (endIndex < 0) break;
        if (!text.slice(index + 1, endIndex).includes('\n')) {
            ranges.push({ start: index, end: endIndex + 1 });
        }
        index = endIndex;
    }

    return ranges.sort((a, b) => a.start - b.start);
}

function gaps(length, ranges) {
    let cursor = 0;
    const hidden = [];
    for (const {start, end} of ranges) {
        if (cursor < start) hidden.push({ bodyStart: cursor, bodyEnd: start, omit: true });
        cursor = end;
    }
    if (cursor < length) hidden.push({ bodyStart: cursor, bodyEnd: length, omit: true });
    return hidden;
}

// Matching, request redaction and writeback all refer to these same source coordinates.
export function analyzeAiScope(source, settings, aiSettings, { streaming = false } = {}) {
    const { segments, settled, masked, variables, comments, excluded, delimiters } = scanSource(source, aiSettings);
    const tags = collectScopeRanges(masked, settings, { includeOpen: streaming && settings.scopeTagMode !== 'cleanse-inside' });
    const ranges = getEditableScopeRanges(masked, settings, tags);
    const code = collectCodeRanges(masked);
    const placeholders = collectMvuStatusPlaceholderRanges(source);
    const editable = subtractRanges(intersectRanges(segments, ranges), [...excluded, ...code, ...placeholders, ...delimiters]);
    const hidden = [
        ...gaps(source.length, segments.map(s => ({ start: s.outerStart, end: s.outerEnd }))),
        ...(settings.scopeTagMode === 'cleanse-inside' ? gaps(source.length, ranges) : tags),
        ...[...variables, ...placeholders].map(r => ({ bodyStart: r.start, bodyEnd: r.end, omit: true })),
        ...code.map(r => ({ bodyStart: r.start, bodyEnd: r.end })),
        ...comments.map(r => ({
            bodyStart: r.start + 4,
            bodyEnd: source.endsWith('-->', r.end) && r.end - r.start >= 7 ? r.end - 3 : r.end,
        })),
    ].sort((a,b) => a.bodyStart - b.bodyStart || b.bodyEnd - a.bodyEnd);
    return { segments, settled, editable, hidden };
}

export function isEditableRange(scope, start, end) {
    return scope.editable.some(range => start >= range.start && end <= range.end);
}

export function hasEditableBody(text, settings, aiSettings) {
    return analyzeAiScope(text, settings, aiSettings).editable.some(({ start, end }) =>
        /[\p{L}\p{N}\p{So}]/u.test(text.slice(start, end)));
}
