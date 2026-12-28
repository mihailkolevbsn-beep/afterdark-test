// Sends "you have a new message" notifications through Firebase Cloud Messaging.
// Nothing about the sender or the message text is ever included.
const jwt = require('jsonwebtoken');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

function parseServiceAccount(raw) {
  if (!raw) return null;
  try {
    const text = raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
    const account = JSON.parse(text);
    if (!account.project_id || !account.client_email || !account.private_key) throw new Error('missing fields');
    return account;
  } catch (error) {
    console.error('FIREBASE_SERVICE_ACCOUNT is not valid, so notifications are off:', error.message);
    return null;
  }
}

function buildMessage(installationId, conversationId) {
  const thread = `conversation-${conversationId}`;
  return {
    message: {
      fid: installationId,
      notification: { title: 'Afterdark', body: 'You have a new message' },
      data: { conversationId: String(conversationId) },
      android: { priority: 'HIGH', notification: { channel_id: 'messages', tag: thread } },
      apns: {
        headers: { 'apns-priority': '10', 'apns-collapse-id': thread },
        payload: { aps: { sound: 'default', 'thread-id': thread } }
      }
    }
  };
}

function createPush({ pool, serviceAccount, fetchImpl = fetch }) {
  const account = parseServiceAccount(serviceAccount);
  let cached = null;

  async function accessToken() {
    if (cached && cached.expiresAt > Date.now() + 60000) return cached.value;
    const assertion = jwt.sign({ scope: SCOPE }, account.private_key, {
      algorithm: 'RS256', issuer: account.client_email, audience: TOKEN_URL, expiresIn: '1h'
    });
    const response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }).toString(),
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error(`Google sign-in for notifications failed (${response.status}).`);
    const data = await response.json();
    cached = { value: data.access_token, expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000 };
    return cached.value;
  }

  async function notifyNewMessage(userId, conversationId) {
    if (!account) return;
    try {
      const devices = await pool.query('SELECT installation_id FROM push_devices WHERE user_id = $1', [userId]);
      if (!devices.rowCount) return;
      const token = await accessToken();
      await Promise.all(devices.rows.map(async ({ installation_id: id }) => {
        const response = await fetchImpl(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify(buildMessage(id, conversationId)),
          signal: AbortSignal.timeout(10000)
        });
        if (response.ok) return;
        const detail = await response.text().catch(() => '');
        if (response.status === 404 || detail.includes('UNREGISTERED')) {
          // The app was uninstalled or signed out on that device.
          await pool.query('DELETE FROM push_devices WHERE installation_id = $1', [id]);
        } else {
          console.error('Notification was not sent:', response.status, detail.slice(0, 300));
        }
      }));
    } catch (error) {
      console.error('Notification error:', error.message);
    }
  }

  return { enabled: Boolean(account), notifyNewMessage };
}

module.exports = { createPush, buildMessage };
