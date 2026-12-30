import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const read = file => readFile(file, 'utf8');
const manifest = JSON.parse(await read('manifest.json'));
// The host and third-party libraries must keep their own module instances.
const externals = {
    name: 'host-and-vendor',
    setup(build) {
        build.onResolve({ filter: /^(\.\.\/){3}/ }, ({ path: file, importer }) => {
            const resolved = path.resolve(path.dirname(importer), file);
            return { path: path.relative('release/version', resolved).replaceAll('\\', '/'), external: true };
        });
    },
};

async function bundle(entry) {
    const result = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'esm', plugins: [externals] });
    if (!result.success || result.outputs.length !== 1) throw Error(result.logs.join('\n') || 'Expected one JS file');
    return result.outputs[0].text();
}

const files = {
    'index.js': (await bundle('index.js')).replace('../../../vendor/sql.js/sql-wasm.wasm', '../../vendor/sql.js/sql-wasm.wasm'),
    'worker.js': await bundle('src/diff/worker.js'),
    'purifier.html': await read('templates/purifier.html'),
};
const sheets = [...(await read('style.css')).matchAll(/@import url\('([^']+)'\);/g)];
if (!sheets.length) throw Error('Missing stylesheets');
files['style.css'] = (await Promise.all(sheets.map(([, file]) => read(file)))).join('\n');
const digest = createHash('sha256').update(JSON.stringify(files)).digest('hex').slice(0, 12);
const dir = `release/${manifest.version}-${digest}`;
await mkdir(dir, { recursive: true });
for (const [name, text] of Object.entries(files)) await writeFile(`${dir}/${name}`, text);
manifest.js = `${dir}/index.js`;
manifest.css = `${dir}/style.css`;
await writeFile('manifest.json', JSON.stringify(manifest, null, 4) + '\n');
console.log(dir);
