import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

export function connect(url = process.env.DATABASE_URL) {
  // On AWS the pieces arrive separately (the password comes from Secrets Manager); locally one URL is simpler.
  if (!url && process.env.DB_HOST) url = `postgres://${encodeURIComponent(process.env.DB_USER)}:${encodeURIComponent(process.env.DB_PASSWORD)}@${process.env.DB_HOST}:${process.env.DB_PORT ?? 5432}/${process.env.DB_NAME ?? 'postgres'}`;
  if (!url) throw new Error('Set DATABASE_URL, or DB_HOST with DB_USER and DB_PASSWORD');
  // RDS requires TLS. The CA bundle is in the image on AWS (DATABASE_CA_FILE); local Postgres has no TLS.
  const ssl = process.env.DATABASE_SSL === 'require'
    ? { ca: process.env.DATABASE_CA_FILE ? fs.readFileSync(process.env.DATABASE_CA_FILE, 'utf8') : undefined, rejectUnauthorized: true }
    : undefined;
  return new pg.Pool({ connectionString: url, ssl, max: Number(process.env.DATABASE_POOL ?? 10), idleTimeoutMillis: 30000 });
}

// Schema statements are idempotent; an advisory lock keeps two starting replicas from racing.
export async function migrate(pool) {
  const sql = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(727001)');
    await client.query(sql);
  } finally {
    await client.query('SELECT pg_advisory_unlock(727001)').catch(() => {});
    client.release();
  }
}

export async function transaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const value = await work(client);
    await client.query('COMMIT');
    return value;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === 'migrate') {
  const pool = connect();
  await migrate(pool); await pool.end();
  console.log('Schema is up to date.');
}
