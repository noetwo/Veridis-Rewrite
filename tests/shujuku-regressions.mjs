import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import initSqlJs from '../vendor/sql.js/sql-wasm.mjs';
import { readCurrentShujukuV2Cells, applyCurrentShujukuV2CellChanges } from '../src/shujuku/deepClean/replay.js';
import { readLateShujukuV1Cells, prepareLateShujukuV1Migration } from '../src/shujuku/deepClean/v1.js';

const SQL = await initSqlJs({ wasmBinary: await readFile(new URL('../vendor/sql.js/sql-wasm.wasm', import.meta.url)) });
const isolationKey = 'fixture';

function sheet(name = 'notes', rows = [['1', 'old']], headers = ['row_id', 'body'], columns = 'body TEXT') {
    return {
        uid: `sheet_${name}`,
        name,
        orderNo: 2,
        sourceData: { ddl: `CREATE TABLE ${name} (row_id INTEGER PRIMARY KEY, ${columns});` },
        content: [headers, ...rows],
    };
}

function v2Chat(state, statements, operation = {}) {
    return [{}, {
        is_user: false,
        mes: 'fixture',
        TavernDB_ACU_IsolatedData: {
            [isolationKey]: {
                _acu_storage_version: 2,
                storageFrame: {
                    version: 2,
                    headRevision: 'fixture:1',
                    checkpoint: { kind: 'full', data: structuredClone(state) },
                    logEntries: [{ seq: 1, operations: [{ kind: 'sql_batch', statements, ...operation }] }],
                },
            },
        },
    }];
}

function frame(chat) {
    return chat.at(-1).TavernDB_ACU_IsolatedData[isolationKey].storageFrame;
}

function v1Chat(guide, slots) {
    return [{ chat_metadata: {
        TavernDB_ACU_InternalSheetGuide: {
            tags: { [isolationKey]: { templateScopeMode: 'chat_override', data: guide } },
        },
    } }, ...slots.map(slot => ({
        is_user: false,
        mes: 'fixture',
        TavernDB_ACU_IsolatedData: { [isolationKey]: slot },
    }))];
}

const v1Options = {
    chatId: 'fixture',
    context: { extensionSettings: { __userscripts: {
        shujuku_v120__userscript_settings_v1: {
            shujuku_v120_profile_v1__fixture__settings: { skipUpdateFloors: 0 },
        },
    } } },
};

function checkpoint(independentData) {
    return { _acu_storage_version: 1, _acu_storage_mode: 'checkpoint', independentData };
}

function delta(values) {
    return {
        _acu_storage_version: 1,
        _acu_storage_mode: 'delta',
        incrementalData: Object.fromEntries(Object.entries(values).map(([key, body]) => [key, {
            rowDeltas: [{ op: 'upsert', row_id: '1', cells: ['1', body] }],
        }])),
    };
}

function change(cell, reviewedText) {
    assert.ok(cell, 'fixture cell must exist');
    return {
        locator: {
            isolationKey: cell.isolationKey,
            sheetKey: cell.sheetKey,
            rowId: cell.rowId,
            columnKey: cell.columnKey,
        },
        originalText: cell.originalText,
        reviewedText,
    };
}

function bodyCells(cells, sheetKey = 'sheet_notes') {
    return cells.filter(cell => cell.sheetKey === sheetKey && cell.columnKey === 'body')
        .map(cell => [cell.rowId, cell.originalText]);
}

test('V1 migration keeps the latest checkpoint instead of replaying superseded deltas', async () => {
    const initial = { sheet_notes: sheet('notes', [['1', 'initial']]) };
    const latest = { sheet_notes: sheet('notes', [['1', 'latest']]) };
    const chat = v1Chat(latest, [checkpoint(initial), delta({ sheet_notes: 'intermediate' }), checkpoint(latest)]);
    assert.deepEqual(bodyCells(await readLateShujukuV1Cells(chat, v1Options)), [['1', 'latest']]);
    await prepareLateShujukuV1Migration(chat, [], v1Options);
    const slot = chat.at(-1).TavernDB_ACU_IsolatedData[isolationKey];
    assert.equal(slot.storageFrame.checkpoint.data.sheet_notes.content[1][1], 'latest');
    assert.equal(slot.migrationAuditBackup.sourceData.sheet_notes.content[1][1], 'latest');
    assert.equal(chat[1].TavernDB_ACU_IsolatedData, undefined);
    assert.equal(chat[2].TavernDB_ACU_IsolatedData, undefined);
});

