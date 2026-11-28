import pg from 'pg';
import crypto from 'crypto';
import dotenv from 'dotenv';

dotenv.config();

const { Pool } = pg;

const pool = new Pool({
  connectionString: process.env.DATABASE_PRIMARY_URL || 'postgresql://rota_user:rota_password@localhost:5432/rota_primary',
});

const DEMO_TEAM_ID = '00000000-0000-0000-0000-000000000001';
const BATCH_SIZE = 1000;
const TOTAL_RECORDS = 10000;

const ACTIVITY_TYPES = [
  'SHIFT_CREATED',
  'SHIFT_UPDATED',
  'SHIFT_PUBLISHED',
  'SWAP_REQUESTED',
  'SWAP_APPROVED',
  'SWAP_REJECTED',
  'USER_INVITED',
  'USER_JOINED',
  'SETTINGS_UPDATED',
  'SUBSCRIPTION_RENEWED',
];

async function seedActivity() {
  console.log(`Starting activity feed seed: ${TOTAL_RECORDS} records...`);

  // Ensure demo team exists
  await pool.query(`
    INSERT INTO teams (id, name, plan, seats_limit)
    VALUES ($1, 'Acme Health Clinic', 'TEAM', 15)
    ON CONFLICT (id) DO NOTHING;
  `, [DEMO_TEAM_ID]);

  console.log('Seeding records in batches of', BATCH_SIZE);

  const now = Date.now();
  // Spread timestamps across past 30 days
  const timeStepMs = (30 * 24 * 60 * 60 * 1000) / TOTAL_RECORDS;

  for (let b = 0; b < TOTAL_RECORDS / BATCH_SIZE; b++) {
    const values: any[] = [];
    const placeholders: string[] = [];
    let pIndex = 1;

    for (let i = 0; i < BATCH_SIZE; i++) {
      const globalIndex = b * BATCH_SIZE + i;
      const recordId = crypto.randomUUID();
      const type = ACTIVITY_TYPES[globalIndex % ACTIVITY_TYPES.length];
      const timestamp = new Date(now - (TOTAL_RECORDS - globalIndex) * timeStepMs);
      const details = JSON.stringify({
        actionNumber: globalIndex + 1,
        message: `Activity record #${globalIndex + 1} for ${type}`,
      });

      placeholders.push(`($${pIndex}, $${pIndex + 1}, $${pIndex + 2}, $${pIndex + 3}, $${pIndex + 4})`);
      values.push(recordId, DEMO_TEAM_ID, null, type, details);
      // Let created_at be set explicitly
      pIndex += 5;
    }

    const insertSql = `
      INSERT INTO activity_feed (id, team_id, actor_id, type, details)
      VALUES ${placeholders.join(', ')};
    `;

    await pool.query(insertSql, values);
    process.stdout.write(`\rInserted ${ (b + 1) * BATCH_SIZE } / ${TOTAL_RECORDS} records...`);
  }

  console.log('\nSeeding completed successfully!');

  // Run EXPLAIN ANALYZE comparison
  console.log('\n--- Running EXPLAIN ANALYZE on Cursor Pagination Query ---');
  const explainSql = `
    EXPLAIN ANALYZE
    SELECT id, team_id, actor_id, type, details, created_at
    FROM activity_feed
    WHERE team_id = $1
    ORDER BY created_at DESC, id DESC
    LIMIT 20;
  `;

  const explainRes = await pool.query(explainSql, [DEMO_TEAM_ID]);
  console.log('Query Plan Output:');
  explainRes.rows.forEach(r => console.log(r['QUERY PLAN']));

  await pool.end();
}

seedActivity().catch(err => {
  console.error('Seed failed:', err);
  process.exit(1);
});
