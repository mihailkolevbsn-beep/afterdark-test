require('dotenv').config();

const http = require('http');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const { Pool, types } = require('pg');
const { Server } = require('socket.io');
const { createPush } = require('./push');
const { isSensitive } = require('./filter');

// BIGINT IDs and millisecond timestamps are safely represented as JS numbers here.
types.setTypeParser(20, value => Number(value));

const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET;
const DATABASE_URL = process.env.DATABASE_URL;
const isProduction = process.env.NODE_ENV === 'production';

function normalizeOrigin(value) {
  try { return new URL(String(value).trim()).origin; }
  catch { return null; }
}

// CLIENT_ORIGIN accepts one origin or a comma-separated list. Paths and trailing
// slashes are normalized away, so a GitHub Pages project URL is handled safely.
const configuredOrigins = (process.env.CLIENT_ORIGIN || '')
  .split(',').map(normalizeOrigin).filter(Boolean);

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error('Configuration error: set JWT_SECRET to a random string of at least 32 characters.');
  process.exit(1);
}
if (!DATABASE_URL) {
  console.error('Configuration error: set DATABASE_URL to your Neon PostgreSQL connection string.');
  process.exit(1);
}
if (isProduction && configuredOrigins.length === 0) {
  console.error('Configuration error: set CLIENT_ORIGIN to your deployed frontend origin.');
  process.exit(1);
}

// The installed apps load their screens from these fixed local addresses. Requests
// are still authenticated by token, exactly like requests from the website.
const appOrigins = new Set(['https://localhost', 'capacitor://localhost', 'app://afterdark']);

function isOriginAllowed(origin) {
  if (!origin) return true; // CLI and server-to-server requests may omit Origin.
  if (appOrigins.has(origin)) return true;
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  if (!isProduction && configuredOrigins.length === 0) return true;
  return configuredOrigins.includes(normalized);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false },
  max: Number(process.env.PG_POOL_MAX || 5),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});
pool.on('error', error => console.error('Unexpected PostgreSQL pool error:', error));
const push = createPush({ pool, serviceAccount: process.env.FIREBASE_SERVICE_ACCOUNT });

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
const server = http.createServer(app);

const corsOptions = {
  origin(origin, callback) { callback(null, isOriginAllowed(origin)); },
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true,
  optionsSuccessStatus: 204
};
const io = new Server(server, {
  cors: corsOptions,
  transports: ['websocket', 'polling']
});

// Return a clear 403 for a disallowed origin instead of throwing a CORS error
// that gets converted into a misleading generic HTTP 500.
app.use((req, res, next) => {
  const origin = req.get('Origin');
  if (!isOriginAllowed(origin)) {
    console.warn('Blocked request from origin:', origin);
    console.warn('Configured CLIENT_ORIGIN values:', configuredOrigins);
    return res.status(403).json({ error: 'This website origin is not allowed.' });
  }
  next();
});

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors(corsOptions));
app.use(express.json({ limit: '12kb' }));
app.use('/api/auth', rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false
}));
app.use(['/api/account', '/api/reports'], rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false
}));

const inviteAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeInviteCode() {
  const bytes = crypto.randomBytes(8);
  const chars = [...bytes].map(byte => inviteAlphabet[byte % inviteAlphabet.length]);
  return `AD-${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`;
}
function validUsername(value) {
  return typeof value === 'string' && /^[a-zA-Z0-9_]{3,24}$/.test(value);
}
function publicUser(user) {
  return { id: Number(user.id), username: user.username, inviteCode: user.invite_code };
}
function signToken(user) {
  return jwt.sign({ sub: String(user.id), username: user.username }, JWT_SECRET, { expiresIn: '7d' });
}
function validConversationId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function auth(req, res, next) {
  try {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Please sign in again.' });
    const payload = jwt.verify(token, JWT_SECRET);
    const result = await pool.query(
      'SELECT id, username, invite_code FROM users WHERE id = $1 AND suspended_at IS NULL', [Number(payload.sub)]
    );
    if (!result.rowCount) return res.status(401).json({ error: 'Please sign in again.' });
    req.user = result.rows[0];
    return next();
  } catch (error) {
    if (!['JsonWebTokenError', 'TokenExpiredError'].includes(error.name)) {
      console.error('Authentication middleware error:', error);
    }
    return res.status(401).json({ error: 'Please sign in again.' });
  }
}

