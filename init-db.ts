import { ensureDatabaseTables } from './src/lib/db';

ensureDatabaseTables().then(() => {
  process.exit(0);
});
