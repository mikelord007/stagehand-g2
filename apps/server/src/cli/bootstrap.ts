/**
 * Setup code: prints a short-lived, single-use code that signs the Stagehand app in without Google.
 * Only someone with shell access to the server (and its database file) can run this — there is no default password.
 *
 *   npm run bootstrap                              # code for the local (setup-code) account, valid 15 minutes
 *   npm run bootstrap -- --email you@example.com   # code for the account that signs in with that Google email
 */
import { loadConfig } from '../config.js';
import { openDb } from '../db.js';
import { accountByEmail, createOwnerLoginCode, ensureOwner } from '../auth.js';

const args = process.argv.slice(2);
const emailFlag = args.indexOf('--email');
const email = emailFlag >= 0 ? args[emailFlag + 1] : undefined;

const config = loadConfig();
const db = openDb(config.dbFile);
let ownerId: string;
if (emailFlag >= 0) {
  const found = email ? accountByEmail(db, email) : null;
  if (!found) {
    db.close();
    console.error(email ? `No account signs in with ${email}.` : 'Usage: npm run bootstrap -- --email you@example.com');
    process.exit(1);
  }
  ownerId = found;
} else {
  ownerId = ensureOwner(db);
}
const { code, expiresAt } = createOwnerLoginCode(db, ownerId);
db.close();
console.log('');
console.log('Stagehand setup code (single use, expires ' + new Date(expiresAt).toLocaleTimeString() + '):');
console.log('');
console.log('    ' + code);
console.log('');
console.log(`Open ${config.publicUrl} (or the Stagehand app), choose "Use a setup code" and enter this code.`);
console.log(email ? 'Account: ' + email : 'Account: local setup-code account');
console.log('Database: ' + config.dbFile);
