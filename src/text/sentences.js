/** Pure sentence boundaries shared by AI target selection and Difference presentation. */
const sentenceTerminators = new Set(['。', '！', '？', '!', '?']);
const sentenceContinuationPunctuation = new Set(['。', '！', '？', '!', '?', '…']);

const inlinePairs = new Map([
    ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['"', '"'], ["'", "'"],
    ['（', '）'], ['(', ')'], ['[', ']'], ['【', '】'], ['《', '》'], ['*', '*'], ['**', '**'],
]);

// Pair within one editable line. An unmatched marker must not absorb the rest of the message.
function collectInlineSpans(text, range) {
    const spans = new Map(), stack = [];
    let terminalEnd = -1;
    const tokens = /[\r\n“”‘’「」『』"'（）()\[\]【】《》]|\*{1,2}/gu;
    for (const match of text.slice(range.start, range.end).matchAll(tokens)) {
        const token = match[0], start = range.start + match.index, end = start + token.length;
        if (token === '\r' || token === '\n') {
            stack.length = 0;
            continue;
        }
        if (token === "'" && /[a-z0-9]/i.test(text[start - 1] || '') && /[a-z0-9]/i.test(text[end] || '')) continue;
        if (stack.at(-1)?.close === token) {
            const opening = stack.pop();
            // A stop before nested closing quotes still ends the sentence. Ignore punctuation in parentheses and URLs.
            const terminal = /[”’」』"'*]/u.test(token)
                && (terminalEnd === start || sentenceTerminators.has(text[start - 1]) || text[start - 1] === '.');
            if (terminal) terminalEnd = end;
            spans.set(opening.start, { end, terminal });
        } else if (inlinePairs.has(token)) {
            stack.push({ start, close: inlinePairs.get(token) });
        }
    }
    return spans;
}

export function splitTextRangeIntoSentences(text, range, { groupInline = false } = {}) {
    const inlineSpans = groupInline ? collectInlineSpans(text, range) : null;
    const sentences = [];
    let sentenceStart = range.start;
    let cursor = range.start;
    const pushSentence = (end) => {
        if (sentenceStart < end) sentences.push({ start: sentenceStart, end });
        sentenceStart = end;
    };

    while (cursor < range.end) {
        const char = text[cursor];
        if (char === '\r' || char === '\n') {
            pushSentence(cursor);
            cursor += char === '\r' && text[cursor + 1] === '\n' ? 2 : 1;
            sentenceStart = cursor;
            continue;
        }
        const span = inlineSpans?.get(cursor);
        if (span) {
            cursor = span.end;
            if (span.terminal && !/[，,、：:；;。！？!?.…]/u.test(text[cursor] || '')) pushSentence(cursor);
            continue;
        }
        // A single sentence-final period is distinct from an ellipsis or a decimal.
        const isPeriodTerminator = char === '.'
            && text[cursor - 1] !== '.'
            && text[cursor + 1] !== '.'
            && (cursor + 1 === range.end || /[\s”’」』）)*]/u.test(text[cursor + 1]));
        if (sentenceTerminators.has(char) || isPeriodTerminator) {
            let end = cursor + 1;
            while (end < range.end && sentenceContinuationPunctuation.has(text[end])) end += 1;
            pushSentence(end);
            cursor = end;
            continue;
        }
        cursor += 1;
    }
    pushSentence(range.end);
    return sentences;
}

