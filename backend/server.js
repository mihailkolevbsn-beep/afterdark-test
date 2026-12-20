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

// PostgreSQL BIGINT values are used only for IDs and millisecond timestamps.
// Convert them to JS numbers for compatibility with the existing browser client.
types.setTypeParser(20, value => Number(value));

const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET;
const DATABASE_URL = process.env.DATABASE_URL;
const isProduction = process.env.NODE_ENV === 'production';
const configuredOrigins = (process.env.CLIENT_ORIGIN || '')
  .split(',').map(value => value.trim().replace(/\/$/, '')).filter(Boolean);

if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error('Set JWT_SECRET to a random string of at least 32 characters.');
  process.exit(1);
}
if (!DATABASE_URL) {
  console.error('Set DATABASE_URL to your Neon PostgreSQL connection string.');
  process.exit(1);
}
if (isProduction && configuredOrigins.length === 0) {
  console.error('Set CLIENT_ORIGIN to your deployed frontend origin.');
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false },
  max: Number(process.env.PG_POOL_MAX || 5),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});
pool.on('error', error => console.error('Unexpected PostgreSQL pool error:', error));

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);
const originAllowed = (origin, callback) => {
  // Allow server-to-server/CLI requests without an Origin header.
  if (!origin) return callback(null, true);
  if (configuredOrigins.length === 0 || configuredOrigins.includes(origin.replace(/\/$/, ''))) {
    return callback(null, true);
  }
  return callback(new Error('Origin is not allowed by CORS.'));
};
const io = new Server(server, {
  cors: { origin: originAllowed, methods: ['GET', 'POST'], credentials: true },
  transports: ['websocket', 'polling']
});

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: originAllowed, credentials: true, methods: ['GET', 'POST', 'OPTIONS'] }));
app.use(express.json({ limit: '12kb' }));
app.use('/api/auth', rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false }));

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
async function auth(req, res, next) {
  try {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) throw new Error('Missing token');
    const payload = jwt.verify(token, JWT_SECRET);
    const result = await pool.query(
      'SELECT id, username, invite_code FROM users WHERE id = $1', [Number(payload.sub)]
    );
    if (!result.rowCount) throw new Error('Unknown user');
    req.user = result.rows[0];
    next();
  } catch {
    res.status(401).json({ error: 'Please sign in again.' });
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
function validConversationId(value) {
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id BIGSERIAL PRIMARY KEY,
      username TEXT NOT NULL,
      invite_code TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at BIGINT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS users_username_ci_unique ON users (LOWER(username));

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
      created_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages (conversation_id, id);
    CREATE INDEX IF NOT EXISTS idx_participants_user ON participants (user_id);
  `);
  console.log('PostgreSQL schema is ready.');
}

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, service: 'afterdark', database: 'connected' });
  } catch (error) {
    console.error('Health check database error:', error);
    res.status(503).json({ ok: false, service: 'afterdark', database: 'unavailable' });
  }
});

app.post('/api/auth/register', async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!validUsername(username)) {
    return res.status(400).json({ error: 'Username must be 3–24 characters: letters, numbers or underscores.' });
  }
  if (password.length < 10 || password.length > 128) {
    return res.status(400).json({ error: 'Password must be between 10 and 128 characters.' });
  }
  try {
    const passwordHash = await bcrypt.hash(password, 12);
    // Retry an extraordinarily unlikely invitation-code collision.
    for (let attempt = 0; attempt < 4; attempt++) {
      const inviteCode = makeInviteCode();
      try {
        const result = await pool.query(
          `INSERT INTO users (username, invite_code, password_hash, created_at)
           VALUES ($1, $2, $3, $4)
           RETURNING id, username, invite_code`,
          [username, inviteCode, passwordHash, Date.now()]
        );
        const user = result.rows[0];
        return res.status(201).json({ token: signToken(user), user: publicUser(user) });
      } catch (error) {
        if (error.code === '23505' && error.constraint === 'users_username_ci_unique') {
          return res.status(409).json({ error: 'That username is already taken.' });
        }
        if (error.code === '23505' && error.constraint === 'users_invite_code_key') continue;
        throw error;
      }
    }
    return res.status(500).json({ error: 'Could not generate an invitation ID. Please try again.' });
  } catch (error) {
    console.error('Registration error:', error);
    res.status(500).json({ error: 'Could not create account.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  try {
    const result = await pool.query('SELECT * FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1', [username]);
    const user = result.rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: 'Incorrect username or password.' });
    }
    res.json({ token: signToken(user), user: publicUser(user) });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Could not sign in.' });
  }
});

app.get('/api/me', auth, (req, res) => res.json({ user: publicUser(req.user) }));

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
    res.json({ user: publicUser(user) });
  } catch (error) {
    console.error('Invitation lookup error:', error);
    res.status(500).json({ error: 'Could not look up that invitation ID.' });
  }
});

app.get('/api/users/:username', auth, async (req, res) => {
  try {
    const username = String(req.params.username || '').trim();
    const result = await pool.query(
      'SELECT id, username, invite_code FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1', [username]
    );
    const user = result.rows[0];
    if (!user || Number(user.id) === Number(req.user.id)) return res.status(404).json({ error: 'User not found.' });
    res.json({ user: publicUser(user) });
  } catch (error) {
    console.error('User lookup error:', error);
    res.status(500).json({ error: 'Could not look up user.' });
  }
});

app.post('/api/conversations', auth, async (req, res) => {
  const inviteCode = String(req.body.inviteCode || '').trim().toUpperCase();
  const username = String(req.body.username || '').trim();
  const client = await pool.connect();
  try {
    const lookup = inviteCode
      ? await client.query('SELECT id, username, invite_code FROM users WHERE UPPER(invite_code) = $1 LIMIT 1', [inviteCode])
      : await client.query('SELECT id, username, invite_code FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1', [username]);
    const other = lookup.rows[0];
    if (!other || Number(other.id) === Number(req.user.id)) {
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
        'INSERT INTO participants (conversation_id, user_id) VALUES ($1, $2), ($1, $3) ON CONFLICT DO NOTHING',
        [conversationId, ids[0], ids[1]]
      );
    } else {
      const existing = await client.query('SELECT id FROM conversations WHERE pair_key = $1', [pairKey]);
      conversationId = Number(existing.rows[0].id);
    }
    await client.query('COMMIT');
    res.status(201).json({ conversation: { id: conversationId, user: publicUser(other) } });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Create conversation error:', error);
    res.status(500).json({ error: 'Could not create conversation.' });
  } finally {
    client.release();
  }
});

app.get('/api/conversations', auth, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT c.id, c.created_at,
        u.id AS other_id, u.username AS other_username,
        (SELECT body FROM messages m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1) AS last_body,
        (SELECT created_at FROM messages m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1) AS last_time,
        (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id AND m.sender_id <> $1) AS unread_count
      FROM conversations c
      JOIN participants mine ON mine.conversation_id = c.id AND mine.user_id = $1
      JOIN participants theirs ON theirs.conversation_id = c.id AND theirs.user_id <> $1
      JOIN users u ON u.id = theirs.user_id
      ORDER BY COALESCE(
        (SELECT created_at FROM messages m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1),
        c.created_at
      ) DESC
    `, [req.user.id]);
    res.json({ conversations: result.rows.map(row => ({
      id: Number(row.id), createdAt: Number(row.created_at),
      user: { id: Number(row.other_id), username: row.other_username },
      lastMessage: row.last_body, lastMessageAt: row.last_time == null ? null : Number(row.last_time),
      unreadCount: Number(row.unread_count)
    })) });
  } catch (error) {
    console.error('Load conversations error:', error);
    res.status(500).json({ error: 'Could not load conversations.' });
  }
});

