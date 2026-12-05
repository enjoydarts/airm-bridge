import { readdir, readFile } from 'node:fs/promises';
import { unstable_splitSqlQuery } from 'wrangler';

const migrations = new URL('../../apps/api/storage/migrations/', import.meta.url);

export async function applyD1Migration(db, file) {
  const sql = await readFile(new URL(file, migrations), 'utf8');
  const statements = unstable_splitSqlQuery(sql).filter((statement) => statement.trim());
  await db.batch(statements.map((statement) => db.prepare(statement)));
}

export async function applyD1Migrations(db) {
  const files = (await readdir(migrations)).filter((file) => file.endsWith('.sql')).sort();
  for (const file of files) await applyD1Migration(db, file);
}
