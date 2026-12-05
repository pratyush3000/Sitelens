// Imported first by server.js so the process exits before monitoring or the DB connection starts
import "../config.js"; // loads .env
import { assertJwtSecret } from "./auth.js";

try {
  assertJwtSecret();
} catch (err) {
  console.error(`❌ [STARTUP] ${err.message}`);
  process.exit(1);
}
