// 独立维护版本不得联网：版本区只读本地 manifest，也没有反馈上传。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { initAppContext } from '../src/host/appContext.js';
import { createHash } from 'node:crypto';
import { resolveExtensionIdentity } from '../src/host/extensionIdentity.js';
import { bindUpdateStatusEvents, initializeUpdateStatus } from '../src/update/status.js';

class Element {
    constructor(tagName = 'div') {
        this.tagName = tagName;
        this.children = [];
        this.dataset = {};
        this.className = '';
        this.textContent = '';
    }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren() { this.children = []; }
    querySelector() { return null; }
}

function texts(node) {
    return [node.textContent, ...node.children.flatMap(texts)].filter(Boolean);
}

function fixture(readExtensionManifest) {
    const content = new Element();
    const offSelectors = [];
    let fetchCalls = 0;
    globalThis.document = {
        createElement: (tagName) => new Element(tagName),
        getElementById: (id) => (id === 'blai-tools-version-content' ? content : null),
    };
    globalThis.$ = () => ({
        off(_event, selector) { offSelectors.push(selector); return this; },
        on() { throw new Error('独立版本不应再绑定检查或更新按钮'); },
    });
    globalThis.fetch = () => { fetchCalls += 1; throw new Error('不应发出网络请求'); };
    initAppContext({ veridisExternalId: 'third-party/Veridis-Rewrite', readExtensionManifest });
    return { content, offSelectors, fetchCalls: () => fetchCalls };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test('发布清单为主程序、Worker、模板和样式选择同一版本目录', () => {
    const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
    const manifest = JSON.parse(read('manifest.json'));
    const dir = manifest.js.slice(0, -'/index.js'.length);
    const files = Object.fromEntries(['index.js','worker.js','purifier.html','style.css'].map(file => [file, read(dir + '/' + file)]));
    const digest = createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 12);
    assert.equal(dir, 'release/' + manifest.version + '-' + digest);
    assert.equal(manifest.css, dir + '/style.css');
    assert.equal(files['purifier.html'], read('templates/purifier.html'));
    assert.ok(files['index.js'].includes('../../vendor/sql.js/sql-wasm.wasm'));
    assert.ok(!files['style.css'].includes('@import'));
    const root = 'https://fixture.invalid/scripts/extensions/third-party/custom-folder/';
    const id = resolveExtensionIdentity(root + manifest.js);
    assert.equal(id.externalId, 'third-party/custom-folder');
    assert.equal(id.templateDirectory, id.externalId + '/' + dir);
    assert.equal(resolveExtensionIdentity(root + 'index.js').templateDirectory, id.externalId + '/templates');
});

test('版本区只读取本地 manifest，显示版本和更新说明，不联网', async () => {
    let readId = '';
    const f = fixture(async (id) => {
        readId = id;
        return { version: '2.0', update_note: '第一条；第二条' };
    });
    await initializeUpdateStatus();
    const shown = texts(f.content);
    assert.equal(readId, 'third-party/Veridis-Rewrite');
    assert.ok(shown.includes('v2.0'));
    assert.ok(shown.includes('独立维护版本，不检查在线更新'));
    assert.ok(shown.includes('第一条') && shown.includes('第二条'));
    assert.equal(shown.some((text) => /检查版本|更新并刷新|新版本/.test(text)), false);
    assert.equal(f.fetchCalls(), 0);
});

test('读取本地 manifest 失败时提示，不联网', async () => {
    const f = fixture(async () => { throw new Error('manifest missing'); });
    await initializeUpdateStatus();
    assert.deepEqual(texts(f.content), ['暂时无法读取版本信息。']);
    assert.equal(f.fetchCalls(), 0);
});

test('绑定时直接显示版本，并解绑旧版本留下的检查和更新按钮', async () => {
    const f = fixture(async () => ({ version: '2.0' }));
    let calls = 0;
    bindUpdateStatusEvents(() => { calls += 1; return initializeUpdateStatus(); });
    await flush();
    assert.equal(calls, 1);
    assert.ok(f.offSelectors.includes('#blai-tools-version-section [data-update-action="check"]'));
    assert.ok(f.offSelectors.includes('#blai-tools-version-section [data-update-action="update"]'));
    assert.ok(texts(f.content).includes('v2.0'));
    assert.equal(f.fetchCalls(), 0);
});

test('源码只保留三处网络请求：AI 改写代理、本地 manifest、OpenCC 词典', () => {
    const srcDir = new URL('../src/', import.meta.url);
    const found = [];
    for (const relative of readdirSync(srcDir, { recursive: true })) {
        const file = String(relative).replaceAll('\\', '/');
        if (!file.endsWith('.js')) continue;
        const text = readFileSync(new URL(file, srcDir), 'utf8');
        for (const match of text.matchAll(/\bfetch\(|XMLHttpRequest|sendBeacon|new WebSocket|new EventSource\(/g)) {
            found.push(`${file}:${match[0]}`);
        }
    }
    assert.deepEqual(found.sort(), [
        'aiRewrite/isolatedRequest.js:fetch(',
        'host/extensionManifest.js:fetch(',
        'zh/dictionary.js:fetch(',
    ]);
});
