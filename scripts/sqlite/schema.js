import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const OUTPUT_DIR = path.join(root, 'src/generated/prisma-sqlite');
const NATIVE_TYPES_FILE = path.join(OUTPUT_DIR, 'native-types.json');
const CONFIG_FILE = path.join(OUTPUT_DIR, 'prisma.config.mjs');
export const SCHEMA_FILE = path.join(OUTPUT_DIR, 'schema.prisma');

// Prisma's SQLite provider defaults to a text timestamp, but dates are stored as epoch milliseconds.
const TEXT_NOW = 'DEFAULT CURRENT_TIMESTAMP';
const EPOCH_NOW = "DEFAULT (CAST(unixepoch('subsec') * 1000 AS INTEGER))";

export const toEpochDefaults = sql => sql.replaceAll(TEXT_NOW, EPOCH_NOW);
export const toTextDefaults = sql => sql.replaceAll(EPOCH_NOW, TEXT_NOW);

/**
 * Derives the SQLite schema from prisma/schema.prisma, so there is only one schema to maintain.
 * The models are identical; SQLite just has no native column types. The ones that change the values
 * stored in them are saved for src/lib/sqlite.ts, which does the same.
 */
export function writeSqliteSchema() {
  const source = fs.readFileSync(path.join(root, 'prisma/schema.prisma'), 'utf8');
  const schema = source
    .replace(/ @db\.\w+(\([^)]*\))?/g, '')
    .replace(/provider(\s*)= "postgresql"/, 'provider$1= "sqlite"')
    .replace(/output(\s*)= "[^"]*"/, 'output$1= "./client"');

  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.writeFileSync(SCHEMA_FILE, schema);
  fs.writeFileSync(NATIVE_TYPES_FILE, JSON.stringify(getNativeTypes(source), null, 2));
  // The root config points at the PostgreSQL schema.
  fs.writeFileSync(
    CONFIG_FILE,
    `export default { schema: './schema.prisma', datasource: { url: process.env.SQLITE_URL } };\n`,
  );
}

function getNativeTypes(schema) {
  const find = pattern => [...schema.matchAll(pattern)].map(([, name, value]) => [name, value]);
  const names = pattern => [...new Set(find(pattern).map(([name]) => name))];

  return {
    uuid: names(/^ +(\w+) .*@db\.Uuid/gm),
    json: names(/^ +(\w+) +Json\b/gm),
    // Field name -> digits after the decimal point
    decimal: Object.fromEntries(
      find(/^ +(\w+) .*@db\.Decimal\(\d+, (\d+)\)/gm).map(([name, scale]) => [name, Number(scale)]),
    ),
  };
}

export function runPrisma(args, url = 'file:./unused.db') {
  const bin = path.join(root, 'node_modules/prisma/build/index.js');

  return execFileSync(process.execPath, [bin, ...args, '--config', CONFIG_FILE], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, SQLITE_URL: url, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}
