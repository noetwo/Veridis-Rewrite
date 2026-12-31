// src/text/sentences.js
var sentenceTerminators = new Set(["。", "！", "？", "!", "?"]);
var sentenceContinuationPunctuation = new Set(["。", "！", "？", "!", "?", "…"]);
var inlinePairs = new Map([
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
  ['"', '"'],
  ["'", "'"],
  ["（", "）"],
  ["(", ")"],
  ["[", "]"],
  ["【", "】"],
  ["《", "》"],
  ["*", "*"],
  ["**", "**"]
]);
function collectInlineSpans(text, range) {
  const spans = new Map, stack = [];
  let terminalEnd = -1;
  const tokens = /[\r\n“”‘’「」『』"'（）()\[\]【】《》]|\*{1,2}/gu;
  for (const match of text.slice(range.start, range.end).matchAll(tokens)) {
    const token = match[0], start = range.start + match.index, end = start + token.length;
    if (token === "\r" || token === `
`) {
      stack.length = 0;
      continue;
    }
    if (token === "'" && /[a-z0-9]/i.test(text[start - 1] || "") && /[a-z0-9]/i.test(text[end] || ""))
      continue;
    if (stack.at(-1)?.close === token) {
      const opening = stack.pop();
      const terminal = /[”’」』"'*]/u.test(token) && (terminalEnd === start || sentenceTerminators.has(text[start - 1]) || text[start - 1] === ".");
      if (terminal)
        terminalEnd = end;
      spans.set(opening.start, { end, terminal });
    } else if (inlinePairs.has(token)) {
      stack.push({ start, close: inlinePairs.get(token) });
    }
  }
  return spans;
}
function splitTextRangeIntoSentences(text, range, { groupInline = false } = {}) {
  const inlineSpans = groupInline ? collectInlineSpans(text, range) : null;
  const sentences = [];
  let sentenceStart = range.start;
  let cursor = range.start;
  const pushSentence = (end) => {
    if (sentenceStart < end)
      sentences.push({ start: sentenceStart, end });
    sentenceStart = end;
  };
  while (cursor < range.end) {
    const char = text[cursor];
    if (char === "\r" || char === `
`) {
      pushSentence(cursor);
      cursor += char === "\r" && text[cursor + 1] === `
` ? 2 : 1;
      sentenceStart = cursor;
      continue;
    }
    const span = inlineSpans?.get(cursor);
    if (span) {
      cursor = span.end;
      if (span.terminal && !/[，,、：:；;。！？!?.…]/u.test(text[cursor] || ""))
        pushSentence(cursor);
      continue;
    }
    const isPeriodTerminator = char === "." && text[cursor - 1] !== "." && text[cursor + 1] !== "." && (cursor + 1 === range.end || /[\s”’」』）)*]/u.test(text[cursor + 1]));
    if (sentenceTerminators.has(char) || isPeriodTerminator) {
      let end = cursor + 1;
      while (end < range.end && sentenceContinuationPunctuation.has(text[end]))
        end += 1;
      pushSentence(end);
      cursor = end;
      continue;
    }
    cursor += 1;
  }
  pushSentence(range.end);
  return sentences;
}

// src/text/variableUpdates.js
var variableUpdatePattern = /<UpdateVariable\b[^>]*>[\s\S]*?<\/UpdateVariable\s*>/gi;
function collectVariableUpdateRanges(text) {
  return [...String(text ?? "").matchAll(variableUpdatePattern)].map((match) => ({ start: match.index, end: match.index + match[0].length }));
}
function omitVariableUpdates(text) {
  return String(text ?? "").replace(variableUpdatePattern, "");
}

// src/diff/compare.js
function escapeHtml(value = "") {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function sourceGroups(source) {
  const names = (list) => Array.isArray(list) ? list.filter((name) => typeof name === "string" && name.trim()).join("、") : "";
  const rules = names(source?.rules), semantic = names(source?.semantic);
  const groups = [];
  if (rules)
    groups.push({ key: "rules", label: "常规命中", text: rules });
  if (semantic)
    groups.push({ key: "semantic", label: rules ? "语义参与" : "语义补改", text: semantic });
  return groups;
}
function describeSource(source) {
  return sourceGroups(source).map(({ label, text }) => label + " · " + text).join(" / ");
}
function recordedOperations({ section, oldText, newText, aiSources }, oldProjection, newProjection) {
  if (section !== "ai" || !Array.isArray(aiSources) || !aiSources.length)
    return null;
  const result = [];
  let oldPos = 0, newPos = 0;
  for (const [index, source] of aiSources.entries()) {
    const { start, end, newStart, newEnd } = source || {};
    if (![start, end, newStart, newEnd].every(Number.isInteger) || start < oldPos || end <= start || end > oldText.length || newStart < newPos || newEnd < newStart || newEnd > newText.length)
      return null;
    const gap = oldText.slice(oldPos, start);
    if (gap !== newText.slice(newPos, newStart))
      return null;
    if (gap)
      result.push({ type: "equal", text: omitVariableUpdates(gap) });
    const before = oldText.slice(start, end), after = newText.slice(newStart, newEnd);
    if (!oldProjection.spans.some((s) => start >= s.sourceStart && end <= s.sourceStart + s.end - s.start) || after && !newProjection.spans.some((s) => newStart >= s.sourceStart && newEnd <= s.sourceStart + s.end - s.start))
      return null;
    const sourceLabel = describeSource(source);
    for (const operation of getTextDiffOperations(before, after))
      result.push({ ...operation, sourceIndex: index, sourceLabel });
    oldPos = end;
    newPos = newEnd;
  }
  const tail = oldText.slice(oldPos);
  if (tail !== newText.slice(newPos))
    return null;
  if (tail)
    result.push({ type: "equal", text: omitVariableUpdates(tail) });
  return result;
}
function pushDiffOperation(operations, type, text = "") {
  if (!text)
    return;
  const last = operations[operations.length - 1];
  if (type === "delete" && last?.type === "insert") {
    operations.pop();
    pushDiffOperation(operations, "delete", text);
    pushDiffOperation(operations, "insert", last.text);
    return;
  }
  if (last && last.type === type)
    last.text += text;
  else
    operations.push({ type, text });
}
function findMiddleSplit(left, right, a, b, c, d) {
  const m = b - a;
  const n = d - c;
  const maxDepth = Math.ceil((m + n) / 2);
  const offset = maxDepth + 1;
  const forward = new Int32Array(2 * maxDepth + 3).fill(-1);
  const reverse = new Int32Array(2 * maxDepth + 3).fill(-1);
  forward[offset + 1] = reverse[offset + 1] = 0;
  const delta = m - n;
  const odd = delta % 2 !== 0;
  let forwardStart = 0;
  let forwardEnd = 0;
  let reverseStart = 0;
  let reverseEnd = 0;
  for (let depth = 0;depth < maxDepth; depth++) {
    for (let k = -depth + forwardStart;k <= depth - forwardEnd; k += 2) {
      const slot = offset + k;
      let x = k === -depth || k !== depth && forward[slot - 1] < forward[slot + 1] ? forward[slot + 1] : forward[slot - 1] + 1;
      let y = x - k;
      while (x < m && y < n && left[a + x] === right[c + y]) {
        x++;
        y++;
      }
      forward[slot] = x;
      if (x > m)
        forwardEnd += 2;
      else if (y > n)
        forwardStart += 2;
      else if (odd) {
        const other = offset + delta - k;
        if (other >= 0 && other < reverse.length && reverse[other] !== -1 && x >= m - reverse[other])
          return [a + x, c + y];
      }
    }
    for (let k = -depth + reverseStart;k <= depth - reverseEnd; k += 2) {
      const slot = offset + k;
      let x = k === -depth || k !== depth && reverse[slot - 1] < reverse[slot + 1] ? reverse[slot + 1] : reverse[slot - 1] + 1;
      let y = x - k;
      while (x < m && y < n && left[b - x - 1] === right[d - y - 1]) {
        x++;
        y++;
      }
      reverse[slot] = x;
      if (x > m)
        reverseEnd += 2;
      else if (y > n)
        reverseStart += 2;
      else if (!odd) {
        const other = offset + delta - k;
        if (other >= 0 && other < forward.length && forward[other] !== -1 && forward[other] >= m - x) {
          const forwardX = forward[other];
          return [a + forwardX, c + forwardX - (delta - k)];
        }
      }
    }
  }
  return null;
}
function getTextDiffOperations(oldStr, newStr) {
  const left = Array.from(String(oldStr ?? ""));
  const right = Array.from(String(newStr ?? ""));
  const operations = [];
  const pending = [{ a: 0, b: left.length, c: 0, d: right.length }];
  while (pending.length) {
    const task = pending.pop();
    if (task.type) {
      pushDiffOperation(operations, task.type, task.text);
      continue;
    }
    let { a, b, c, d } = task;
    const start = a;
    while (a < b && c < d && left[a] === right[c]) {
      a++;
      c++;
    }
    pushDiffOperation(operations, "equal", left.slice(start, a).join(""));
    const end = b;
    while (a < b && c < d && left[b - 1] === right[d - 1]) {
      b--;
      d--;
    }
    if (b < end)
      pending.push({ type: "equal", text: left.slice(b, end).join("") });
    if (a === b || c === d) {
      pushDiffOperation(operations, "delete", left.slice(a, b).join(""));
      pushDiffOperation(operations, "insert", right.slice(c, d).join(""));
      continue;
    }
    const split = findMiddleSplit(left, right, a, b, c, d);
    if (split) {
      const [x, y] = split;
      pending.push({ a: x, b, c: y, d });
      pending.push({ a, b: x, c, d: y });
    } else {
      pushDiffOperation(operations, "delete", left.slice(a, b).join(""));
      pushDiffOperation(operations, "insert", right.slice(c, d).join(""));
    }
  }
  return operations;
}
function renderDiffOperation(operation, section) {
  if (!operation || !operation.text)
    return "";
  if (operation.type === "delete" || operation.type === "insert") {
    const tag = operation.type === "delete" ? "del" : "ins";
    if (section === "manual")
      return `<${tag} data-blai-diff-section="manual">${escapeHtml(operation.text)}</${tag}>`;
    const attrs = ['class="blai-diff-change"', `data-blai-diff-type="${operation.type}"`];
    if (["ai", "program"].includes(section))
      attrs.push(`data-blai-diff-section="${section}"`);
    ["oldStart", "oldEnd", "newStart", "newEnd"].forEach((key) => {
      if (Number.isFinite(Number(operation[key])))
        attrs.push(`data-blai-${key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}="${Number(operation[key])}"`);
    });
    if (operation.sourceLabel) {
      attrs.push(`data-blai-source="${operation.sourceIndex}" title="${escapeHtml(operation.sourceLabel)}"`);
    }
    attrs.push('tabindex="0" role="button"');
    if (operation.positionAmbiguous)
      attrs.push('data-blai-position-ambiguous="true"');
    return `<${tag} ${attrs.join(" ")}>${escapeHtml(operation.text)}</${tag}>`;
  }
  return escapeHtml(operation.text);
}
function renderDiffOperations(operations, sources) {
  const pending = new Set;
  for (const op of operations) {
    if (op.section === "ai" && op.type !== "equal")
      pending.add(op.sourceIndex);
  }
  return operations.map((op) => {
    const html = renderDiffOperation(op, op.section);
    if (!pending.delete(op.sourceIndex))
      return html;
    const groups = sourceGroups(sources?.[op.sourceIndex]);
    const names = groups.map(({ key, label, text }) => `<span><b class="blai-origin-${key}">${label}</b>${escapeHtml(text)}</span>`).join("");
    const unknown = sources?.length ? "来源无法核对" : "来源未记录";
    return `<span class="blai-diff-origins">${names || unknown}</span>` + html;
  }).join("");
}
function projectDifferenceText(value) {
  const source = String(value ?? "");
  const spans = [];
  const parts = [];
  let sourceStart = 0;
  let offset = 0;
  for (const range of [...collectVariableUpdateRanges(source), { start: source.length, end: source.length }]) {
    if (sourceStart < range.start) {
      const text = source.slice(sourceStart, range.start);
      spans.push({ sourceStart, start: offset, end: offset + text.length });
      parts.push(text);
      offset += text.length;
    }
    sourceStart = range.end;
  }
  return { text: parts.join(""), spans, sourceLength: source.length };
}
function getDifferencePairOperations(pair) {
  const oldProjection = projectDifferenceText(pair.oldText);
  const newProjection = projectDifferenceText(pair.newText);
  const sides = [
    { projection: oldProjection, prefix: "old", skip: "insert", index: 0, offset: 0 },
    { projection: newProjection, prefix: "new", skip: "delete", index: 0, offset: 0 }
  ];
  const runs = [];
  const edits = recordedOperations(pair, oldProjection, newProjection) ?? getTextDiffOperations(oldProjection.text, newProjection.text);
  for (const operation of edits) {
    let cursor = 0;
    while (cursor < operation.text.length) {
      let length = operation.text.length - cursor;
      const coordinates = {};
      for (const side of sides) {
        const { spans, sourceLength } = side.projection;
        while (side.index < spans.length && spans[side.index].end <= side.offset)
          side.index++;
        const span = spans[side.index];
        coordinates[`${side.prefix}Start`] = span ? span.sourceStart + side.offset - span.start : sourceLength;
        if (operation.type === side.skip && (!span || side.offset === span.start)) {
          const previous = spans[side.index - 1];
          const previousEnd = previous ? previous.sourceStart + previous.end - previous.start : 0;
          if (previousEnd < coordinates[`${side.prefix}Start`])
            coordinates.positionAmbiguous = true;
        }
        if (operation.type !== side.skip)
          length = Math.min(length, span.end - side.offset);
      }
      for (const side of sides) {
        const consumed = operation.type === side.skip ? 0 : length;
        coordinates[`${side.prefix}End`] = coordinates[`${side.prefix}Start`] + consumed;
        side.offset += consumed;
      }
      runs.push({ ...operation, text: operation.text.slice(cursor, cursor + length), ...coordinates });
      cursor += length;
    }
  }
  return runs;
}
function sliceDisplayRun(run, start, end) {
  return {
    ...run,
    text: run.text.slice(start, end),
    oldStart: run.oldStart + (run.type === "insert" ? 0 : start),
    oldEnd: run.oldStart + (run.type === "insert" ? 0 : end),
    newStart: run.newStart + (run.type === "delete" ? 0 : start),
    newEnd: run.newStart + (run.type === "delete" ? 0 : end)
  };
}
function getSnippetPairOperations(pair, operations) {
  if (!pair.oldRanges?.length && !pair.newRanges?.length) {
    return operations;
  }
  const sides = [
    { ranges: pair.oldRanges || [], index: 0, start: "oldStart", end: "oldEnd", skip: "insert" },
    { ranges: pair.newRanges || [], index: 0, start: "newStart", end: "newEnd", skip: "delete" }
  ];
  const selected = [];
  for (const operation of operations) {
    if (pair.section === "manual" && operation.type !== "equal") {
      selected.push(operation);
      continue;
    }
    const intervals = [];
    for (const side of sides) {
      if (operation.type === side.skip)
        continue;
      const start = operation[side.start];
      const end = operation[side.end];
      while (side.index < side.ranges.length && side.ranges[side.index].end <= start)
        side.index++;
      for (let i = side.index;i < side.ranges.length && side.ranges[i].start < end; i++) {
        const range = side.ranges[i];
        const from = Math.max(start, range.start);
        const to = Math.min(end, range.end);
        if (from < to)
          intervals.push({ start: from - start, end: to - start });
      }
    }
    intervals.sort((a, b) => a.start - b.start || a.end - b.end);
    let current = null;
    for (const interval of intervals) {
      if (current && interval.start <= current.end) {
        current.end = Math.max(current.end, interval.end);
      } else {
        if (current)
          selected.push(sliceDisplayRun(operation, current.start, current.end));
        current = interval;
      }
    }
    if (current)
      selected.push(sliceDisplayRun(operation, current.start, current.end));
  }
  return selected;
}
function renderDiffDocument(pairs, mode) {
  const blocks = [];
  for (const pair of pairs) {
    if (mode === "full" && pair.oldText === pair.newText && pairs.some((other) => other.oldText !== other.newText))
      continue;
    const operations = getDifferencePairOperations(pair);
    const runs = (mode === "full" ? operations : getSnippetPairOperations(pair, operations)).map((operation) => ({ ...operation, section: pair.section }));
    if (mode === "full") {
      const changed = runs.some((run) => run.type !== "equal");
      blocks.push(`<div class="${changed ? "blai-diff-full-modified" : "blai-diff-full-normal"}">${renderDiffOperations(runs, pair.aiSources)}</div>`);
      continue;
    }
    const displayText = runs.map((run) => run.text).join("");
    const units = [];
    let cursor = 0;
    for (const range of splitTextRangeIntoSentences(displayText, { start: 0, end: displayText.length })) {
      if (cursor < range.start)
        units.push({ start: cursor, end: range.start });
      units.push(range);
      cursor = range.end;
    }
    if (cursor < displayText.length)
      units.push({ start: cursor, end: displayText.length });
    let runIndex = 0;
    let runStart = 0;
    for (const unit of units) {
      const parts = [];
      while (runIndex < runs.length && runStart < unit.end) {
        const run = runs[runIndex];
        const runEnd = runStart + run.text.length;
        if (runEnd > unit.start) {
          parts.push(sliceDisplayRun(run, Math.max(0, unit.start - runStart), Math.min(run.text.length, unit.end - runStart)));
        }
        if (runEnd > unit.end)
          break;
        runStart = runEnd;
        runIndex++;
      }
      if (parts.some((part) => part.type !== "equal" && (pair.section !== "manual" || part.text.trim()))) {
        blocks.push(`<div class="blai-diff-snippet">${renderDiffOperations(parts, pair.aiSources)}</div>`);
      }
    }
  }
  return blocks;
}

// src/diff/worker.js
self.onmessage = ({ data }) => {
  try {
    let result;
    if (data.kind === "document")
      result = renderDiffDocument(data.pairs, data.mode);
    else if (data.kind === "pairs") {
      result = data.pairs.map((pair) => getTextDiffOperations(pair.oldText, pair.newText));
    } else
      throw new Error("Unknown Difference request");
    self.postMessage({ result });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
