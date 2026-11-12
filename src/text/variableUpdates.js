// Variable processor payloads are message data, never AI prose or review text.
const variableUpdatePattern = /<UpdateVariable\b[^>]*>[\s\S]*?<\/UpdateVariable\s*>/gi;

export function collectVariableUpdateRanges(text) {
    return [...String(text ?? '').matchAll(variableUpdatePattern)]
        .map(match => ({ start: match.index, end: match.index + match[0].length }));
}

export function omitVariableUpdates(text) {
    return String(text ?? '').replace(variableUpdatePattern, '');
}

/**
 * Variable processors (e.g. MVU) may append update blocks and the `<StatusPlaceHolderImpl/>` placeholder
 * after Veridis has committed. Returns that suffix when `text` is `base` plus only such data and whitespace; otherwise null.
 */
export function getVariableUpdateTail(text, base) {
    const source = String(text ?? '');
    const prefix = String(base ?? '');
    if (!source.startsWith(prefix)) return null;
    const tail = source.slice(prefix.length);
    return omitVariableUpdates(tail).replaceAll('<StatusPlaceHolderImpl/>', '').trim() === '' ? tail : null;
}
