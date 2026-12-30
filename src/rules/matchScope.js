const pairs = new Map([['“', '”'], ['「', '」'], ['『', '』'], ['"', '"'], ['＂', '＂']]);

// Only completed outer pairs define speech. A broken opener cannot hide later pairs.
export function collectDialogueRanges(text, scope) {
    const ranges = [], openings = [], stack = [];
    const editable = scope?.editable ?? [{ start: 0, end: text.length }];
    let segment = 0;
    for (const { start, end } of editable) {
        while (scope?.segments?.[segment]?.end <= start) {
            segment++;
            stack.length = 0;
        }
        const tokens = /\\["\\]|<!--[\s\S]*?-->|<[^<>]*>|```[\s\S]*?```|`[^`\n]*`|[“”「」『』"＂]/gu;
        for (const match of text.slice(start, end).matchAll(tokens)) {
            const token = match[0], index = start + match.index;
            if (stack.at(-1)?.close === token) {
                stack.pop().end = index + 1;
            } else if (pairs.has(token)) {
                const opening = { start: index, close: pairs.get(token) };
                openings.push(opening);
                stack.push(opening);
            }
        }
    }
    for (const { start, end } of openings) {
        if (end && start >= (ranges.at(-1)?.end ?? 0)) ranges.push({ start, end });
    }
    return ranges;
}

function firstAfter(ranges, start) {
    let left = 0, right = ranges.length;
    while (left < right) {
        const mid = (left + right) >>> 1;
        if (ranges[mid].end <= start) left = mid + 1;
        else right = mid;
    }
    return left;
}

export function createMatchFilter(text, scope, quotes) {
    const exceptions = new Map();
    return (filter, start, end, skipped) => {
        if (!filter) return true;
        if (filter.textScope !== 'all') {
            quotes ??= collectDialogueRanges(text, scope);
            const quote = quotes[firstAfter(quotes, start)];
            if (filter.textScope === 'dialogue') {
                if (!quote || start <= quote.start || end >= quote.end) return false;
            } else if (quote && quote.start < end) return false;
        }
        if (!filter.patterns.length) return true;
        if (!exceptions.has(filter)) {
            const ranges = [];
            for (const pattern of filter.patterns) {
                for (const hit of text.matchAll(pattern)) {
                    const left = hit.index, right = left + hit[1].length;
                    if (!scope || scope.editable.some(r => left >= r.start && right <= r.end)) {
                        ranges.push({ start: left, end: right });
                    }
                }
            }
            // Discard contained phrases so both starts and ends remain sorted for lookup.
            ranges.sort((a, b) => a.start - b.start || b.end - a.end);
            const ordered = [];
            for (const range of ranges) {
                if (!ordered.length || range.end > ordered.at(-1).end) ordered.push(range);
            }
            exceptions.set(filter, ordered);
        }
        const ranges = exceptions.get(filter);
        const first = firstAfter(ranges, start);
        if (!ranges[first] || ranges[first].start >= end) return true;
        if (skipped) for (let i = first; ranges[i]?.start < end; i++) skipped.add(ranges[i]);
        return false;
    };
}
