import 'dotenv/config';
import pg from 'pg';
import { migrateSqliteToPostgres } from '../../shared/sqlite-postgres-migrator.js';

function inputPathFromArguments(args) {
  const inputIndex = args.indexOf('--input');
  if (inputIndex < 0 || !args[inputIndex + 1]) {
    throw new Error(
      'Usage: node scripts/migrate-sqlite-to-postgres.js --input <sqlite-file>',
    );
  }
  return args[inputIndex + 1];
}

const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) throw new Error('DATABASE_URL must be set for the migration.');
const schemaName = process.env.POSTGRES_SCHEMA?.trim() || 'absensi_main';
const pool = new pg.Pool({
  connectionString: databaseUrl,
  options: `-c search_path=${schemaName},public -c timezone=UTC`,
});

try {
  const rowCounts = await migrateSqliteToPostgres({
    inputPath: inputPathFromArguments(process.argv.slice(2)),
    pool,
    schemaName,
  });
  console.log(`Migrated ${rowCounts.length} tables (${rowCounts.reduce((sum, row) => sum + row.rows, 0)} rows).`);
  for (const { table, rows } of rowCounts) console.log(`${table}: ${rows}`);
} catch (error) {
  console.error('SQLite to PostgreSQL migration failed:', error);
  process.exitCode = 1;
} finally {
  await pool.end();
}
