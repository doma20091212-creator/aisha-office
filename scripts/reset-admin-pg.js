require('dotenv').config();
'use strict';

// Resets the owner's password only. Usage: node scripts/reset-admin-pg.js [--password "NewPassword"]
// Without --password a random one is printed. The owner must change it at the next sign-in.
const bcrypt = require('bcryptjs');
const { db } = require('../lib/db');
const U = require('../lib/util');

async function resetAdmin() {
  const i = process.argv.indexOf('--password');
  const password = i > -1 ? String(process.argv[i + 1] || '') : U.tempPassword();
  if (password.length < 8) throw new Error('Password must be at least 8 characters.');
  const r = await db.run(
    `UPDATE users SET password_hash=$1, must_change=1 WHERE role='admin' AND is_owner=1 RETURNING email`,
    [bcrypt.hashSync(password, 10)]
  );
  if (!r.rows.length) throw new Error('No owner account found.');
  console.log(`Owner password reset for ${r.rows.map((x) => x.email).join(', ')} → ${password}`);
  process.exit(0);
}

resetAdmin().catch(err => {
  console.error(err.message || err);
  process.exit(1);
});
