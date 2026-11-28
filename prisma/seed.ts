import 'dotenv/config';
import { createDatabaseService, runSeed } from '@whatsapp-saas/database';

const databaseUrl = process.env['DATABASE_URL'];
if (!databaseUrl) {
  console.error('DATABASE_URL is required to run seed.');
  process.exit(1);
}

const db = createDatabaseService({ databaseUrl });

db.connect()
  .then(() => runSeed(db.client))
  .then(() => {
    console.log('Development seed completed successfully.');
    return db.disconnect();
  })
  .catch(async (err) => {
    console.error('Seed failed:', err);
    await db.disconnect().catch(() => undefined);
    process.exit(1);
  });
