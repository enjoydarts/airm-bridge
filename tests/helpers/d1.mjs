import { readdir, readFile } from 'node:fs/promises';

const migrations = new URL('../../apps/api/storage/migrations/', import.meta.url);

export async function applyD1Migrations(db) {
  const files = (await readdir(migrations)).filter((file) => file.endsWith('.sql')).sort();
  for (const file of files) {
    const sql = await readFile(new URL(file, migrations), 'utf8');
    const statements = sql.split(';').map((statement) => statement.trim()).filter(Boolean);
    await db.batch(statements.map((statement) => db.prepare(statement)));
  }
}
