import { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { translateSqliteSchemaToPostgres } from './postgres-sql.js';

function quoteIdentifier(value) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error(`Invalid SQLite identifier: ${value}`);
  }
  return `"${value}"`;
}

function migrationOrder(database, tableNames) {
  const remaining = new Set(tableNames);
  const ordered = [];
  const dependencies = new Map();
  for (const tableName of tableNames) {
    const references = database.prepare(
      `PRAGMA foreign_key_list(${quoteIdentifier(tableName)})`,
    ).all().map((row) => row.table).filter((name) => remaining.has(name));
    dependencies.set(tableName, new Set(references));
  }

  while (remaining.size) {
    const ready = [...remaining].filter((name) =>
      [...dependencies.get(name)].every((dependency) => !remaining.has(dependency)));
    if (!ready.length) {
      throw new Error('SQLite foreign-key dependency cycle found; migration stopped before copying data.');
    }
    for (const tableName of ready) {
      ordered.push(tableName);
      remaining.delete(tableName);
    }
  }
  return ordered;
}

export async function migrateSqliteToPostgres({ inputPath, pool, schemaName }) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(schemaName)) {
    throw new Error('POSTGRES_SCHEMA must be a valid PostgreSQL schema identifier.');
  }
  const sourcePath = resolve(inputPath);
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  const client = await pool.connect();
  let transactionStarted = false;

  try {
    const tables = source.prepare(`
      SELECT name, sql
      FROM sqlite_master
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
      ORDER BY name
    `).all();
    if (!tables.length) throw new Error(`No SQLite tables found in ${sourcePath}.`);

    await client.query(`CREATE SCHEMA IF NOT EXISTS "${schemaName}"`);
    const existing = await client.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = $1 AND table_type = 'BASE TABLE'`,
      [schemaName],
    );
    if (existing.rowCount) {
      throw new Error(
        `PostgreSQL schema "${schemaName}" already contains tables; refusing to overwrite it.`,
      );
    }

    await client.query(`SET search_path TO "${schemaName}"`);
    await client.query('BEGIN');
    transactionStarted = true;

    const orderedNames = migrationOrder(source, tables.map(({ name }) => name));
    const tablesByName = new Map(tables.map((table) => [table.name, table]));
    for (const tableName of orderedNames) {
      const table = tablesByName.get(tableName);
      if (!table) throw new Error(`Missing SQLite schema for table ${tableName}.`);
      for (const statement of translateSqliteSchemaToPostgres(table.sql)) {
        await client.query(statement);
      }
    }
    const indexes = source.prepare(`
      SELECT sql
      FROM sqlite_master
      WHERE type = 'index' AND sql IS NOT NULL
      ORDER BY name
    `).all();
    for (const { sql } of indexes) {
      for (const statement of translateSqliteSchemaToPostgres(sql)) {
        await client.query(statement);
      }
    }

    const rowCounts = [];
    for (const tableName of orderedNames) {
      const table = quoteIdentifier(tableName);
      const columns = source.prepare(`PRAGMA table_info(${table})`).all()
        .map(({ name }) => name);
      if (!columns.length) throw new Error(`SQLite table ${tableName} has no columns.`);
      const quotedColumns = columns.map(quoteIdentifier).join(', ');
      const rows = source.prepare(`SELECT * FROM ${table}`).all();
      const placeholders = `(${columns.map((_, index) => `$${index + 1}`).join(', ')})`;
      const insert = `INSERT INTO ${table} (${quotedColumns}) VALUES ${placeholders}`;
      for (const row of rows) {
        const values = columns.map((column) => {
          const value = row[column];
          return value instanceof Uint8Array ? Buffer.from(value) : value;
        });
        await client.query(insert, values);
      }
      const validation = await client.query(`SELECT COUNT(*)::bigint AS total FROM ${table}`);
      const count = Number(validation.rows[0].total);
      if (count !== rows.length) {
        throw new Error(`Row count mismatch for ${tableName}: source ${rows.length}, target ${count}.`);
      }
      rowCounts.push({ table: tableName, rows: count });
    }

    for (const { name, sql } of tables) {
      if (!/\bAUTOINCREMENT\b/i.test(sql) &&
          !/PRIMARY\s+KEY\s*\(\s*"?id"?\s*\)/i.test(sql)) continue;
      const columns = source.prepare(`PRAGMA table_info(${quoteIdentifier(name)})`).all();
      const idColumn = columns.find((column) => column.name === 'id' && column.pk === 1);
      if (!idColumn) continue;
      const sequenceName = `"${schemaName}"."${name}"`;
      await client.query(
        `SELECT setval(pg_get_serial_sequence($1, 'id'), COALESCE(MAX("id"), 1), MAX("id") IS NOT NULL)
         FROM ${quoteIdentifier(name)}`,
        [sequenceName],
      );
    }

    await client.query('COMMIT');
    transactionStarted = false;
    return rowCounts;
  } catch (error) {
    if (transactionStarted) await client.query('ROLLBACK');
    throw error;
  } finally {
    source.close();
    client.release();
  }
}