test('V1 replay cuts off deltas independently for each sheet and keeps newer deltas', async () => {
    const initial = { sheet_alpha: sheet('alpha'), sheet_beta: sheet('beta') };
    const chat = v1Chat(initial, [
        checkpoint(initial),
        delta({ sheet_alpha: 'alpha intermediate', sheet_beta: 'beta intermediate' }),
        checkpoint({ sheet_alpha: sheet('alpha', [['1', 'alpha latest']]) }),
        delta({ sheet_alpha: 'alpha final', sheet_beta: 'beta superseded' }),
        checkpoint({ sheet_beta: sheet('beta', [['1', 'beta latest']]) }),
        delta({ sheet_beta: 'beta final' }),
    ]);
    const cells = await readLateShujukuV1Cells(chat, v1Options);
    assert.deepEqual(bodyCells(cells, 'sheet_alpha'), [['1', 'alpha final']]);
    assert.deepEqual(bodyCells(cells, 'sheet_beta'), [['1', 'beta final']]);
});

test('V1 replay still rejects a delta without any checkpoint for its sheet', async () => {
    const guide = { sheet_notes: sheet() };
    const chat = v1Chat(guide, [delta({ sheet_notes: 'orphan' })]);
    await assert.rejects(readLateShujukuV1Cells(chat, v1Options), /delta has no exact Sheet checkpoint/);
});

test('V1 replay skips an earlier delta superseded by a later full checkpoint', async () => {
    const guide = { sheet_notes: sheet() };
    const chat = v1Chat(guide, [delta({ sheet_notes: 'orphan' }), checkpoint(guide)]);
    assert.deepEqual(bodyCells(await readLateShujukuV1Cells(chat, v1Options)), [['1', 'old']]);
});

test('SQL line comments cannot reactivate disabled updates after a semicolon', async () => {
    const state = { sheet_notes: sheet('notes', [['1', 'one'], ['2', 'two']]) };
    const chat = v2Chat(state, ["UPDATE notes SET body='changed' WHERE row_id=1; -- disabled; UPDATE notes SET body='stale' WHERE row_id=2;"]);
    assert.deepEqual(bodyCells(await readCurrentShujukuV2Cells(chat)), [['1', 'changed'], ['2', 'two']]);
});

test('SQL block comments cannot reactivate updates and do not hide following SQL', async () => {
    const state = { sheet_notes: sheet('notes', [['1', 'one'], ['2', 'two']]) };
    const chat = v2Chat(state, ["UPDATE notes SET body='first' WHERE row_id=1; /* disabled; UPDATE notes SET body='stale' WHERE row_id=2; */ UPDATE notes SET body='last' WHERE row_id=1;"]);
    assert.deepEqual(bodyCells(await readCurrentShujukuV2Cells(chat)), [['1', 'last'], ['2', 'two']]);
});

test('SQL comments separate tokens while comment markers inside quoted values remain literal', async () => {
    const state = { sheet_notes: sheet('notes', [['1', 'one'], ['2', 'two']]) };
    const chat = v2Chat(state, ["UPDATE/* separator; ignored */notes SET body='literal -- ; /* block */ ''quoted''; end' WHERE row_id=1; -- disabled; UPDATE notes SET body='stale' WHERE row_id=2;\r\nUPDATE notes SET body='second' WHERE row_id=2;"]);
    assert.deepEqual(bodyCells(await readCurrentShujukuV2Cells(chat)), [
        ['1', "literal -- ; /* block */ 'quoted'; end"], ['2', 'second'],
    ]);
});

for (const [action, statement, expected] of [
    ['UPDATE', "UPDATE people SET body='changed' WHERE row_id=1", [['1', 'changed']]],
    ['INSERT', "INSERT INTO people VALUES (2, 'added')", [['1', 'people old'], ['2', 'added']]],
    ['DELETE', 'DELETE FROM people WHERE row_id=1', []],
]) test(`SQL ${action} keeps its table target when a column alias has the same name`, async () => {
    const state = {
        sheet_people: sheet('people', [['1', 'people old']], ['row_id', 'people'], '\nbody TEXT -- people\n'),
        sheet_body: sheet('body', [['1', 'other old']]),
    };
    const chat = v2Chat(state, [statement], { kind: 'sql_sheet_batch', sheetKey: 'sheet_people', tableName: 'people' });
    const cells = await readCurrentShujukuV2Cells(chat);
    assert.deepEqual(bodyCells(cells, 'sheet_people'), expected);
    assert.deepEqual(bodyCells(cells, 'sheet_body'), [['1', 'other old']]);
});

test('SQL column aliases still rebind in SET and WHERE without changing the target table', async () => {
    const state = {
        sheet_people: sheet('people', [['1', 'people old']], ['row_id', 'people'], '\nbody TEXT -- people\n'),
        sheet_body: sheet('body', [['1', 'other old']]),
    };
    const chat = v2Chat(state, ["UPDATE main.people SET people='changed' WHERE people='people old'"], {
        kind: 'sql_sheet_batch', sheetKey: 'sheet_people', tableName: 'people',
    });
    const cells = await readCurrentShujukuV2Cells(chat);
    assert.deepEqual(bodyCells(cells, 'sheet_people'), [['1', 'changed']]);
    assert.deepEqual(bodyCells(cells, 'sheet_body'), [['1', 'other old']]);
});

