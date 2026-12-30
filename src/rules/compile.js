import { buildSimpleWildcardPattern, compileRegexTarget } from './regex.js';
import { normalizeExcludes, normalizeTextScope } from './model.js';
import { buildChineseVariantPattern, getChineseTextVariants } from '../zh/conversion.js';

function escapeRegExpLiteral(value) {
    return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function literal(value, options) {
    return options.useZhVariantCompat
        ? buildChineseVariantPattern(value, options.zhVariantOptions)
        : escapeRegExpLiteral(value);
}

export function buildSimpleTargetPattern(target, options = {}) {
    const expand = text => text.split(/([*?|])/u).map(token => {
        if (token === '*') return buildSimpleWildcardPattern();
        if (token === '?' || token === '|') return token;
        return literal(token, options);
    }).join('');
    return String(target).split(/(\{[^{}]+\})/u).map(token => {
        if (!token.startsWith('{') || !token.endsWith('}')) return expand(token);
        const choices = token.slice(1, -1).split(/[,，]/u).map(s => s.trim()).filter(Boolean);
        return choices.length ? '(?:' + choices.map(expand).join('|') + ')' : expand(token);
    }).join('');
}

function compilePattern(target, mode, options) {
    if (mode === 'regex') {
        const compiled = compileRegexTarget(target, options);
        if (!compiled.ok) throw new Error(compiled.error.message);
        return compiled.value.regex;
    }
    const pattern = mode === 'simple' ? buildSimpleTargetPattern(target, options) : literal(target, options);
    const regex = new RegExp(pattern, 'gmu');
    if (regex.test('')) throw new Error('规则会命中空字符串');
    return regex;
}

function compileLiterals(targets, options) {
    const byLength = new Map();
    const patterns = [...targets.keys()].sort((a, b) => b.length - a.length).map(target => {
        if (!options.useZhVariantCompat) return escapeRegExpLiteral(target);
        const variants = getChineseTextVariants(target, options.zhVariantOptions);
        const pattern = buildChineseVariantPattern(target, options.zhVariantOptions, variants);
        const entry = { matchRegex: new RegExp('^(?:' + pattern + ')$', 'u'), candidates: targets.get(target) };
        for (const length of new Set(variants.map(s => s.length))) {
            if (!byLength.has(length)) byLength.set(length, []);
            byLength.get(length).push(entry);
        }
        return pattern;
    });
    const scoped = [...targets.values()].some(entries => entries.some(entry => entry.filter && entry.filter.textScope !== 'all'));
    return { kind: 'text', regex: new RegExp(patterns.join('|'), 'gmu'), replacerMap: targets, targetEntriesByLength: byLength, scoped };
}

// One pass keeps the ordinary pipeline independent from AI preview candidates.
export function compileProcessors(rules = [], options = {}) {
    const dataProcessors = [], previewProcessors = [], aiMatchers = [];
    const programWords = new Map(), previewWords = new Map();
    for (const [ruleIndex, rule] of (Array.isArray(rules) ? rules : []).entries()) {
        if (!rule || rule.enabled === false || !Array.isArray(rule.subRules)) continue;
        for (const [subRuleIndex, sub] of rule.subRules.entries()) {
            if (!sub || sub.enabled === false || !Array.isArray(sub.targets)) continue;
            const mode = sub.mode || 'text';
            const ai = sub.rewriteMode === 'ai';
            const replacements = Array.isArray(sub.replacements) ? [...sub.replacements] : [];
            const textScope = normalizeTextScope(sub.textScope);
            // Look ahead so both occurrences of an overlapping phrase can veto a match.
            const patterns = normalizeExcludes(sub.excludes).map(word => new RegExp('(?=(' + literal(word, options) + '))', 'gu'));
            const filter = textScope === 'all' && !patterns.length ? null : { textScope, patterns };
            const candidate = { kind: 'simple', replacements, filter };
            for (const target of sub.targets) {
                if (typeof target !== 'string' || !target) continue;
                try {
                    if (mode === 'text') {
                        const words = ai ? previewWords : programWords;
                        if (!words.has(target)) words.set(target, []);
                        words.get(target).unshift(candidate);
                    }
                    if (mode === 'text' && !ai) continue;
                    const regex = compilePattern(target, mode, options);
                    if (mode !== 'text') {
                        (ai ? previewProcessors : dataProcessors).push({ regex, kind: mode, replacements, filter, scoped: textScope !== 'all' });
                    }
                    if (ai) aiMatchers.push({
                        regex, mode, target, replacements, filter, ruleIndex, subRuleIndex, ruleName: rule.name || '',
                        ruleLabel: sub.remark || rule.name || '合集 ' + (ruleIndex + 1),
                        aiPromptTemplate: String(sub.aiPromptTemplate || ''),
                    });
                } catch (error) {
                    options.warn?.('忽略无效规则 ' + target + ' (' + error.message + ')');
                }
            }
        }
    }
    if (programWords.size) dataProcessors.unshift(compileLiterals(programWords, options));
    if (previewWords.size) previewProcessors.unshift(compileLiterals(previewWords, options));
    return { dataProcessors, previewProcessors, aiMatchers, textTargetCount: programWords.size };
}
