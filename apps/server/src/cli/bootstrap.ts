/**
 * Owner bootstrap: creates the single owner account if needed and prints a
 * short-lived, single-use login code. Only someone with shell access to the
 * server (and its database file) can run this — there is no default password.
 *
 *   npm run bootstrap            # prints a login code valid for 15 minutes
 */
import { loadConfig } from '../config.js';
import { openDb } from '../db.js';
import { createOwnerLoginCode, ensureOwner } from '../auth.js';

const config = loadConfig();
const db = openDb(config.dbFile);
const ownerId = ensureOwner(db);
const { code, expiresAt } = createOwnerLoginCode(db, ownerId);
db.close();
console.log('');
console.log('Stagehand owner login code (single use, expires ' + new Date(expiresAt).toLocaleTimeString() + '):');
console.log('');
console.log('    ' + code);
console.log('');
console.log('Open the dashboard, choose "Sign in as owner" and enter this code.');
console.log('Database: ' + config.dbFile);
