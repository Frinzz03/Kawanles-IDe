import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function loadEnv() {
  for (const filename of ['.env.local', '.env']) {
    const filePath = path.join(rootDir, filename);
    if (!fs.existsSync(filePath)) continue;
    const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key]) process.env[key] = val;
    }
  }
}

loadEnv();

const connectionString = process.env.DATABASE_URL || process.env.NEON_DATABASE_URL;
if (!connectionString) {
  console.error('ERROR: DATABASE_URL tidak ditemukan di .env.local atau .env');
  process.exit(1);
}

const client = new pg.Client({
  connectionString,
  ssl: { rejectUnauthorized: false },
});

async function main() {
  await client.connect();
  console.log('Terhubung ke Neon PostgreSQL.');

  const sqlPath = path.join(__dirname, '05_exam_feature_migration.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  console.log('Menjalankan 05_exam_feature_migration.sql...');
  await client.query(sql);
  console.log('  OK: 05_exam_feature_migration.sql selesai.');

  const [tablesRes, qRes] = await Promise.all([
    client.query(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name IN ('exam_topics', 'exam_student_targets')
      ORDER BY table_name
    `),
    client.query(`
      SELECT COUNT(*)::int AS total_questions,
             COUNT(topic_id)::int AS with_topic_id
      FROM questions
    `),
  ]);

  console.log('Tabel baru terverifikasi:', tablesRes.rows.map((r) => r.table_name));
  console.log('Backfill questions.topic_id:', qRes.rows[0]);

  await client.end();
}

main().catch(async (err) => {
  console.error('Migrasi ujian gagal:', err.message);
  try { await client.end(); } catch {}
  process.exit(1);
});
