import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initAppContext } from '../src/host/appContext.js';
import { extensionName, defaultSettings, defaultAiRewriteSettings } from '../src/settings/defaults.js';
import { countProcessorMatches, compileProcessors, applyScopedCompiledReplacements, countScopedProcessorMatches } from '../src/rules/engine.js';
import { collectAiMatches, compileAiMatchers } from '../src/aiRewrite/matching.js';
import { collectScopeRanges, renderPromptPure, renderMultiItemPromptPure } from '../src/aiRewrite/planning.js';
import { setSingleRuleReplacementEditor, getSingleRuleReplacementValues, startEditingRegexReplacementInput, removeRegexReplacementInput } from '../src/rules/view.js';
import { bindRuleEvents } from '../src/rules/events.js';
import { zhRuntimeState } from '../src/zh/state.js';

function checkPositions(source, subRules, expected, starts) {
    const rules = [{ subRules: [...subRules, ...subRules.map(sub => ({ ...sub, rewriteMode: 'ai' }))] }];
    const { dataProcessors, previewProcessors } = compileProcessors(rules);
    for (const processors of [dataProcessors, previewProcessors]) {
        assert.equal(applyScopedCompiledReplacements(source, processors), expected);
        assert.equal(countScopedProcessorMatches(source, processors), starts.length);
    }
    const matches = collectAiMatches(source, { rules }, { xmlScopeTag: '' });
    assert.deepEqual(matches.map(m => m.start), starts);
}

test('排除词按位置过滤，保留同句的其他命中、相邻词和其他子规则', () => {
    checkPositions('下了死命令，随后死命拉门。', [{ targets: ['死命'], excludes: ['死命令'] }], '下了死命令，随后拉门。', [8]);
    const source = '洗衣液、洗手液、血液、滤液';
    const sub = { targets: ['液'], excludes: ['洗衣液', '洗手液', '血液'] };
    checkPositions(source, [sub], '洗衣液、洗手液、血液、滤', [12]);
    checkPositions(source, [{ ...sub, excludes: ['洗衣液', '血液'] }], '洗衣液、洗手、血液、滤', [6, 12]);
    checkPositions('桌前液体，前液已干', [{ targets: ['前液'], excludes: ['液体', '已干'] }], '桌前液体，已干', [5]);
    checkPositions('甲甲甲', [{ targets: ['甲'], excludes: ['甲甲'] }], '甲甲甲', []);
    checkPositions('a.b axb', [{ targets: ['b'], excludes: ['a.b'] }], 'a.b ax', [6]);
});

for (const mode of ['text', 'simple', 'regex']) {
    test(mode + ' 旁白、对白、全局同词各自命中，预览与写入一致', () => {
        const source = '他猛地说：“别猛地拉门。”';
        const sub = { mode, targets: ['猛地'] };
        const narration = { ...sub, textScope: 'narration', replacements: ['低声'] };
        const dialogue = { ...sub, textScope: 'dialogue', replacements: ['用力'] };
        checkPositions(source, [sub], '他说：“别拉门。”', [1, 7]);
        checkPositions(source, [narration], '他低声说：“别猛地拉门。”', [1]);
        checkPositions(source, [dialogue], '他猛地说：“别用力拉门。”', [7]);
        checkPositions(source, [narration, dialogue], '他低声说：“别用力拉门。”', [1, 7]);
        checkPositions(source, [{ ...dialogue, excludes: ['别猛地'] }], source, []);
    });
}

test('单引号不独立划分对白，外层双引号、嵌套、跨行与未闭合分别处理', () => {
    const sub = { targets: ['甲'], textScope: 'dialogue', replacements: ['乙'] };
    const source = "‘甲’ '甲' ＇甲＇ “甲‘甲’\n「甲」” 『甲』 \"甲\" ＂甲＂ “甲。\n甲。";
    const expected = "‘甲’ '甲' ＇甲＇ “乙‘乙’\n「乙」” 『乙』 \"乙\" ＂乙＂ “甲。\n甲。";
    checkPositions(source, [sub], expected, [...expected.matchAll(/乙/g)].map(m => m.index));
});

