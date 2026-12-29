/* eslint-disable no-console */
import { runPrisma, writeSqliteSchema } from './schema.js';

writeSqliteSchema();

console.log(runPrisma(['generate']));
