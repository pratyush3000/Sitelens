import mongoose from "mongoose";

let listenersAttached = false;

function attachListeners(conn, log) {
  if (listenersAttached) return;
  listenersAttached = true;
  conn.on("disconnected", () => log.warn?.("⚠️ MongoDB disconnected (driver will reconnect automatically)"));
  conn.on("reconnected", () => log.log?.("✅ MongoDB reconnected"));
  conn.on("error", err => log.error?.("❌ MongoDB error:", err?.message || err));
}

// Connect with retries (exponential backoff, capped at 30s). After the first connection the driver
// reconnects by itself; monitoring pauses while isDbConnected() is false.
export const connectDB = async ({
  uri = process.env.MONGO_URI,
  retries = 5,
  baseDelayMs = 2000,
  mongooseLib = mongoose,
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  log = console,
  exitOnFailure = true,
  exit = code => process.exit(code)
} = {}) => {
  attachListeners(mongooseLib.connection, log);
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await mongooseLib.connect(uri, { serverSelectionTimeoutMS: 10000, maxPoolSize: 10 });
      log.log?.("✅ MongoDB connected successfully");
      return mongooseLib.connection;
    } catch (error) {
      lastError = error;
      log.error?.(`❌ MongoDB connection attempt ${attempt}/${retries} failed: ${error.message}`);
      if (attempt < retries) await sleep(Math.min(baseDelayMs * 2 ** (attempt - 1), 30000));
    }
  }
  if (exitOnFailure) {
    exit(1);
    return null;
  }
  throw lastError;
};

export const disconnectDB = async (mongooseLib = mongoose) => {
  if (mongooseLib.connection.readyState !== 0) await mongooseLib.disconnect();
};

export const isDbConnected = (mongooseLib = mongoose) => mongooseLib.connection.readyState === 1;
