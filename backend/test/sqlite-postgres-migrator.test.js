import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { migrateSqliteToPostgres } from '../../shared/sqlite-postgres-migrator.js';

test('creates referenced tables before dependent tables', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sqlite-postgres-migration-'));
  const inputPath = join(directory, 'source.sqlite');
  const source = new DatabaseSync(inputPath);
  source.exec(`
    CREATE TABLE a_child (
      id INTEGER PRIMARY KEY,
      parent_id INTEGER REFERENCES z_parent(id)
    );
    CREATE TABLE m_text_id_records (
      id TEXT NOT NULL,
      PRIMARY KEY (id)
    );
    CREATE TABLE z_parent (id INTEGER PRIMARY KEY);
  `);
  source.close();

  const statements = [];
  const client = {
    async query(sql) {
      statements.push(sql);
      if (sql.startsWith('SELECT table_name FROM information_schema.tables')) {
        return { rowCount: 0, rows: [] };
      }
      if (/^SELECT COUNT\(\*\)::bigint AS total FROM /.test(sql)) {
        return { rowCount: 1, rows: [{ total: '0' }] };
      }
      return { rowCount: 0, rows: [] };
    },
    release() {},
  };

  try {
    const rowCounts = await migrateSqliteToPostgres({
      inputPath,
      pool: { async connect() { return client; } },
      schemaName: 'migration_test',
    });
    const createStatements = statements.filter((sql) => /^CREATE TABLE/i.test(sql));
    const parentIndex = createStatements.findIndex((sql) => /CREATE TABLE z_parent/.test(sql));
    const childIndex = createStatements.findIndex((sql) => /CREATE TABLE a_child/.test(sql));
    const sequenceStatements = statements.filter((sql) => /^SELECT setval\(/i.test(sql));

    assert.ok(parentIndex >= 0);
    assert.ok(parentIndex < childIndex);
    assert.deepEqual(
      sequenceStatements.map((sql) => sql.match(/FROM "([^"]+)"/)[1]).sort(),
      ['a_child', 'z_parent'],
    );
    assert.deepEqual(rowCounts, [
      { table: 'm_text_id_records', rows: 0 },
      { table: 'z_parent', rows: 0 },
      { table: 'a_child', rows: 0 },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