test('已保护的变量不能拆散外层对白，程序替换变长后仍按当前坐标处理', () => {
    const settings = { scopeTags: [{ startTag: '<UpdateVariable>', endTag: '</UpdateVariable>', enabled: true }] };
    const variable = '<UpdateVariable>“甲</UpdateVariable>';
    const source = '甲“甲' + variable + '甲”甲';
    const sub = { targets: ['甲'], textScope: 'dialogue', replacements: ['乙'] };
    const rules = [{ subRules: [sub, { ...sub, rewriteMode: 'ai' }] }];
    const { dataProcessors, previewProcessors } = compileProcessors(rules);
    for (const processors of [dataProcessors, previewProcessors]) {
        assert.equal(countScopedProcessorMatches(source, processors, settings), 2);
        assert.equal(applyScopedCompiledReplacements(source, processors, settings), '甲“乙' + variable + '乙”甲');
    }
    const matches = collectAiMatches(source, { ...settings, rules }, { xmlScopeTag: '' });
    assert.deepEqual(matches.map(m => m.start), [2, source.lastIndexOf('甲”')]);
    const expand = { targets: ['甲'], replacements: ['甲甲'] };
    const processors = compileProcessors([{ subRules: [expand, { ...sub, mode: 'regex' }] }]).dataProcessors;
    assert.equal(applyScopedCompiledReplacements(source, processors, settings), '甲甲“乙乙' + variable + '乙乙”甲甲');
});

test('简繁兼容同时用于目标与排除词，未开启时保留字面匹配', t => {
    const previous = zhRuntimeState.zhVariantDictionary;
    t.after(() => { zhRuntimeState.zhVariantDictionary = previous; });
    const charVariants = new Map([['门', ['門']], ['铃', ['鈴']]]);
    zhRuntimeState.zhVariantDictionary = { ready: true, index: { buckets: { base: { charVariants } }, groups: {} } };
    const sub = { targets: ['门'], excludes: ['门铃'], textScope: 'dialogue', replacements: ['窗'] };
    const rules = [{ subRules: [sub, { ...sub, rewriteMode: 'ai' }] }];
    const source = '门“門鈴，門”';
    for (const useZhVariantCompat of [true, false]) {
        const options = { useZhVariantCompat };
        const compiled = compileProcessors(rules, options);
        assert.equal(applyScopedCompiledReplacements(source, compiled.dataProcessors), useZhVariantCompat ? '门“門鈴，窗”' : source);
        const matches = collectAiMatches(source, { rules }, { xmlScopeTag: '' }, options);
        assert.deepEqual(matches.map(m => m.start), useZhVariantCompat ? [5] : []);
    }
});

test('被排除的长词不吞掉可命中的短词或后续重叠位置', () => {
    checkPositions('甲乙丙', [{ targets: ['甲乙'], excludes: ['乙丙'] }, { targets: ['甲'] }], '乙丙', [0]);
    checkPositions('前甲甲甲', [{ targets: ['甲甲'], excludes: ['前甲'] }], '前甲', [2]);
});

function hostSettings(overrides = {}) {
    const settings = Object.assign(structuredClone(defaultSettings), {
        logLevel: 0,
        rules: [],
        scopeTags: [],
        scopeTagMode: 'protect',
        aiRewrite: { ...structuredClone(defaultAiRewriteSettings), xmlScopeTag: '', protectXmlComments: false },
    }, overrides);
    const chat = [];
    initAppContext({
        chat,
        extension_settings: { [extensionName]: settings },
        saveSettingsDebounced() {},
        saveChat: async () => {},
        getSillyTavernContext: () => ({ chat }),
    });
    return settings;
}

function fixtureRule(target, rewriteMode, mode = 'text') {
    return {
        name: 'Fixture',
        enabled: true,
        subRules: [{
            enabled: true,
            mode,
            rewriteMode,
            targets: [target],
            replacements: ['public'],
            aiPromptTemplate: 'Rewrite the selected target without changing its meaning.',
        }],
    };
}

// Guard the prototype, not an instance: engine counting clones compiled regexes.
// These synchronous cases restore it even when the old loop reaches the bound.
function withBoundedExec(regex, callback) {
    const nativeExec = RegExp.prototype.exec;
    const { source, flags } = regex;
    let executions = 0;
    try {
        RegExp.prototype.exec = function (input) {
            if (this.source === source && this.flags === flags) {
                executions++;
                assert.ok(executions <= 32, `Regex /${source}/${flags} exceeded 32 executions`);
            }
            return Reflect.apply(nativeExec, this, [input]);
        };
        const result = callback();
        assert.ok(executions > 0, 'The execution guard must observe the compiled regex');
        return result;
    } finally {
        RegExp.prototype.exec = nativeExec;
    }
}