app.get('/api/conversations/:id/messages', auth, async (req, res) => {
  const id = validConversationId(req.params.id);
  try {
    if (!id || !(await isParticipant(id, req.user.id))) return res.status(404).json({ error: 'Conversation not found.' });
    const result = await pool.query(
      `SELECT id, conversation_id AS "conversationId", sender_id AS "senderId", body, created_at AS "createdAt"
       FROM messages WHERE conversation_id = $1 ORDER BY id ASC`, [id]
    );
    res.json({ messages: result.rows.map(row => ({ ...row, id: Number(row.id), conversationId: Number(row.conversationId), senderId: Number(row.senderId), createdAt: Number(row.createdAt) })) });
  } catch (error) {
    console.error('Load messages error:', error);
    res.status(500).json({ error: 'Could not load messages.' });
  }
});

app.post('/api/conversations/:id/read', auth, async (req, res) => {
  const id = validConversationId(req.params.id);
  try {
    if (!id || !(await isParticipant(id, req.user.id))) return res.status(404).json({ error: 'Conversation not found.' });
    // Only delete messages sent by the other participant. RETURNING gives both clients
    // the exact message IDs removed from persistent storage.
    const deleted = await pool.query(
      'DELETE FROM messages WHERE conversation_id = $1 AND sender_id <> $2 RETURNING id',
      [id, req.user.id]
    );
    const ids = deleted.rows.map(row => Number(row.id));
    if (ids.length) {
      const other = await getOtherParticipant(id, req.user.id);
      const payload = { conversationId: id, messageIds: ids };
      io.to(`user:${req.user.id}`).emit('messages:disappear', payload);
      if (other) io.to(`user:${other.id}`).emit('messages:disappear', payload);
    }
    res.json({ removed: ids.length });
  } catch (error) {
    console.error('Read/delete messages error:', error);
    res.status(500).json({ error: 'Could not mark messages as read.' });
  }
});

