import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import initSqlJs from 'sql.js';

const cli = createRequire(import.meta.url).resolve('tsx/cli');
const server = fileURLToPath(new URL('../mcp/server.ts', import.meta.url));
const mapping = JSON.parse(await readFile(new URL('../lib/atdb/mapping.json', import.meta.url), 'utf8'));

async function fixture() {
  const { Database } = await initSqlJs();
  const db = new Database();
  try {
    db.run(`
      CREATE TABLE Global (id INTEGER PRIMARY KEY, version INTEGER, guid TEXT, srcguid TEXT, mainlang INTEGER, params TEXT);
      CREATE TABLE Recs (rec_table INTEGER, rec_id INTEGER, guid BLOB DEFAULT (randomblob(16)), di INTEGER DEFAULT 1, PRIMARY KEY (rec_table, rec_id));
      CREATE TABLE Persons (id INTEGER PRIMARY KEY, sex INTEGER);
      CREATE TABLE Families (id INTEGER PRIMARY KEY, color INTEGER);
      CREATE TABLE Places (id INTEGER PRIMARY KEY, parent_id INTEGER, group_id INTEGER, maskfull INTEGER, maskshort INTEGER);
      CREATE TABLE Events (id INTEGER PRIMARY KEY, et_id INTEGER);
      CREATE TABLE EventDetails (id INTEGER PRIMARY KEY, p_id INTEGER, e_id INTEGER, er_id INTEGER, e_ord INTEGER, p_ord INTEGER);
      CREATE TABLE EventTypes (id INTEGER PRIMARY KEY, ord INTEGER);
      CREATE TABLE EventRoles (id INTEGER PRIMARY KEY, et_id INTEGER, maxcount INTEGER, ord INTEGER, roletype INTEGER, ismain INTEGER);
      CREATE TABLE Fields (id INTEGER PRIMARY KEY, tablecode INTEGER, datatype INTEGER, area TEXT, defval INTEGER, noautofill INTEGER, et_id INTEGER, et_ord INTEGER);
      CREATE TABLE ValuesStr (id INTEGER PRIMARY KEY, f_id INTEGER, rec_table INTEGER, rec_id INTEGER, vstr TEXT, lang INTEGER, lconf INTEGER, ltrust INTEGER);
      CREATE TABLE ValuesLinks (id INTEGER PRIMARY KEY, f_id INTEGER, rec_table INTEGER, rec_id INTEGER, vlink_table INTEGER, vlink_id INTEGER);
      CREATE TABLE ValuesDates (id INTEGER PRIMARY KEY, f_id INTEGER, rec_table INTEGER, rec_id INTEGER,
        y INTEGER, m INTEGER, d INTEGER, y2 INTEGER, m2 INTEGER, d2 INTEGER, calendar INTEGER, calendar2 INTEGER,
        type INTEGER, sort INTEGER, sort2 INTEGER, sort3 INTEGER, sort4 INTEGER, sorty INTEGER, sortm INTEGER, sortd INTEGER, sorty2 INTEGER, sortm2 INTEGER, sortd2 INTEGER, lconf INTEGER, ltrust INTEGER);
      CREATE TABLE Log (id INTEGER PRIMARY KEY, rec_table INTEGER, rec_id INTEGER, action INTEGER, moment TEXT, name TEXT);
      CREATE TABLE Sources (id INTEGER PRIMARY KEY, stype INTEGER);
      INSERT INTO Sources VALUES (1, 1);
      CREATE TABLE Documents (id INTEGER PRIMARY KEY, path TEXT);
      CREATE TABLE DocumentDetails (id INTEGER PRIMARY KEY, d_id INTEGER, rec_table INTEGER, rec_id INTEGER, rec_ord INTEGER, ismain INTEGER);
    `);
    const { tableCodes, fields, eventTypes } = mapping;
    const birth = eventTypes.birth.id;
    const person = tableCodes.persons.code;
    const event = tableCodes.events.code;
    const place = tableCodes.places.code;
    for (const [table, code] of [['Persons', person], ['Events', event], ['EventDetails', 5], ['Places', place]]) {
      db.run(`CREATE TRIGGER register${table} AFTER INSERT ON ${table} BEGIN
        INSERT INTO Recs (rec_table, rec_id) VALUES (${code}, NEW.id); END;`);
    }
    for (const key of ['personFirstName', 'personLastName', 'sourceTitle', 'sourceDescription', 'sourceUrl', 'placeName', 'placeNamingDate', 'eventDate', 'eventPlaceLink']) {
      const { id, entity, datatype } = fields[key];
      db.run('INSERT INTO Fields (id, tablecode, datatype) VALUES (?, ?, ?)', [id, tableCodes[entity].code, datatype]);
    }
    db.run('INSERT INTO Global (id, version) VALUES (1, 8)');
    db.run('INSERT INTO EventTypes VALUES (?, 1)', [birth]);
    db.run('INSERT INTO EventRoles VALUES (101, ?, 1, 1, 1, 1), (102, ?, 1, 2, 2, 0), (103, ?, 1, 3, 2, 0)', [birth, birth, birth]);
    db.run('INSERT INTO Persons VALUES (1, 1), (2, 1)');
    db.run('INSERT INTO Places VALUES (1, NULL, NULL, 1, 1), (2, NULL, NULL, 1, 1)');
    db.run('INSERT INTO Events VALUES (1, ?)', [birth]);
    db.run('INSERT INTO EventDetails VALUES (1, 2, 1, 101, 1, 1), (2, 1, 1, 102, 1, 2)');
    db.run(`INSERT INTO ValuesStr (f_id, rec_table, rec_id, vstr)
      VALUES (?, ?, 2, 'Потомок'), (?, ?, 2, 'Тестовый'), (?, ?, 1, 'Учебное место')`,
    [fields.personFirstName.id, person, fields.personLastName.id, person, fields.placeName.id, place]);
    db.run('INSERT INTO ValuesDates (f_id, rec_table, rec_id, y, m, d, type) VALUES (?, ?, 1, 1900, 1, 2, 0)', [fields.eventDate.id, event]);
    db.run('INSERT INTO ValuesLinks (f_id, rec_table, rec_id, vlink_table, vlink_id) VALUES (?, ?, 1, ?, 1)', [fields.eventPlaceLink.id, event, place]);
    db.run('INSERT INTO Log VALUES (1, ?, 2, NULL, ?, ?)', [person, '2000-01-01 00:00:00', 'SYNTHETIC']);
    db.run('INSERT INTO Documents VALUES (1, ?)', ['example.txt']);
    db.run('INSERT INTO DocumentDetails VALUES (1, 1, ?, 2, 1, 1)', [person]);
    return db.export();
  } finally {
    db.close();
  }
}