let supportsUnicodeSets = false;
try {
    new RegExp('a', 'v');
    supportsUnicodeSets = true;
} catch {}

const regexCases = [
    { target: '/(?=.)/gu', matches: [] },
    { target: '(?=😀)', matches: [] },
    { target: '/(?=😀)|abc/gu', matches: [{ matchedText: 'abc', start: 2, end: 5 }] },
    { target: '/(?=.)/gv', matches: [], skip: !supportsUnicodeSets },
    { target: '/(?=😀)|abc/gv', matches: [{ matchedText: 'abc', start: 2, end: 5 }], skip: !supportsUnicodeSets },
    {
        target: '/(?=😀)|\\uDE00|abc/g',
        matches: [{ matchedText: '\ude00', start: 1, end: 2 }, { matchedText: 'abc', start: 2, end: 5 }],
    },
];

for (const fixture of regexCases) {
    test(`engine count terminates and retains nonempty matches: ${fixture.target}`, { skip: fixture.skip }, () => {
        const settings = hostSettings({ rules: [fixtureRule(fixture.target, 'program', 'regex')] });
        const processors = compileProcessors(settings.rules).dataProcessors;
        assert.equal(processors.length, 1, 'The regression regex must not be rejected during compilation');
        const count = withBoundedExec(processors[0].regex, () => countProcessorMatches('😀abc', processors));
        assert.equal(count, fixture.matches.length);
    });

    test(`AI matching terminates and retains nonempty matches: ${fixture.target}`, { skip: fixture.skip }, () => {
        const settings = hostSettings({ rules: [fixtureRule(fixture.target, 'ai', 'regex')] });
        const compiledMatchers = compileAiMatchers(settings, { useZhVariantCompat: false });
        assert.equal(compiledMatchers.length, 1, 'The regression regex must not be rejected during compilation');
        const matches = withBoundedExec(compiledMatchers[0].regex, () => collectAiMatches(
            '😀abc', settings, settings.aiRewrite, { compiledMatchers },
        ));
        assert.deepEqual(matches.map(({ matchedText, start, end }) => ({ matchedText, start, end })), fixture.matches);
    });
}

const nestedSource = '<protect>secret<protect>secret</protect>secret</protect> secret';

function scopeFixture(scopeTagMode = 'protect') {
    return hostSettings({
        scopeTagMode,
        scopeTags: [{ id: 'fixture-protect', startTag: '<protect>', endTag: '</protect>', enabled: true }],
        rules: [fixtureRule('secret', 'program'), fixtureRule('secret', 'ai')],
    });
}

for (const [mode, count, expected] of [
    ['protect', 1, '<protect>secret<protect>secret</protect>secret</protect> public'],
    ['cleanse-inside', 3, '<protect>public<protect>public</protect>public</protect> secret'],
]) {
    test(`nested same-name scope ${mode} agrees across replacement, count and AI matching`, () => {
        const settings = scopeFixture(mode);
        const processors = compileProcessors(settings.rules).dataProcessors;
        assert.equal(applyScopedCompiledReplacements(nestedSource, processors, settings), expected);
        assert.equal(countScopedProcessorMatches(nestedSource, processors, settings), count);
        const matches = collectAiMatches(nestedSource, settings, settings.aiRewrite);
        const expectedStarts = mode === 'protect'
            ? [nestedSource.lastIndexOf('secret')]
            : [nestedSource.indexOf('secret'), nestedSource.indexOf('secret', 15), nestedSource.indexOf('secret', 30)];
        assert.deepEqual(matches.map(({ start, end, matchedText }) => ({ start, end, matchedText })),
            expectedStarts.map(start => ({ start, end: start + 'secret'.length, matchedText: 'secret' })));
        assert.equal(matches.length, count);
    });
}

test('nested same-name scope range reaches the outermost closing tag', () => {
    const settings = scopeFixture();
    const bodyEnd = nestedSource.lastIndexOf('</protect>');
    assert.deepEqual(collectScopeRanges(nestedSource, settings), [{
        start: 0,
        bodyStart: '<protect>'.length,
        bodyEnd,
        end: bodyEnd + '</protect>'.length,
        startTag: '<protect>',
    }]);
});

