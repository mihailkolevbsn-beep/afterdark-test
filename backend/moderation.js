// Review reports and suspend accounts from a terminal. Uses DATABASE_URL, like the server.
//   npm run moderation -- list
//   npm run moderation -- close <report id>
//   npm run moderation -- suspend <username>
//   npm run moderation -- unsuspend <username>
require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false }
});

async function list() {
  const { rows } = await pool.query(`
    SELECT r.*, u.username AS reporter FROM reports r
    LEFT JOIN users u ON u.id = r.reporter_id
    WHERE r.closed_at IS NULL ORDER BY r.id`);
  if (!rows.length) return console.log('No open reports.');
  for (const r of rows) {
    console.log(`\n#${r.id}  ${new Date(Number(r.created_at)).toISOString()}  ${r.reason}`);
    console.log(`  Reported: ${r.reported_username}   By: ${r.reporter || '(deleted account)'}`);
    if (r.details) console.log(`  Details: ${r.details}`);
    for (const m of r.evidence || []) console.log(`  Message: ${JSON.stringify(m.body)}`);
  }
}

async function close(id) {
  // Closing a report also erases the message copies that were kept for it.
  const { rowCount } = await pool.query(
    `UPDATE reports SET closed_at = $2, evidence = '[]'::jsonb, details = '' WHERE id = $1`,
    [Number(id), Date.now()]);
  console.log(rowCount ? `Report #${id} closed.` : 'No report with that number.');
}

async function setSuspended(username, value) {
  const { rowCount } = await pool.query(
    'UPDATE users SET suspended_at = $2 WHERE LOWER(username) = LOWER($1)',
    [username, value ? Date.now() : null]);
  console.log(rowCount ? `${username} is ${value ? 'suspended' : 'active again'}.` : 'No account with that username.');
}

async function main() {
  const [command, value] = process.argv.slice(2);
  if (command === 'list') return list();
  if (command === 'close' && value) return close(value);
  if (command === 'suspend' && value) return setSuspended(value, true);
  if (command === 'unsuspend' && value) return setSuspended(value, false);
  console.log('Commands: list | close <report id> | suspend <username> | unsuspend <username>');
}
main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => pool.end());
