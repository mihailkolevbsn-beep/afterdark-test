require('dotenv').config();
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const Database = require('better-sqlite3');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT || 3000);
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET || JWT_SECRET.length < 32) {
  console.error('Set JWT_SECRET in .env to a random string of at least 32 characters.');
  process.exit(1);
}

const dbFile = path.resolve(process.env.DATABASE_FILE || './data/afterdark.sqlite');
fs.mkdirSync(path.dirname(dbFile), { recursive: true });
const db = new Database(dbFile);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    invite_code TEXT UNIQUE,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS conversations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    pair_key TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS participants (
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY (conversation_id, user_id)
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, id);
  CREATE INDEX IF NOT EXISTS idx_participants_user ON participants(user_id);
`);

// Upgrade databases created by earlier Afterdark versions.
const userColumns = db.prepare('PRAGMA table_info(users)').all().map(column => column.name);
if (!userColumns.includes('invite_code')) db.exec('ALTER TABLE users ADD COLUMN invite_code TEXT');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_invite_code ON users(invite_code)');
const inviteAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeInviteCode() {
  let code;
  do {
    const bytes = crypto.randomBytes(8);
    const chars = [...bytes].map(byte => inviteAlphabet[byte % inviteAlphabet.length]);
    code = `AD-${chars.slice(0,4).join('')}-${chars.slice(4).join('')}`;
  } while (db.prepare('SELECT 1 FROM users WHERE invite_code=?').get(code));
  return code;
}
for (const row of db.prepare("SELECT id FROM users WHERE invite_code IS NULL OR invite_code = ''").all()) {
  db.prepare('UPDATE users SET invite_code=? WHERE id=?').run(makeInviteCode(), row.id);
}

const app = express();
const server = http.createServer(app);
const configuredOrigins = (process.env.CLIENT_ORIGIN || '').split(',').map(value => value.trim()).filter(Boolean);
const originAllowed = (origin, callback) => {
  if (!origin || configuredOrigins.length === 0 || configuredOrigins.includes(origin)) return callback(null, true);
  return callback(new Error('Origin is not allowed by CORS.'));
};
const io = new Server(server, { cors: { origin: originAllowed, credentials: true } });
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: originAllowed, credentials: true }));
app.use(express.json({ limit: '12kb' }));
app.use('/api/auth', rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false }));

const publicUser = u => ({ id: u.id, username: u.username, inviteCode: u.invite_code || u.inviteCode });
function signToken(user) { return jwt.sign({ sub: String(user.id), username: user.username }, JWT_SECRET, { expiresIn: '7d' }); }
function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  try {
    if (!token) throw new Error('Missing token');
    const payload = jwt.verify(token, JWT_SECRET);
    const user = db.prepare('SELECT id, username, invite_code FROM users WHERE id = ?').get(Number(payload.sub));
    if (!user) throw new Error('Unknown user');
    req.user = user;
    next();
  } catch { res.status(401).json({ error: 'Please sign in again.' }); }
}
function isParticipant(conversationId, userId) {
  return !!db.prepare('SELECT 1 FROM participants WHERE conversation_id = ? AND user_id = ?').get(conversationId, userId);
}
function getOtherParticipant(conversationId, userId) {
  return db.prepare(`SELECT u.id, u.username FROM participants p JOIN users u ON u.id=p.user_id WHERE p.conversation_id=? AND p.user_id<>?`).get(conversationId, userId);
}
function validUsername(value) { return typeof value === 'string' && /^[a-zA-Z0-9_]{3,24}$/.test(value); }

app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'afterdark' }));
app.post('/api/auth/register', async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  if (!validUsername(username)) return res.status(400).json({ error: 'Username must be 3–24 characters: letters, numbers or underscores.' });
  if (password.length < 10 || password.length > 128) return res.status(400).json({ error: 'Password must be between 10 and 128 characters.' });
  try {
    const hash = await bcrypt.hash(password, 12);
    const inviteCode = makeInviteCode();
    const result = db.prepare('INSERT INTO users (username,invite_code,password_hash,created_at) VALUES (?,?,?,?)').run(username, inviteCode, hash, Date.now());
    const user = db.prepare('SELECT id,username,invite_code FROM users WHERE id=?').get(result.lastInsertRowid);
    res.status(201).json({ token: signToken(user), user: publicUser(user) });
  } catch (e) {
    if (String(e.code).includes('SQLITE_CONSTRAINT')) return res.status(409).json({ error: 'That username is already taken.' });
    res.status(500).json({ error: 'Could not create account.' });
  }
});
app.post('/api/auth/login', async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const user = db.prepare('SELECT * FROM users WHERE username=? COLLATE NOCASE').get(username);
  if (!user || !(await bcrypt.compare(password, user.password_hash))) return res.status(401).json({ error: 'Incorrect username or password.' });
  res.json({ token: signToken(user), user: publicUser(user) });
});
app.get('/api/me', auth, (req, res) => res.json({ user: publicUser(req.user) }));

app.get('/api/users/by-code/:code', auth, (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const user = db.prepare('SELECT id,username,invite_code FROM users WHERE invite_code=? COLLATE NOCASE').get(code);
  if (!user || user.id === req.user.id) return res.status(404).json({ error: 'No account was found for that invitation ID.' });
  res.json({ user: publicUser(user) });
});

app.get('/api/users/:username', auth, (req, res) => {
  const username = String(req.params.username || '').trim();
  const user = db.prepare('SELECT id,username FROM users WHERE username=? COLLATE NOCASE').get(username);
  if (!user || user.id === req.user.id) return res.status(404).json({ error: 'User not found.' });
  res.json({ user: publicUser(user) });
});

app.post('/api/conversations', auth, (req, res) => {
  const inviteCode = String(req.body.inviteCode || '').trim().toUpperCase();
  const username = String(req.body.username || '').trim();
  const other = inviteCode
    ? db.prepare('SELECT id,username,invite_code FROM users WHERE invite_code=? COLLATE NOCASE').get(inviteCode)
    : db.prepare('SELECT id,username,invite_code FROM users WHERE username=? COLLATE NOCASE').get(username);
  if (!other || other.id === req.user.id) return res.status(404).json({ error: 'No account was found for that invitation ID.' });
  const ids = [req.user.id, other.id].sort((a,b) => a-b);
  const pairKey = ids.join(':');
  const create = db.transaction(() => {
    let conversation = db.prepare('SELECT id FROM conversations WHERE pair_key=?').get(pairKey);
    if (!conversation) {
      const result = db.prepare('INSERT INTO conversations (pair_key,created_at) VALUES (?,?)').run(pairKey, Date.now());
      const id = Number(result.lastInsertRowid);
      const add = db.prepare('INSERT INTO participants (conversation_id,user_id) VALUES (?,?)');
      ids.forEach(userId => add.run(id, userId));
      conversation = { id };
    }
    return conversation;
  });
  const conversation = create();
  res.status(201).json({ conversation: { id: conversation.id, user: publicUser(other) } });
});

app.get('/api/conversations', auth, (req, res) => {
  const rows = db.prepare(`
    SELECT c.id, c.created_at, u.id AS other_id, u.username AS other_username,
      (SELECT body FROM messages m WHERE m.conversation_id=c.id ORDER BY m.id DESC LIMIT 1) AS last_body,
      (SELECT created_at FROM messages m WHERE m.conversation_id=c.id ORDER BY m.id DESC LIMIT 1) AS last_time,
      (SELECT COUNT(*) FROM messages m WHERE m.conversation_id=c.id AND m.sender_id<>?) AS unread_count
    FROM conversations c
    JOIN participants mine ON mine.conversation_id=c.id AND mine.user_id=?
    JOIN participants theirs ON theirs.conversation_id=c.id AND theirs.user_id<>?
    JOIN users u ON u.id=theirs.user_id
    ORDER BY COALESCE(last_time,c.created_at) DESC
  `).all(req.user.id, req.user.id, req.user.id);
  res.json({ conversations: rows.map(r => ({ id:r.id, createdAt:r.created_at, user:{id:r.other_id,username:r.other_username}, lastMessage:r.last_body, lastMessageAt:r.last_time, unreadCount:r.unread_count })) });
});

app.get('/api/conversations/:id/messages', auth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || !isParticipant(id, req.user.id)) return res.status(404).json({ error: 'Conversation not found.' });
  const messages = db.prepare('SELECT id,conversation_id AS conversationId,sender_id AS senderId,body,created_at AS createdAt FROM messages WHERE conversation_id=? ORDER BY id ASC').all(id);
  res.json({ messages });
});

app.post('/api/conversations/:id/read', auth, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || !isParticipant(id, req.user.id)) return res.status(404).json({ error: 'Conversation not found.' });
  const ids = db.prepare('SELECT id FROM messages WHERE conversation_id=? AND sender_id<>?').all(id, req.user.id).map(m => m.id);
  if (ids.length) {
    const remove = db.transaction(() => db.prepare('DELETE FROM messages WHERE conversation_id=? AND sender_id<>?').run(id, req.user.id));
    remove();
    const other = getOtherParticipant(id, req.user.id);
    const payload = { conversationId:id, messageIds:ids };
    io.to(`user:${req.user.id}`).emit('messages:disappear', payload);
    if (other) io.to(`user:${other.id}`).emit('messages:disappear', payload);
  }
  res.json({ removed: ids.length });
});

io.use((socket, next) => {
  try {
    const token = socket.handshake.auth && socket.handshake.auth.token;
    const payload = jwt.verify(token, JWT_SECRET);
    const user = db.prepare('SELECT id,username,invite_code FROM users WHERE id=?').get(Number(payload.sub));
    if (!user) return next(new Error('Unauthorized'));
    socket.user = user;
    next();
  } catch { next(new Error('Unauthorized')); }
});
io.on('connection', socket => {
  const user = socket.user;
  socket.join(`user:${user.id}`);
  socket.broadcast.emit('presence:update', { userId:user.id, username:user.username, online:true });
  socket.on('message:send', (payload, ack = () => {}) => {
    try {
      const conversationId = Number(payload && payload.conversationId);
      const body = String(payload && payload.body || '').trim();
      if (!Number.isSafeInteger(conversationId) || !body || body.length > 2000 || !isParticipant(conversationId,user.id)) return ack({ ok:false, error:'Message could not be sent.' });
      const result = db.prepare('INSERT INTO messages (conversation_id,sender_id,body,created_at) VALUES (?,?,?,?)').run(conversationId,user.id,body,Date.now());
      const message = { id:Number(result.lastInsertRowid), conversationId, senderId:user.id, body, createdAt:Date.now() };
      const recipient = getOtherParticipant(conversationId,user.id);
      io.to(`user:${user.id}`).emit('message:new', message);
      if (recipient) io.to(`user:${recipient.id}`).emit('message:new', message);
      ack({ ok:true, message });
    } catch { ack({ ok:false, error:'Message could not be sent.' }); }
  });
  socket.on('disconnect', () => socket.broadcast.emit('presence:update', { userId:user.id, username:user.username, online:false }));
});

// Serve the frontend from the same origin. The frontend can also be hosted separately by setting API_BASE.
app.use(express.static(path.join(__dirname, '..', 'frontend')));
app.get('*', (req,res,next) => {
  if (req.path.startsWith('/api/')) return next();
  res.sendFile(path.join(__dirname, '..', 'frontend', 'index.html'));
});
app.use((err,_req,res,_next) => { console.error(err); res.status(500).json({ error:'Unexpected server error.' }); });

server.listen(PORT, () => console.log(`Afterdark listening on http://localhost:${PORT}`));
