/* eslint-disable no-console */
/**
 * Prints the SQL that prisma/sqlite/migrations is missing compared to prisma/schema.prisma, and
 * exits with 2 when there is any. After pulling a schema change, save the output as the next
 * migration: node scripts/sqlite/diff.js > prisma/sqlite/migrations/<name>/migration.sql
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSqliteClient, migrate, readMigrations } from './migrate.js';
import {
  runPrisma,
  SCHEMA_FILE,
  toEpochDefaults,
  toTextDefaults,
  writeSqliteSchema,
} from './schema.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'umami-sqlite-'));
const url = `file:${path.join(dir, 'schema.db')}`;

try {
  const client = createSqliteClient(url);

  await migrate(
    client,
    readMigrations().map(({ name, sql }) => ({ name, sql: toTextDefaults(sql) })),
  );
  await client.execute('DROP TABLE "_prisma_migrations"');
  client.close();

  writeSqliteSchema();

  const sql = runPrisma(
    ['migrate', 'diff', '--from-config-datasource', '--to-schema', SCHEMA_FILE, '--script'],
    url,
  );

  if (hasStatements(sql)) {
    process.stdout.write(toEpochDefaults(sql));
    process.exitCode = 2;
  }
} finally {
  fs.rmSync(dir, { recursive: true });
}

function hasStatements(sql) {
  return sql.replace(/^\s*--.*$/gm, '').trim() !== '';
}