async function isParticipant(conversationId, userId) {
  const result = await pool.query(
    'SELECT 1 FROM participants WHERE conversation_id = $1 AND user_id = $2',
    [conversationId, userId]
  );
  return result.rowCount > 0;
}
async function getOtherParticipant(conversationId, userId) {
  const result = await pool.query(
    `SELECT u.id, u.username FROM participants p
     JOIN users u ON u.id = p.user_id
     WHERE p.conversation_id = $1 AND p.user_id <> $2 LIMIT 1`,
    [conversationId, userId]
  );
  return result.rows[0] || null;
}

// True when either person has blocked the other.
async function isBlockedBetween(userA, userB, db = pool) {
  const result = await db.query(
    `SELECT 1 FROM blocks WHERE (blocker_id = $1 AND blocked_id = $2)
        OR (blocker_id = $2 AND blocked_id = $1)`,
    [userA, userB]
  );
  return result.rowCount > 0;
}
async function isActiveUser(userId) {
  const result = await pool.query('SELECT 1 FROM users WHERE id = $1 AND suspended_at IS NULL', [userId]);
  return result.rowCount > 0;
}
// Online status is only shared with people the user already has a conversation with.
async function broadcastPresence(user, online) {
  const contacts = await pool.query(
    `SELECT DISTINCT theirs.user_id FROM participants mine
     JOIN participants theirs ON theirs.conversation_id = mine.conversation_id AND theirs.user_id <> $1
     WHERE mine.user_id = $1 AND NOT EXISTS (
       SELECT 1 FROM blocks b WHERE (b.blocker_id = $1 AND b.blocked_id = theirs.user_id)
          OR (b.blocker_id = theirs.user_id AND b.blocked_id = $1))`,
    [user.id]
  );
  for (const contact of contacts.rows) {
    io.to(`user:${contact.user_id}`).emit('presence:update', {
      userId: Number(user.id), username: user.username, online
    });
  }
}