test('nested protected prompt redaction does not leak the final protected secret', () => {
    const settings = scopeFixture();
    const start = nestedSource.lastIndexOf('secret');
    const items = [{ id: 'hit-1', start, end: start + 6, matches: [{ aiPromptTemplate: 'Rewrite this target.' }] }];
    const prompt = renderPromptPure(nestedSource, items, settings, settings.aiRewrite,
        '<source>{{annotatedSource}}</source>\n<rules>{{rewriteRulesJson}}</rules>');
    const expectedSource = '<source><protect>[已保护内容]</protect> '
        + '<rewrite_target id="hit-1" rules="r1">secret</rewrite_target></source>';
    assert.equal(prompt.slice(0, expectedSource.length), expectedSource);
    assert.equal(prompt.split('secret').length - 1, 1, 'Only the unprotected rewrite target may contain secret');
});

for (const [mode, expected] of [
    ['protect', '<protect>secret</protect> public'],
    ['cleanse-inside', '<protect>public</protect> secret'],
]) {
    test(`non-nested scope retains existing ${mode} behavior`, () => {
        const source = '<protect>secret</protect> secret';
        const settings = scopeFixture(mode);
        const processors = compileProcessors(settings.rules).dataProcessors;
        assert.equal(applyScopedCompiledReplacements(source, processors, settings), expected);
        assert.equal(countScopedProcessorMatches(source, processors, settings), 1);
        assert.equal(collectAiMatches(source, settings, settings.aiRewrite).length, 1);
        assert.deepEqual(collectScopeRanges(source, settings), [{
            start: 0, bodyStart: 9, bodyEnd: 15, end: 25, startTag: '<protect>',
        }]);
    });
}

for (const [mode, count, expected] of [
    ['protect', 2, 'public <protect>public'],
    ['cleanse-inside', 0, 'secret <protect>secret'],
]) {
    test(`incomplete scope retains existing ${mode} behavior`, () => {
        const source = 'secret <protect>secret';
        const settings = scopeFixture(mode);
        const processors = compileProcessors(settings.rules).dataProcessors;
        assert.equal(applyScopedCompiledReplacements(source, processors, settings), expected);
        assert.equal(countScopedProcessorMatches(source, processors, settings), count);
        assert.equal(collectAiMatches(source, settings, settings.aiRewrite).length, count);
        assert.deepEqual(collectScopeRanges(source, settings), []);
    });
}

function promptItem(source, id, instruction) {
    const start = source.indexOf('abc');
    return { id, start, end: start + 3, matches: [{ aiPromptTemplate: instruction }] };
}

function expectedAnnotatedSource(source, id) {
    const start = source.indexOf('abc');
    return source.slice(0, start) + `<rewrite_target id="${id}" rules="r1">abc</rewrite_target>` + source.slice(start + 3);
}

const repeatedPromptTemplate = 'SOURCE-A[{{annotatedSource}}]\nRULES-A[{{rewriteRulesJson}}]'
    + '\nSOURCE-B[{{annotatedSource}}]\nRULES-B[{{rewriteRulesJson}}]';

function assertLiteralPrompt(prompt, annotatedSource, instruction) {
    const rules = JSON.stringify({ r1: instruction });
    const expected = `SOURCE-A[${annotatedSource}]\nRULES-A[${rules}]\nSOURCE-B[${annotatedSource}]\nRULES-B[${rules}]`;
    assert.equal(prompt.slice(0, expected.length + 2), expected + '\n\n');
}