test('SQL replay and whole-row Apply preserve numeric-looking TEXT exactly', async () => {
    const rows = [['1', '00123', '1.00', '-0', 'old']];
    const state = { sheet_notes: sheet('notes', rows,
        ['row_id', 'account', 'formatted', 'signed', 'body'],
        'account TEXT, formatted VARCHAR(20), signed CLOB, body TEXT') };
    const chat = v2Chat(state, ["UPDATE notes SET body='replayed' WHERE row_id=1"]);
    const cells = await readCurrentShujukuV2Cells(chat);
    for (const [columnKey, originalText] of [['account', '00123'], ['formatted', '1.00'], ['signed', '-0']]) {
        assert.equal(cells.find(cell => cell.columnKey === columnKey)?.originalText, originalText);
    }
    const body = cells.find(cell => cell.columnKey === 'body');
    assert.deepEqual(await applyCurrentShujukuV2CellChanges(chat, [change(body, 'reviewed')]), [1]);
    assert.deepEqual(frame(chat).logEntries.at(-1).operations[0].cells, ['1', '00123', '1.00', '-0', 'reviewed']);
    assert.equal(frame(chat).checkpoint.data.sheet_notes.content[1][1], '00123');
});

test('SQL replay respects declared numeric affinities while preserving untyped and BLOB-affinity text', async () => {
    const state = { sheet_notes: sheet('notes', [['1', '00123', '1.00', '42', '1.25', '9007199254740993', 'old']],
        ['row_id', 'untyped', 'opaque', 'quantity', 'fraction', 'large', 'body'],
        'untyped, opaque BLOB, quantity INTEGER, fraction REAL, large NUMERIC, body TEXT') };
    const chat = v2Chat(state, ['UPDATE notes SET body=body']);
    const values = Object.fromEntries((await readCurrentShujukuV2Cells(chat)).map(cell => [cell.columnKey, cell.originalText]));
    assert.deepEqual(values, { untyped: '00123', opaque: '1.00', quantity: '42', fraction: '1.25', large: '9007199254740993', body: 'old' });
});

for (const declaredType of ['', 'BLOB']) test(`SQL ${declaredType || 'untyped'} columns retain exact numeric comparisons without losing padded text`, async () => {
    const state = { sheet_notes: sheet('notes', [['1', '123', 'old'], ['2', '00123', 'old']],
        ['row_id', 'value', 'body'], `value ${declaredType}, body TEXT`) };
    const chat = v2Chat(state, [
        "UPDATE notes SET body='numeric match', value=value+1 WHERE value=123",
        "UPDATE notes SET body='padded text' WHERE typeof(value)='text' AND value='00123' AND row_id=2",
    ]);
    const cells = await readCurrentShujukuV2Cells(chat);
    assert.deepEqual(bodyCells(cells), [['1', 'numeric match'], ['2', 'padded text']]);
    assert.deepEqual(cells.filter(cell => cell.columnKey === 'value').map(cell => [cell.rowId, cell.originalText]),
        [['1', '124'], ['2', '00123']]);
});

test('vendored sql.js supports exact BigInt INTEGER query results', () => {
    const db = new SQL.Database();
    try {
        assert.deepEqual(db.exec('SELECT 9007199254740993, 2, 1.25', undefined, { useBigInt: true })[0].values,
            [[9007199254740993n, 2n, 1.25]]);
    } finally {
        db.close();
    }
});

test('SQL replay and Apply keep a 64-bit row id exact', async () => {
    const rowId = '9007199254740993';
    const chat = v2Chat({ sheet_notes: sheet('notes', [[rowId, 'old']]) },
        [`UPDATE notes SET body='replayed' WHERE row_id=${rowId}`]);
    const cells = await readCurrentShujukuV2Cells(chat);
    assert.deepEqual(bodyCells(cells), [[rowId, 'replayed']]);
    await applyCurrentShujukuV2CellChanges(chat, [change(cells[0], 'reviewed')]);
    const operation = frame(chat).logEntries.at(-1).operations[0];
    assert.equal(operation.rowId, rowId);
    assert.deepEqual(operation.cells, [rowId, 'reviewed']);
    assert.deepEqual(bodyCells(await readCurrentShujukuV2Cells(chat)), [[rowId, 'reviewed']]);
});

test('SQL replay does not collapse adjacent 64-bit ids and retains signed INTEGER limits', async () => {
    const rows = [
        ['9007199254740992', 'first'],
        ['9007199254740993', 'second'],
        ['9223372036854775807', 'maximum'],
        ['-9223372036854775808', 'minimum'],
    ];
    const chat = v2Chat({ sheet_notes: sheet('notes', rows) }, ['UPDATE notes SET body=body']);
    assert.deepEqual(bodyCells(await readCurrentShujukuV2Cells(chat)).sort(), [...rows].sort());
});