async function initializeDatabase() {
  // The nullable invite_code declaration allows safe upgrades from earlier schemas.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      username TEXT NOT NULL,
      invite_code TEXT,
      password_hash TEXT NOT NULL,
      created_at BIGINT NOT NULL
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS invite_code TEXT;

    CREATE TABLE IF NOT EXISTS conversations (
      id BIGSERIAL PRIMARY KEY,
      pair_key TEXT NOT NULL UNIQUE,
      created_at BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS participants (
      conversation_id BIGINT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (conversation_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id BIGSERIAL PRIMARY KEY,
      conversation_id BIGINT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      sender_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      read_at BIGINT,
      lifespan_seconds INTEGER NOT NULL DEFAULT 30
    );
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS read_at BIGINT;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS lifespan_seconds INTEGER NOT NULL DEFAULT 30;
    CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages (conversation_id, id);
    CREATE INDEX IF NOT EXISTS idx_participants_user ON participants (user_id);

    ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_at BIGINT;
    CREATE TABLE IF NOT EXISTS blocks (
      blocker_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      blocked_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at BIGINT NOT NULL,
      PRIMARY KEY (blocker_id, blocked_id)
    );
    CREATE TABLE IF NOT EXISTS reports (
      id BIGSERIAL PRIMARY KEY,
      reporter_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
      reported_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
      reported_username TEXT NOT NULL,
      reason TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      evidence JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at BIGINT NOT NULL,
      closed_at BIGINT
    );
    CREATE TABLE IF NOT EXISTS push_devices (
      installation_id TEXT PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      platform TEXT NOT NULL,
      updated_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_push_devices_user ON push_devices (user_id);
  `);

  const missing = await pool.query(
    "SELECT id FROM users WHERE invite_code IS NULL OR invite_code = ''"
  );
  for (const row of missing.rows) {
    let assigned = false;
    for (let attempt = 0; attempt < 5 && !assigned; attempt++) {
      try {
        await pool.query('UPDATE users SET invite_code = $1 WHERE id = $2', [makeInviteCode(), row.id]);
        assigned = true;
      } catch (error) {
        if (error.code !== '23505') throw error;
      }
    }
    if (!assigned) throw new Error(`Could not assign an invitation ID to user ${row.id}.`);
  }

  await pool.query(`
    ALTER TABLE users ALTER COLUMN invite_code SET NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS users_username_ci_unique ON users (LOWER(username));
    CREATE UNIQUE INDEX IF NOT EXISTS users_invite_code_unique_idx ON users (invite_code);
  `);
  console.log('PostgreSQL schema is ready.');
}

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    return res.json({ ok: true, service: 'afterdark', database: 'connected' });
  } catch (error) {
    console.error('Health check database error:', error);
    return res.status(503).json({ ok: false, service: 'afterdark', database: 'unavailable' });
  }
});

app.post('/api/auth/register', async (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  if (!validUsername(username)) {
    return res.status(400).json({ error: 'Username must be 3–24 characters: letters, numbers or underscores.' });
  }
  if (password.length < 10 || password.length > 128) {
    return res.status(400).json({ error: 'Password must be between 10 and 128 characters.' });
  }

  try {
    const passwordHash = await bcrypt.hash(password, 12);
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const result = await pool.query(
          `INSERT INTO users (username, invite_code, password_hash, created_at)
           VALUES ($1, $2, $3, $4)
           RETURNING id, username, invite_code`,
          [username, makeInviteCode(), passwordHash, Date.now()]
        );
        const user = result.rows[0];
        return res.status(201).json({ token: signToken(user), user: publicUser(user) });
      } catch (error) {
        if (error.code === '23505' && error.constraint === 'users_username_ci_unique') {
          return res.status(409).json({ error: 'That username is already taken.' });
        }
        if (error.code === '23505' &&
            ['users_invite_code_unique_idx', 'users_invite_code_key'].includes(error.constraint)) {
          continue;
        }
        throw error;
      }
    }
    return res.status(500).json({ error: 'Could not generate an invitation ID. Please try again.' });
  } catch (error) {
    console.error('Registration error:', error);
    return res.status(500).json({ error: 'Could not create account.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');
  try {
    const result = await pool.query(
      `SELECT id, username, invite_code, password_hash, suspended_at
       FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1`, [username]
    );
    const user = result.rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: 'Incorrect username or password.' });
    }
    if (user.suspended_at) {
      return res.status(403).json({ error: 'This account has been suspended.' });
    }
    return res.json({ token: signToken(user), user: publicUser(user) });
  } catch (error) {
    console.error('Login error:', error);
    return res.status(500).json({ error: 'Could not sign in.' });
  }
});

// Each visit renews the 7-day session, so people who use the app stay signed in.
app.get('/api/me', auth, (req, res) => res.json({ user: publicUser(req.user), token: signToken(req.user) }));

app.post('/api/account/delete', auth, async (req, res) => {
  const password = String(req.body?.password || '');
  let client;
  try {
    client = await pool.connect();
    const found = await client.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
    if (!found.rowCount || !(await bcrypt.compare(password, found.rows[0].password_hash))) {
      return res.status(403).json({ error: 'Incorrect password.' });
    }
    await client.query('BEGIN');
    const contacts = await client.query(
      `SELECT theirs.user_id, theirs.conversation_id FROM participants mine
       JOIN participants theirs ON theirs.conversation_id = mine.conversation_id AND theirs.user_id <> $1
       WHERE mine.user_id = $1`, [req.user.id]
    );
    await client.query(
      'DELETE FROM conversations WHERE id IN (SELECT conversation_id FROM participants WHERE user_id = $1)',
      [req.user.id]
    );
    await client.query('DELETE FROM users WHERE id = $1', [req.user.id]);
    await client.query('COMMIT');
    for (const row of contacts.rows) {
      io.to(`user:${row.user_id}`).emit('conversation:removed', { conversationId: Number(row.conversation_id) });
    }
    io.in(`user:${req.user.id}`).disconnectSockets(true);
    return res.json({ ok: true });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Delete account error:', error);
    return res.status(500).json({ error: 'Could not delete your account. Please try again.' });
  } finally {
    if (client) client.release();
  }
});

app.get('/api/blocks', auth, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT u.id, u.username FROM blocks b JOIN users u ON u.id = b.blocked_id
       WHERE b.blocker_id = $1 ORDER BY LOWER(u.username)`, [req.user.id]
    );
    return res.json({ blocked: result.rows.map(row => ({ id: Number(row.id), username: row.username })) });
  } catch (error) {
    console.error('Load blocks error:', error);
    return res.status(500).json({ error: 'Could not load blocked people.' });
  }
});

