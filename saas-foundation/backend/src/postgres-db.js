import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import {
  replacePostgresPlaceholders,
  translateMysqlSqlToPostgres,
  translateSqliteSchemaToPostgres,
} from '../../../shared/postgres-sql.js';
import { config } from './config.js';

const { Pool, types } = pg;
const sourceDirectory = dirname(fileURLToPath(import.meta.url));
const timestampOids = new Set([1082, 1083, 1114, 1184]);

const postgresTypes = {
  getTypeParser(oid, format) {
    if (timestampOids.has(oid) && format === 'text') return (value) => value;
    return types.getTypeParser(oid, format);
  },
};

function normalizeError(error) {
  if (error.code === '23505') error.code = 'ER_DUP_ENTRY';
  if (error.code === '23503') error.code = 'ER_NO_REFERENCED_ROW_2';
  if (error.code === '23514') error.code = 'ER_CHECK_CONSTRAINT_VIOLATED';
  return error;
}

export function createPostgresPool() {
  if (!/^[a-z_][a-z0-9_]*$/i.test(config.postgresSchema)) {
    throw new Error('POSTGRES_SCHEMA harus berupa identifier PostgreSQL yang valid.');
  }

  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: config.postgresConnectionLimit,
    options: `-c search_path=${config.postgresSchema},public -c timezone=UTC`,
    types: postgresTypes,
  });
  const identityTables = new Set();

  const queryWith = async (executor, sql, params = []) => {
    const insertTable = sql.match(/^\s*INSERT\s+(?:IGNORE\s+)?INTO\s+([A-Za-z_][A-Za-z0-9_]*)/i)?.[1];
    let translated = translateMysqlSqlToPostgres(sql);
    if (insertTable && identityTables.has(insertTable.toLowerCase()) &&
        !/\bRETURNING\b/i.test(translated)) {
      translated += ' RETURNING id';
    }
    try {
      const result = await executor.query(
        translated,
        params.map((value) => value === undefined ? null : typeof value === 'boolean' ? Number(value) : value),
      );
      if (result.command === 'SELECT') return [result.rows, undefined];
      return [{
        affectedRows: result.rowCount ?? 0,
        changes: result.rowCount ?? 0,
        insertId: result.rows[0]?.id ?? 0,
        lastInsertRowid: result.rows[0]?.id ?? 0,
      }, undefined];
    } catch (error) {
      throw normalizeError(error);
    }
  };

  const listTablesWith = async (executor) => {
    const [tables] = await queryWith(
      executor,
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'
       ORDER BY table_name`,
    );
    return tables;
  };

  const getTableColumnsWith = async (executor, tableName) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tableName)) {
      throw new Error('Nama tabel PostgreSQL tidak valid.');
    }
    const [columns] = await queryWith(
      executor,
      `SELECT table_name, column_name, data_type, ordinal_position
       FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = ?
       ORDER BY ordinal_position`,
      [tableName],
    );
    return columns;
  };

  const wrapConnection = (client) => ({
    dialect: 'postgres',
    execute: (sql, params = []) => queryWith(client, sql, params),
    query: (sql, params = []) => queryWith(client, sql, params),
    beginTransaction: () => client.query('BEGIN'),
    commit: () => client.query('COMMIT'),
    rollback: () => client.query('ROLLBACK'),
    release: () => client.release(),
    listTables: () => listTablesWith(client),
    getTableColumns: (tableName) => getTableColumnsWith(client, tableName),
  });

  return {
    dialect: 'postgres',
    execute: (sql, params = []) => queryWith(pool, sql, params),
    query: (sql, params = []) => queryWith(pool, sql, params),
    async getConnection() {
      return wrapConnection(await pool.connect());
    },
    async initializeSchema() {
      await pool.query(`CREATE SCHEMA IF NOT EXISTS "${config.postgresSchema}"`);
      const schemaPath = resolve(sourceDirectory, '..', 'database', 'schema.sqlite.sql');
      const schema = await readFile(schemaPath, 'utf8');
      for (const statement of translateSqliteSchemaToPostgres(schema)) {
        await pool.query(replacePostgresPlaceholders(statement));
      }
      const { rows } = await pool.query(`
        SELECT table_name
        FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND column_name = 'id'
          AND is_identity = 'YES'
      `);
      for (const row of rows) identityTables.add(row.table_name);
    },
    listTables: () => listTablesWith(pool),
    getTableColumns: (tableName) => getTableColumnsWith(pool, tableName),
    end: () => pool.end(),
  };
}