for (const token of ['$&', '$$', "$'", '$`']) {
    test(`single-source prompt preserves literal ${JSON.stringify(token)} in source and rule instructions at repeated placeholders`, () => {
        const settings = hostSettings();
        const source = `head ${token} abc tail ${token}`;
        const instruction = `Preserve ${token} verbatim.`;
        const items = [promptItem(source, 'hit-1', instruction)];
        const prompt = renderPromptPure(source, items, settings, settings.aiRewrite, repeatedPromptTemplate);
        assertLiteralPrompt(prompt, expectedAnnotatedSource(source, 'hit-1'), instruction);
    });

    test(`multi-item prompt preserves literal ${JSON.stringify(token)} in source and rule instructions at repeated placeholders`, () => {
        const settings = hostSettings();
        const instruction = `Preserve ${token} verbatim.`;
        const sources = [`first ${token} abc tail ${token}`, `second ${token} abc tail ${token}`];
        const requestItems = sources.map((requestSource, index) => ({
            itemIndex: index === 0 ? 2 : 7,
            requestSource,
            rewriteItems: [promptItem(requestSource, `hit-${index + 1}`, instruction)],
        }));
        const prompt = renderMultiItemPromptPure(requestItems, settings, settings.aiRewrite, repeatedPromptTemplate);
        const annotatedSource = requestItems.map((item, index) => `<content_item id="item-${item.itemIndex}">\n`
            + expectedAnnotatedSource(item.requestSource, `hit-${index + 1}`) + '\n</content_item>').join('\n');
        assertLiteralPrompt(prompt, annotatedSource, instruction);
    });
}

const retiredCandidatesToken = '{{localFallbackCandidatesJson}}';
const retiredCandidatesPromptTemplate = '<rewrite_rules>{{rewriteRulesJson}}</rewrite_rules>\n'
    + `<rewrite_reference>${retiredCandidatesToken}</rewrite_reference>\n`
    + '<original_text>{{annotatedSource}}</original_text>';

test('single-source prompt fills the retired candidates placeholder without touching a literal token in the source', () => {
    const settings = hostSettings();
    const source = `head ${retiredCandidatesToken} abc tail`;
    const items = [promptItem(source, 'hit-1', 'Rewrite this target.')];
    const prompt = renderPromptPure(source, items, settings, settings.aiRewrite, retiredCandidatesPromptTemplate);
    assert.ok(prompt.includes('<rewrite_reference>[]</rewrite_reference>'));
    assert.ok(prompt.includes(`<original_text>${expectedAnnotatedSource(source, 'hit-1')}</original_text>`));
    assert.equal(prompt.split(retiredCandidatesToken).length - 1, 1, 'Only the literal token copied from the source may remain');
});

test('multi-item prompt fills the retired candidates placeholder', () => {
    const settings = hostSettings();
    const requestItems = [{
        itemIndex: 3,
        requestSource: 'first abc tail',
        rewriteItems: [promptItem('first abc tail', 'hit-1', 'Rewrite this target.')],
    }];
    const prompt = renderMultiItemPromptPure(requestItems, settings, settings.aiRewrite, retiredCandidatesPromptTemplate);
    assert.ok(prompt.includes('<rewrite_reference>[]</rewrite_reference>'));
    assert.ok(!prompt.includes(retiredCandidatesToken));
});