// Blocking works on a conversation the user is in, so it cannot be used to probe accounts.
app.post('/api/blocks', auth, async (req, res) => {
  const id = validConversationId(req.body?.conversationId);
  try {
    const other = id && await isParticipant(id, req.user.id) && await getOtherParticipant(id, req.user.id);
    if (!other) return res.status(404).json({ error: 'Conversation not found.' });
    await pool.query(
      'INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [req.user.id, other.id, Date.now()]
    );
    return res.json({ ok: true });
  } catch (error) {
    console.error('Block error:', error);
    return res.status(500).json({ error: 'Could not block this person.' });
  }
});

app.post('/api/blocks/remove', auth, async (req, res) => {
  const userId = validConversationId(req.body?.userId);
  try {
    if (!userId) return res.status(404).json({ error: 'User not found.' });
    await pool.query('DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2', [req.user.id, userId]);
    return res.json({ ok: true });
  } catch (error) {
    console.error('Unblock error:', error);
    return res.status(500).json({ error: 'Could not unblock this person.' });
  }
});

const reportReasons = new Set(['harassment', 'threats', 'sexual', 'child-safety', 'spam', 'other']);
app.post('/api/reports', auth, async (req, res) => {
  const id = validConversationId(req.body?.conversationId);
  const reason = String(req.body?.reason || '');
  const details = String(req.body?.details || '').trim().slice(0, 1000);
  try {
    if (!reportReasons.has(reason)) return res.status(400).json({ error: 'Choose a reason.' });
    const other = id && await isParticipant(id, req.user.id) && await getOtherParticipant(id, req.user.id);
    if (!other) return res.status(404).json({ error: 'Conversation not found.' });
    // Messages disappear, so keep a copy of what the reported person sent that still exists.
    const evidence = await pool.query(
      `SELECT body, created_at FROM messages
       WHERE conversation_id = $1 AND sender_id = $2 ORDER BY id DESC LIMIT 20`, [id, other.id]
    );
    const saved = await pool.query(
      `INSERT INTO reports (reporter_id, reported_id, reported_username, reason, details, evidence, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [req.user.id, other.id, other.username, reason, details,
        JSON.stringify(evidence.rows.map(row => ({ body: row.body, createdAt: Number(row.created_at) }))), Date.now()]
    );
    console.warn(`New report #${saved.rows[0].id} (${reason}). Review it with: npm run moderation -- list`);
    return res.status(201).json({ ok: true });
  } catch (error) {
    console.error('Report error:', error);
    return res.status(500).json({ error: 'Could not send your report. Please try again.' });
  }
});

app.post('/api/devices', auth, async (req, res) => {
  const installationId = String(req.body?.installationId || '');
  const platform = String(req.body?.platform || '');
  if (!/^[\w:.-]{10,512}$/.test(installationId) || !['android', 'ios'].includes(platform)) {
    return res.status(400).json({ error: 'Invalid device.' });
  }
  try {
    await pool.query(
      `INSERT INTO push_devices (installation_id, user_id, platform, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (installation_id) DO UPDATE SET user_id = $2, platform = $3, updated_at = $4`,
      [installationId, req.user.id, platform, Date.now()]
    );
    return res.json({ ok: true, enabled: push.enabled });
  } catch (error) {
    console.error('Register device error:', error);
    return res.status(500).json({ error: 'Could not turn on notifications.' });
  }
});

app.post('/api/devices/remove', auth, async (req, res) => {
  try {
    await pool.query('DELETE FROM push_devices WHERE installation_id = $1 AND user_id = $2',
      [String(req.body?.installationId || ''), req.user.id]);
    return res.json({ ok: true });
  } catch (error) {
    console.error('Remove device error:', error);
    return res.status(500).json({ error: 'Could not turn off notifications.' });
  }
});

app.get('/api/users/by-code/:code', auth, async (req, res) => {
  try {
    const code = String(req.params.code || '').trim().toUpperCase();
    const result = await pool.query(
      'SELECT id, username, invite_code FROM users WHERE UPPER(invite_code) = $1 LIMIT 1', [code]
    );
    const user = result.rows[0];
    if (!user || Number(user.id) === Number(req.user.id)) {
      return res.status(404).json({ error: 'No account was found for that invitation ID.' });
    }
    return res.json({ user: publicUser(user) });
  } catch (error) {
    console.error('Invitation lookup error:', error);
    return res.status(500).json({ error: 'Could not look up that invitation ID.' });
  }
});

app.get('/api/users/:username', auth, async (req, res) => {
  try {
    const username = String(req.params.username || '').trim();
    const result = await pool.query(
      'SELECT id, username, invite_code FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1', [username]
    );
    const user = result.rows[0];
    if (!user || Number(user.id) === Number(req.user.id)) {
      return res.status(404).json({ error: 'User not found.' });
    }
    return res.json({ user: publicUser(user) });
  } catch (error) {
    console.error('User lookup error:', error);
    return res.status(500).json({ error: 'Could not look up user.' });
  }
});

app.post('/api/conversations', auth, async (req, res) => {
  const inviteCode = String(req.body?.inviteCode || '').trim().toUpperCase();
  const username = String(req.body?.username || '').trim();
  let client;
  try {
    client = await pool.connect();
    const lookup = inviteCode
      ? await client.query('SELECT id, username, invite_code FROM users WHERE UPPER(invite_code) = $1 LIMIT 1', [inviteCode])
      : await client.query('SELECT id, username, invite_code FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1', [username]);
    const other = lookup.rows[0];
    if (!other || Number(other.id) === Number(req.user.id) || await isBlockedBetween(req.user.id, other.id, client)) {
      return res.status(404).json({ error: 'No account was found for that invitation ID.' });
    }

    const ids = [Number(req.user.id), Number(other.id)].sort((a, b) => a - b);
    const pairKey = ids.join(':');
    await client.query('BEGIN');
    const created = await client.query(
      `INSERT INTO conversations (pair_key, created_at) VALUES ($1, $2)
       ON CONFLICT (pair_key) DO NOTHING RETURNING id`, [pairKey, Date.now()]
    );
    let conversationId;
    if (created.rowCount) {
      conversationId = Number(created.rows[0].id);
      await client.query(
        `INSERT INTO participants (conversation_id, user_id)
         VALUES ($1, $2), ($1, $3) ON CONFLICT DO NOTHING`,
        [conversationId, ids[0], ids[1]]
      );
    } else {
      const existing = await client.query('SELECT id FROM conversations WHERE pair_key = $1', [pairKey]);
      conversationId = Number(existing.rows[0].id);
    }
    await client.query('COMMIT');
    return res.status(201).json({ conversation: { id: conversationId, user: publicUser(other) } });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Create conversation error:', error);
    return res.status(500).json({ error: 'Could not create conversation.' });
  } finally {
    if (client) client.release();
  }
});

app.get('/api/conversations', auth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT c.id, c.created_at, u.id AS other_id, u.username AS other_username,
        (SELECT body FROM messages m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1) AS last_body,
        (SELECT created_at FROM messages m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1) AS last_time,
        (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.sender_id <> $1 AND m.read_at IS NULL) AS unread_count
      FROM conversations c
      JOIN participants mine ON mine.conversation_id = c.id AND mine.user_id = $1
      JOIN participants theirs ON theirs.conversation_id = c.id AND theirs.user_id <> $1
      JOIN users u ON u.id = theirs.user_id
      WHERE NOT EXISTS (SELECT 1 FROM blocks b WHERE b.blocker_id = $1 AND b.blocked_id = u.id)
      ORDER BY COALESCE(
        (SELECT created_at FROM messages m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1),
        c.created_at
      ) DESC
    `, [req.user.id]);
    return res.json({ conversations: result.rows.map(row => ({
      id: Number(row.id),
      createdAt: Number(row.created_at),
      user: { id: Number(row.other_id), username: row.other_username },
      lastMessage: row.last_body,
      lastMessageSensitive: isSensitive(row.last_body),
      lastMessageAt: row.last_time == null ? null : Number(row.last_time),
      unreadCount: Number(row.unread_count)
    })) });
  } catch (error) {
    console.error('Load conversations error:', error);
    return res.status(500).json({ error: 'Could not load conversations.' });
  }
});

app.get('/api/conversations/:id/messages', auth, async (req, res) => {
  const id = validConversationId(req.params.id);
  try {
    await deleteExpiredMessages();
    if (!id || !(await isParticipant(id, req.user.id))) {
      return res.status(404).json({ error: 'Conversation not found.' });
    }
    const result = await pool.query(
      `SELECT id, conversation_id AS "conversationId", sender_id AS "senderId", body,
              created_at AS "createdAt", read_at AS "readAt", lifespan_seconds AS "lifespanSeconds"
       FROM messages WHERE conversation_id = $1 ORDER BY id ASC`, [id]
    );
    return res.json({ messages: result.rows.map(row => ({
      id: Number(row.id),
      conversationId: Number(row.conversationId),
      senderId: Number(row.senderId),
      body: row.body,
      sensitive: isSensitive(row.body),
      createdAt: Number(row.createdAt),
      lifespanSeconds: Number(row.lifespanSeconds || 30),
      expiresAt: row.readAt == null ? null : Number(row.readAt) + Number(row.lifespanSeconds || 30) * 1000
    })) });
  } catch (error) {
    console.error('Load messages error:', error);
    return res.status(500).json({ error: 'Could not load messages.' });
  }
});

// Notify both participants that a batch of messages has disappeared.
async function broadcastDisappeared(conversationId, messageIds) {
  if (!messageIds.length) return;
  const participants = await pool.query(
    'SELECT user_id FROM participants WHERE conversation_id = $1',
    [conversationId]
  );
  const payload = { conversationId: Number(conversationId), messageIds: messageIds.map(Number) };
  for (const participant of participants.rows) {
    io.to(`user:${participant.user_id}`).emit('messages:disappear', payload);
  }
}

// Delete messages when their individually selected read lifespan has expired.
// The deadline is database-backed and survives a Render restart or redeploy.
let cleanupRunning = false;
async function deleteExpiredMessages() {
  if (cleanupRunning) return;
  cleanupRunning = true;
  try {
    const expired = await pool.query(
      `DELETE FROM messages
       WHERE read_at IS NOT NULL
         AND read_at + (lifespan_seconds * 1000) <= $1
       RETURNING id, conversation_id`,
      [Date.now()]
    );
    const grouped = new Map();
    for (const row of expired.rows) {
      const conversationId = Number(row.conversation_id);
      if (!grouped.has(conversationId)) grouped.set(conversationId, []);
      grouped.get(conversationId).push(Number(row.id));
    }
    for (const [conversationId, messageIds] of grouped) {
      await broadcastDisappeared(conversationId, messageIds);
    }
  } catch (error) {
    console.error('Expired-message cleanup error:', error);
  } finally {
    cleanupRunning = false;
  }
}

app.post('/api/conversations/:id/read', auth, async (req, res) => {
  const id = validConversationId(req.params.id);
  try {
    if (!id || !(await isParticipant(id, req.user.id))) {
      return res.status(404).json({ error: 'Conversation not found.' });
    }

    // Opening a conversation starts each message’s selected lifespan once.
    await pool.query(
      `UPDATE messages
       SET read_at = COALESCE(read_at, $3)
       WHERE conversation_id = $1 AND sender_id <> $2 AND read_at IS NULL`,
      [id, req.user.id, Date.now()]
    );

    // Return the original server-side expiry deadline for every incoming message
    // already marked as read. Reopening or refreshing never resets the timer.
    const deadlines = await pool.query(
      `SELECT id, read_at AS "readAt", lifespan_seconds AS "lifespanSeconds"
       FROM messages
       WHERE conversation_id = $1 AND sender_id <> $2 AND read_at IS NOT NULL`,
      [id, req.user.id]
    );
    const messages = deadlines.rows.map(row => ({
      id: Number(row.id),
      lifespanSeconds: Number(row.lifespanSeconds || 30),
      expiresAt: Number(row.readAt) + Number(row.lifespanSeconds || 30) * 1000
    }));
    const payload = { conversationId: Number(id), messages };
    // Both sides see the same server-authoritative deadline beneath each message.
    const participants = await pool.query('SELECT user_id FROM participants WHERE conversation_id = $1', [id]);
    for (const participant of participants.rows) {
      io.to(`user:${participant.user_id}`).emit('messages:read', payload);
    }
    return res.json({ marked: messages.length, messages });
  } catch (error) {
    console.error('Read/delete messages error:', error);
    return res.status(500).json({ error: 'Could not mark messages as read.' });
  }
});

io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth && socket.handshake.auth.token;
    if (!token) return next(new Error('Unauthorized'));
    const payload = jwt.verify(token, JWT_SECRET);
    const result = await pool.query(
      'SELECT id, username, invite_code FROM users WHERE id = $1 AND suspended_at IS NULL', [Number(payload.sub)]
    );
    if (!result.rowCount) return next(new Error('Unauthorized'));
    socket.user = result.rows[0];
    return next();
  } catch {
    return next(new Error('Unauthorized'));
  }
});

io.on('connection', socket => {
  const user = socket.user;
  const room = `user:${user.id}`;
  socket.join(room);
  broadcastPresence(user, true).catch(error => console.error('Presence error:', error));

  socket.on('message:send', async (payload, ack = () => {}) => {
    try {
      const conversationId = validConversationId(payload && payload.conversationId);
      const body = String(payload && payload.body || '').trim();
      const allowedLifespans = new Set([5, 10, 15, 30, 45, 60]);
      const lifespanSeconds = Number(payload && payload.lifespanSeconds);
      if (!conversationId || !body || body.length > 2000 || !allowedLifespans.has(lifespanSeconds) || !(await isParticipant(conversationId, user.id))) {
        return ack({ ok: false, error: 'Message could not be sent.' });
      }
      const recipient = await getOtherParticipant(conversationId, user.id);
      if (!recipient || !(await isActiveUser(user.id)) || await isBlockedBetween(user.id, recipient.id)) {
        return ack({ ok: false, error: 'Message could not be sent.' });
      }
      const inserted = await pool.query(
        `INSERT INTO messages (conversation_id, sender_id, body, created_at, lifespan_seconds)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, conversation_id, sender_id, body, created_at, lifespan_seconds`,
        [conversationId, user.id, body, Date.now(), lifespanSeconds]
      );
      const row = inserted.rows[0];
      const message = {
        id: Number(row.id),
        conversationId: Number(row.conversation_id),
        senderId: Number(row.sender_id),
        body: row.body,
        sensitive: isSensitive(row.body),
        createdAt: Number(row.created_at),
        lifespanSeconds: Number(row.lifespan_seconds || 30),
        expiresAt: null
      };
      io.to(room).emit('message:new', message);
      io.to(`user:${recipient.id}`).emit('message:new', message);
      push.notifyNewMessage(recipient.id, conversationId);
      return ack({ ok: true, message });
    } catch (error) {
      console.error('Send message error:', error);
      return ack({ ok: false, error: 'Message could not be sent.' });
    }
  });

  socket.on('disconnect', async () => {
    const sockets = await io.in(room).fetchSockets().catch(() => []);
    if (sockets.length === 0) {
      await broadcastPresence(user, false).catch(error => console.error('Presence error:', error));
    }
  });
});

// The frontend is hosted separately on GitHub Pages. Render serves only the API
// and Socket.IO; it must never try to stat or serve frontend/index.html.
app.use((error, _req, res, _next) => {
  console.error('Unhandled server error:', error);
  if (res.headersSent) return;
  if (error instanceof SyntaxError && error.status === 400 && 'body' in error) {
    return res.status(400).json({ error: 'Invalid JSON request body.' });
  }
  return res.status(500).json({ error: 'Unexpected server error.' });
});

async function start() {
  await initializeDatabase();
  await deleteExpiredMessages();
  const messageCleanupTimer = setInterval(deleteExpiredMessages, 5000);
  messageCleanupTimer.unref();
  server.listen(PORT, () => {
    console.log(`Afterdark API listening on port ${PORT}`);
    console.log('Allowed frontend origins:', configuredOrigins);
    console.log('Phone notifications:', push.enabled ? 'on' : 'off (FIREBASE_SERVICE_ACCOUNT is not set)');
  });
}
start().catch(error => {
  console.error('Could not start Afterdark:', error);
  process.exit(1);
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}; shutting down Afterdark...`);
  server.close(async () => {
    await pool.end().catch(error => console.error('Error closing PostgreSQL pool:', error));
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