async function connect(snapshot, confirmation) {
  const client = new Client({ name: 'synthetic-smoke', version: '1.0.0' }, { capabilities: { elicitation: { form: {} } } });
  if (confirmation) client.setRequestHandler(ElicitRequestSchema, confirmation);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, server, snapshot] }));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError && result.structuredContent, result.content[0]?.text ?? name);
    return result.structuredContent;
  };
  return { client, call };
}

test('MCP reads a synthetic snapshot and exports verified copies', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'geneotools-mcp-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const snapshot = join(directory, 'example.atdb');
  const attachments = join(directory, 'example.files');
  const original = Buffer.from(await fixture());
  await writeFile(snapshot, original);
  await mkdir(attachments);
  await writeFile(join(attachments, 'example.txt'), 'Synthetic attachment');
  let confirmed = 0;
  const { client, call } = await connect(snapshot, async () => {
    confirmed++;
    return { action: 'accept', content: { confirm: true } };
  });
  try {
    assert.equal(client.getServerVersion().version, '0.3.0');
    assert.equal((await client.listTools()).tools.length, 16);
    const source = await call('get_source', { sourceId: 1 });
    assert.equal(source.description, null);
    const notes = await call('preview_source_changes', {
      changes: [{ sourceId: 1, expected: { description: null }, appendNote: 'Лист 12' }],
    });
    assert.equal(notes.changes[0].after, 'Лист 12');
    assert.equal((await call('get_source', { sourceId: 1 })).description, null);
    await call('audit_place_periods');
    await call('preview_place_history', {
      periods: [{ placeId: 1, period: { start: { date: '1800-00-00' } } }], groups: [[1, 2]],
    });
    await call('preview_place_merge', { sourceId: 1, targetId: 2, references: [{ kind: 'event', id: 1 }] });
    await call('preview_changes', { changes: [{ entityType: 'event', id: 1, fields: [{ field: 'date', value: '1900-01-03' }] }] });
    const { people } = await call('search_people', { name: 'Тестовый', year: 1900, place: 'Учебное место' });
    assert.deepEqual(people.map(({ id }) => id), [2]);
    assert.equal((await call('get_person', { personId: 2 })).events[0].roles[0].roleId, 101);
    assert.equal((await call('find_relationship', { fromId: 2, toId: 1 })).steps[0].relationship, 'father');
    assert.equal((await call('search_places', { query: 'Учебное' })).total, 1);
    assert.equal((await call('get_place', { placeId: 1 })).place.id, 1);
    assert.equal((await call('get_evidence', { entityType: 'person', entityId: 2 })).documents.items[0].originalStatus, 'available');
    assert.equal((await call('get_event_types', { typeId: mapping.eventTypes.birth.id })).id, mapping.eventTypes.birth.id);
    const history = await call('get_change_log', { recordTable: mapping.tableCodes.persons.code, recordId: 2, actionCode: null });
    assert.equal(history.total, 1);
    assert.ok(history.entries[0].recordExists && !('name' in history.entries[0]));

    const edit = await call('preview_changes', { changes: [{ entityType: 'person', id: 2, fields: [{ field: 'firstName', value: 'Проверка' }] }] });
    const exported = await call('export_atdb_copy', { previewId: edit.previewId, fileName: 'edited.atdb', copyAttachments: true });
    assert.equal(confirmed, 1);
    assert.equal(await readFile(join(exported.attachmentsPath, 'example.txt'), 'utf8'), 'Synthetic attachment');
    const edited = await connect(exported.path);
    try {
      assert.equal((await edited.call('get_person', { personId: 2 })).person.firstName, 'Проверка');
    } finally {
      await edited.client.close();
    }

    const creation = await call('preview_creations', {
      people: [{ ref: 'new-child', firstName: 'Новый потомок' }],
      relationships: [{ kind: 'parent', child: 'new-child', parent: 1, role: 'father' }],
    });
    const created = await call('export_atdb_copy', { previewId: creation.previewId, fileName: 'created.atdb' });
    const opened = await connect(created.path);
    try {
      assert.equal((await opened.call('find_relationship', { fromId: creation.people[0].id, toId: 1 })).steps[0].relationship, 'father');
    } finally {
      await opened.client.close();
    }
    assert.deepEqual(await readFile(snapshot), original);
    assert.equal(await readFile(join(attachments, 'example.txt'), 'utf8'), 'Synthetic attachment');
  } finally {
    await client.close();
  }
});