io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth && socket.handshake.auth.token;
    const payload = jwt.verify(token, JWT_SECRET);
    const result = await pool.query(
      'SELECT id, username, invite_code FROM users WHERE id = $1', [Number(payload.sub)]
    );
    if (!result.rowCount) return next(new Error('Unauthorized'));
    socket.user = result.rows[0];
    next();
  } catch {
    next(new Error('Unauthorized'));
  }
});

io.on('connection', socket => {
  const user = socket.user;
  const room = `user:${user.id}`;
  socket.join(room);
  io.emit('presence:update', { userId: Number(user.id), username: user.username, online: true });

  socket.on('message:send', async (payload, ack = () => {}) => {
    try {
      const conversationId = validConversationId(payload && payload.conversationId);
      const body = String(payload && payload.body || '').trim();
      if (!conversationId || !body || body.length > 2000 || !(await isParticipant(conversationId, user.id))) {
        return ack({ ok: false, error: 'Message could not be sent.' });
      }
      const inserted = await pool.query(
        `INSERT INTO messages (conversation_id, sender_id, body, created_at)
         VALUES ($1, $2, $3, $4)
         RETURNING id, conversation_id, sender_id, body, created_at`,
        [conversationId, user.id, body, Date.now()]
      );
      const row = inserted.rows[0];
      const message = {
        id: Number(row.id), conversationId: Number(row.conversation_id),
        senderId: Number(row.sender_id), body: row.body, createdAt: Number(row.created_at)
      };
      const recipient = await getOtherParticipant(conversationId, user.id);
      io.to(room).emit('message:new', message);
      if (recipient) io.to(`user:${recipient.id}`).emit('message:new', message);
      ack({ ok: true, message });
    } catch (error) {
      console.error('Send message error:', error);
      ack({ ok: false, error: 'Message could not be sent.' });
    }
  });

  socket.on('disconnect', async () => {
    // Keep a user marked online while any of their browser tabs remain connected.
    const sockets = await io.in(room).fetchSockets().catch(() => []);
    if (sockets.length === 0) {
      io.emit('presence:update', { userId: Number(user.id), username: user.username, online: false });
    }
  });
});

// The same service can serve the frontend during local development.
app.use(express.static(require('path').join(__dirname, '..', 'frontend')));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(require('path').join(__dirname, '..', 'frontend', 'index.html'));
});
app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: 'Unexpected server error.' });
});

async function start() {
  await initializeDatabase();
  server.listen(PORT, () => console.log(`Afterdark listening on port ${PORT}`));
}
start().catch(error => {
  console.error('Could not start Afterdark:', error);
  process.exit(1);
});

async function shutdown() {
  console.log('Shutting down Afterdark...');
  server.close(() => {});
  await pool.end().catch(() => {});
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
