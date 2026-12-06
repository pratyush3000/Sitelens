// Operator tool: create a customer account, or reset a customer's password, while public signups stay disabled.
//
//   node scripts/create-user.js --email customer@company.com --username customer1            (dry run: shows what would happen)
//   node scripts/create-user.js --email customer@company.com --username customer1 --confirm  (creates the account)
//   node scripts/create-user.js --email customer@company.com --reset-password --confirm      (sets a new password)
//
// The database comes from MONGO_URI (environment or .env). Only the database NAME is printed, never the URI.
// A strong random password is generated and printed ONCE to this terminal. Send it to the customer privately
// (not in the same email as the login link), and do not paste it into tickets or chat logs.
import "dotenv/config";
import crypto from "crypto";
import mongoose from "mongoose";
import User from "../models/User.js";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      args[key] = next;
      i++;
    } else {
      args[key] = true;
    }
  }
  return args;
}

function fail(message) {
  console.error(`❌ ${message}`);
  process.exit(1);
}

const args = parseArgs(process.argv.slice(2));
const email = typeof args.email === "string" ? args.email.trim().toLowerCase() : "";
const username = typeof args.username === "string" ? args.username.trim() : "";
const reset = args["reset-password"] === true;
const confirm = args.confirm === true;

if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail("Give a valid --email");
if (!reset && (username.length < 3 || username.length > 30)) fail("Give a --username of 3 to 30 characters");
const uri = process.env.MONGO_URI;
if (!uri) fail("MONGO_URI is not set");

await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
const dbName = mongoose.connection.db.databaseName;
console.log(`Database: ${dbName}`);

try {
  if (reset) {
    const user = await User.findOne({ email });
    if (!user) fail(`No account with email ${email}`);
    if (!confirm) {
      console.log(`Dry run: would set a new password for ${user.username} <${email}>. Add --confirm to do it.`);
    } else {
      const password = crypto.randomBytes(15).toString("base64url");
      user.password = password; // hashed by the model's pre-save hook
      await user.save();
      console.log(`✅ New password for ${user.username} <${email}>:\n\n    ${password}\n\nShown only once.`);
    }
  } else {
    const existing = await User.findOne({ $or: [{ email }, { username }] }).lean();
    if (existing) fail(existing.email === email ? `An account with email ${email} already exists` : `Username ${username} is taken`);
    if (!confirm) {
      console.log(`Dry run: would create ${username} <${email}>. Add --confirm to do it.`);
    } else {
      const password = crypto.randomBytes(15).toString("base64url");
      await User.create({ username, email, password }); // hashed by the model's pre-save hook
      console.log(`✅ Created ${username} <${email}>. Password:\n\n    ${password}\n\nShown only once.`);
    }
  }
} finally {
  await mongoose.disconnect();
}
