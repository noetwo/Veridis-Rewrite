import { recordAiRewriteDebug } from './debug.js';

export class AiRewriteResponseFormatError extends Error {
    constructor(message, cause = null, diagnostic = null) {
        super(message);
        this.name = 'AiRewriteResponseFormatError';
        if (cause) this.cause = cause;
        if (diagnostic) this.diagnostic = diagnostic;
    }
}

export function isAiRewriteResponseFormatError(error) {
    return error instanceof AiRewriteResponseFormatError
        || error?.name === 'AiRewriteResponseFormatError';
}

export function parseAiRewriteResponseObject(rawText) {
    const candidate = String(rawText || '').trim();
    if (!/^\{[\s\S]*\}$/.test(candidate)) {
        throw new AiRewriteResponseFormatError('API 返回不是单个 JSON 对象', null, {
            reason: 'not-json-object',
            rawLength: String(rawText || '').length,
            preview: String(rawText || '').slice(0, 300),
        });
    }

    let parsed;
    try {
        parsed = JSON.parse(candidate);
    } catch (error) {
        throw new AiRewriteResponseFormatError('API 返回的 JSON 无法解析', error, {
            reason: 'json-parse-error',
            error: error?.message || String(error),
            rawLength: String(rawText || '').length,
            preview: String(rawText || '').slice(0, 300),
        });
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new AiRewriteResponseFormatError('API 返回不是 id 到改写文本的 JSON 对象', null, {
            reason: 'invalid-rewrite-map',
        });
    }
    // JSON.parse keeps only the last value. Inspect keys in the validated JSON, including escaped spellings.
    const objects = [];
    for (const [token, key] of candidate.matchAll(/("(?:[^"\\]|\\.)*")\s*:|"(?:[^"\\]|\\.)*"|[{}]/g)) {
        if (token === '{') objects.push(new Set());
        else if (token === '}') objects.pop();
        else if (key) {
            const id = JSON.parse(key);
            if (objects.at(-1).has(id)) throw new AiRewriteResponseFormatError('API 返回重复的改写 id 或字段');
            objects.at(-1).add(id);
        }
    }
    return parsed;
}

export function validateAiRewriteTargetValue(id, rawValue) {
    if (typeof rawValue !== 'string') {
        throw new AiRewriteResponseFormatError(`API 返回 ${id} 的改写结果不是字符串`);
    }
    return rawValue;
}

export function validateAiRewriteEntries(returnedEntries, itemById) {
    if (returnedEntries.length !== itemById.size) {
        throw new AiRewriteResponseFormatError(
            `API 返回改写数量不一致：需要 ${itemById.size} 项，实际 ${returnedEntries.length} 项`,
            null,
            {
                reason: 'rewrite-count-mismatch',
                expectedCount: itemById.size,
                returnedCount: returnedEntries.length,
            },
        );
    }

    const accepted = new Map();
    for (const [rawId, rawValue] of returnedEntries) {
        const id = String(rawId || '');
        if (!itemById.has(id)) throw new AiRewriteResponseFormatError(`API 返回未知改写 id：${id || '(空)'}`);
        if (accepted.has(id)) throw new AiRewriteResponseFormatError('API 返回重复的改写 id');
        accepted.set(id, validateAiRewriteTargetValue(id, rawValue));
    }
    return accepted;
}

export function validateAiRewriteResponse(rawText, itemById) {
    const parsed = parseAiRewriteResponseObject(rawText);
    return validateAiRewriteEntries(Object.entries(parsed), itemById);
}

export function parseSemanticResponse(rawText, items, semanticRules) {
    const parsed = parseAiRewriteResponseObject(rawText);
    const names = new Map(semanticRules.map(rule => [rule.id, rule.name]));
    const accepted = new Map(), sources = new Map();
    let rejectedCount = Object.keys(parsed).length;
    for (const item of items) {
        const { id, semantic } = item;
        if (!Object.hasOwn(parsed, id)) {
            if (!semantic) throw new AiRewriteResponseFormatError('API 未返回必改目标 ' + id);
            continue;
        }
        const value = parsed[id];
        const structured = value && typeof value === 'object' && !Array.isArray(value)
            && Object.keys(value).length === 2 && names.has(value.ruleId) && typeof value.text === 'string';
        const text = structured ? value.text : value;
        if ((semantic && !structured) || typeof text !== 'string' || /<\s*(?:\/?\s*[\p{L}\p{N}_:]|!--)[^<>]*>/u.test(text)) {
            if (!semantic) throw new AiRewriteResponseFormatError('API 返回的必改目标格式错误 ' + id);
            continue;
        }
        // Only a literal empty string requests deletion.
        if (text && !/[^\s\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(text)) continue;
        rejectedCount--;
        if (semantic && text === item.text) continue;
        accepted.set(id, text);
        if (structured) sources.set(id, [names.get(value.ruleId)]);
    }
    return { accepted, sources, rejectedCount };
}

export function parseAiResponse(rawText, itemById) {
    try {
        const accepted = validateAiRewriteResponse(rawText, itemById);
        recordAiRewriteDebug('parse-result', {
            returnedCount: itemById.size,
            acceptedCount: accepted.size,
            rejectedCount: 0,
        });
        return accepted;
    } catch (error) {
        if (error?.diagnostic) recordAiRewriteDebug('parse-failed', error.diagnostic, 'warn');
        throw error;
    }
}