// Only the editor's DOM/jQuery surface is modeled. In particular, data reads
// cache parsed attributes, while attr writes deliberately leave that cache stale.
function createRuleUiHarness() {
    class Element {
        constructor(tagName, attributes = {}, nodeType = 1) {
            this.tagName = tagName;
            this.attributes = { ...attributes };
            this.nodeType = nodeType;
            this.children = [];
            this.parentNode = null;
            this.dataCache = new Map();
            this.properties = {};
            this.value = '';
        }
        appendChild(node) {
            if (node.nodeType === 11) {
                for (const child of [...node.children]) this.appendChild(child);
                return node;
            }
            node.remove();
            node.parentNode = this;
            this.children.push(node);
            return node;
        }
        remove() {
            if (!this.parentNode) return;
            const siblings = this.parentNode.children;
            siblings.splice(siblings.indexOf(this), 1);
            this.parentNode = null;
        }
    }

    const document = new Element('#document', {}, 9);
    document.createDocumentFragment = () => new Element('#fragment', {}, 11);
    const descendants = node => node.children.flatMap(child => [child, ...descendants(child)]);
    const matches = (node, selector) => {
        if (selector.startsWith('#')) return node.attributes.id === selector.slice(1);
        if (selector.startsWith('.')) return (node.attributes.class || '').split(/\s+/).includes(selector.slice(1));
        return node.tagName === selector;
    };
    const parseMarkup = markup => {
        const fragment = document.createDocumentFragment();
        const stack = [fragment];
        for (const match of String(markup).matchAll(/<\/?[\w-]+\b[^>]*>/g)) {
            const token = match[0];
            if (token.startsWith('</')) {
                stack.pop();
                continue;
            }
            const tagName = token.match(/^<([\w-]+)/)[1];
            const attributes = {};
            for (const attr of token.matchAll(/([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
                attributes[attr[1]] = attr[2] ?? attr[3];
            }
            const node = new Element(tagName, attributes);
            stack[stack.length - 1].appendChild(node);
            if (!token.endsWith('/>') && !['input', 'br', 'hr'].includes(tagName)) stack.push(node);
        }
        return [...fragment.children];
    };
    const normalizeDataKey = key => key.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
    const parseData = value => {
        if (value === 'true') return true;
        if (value === 'false') return false;
        if (value === 'null') return null;
        if (String(Number(value)) === value) return Number(value);
        return value;
    };
    let registrations = [];

    class Query {
        constructor(nodes) {
            this.nodes = nodes;
            this.length = nodes.length;
            nodes.forEach((node, index) => { this[index] = node; });
        }
        each(callback) { this.nodes.forEach((node, index) => callback.call(node, index, node)); return this; }
        map(callback) { return { get: () => this.nodes.map((node, index) => callback.call(node, index, node)) }; }
        eq(index) { return new Query(this.nodes[index] ? [this.nodes[index]] : []); }
        children(selector) { return new Query(this.nodes.flatMap(node => node.children).filter(node => !selector || matches(node, selector))); }
        find(selector) { return new Query(this.nodes.flatMap(descendants).filter(node => matches(node, selector))); }
        attr(name, value) {
            if (arguments.length === 1) return this.nodes[0]?.attributes[name];
            return this.each((_index, node) => { node.attributes[name] = String(value); });
        }
        prop(name, value) {
            if (arguments.length === 1) return this.nodes[0]?.properties[name];
            return this.each((_index, node) => { node.properties[name] = value; });
        }
        data(key, value) {
            const normalized = normalizeDataKey(key);
            if (arguments.length === 2) return this.each((_index, node) => { node.dataCache.set(normalized, value); });
            const node = this.nodes[0];
            if (!node) return undefined;
            if (!node.dataCache.has(normalized)) {
                const attribute = 'data-' + normalized.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
                if (Object.hasOwn(node.attributes, attribute)) node.dataCache.set(normalized, parseData(node.attributes[attribute]));
            }
            return node.dataCache.get(normalized);
        }
        removeData(key) { return this.each((_index, node) => { node.dataCache.delete(normalizeDataKey(key)); }); }
        val(value) {
            if (arguments.length === 0) return this.nodes[0]?.value;
            return this.each((_index, node) => { node.value = String(value); });
        }
        html(value) { return this.each((_index, node) => { node.innerHTML = String(value); }); }
        text(value) { return this.each((_index, node) => { node.textContent = String(value); }); }
        empty() { return this.each((_index, node) => { for (const child of [...node.children]) child.remove(); }); }
        remove() { return this.each((_index, node) => node.remove()); }
        append(value) {
            const nodes = typeof value === 'string' ? parseMarkup(value) : value instanceof Query ? value.nodes : [value];
            return this.each((_index, node) => { for (const child of nodes) node.appendChild(child); });
        }
        toggleClass(name, enabled) {
            return this.each((_index, node) => {
                const classes = new Set((node.attributes.class || '').split(/\s+/).filter(Boolean));
                if (enabled) classes.add(name);
                else classes.delete(name);
                node.attributes.class = [...classes].join(' ');
            });
        }
        off(events, selector) {
            const types = events.split(/\s+/);
            registrations = registrations.filter(entry => !this.nodes.includes(entry.node) || !types.includes(entry.type) || entry.selector !== selector);
            return this;
        }
        on(events, selector, handler) {
            for (const node of this.nodes) for (const type of events.split(/\s+/)) registrations.push({ node, type, selector, handler });
            return this;
        }
        trigger(type) {
            return this.each((_index, target) => {
                if (type === 'focus') target.properties.focused = true;
                const event = {
                    type, target, propagationStopped: false,
                    preventDefault() { this.defaultPrevented = true; },
                    stopPropagation() { this.propagationStopped = true; },
                };
                for (let current = target; current && current !== document; current = current.parentNode) {
                    for (const entry of [...registrations]) {
                        if (entry.node !== document || entry.type !== type || !matches(current, entry.selector)) continue;
                        event.currentTarget = current;
                        event.delegateTarget = document;
                        entry.handler.call(current, event);
                    }
                    if (event.propagationStopped) break;
                }
            });
        }
    }

    const $ = value => {
        if (value instanceof Query) return value;
        if (value == null) return new Query([]);
        if (typeof value === 'string') return new Query(value.trim().startsWith('<')
            ? parseMarkup(value) : descendants(document).filter(node => matches(node, value)));
        return new Query(Array.isArray(value) ? value : [value]);
    };
    for (const [tag, id] of [
        ['textarea', 'blai-modal-sub-rep'], ['div', 'blai-modal-sub-regex-list'],
        ['div', 'blai-modal-sub-regex-actions'], ['button', 'blai-modal-sub-regex-recognize'],
    ]) document.appendChild(new Element(tag, { id }));
    return { document, $, registrationSelectors: type => registrations.filter(entry => entry.type === type).map(entry => entry.selector) };
}

function withRuleUi(callback) {
    const harness = createRuleUiHarness();
    const savedGlobals = new Map(['document', '$'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    try {
        for (const key of savedGlobals.keys()) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: harness[key] });
        hostSettings();
        bindRuleEvents();
        return callback(harness);
    } finally {
        for (const [key, descriptor] of savedGlobals) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor);
            else delete globalThis[key];
        }
    }
}

test('chip edit uses the current index after a prior click and deletion renumber A/B/C', () => withRuleUi(({ $ }) => {
    setSingleRuleReplacementEditor('regex', ['A', 'B', 'C']);
    assert.equal(startEditingRegexReplacementInput(2), true);
    const bMain = $('#blai-modal-sub-regex-list').children().eq(1).find('.blai-regex-replacement-chip-main');
    bMain.trigger('click');
    assert.equal($('#blai-modal-sub-rep').val(), 'B');
    assert.equal(bMain.data('index'), 1, 'Cache the original DOM index as jQuery does on first data read');
    removeRegexReplacementInput(0);
    assert.deepEqual(getSingleRuleReplacementValues('regex'), ['B', 'C']);
    assert.equal(bMain.attr('data-index'), '0');
    assert.equal(bMain.data('index'), 1, 'Attribute renumbering must not silently refresh the jQuery data cache');
    bMain.trigger('click');
    assert.equal($('#blai-modal-sub-rep').val(), 'B', 'The same B button must not open C after A is removed');
}));

test('chip removal uses the current index even when its original data index is cached', () => withRuleUi(({ $ }) => {
    setSingleRuleReplacementEditor('regex', ['A', 'B', 'C']);
    const chips = $('#blai-modal-sub-regex-list').children();
    const bRemove = chips.eq(1).find('.blai-regex-replacement-chip-remove');
    assert.equal(bRemove.data('index'), 1);
    chips.eq(0).find('.blai-regex-replacement-chip-remove').trigger('click');
    assert.deepEqual(getSingleRuleReplacementValues('regex'), ['B', 'C']);
    assert.equal(bRemove.attr('data-index'), '0');
    assert.equal(bRemove.data('index'), 1);
    bRemove.trigger('click');
    assert.deepEqual(getSingleRuleReplacementValues('regex'), ['C'], 'Removing B must not remove C using the stale cached index');
}));

for (const [mode, target, replacement, expected] of [
    ['regex', '极其', '[$&]', '他[极其]认真，极度安静。'],
    ['simple', '{极其,极度}', '[$&]', '他[极其]认真，[极度]安静。'],
    ['text', '极其', '[$&]', '他[极其]认真，极度安静。'],
    ['regex', '(?<w>极[其度])', '<$<w>|$1>', '他<极其|极其>认真，<极度|极度>安静。'],
    ['regex', '极其', '\\$&', '他$&认真，极度安静。'],
    ['regex', '极其', '$<w>', '他$<w>认真，极度安静。'],
]) {
    test(`${mode} replacement ${replacement} renders the matched text`, () => {
        const settings = hostSettings({ rules: [fixtureRule(target, 'program', mode)] });
        settings.rules[0].subRules[0].replacements = [replacement];
        const processors = compileProcessors(settings.rules).dataProcessors;
        assert.equal(applyScopedCompiledReplacements('他极其认真，极度安静。', processors, settings), expected);
    });
}
