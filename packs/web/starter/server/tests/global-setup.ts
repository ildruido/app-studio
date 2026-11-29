// Runs once before the server tests. The database tests skip themselves without TEST_DATABASE_URL,
// and a skipped test looks green, so this never lets that happen quietly: it looks for the local
// Postgres that scripts/cloud-setup.sh starts, and if there is none it says so in one clear line.
import pg from "pg";

// Keep in step with scripts/cloud-setup.sh.
const LOCAL = "postgres://postgres:test@localhost:5432/postgres";

export default async function setup() {
  if (process.env.TEST_DATABASE_URL) return;
  const pool = new pg.Pool({ connectionString: LOCAL, connectionTimeoutMillis: 2000 });
  try {
    await pool.query("select 1");
    process.env.TEST_DATABASE_URL = LOCAL;
    console.warn(
      `Found the local Postgres, so the database tests run (TEST_DATABASE_URL=${LOCAL}).`,
    );
  } catch {
    console.warn(
      "\n!! NO DATABASE: the database tests are SKIPPED (the 'skipped' count below), so a green run is NOT a full run.\n" +
        "!! Set TEST_DATABASE_URL=postgres://... or start Postgres (bash scripts/cloud-setup.sh), then run again.\n",
    );
  } finally {
    await pool.end().catch(() => undefined);
  }
}
