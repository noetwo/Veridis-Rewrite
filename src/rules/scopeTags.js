import { mergeScopeTagsWithBuiltins } from '../scope/model.js';

export function getEnabledScopeTags(settings = {}) {
    const scopeTags = mergeScopeTagsWithBuiltins(settings?.scopeTags, settings?.scopeTagBuiltinDismissed);
    return scopeTags.filter((tag) => tag.enabled !== false);
}

export function findNextScopeTagMatch(text, fromIndex, scopeTags) {
    let nextMatch = null;
    for (const scopeTag of scopeTags) {
        const startIndex = text.indexOf(scopeTag.startTag, fromIndex);
        if (startIndex < 0) continue;
        if (!nextMatch || startIndex < nextMatch.index || (startIndex === nextMatch.index && scopeTag.startTag.length > nextMatch.scopeTag.startTag.length)) {
            nextMatch = { index: startIndex, scopeTag };
        }
    }
    return nextMatch;
}

export function findScopeTagEndIndex(text, bodyStart, scopeTag) {
    let depth = 1;
    let nextStart = text.indexOf(scopeTag.startTag, bodyStart);
    let nextEnd = text.indexOf(scopeTag.endTag, bodyStart);
    while (nextEnd >= 0) {
        if (nextStart >= 0 && nextStart < nextEnd) {
            depth++;
            nextStart = text.indexOf(scopeTag.startTag, nextStart + scopeTag.startTag.length);
        } else {
            depth--;
            if (depth === 0) return nextEnd;
            nextEnd = text.indexOf(scopeTag.endTag, nextEnd + scopeTag.endTag.length);
        }
    }
    return -1;
}

export function collectScopeRanges(text, settings = {}) {
    const scopeTags = getEnabledScopeTags(settings);
    const ranges = [];
    if (!text || scopeTags.length === 0) return ranges;

    let cursor = 0;
    while (cursor < text.length) {
        const nextMatch = findNextScopeTagMatch(text, cursor, scopeTags);
        if (!nextMatch) break;
        const { index, scopeTag } = nextMatch;
        const bodyStart = index + scopeTag.startTag.length;
        const endIndex = findScopeTagEndIndex(text, bodyStart, scopeTag);
        if (endIndex < 0) {
            cursor = bodyStart;
            continue;
        }
        ranges.push({
            start: index,
            bodyStart,
            bodyEnd: endIndex,
            end: endIndex + scopeTag.endTag.length,
            startTag: scopeTag.startTag,
        });
        cursor = endIndex + scopeTag.endTag.length;
    }
    return ranges;
}
