/* eslint-disable no-console */
import 'dotenv/config';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';

const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../prisma/sqlite/migrations',
);

// Same table and columns as Prisma Migrate, so its tooling can read the history.
const MIGRATIONS_TABLE = `
  CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
    "id" TEXT PRIMARY KEY NOT NULL,
    "checksum" TEXT NOT NULL,
    "finished_at" DATETIME,
    "migration_name" TEXT NOT NULL,
    "logs" TEXT,
    "rolled_back_at" DATETIME,
    "started_at" DATETIME NOT NULL DEFAULT current_timestamp,
    "applied_steps_count" INTEGER UNSIGNED NOT NULL DEFAULT 0
  )`;

// Makes applying a migration twice fail, so only one of several starting instances can win.
const MIGRATIONS_INDEX = `
  CREATE UNIQUE INDEX IF NOT EXISTS "_prisma_migrations_migration_name_key"
  ON "_prisma_migrations"("migration_name")`;

export function isSqliteUrl(url = '') {
  return /^(file|libsql|https?):/.test(url);
}

export function createSqliteClient(url = process.env.DATABASE_URL) {
  return createClient({
    url,
    authToken: process.env.DATABASE_AUTH_TOKEN || process.env.TURSO_AUTH_TOKEN,
    // Wait for other processes writing to the same file (ignored for remote databases).
    timeout: 5000,
  });
}

export function readMigrations(dir = MIGRATIONS_DIR) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(({ name }) => ({
      name,
      sql: fs.readFileSync(path.join(dir, name, 'migration.sql'), 'utf8'),
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
}

// Migrations hold plain statements (no triggers), each ending with a semicolon at the end of a line.
export function splitStatements(sql) {
  return sql
    .replace(/^\s*--.*$/gm, '')
    .split(/;\s*$/m)
    .map(statement => statement.trim())
    .filter(Boolean);
}

async function getApplied(client) {
  const { rows } = await client.execute(
    'SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL',
  );

  return new Set(rows.map(row => row.migration_name));
}

/**
 * `prisma migrate deploy` cannot connect to libsql:// databases, so migrations are applied through
 * the libSQL client instead. Each migration and its history row commit together or not at all.
 */
export async function migrate(client, migrations = readMigrations()) {
  if (client.protocol === 'file') {
    // Readers do not block the writer. The setting is stored in the database file.
    await client.execute('PRAGMA journal_mode = WAL');
  }

  await client.batch([MIGRATIONS_TABLE, MIGRATIONS_INDEX], 'write');

  const applied = await getApplied(client);
  const names = [];

  for (const { name, sql } of migrations.filter(({ name }) => !applied.has(name))) {
    try {
      await client.batch(
        [
          {
            sql: `INSERT INTO "_prisma_migrations"
              (id, checksum, migration_name, started_at, finished_at, applied_steps_count)
              VALUES (?, ?, ?, ?, ?, 1)`,
            args: [
              randomUUID(),
              createHash('sha256').update(sql).digest('hex'),
              name,
              Date.now(),
              Date.now(),
            ],
          },
          ...splitStatements(sql),
        ],
        'write',
      );
      names.push(name);
    } catch (e) {
      // Another instance may have applied it while this one was waiting for the write lock.
      if (!(await getApplied(client)).has(name)) {
        throw new Error(`Migration ${name} failed: ${e.message}`);
      }
    }
  }

  return names;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!isSqliteUrl(process.env.DATABASE_URL)) {
    console.error('DATABASE_URL is not a SQLite or libSQL database.');
    process.exit(1);
  }

  const client = createSqliteClient();
  const names = await migrate(client);

  client.close();
  console.log(names.length ? `Applied migrations: ${names.join(', ')}` : 'No pending migrations.');
}
