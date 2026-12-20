(() => {
  const API_BASE = window.AFTERDARK_API || '';
  const $ = id => document.getElementById(id);
  const state = { token: localStorage.getItem('afterdark-token'), user: null, socket: null, conversations: [], currentId: null, currentUser: null, readTimer: null, toastTimer: null, authMode: 'login', pressTimer: null, longPressOpened: false, pointerDown: false };
  const api = async (path, options = {}) => {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    const response = await fetch(`${API_BASE}/api${path}`, { ...options, headers });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) { if (response.status === 401 && path !== '/auth/login' && path !== '/auth/register') signOut(false); throw new Error(data.error || 'Request failed.'); }
    return data;
  };
  const escapeHTML = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const initials = name => name.trim().split(/\s+/).slice(0,2).map(x => x[0] || '').join('').toUpperCase() || '?';
  const timeLabel = stamp => { const d = new Date(stamp), now = new Date(); return d.toDateString() === now.toDateString() ? d.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}) : d.toLocaleDateString([], {month:'short',day:'numeric'}); };
  function toast(message) { $('toast').textContent = message; $('toast').classList.add('show'); clearTimeout(state.toastTimer); state.toastTimer = setTimeout(() => $('toast').classList.remove('show'), 2200); }
  function showView(id) { document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === id)); $('bottomNav').hidden = !state.user || id === 'chatView'; $('topActions').hidden = !state.user || id === 'chatView'; document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.view === id)); }
  function authMode(mode) { state.authMode = mode; const login = mode === 'login'; $('authHeading').textContent = login ? 'Sign in' : 'Create account'; $('authDescription').textContent = login ? 'Enter your account details.' : 'Choose a username and password.'; $('authSubmit').textContent = login ? 'Sign in' : 'Create account'; $('authPassword').autocomplete = login ? 'current-password' : 'new-password'; $('authSwitchText').textContent = login ? 'New here?' : 'Already registered?'; $('authSwitch').textContent = login ? 'Create an account' : 'Sign in'; $('authError').textContent = ''; }
  async function submitAuth(event) { event.preventDefault(); $('authError').textContent = ''; const username = $('authUsername').value.trim(), password = $('authPassword').value; try { const result = await api(`/auth/${state.authMode === 'login' ? 'login' : 'register'}`, { method:'POST', body:JSON.stringify({username,password}) }); state.token = result.token; state.user = result.user; localStorage.setItem('afterdark-token', state.token); $('authPassword').value = ''; await enterApp(); } catch (e) { $('authError').textContent = e.message; } }
  async function enterApp() { $('accountName').textContent = `@${state.user.username}`; $('inviteCode').textContent = state.user.inviteCode || 'Unavailable'; showView('inboxView'); connectSocket(); await loadConversations(); }
  function connectSocket() { if (state.socket) state.socket.disconnect(); state.socket = io(API_BASE || undefined, { auth:{token:state.token} }); state.socket.on('connect_error', () => toast('Live connection unavailable. Reconnecting…')); state.socket.on('message:new', message => { const conversation = state.conversations.find(c => c.id === message.conversationId); if (!conversation) { loadConversations(); return; } conversation.lastMessage = message.body; conversation.lastMessageAt = message.createdAt; if (state.currentId === message.conversationId) { appendMessage(message); scheduleRead(); } else { conversation.unreadCount = (conversation.unreadCount || 0) + (message.senderId === state.user.id ? 0 : 1); } renderConversations(); }); state.socket.on('messages:read', payload => { if (state.currentId === payload.conversationId) applyMessageDeadlines(payload.messages); }); state.socket.on('messages:disappear', payload => { if (state.currentId === payload.conversationId) { const ids = new Set(payload.messageIds.map(Number)); document.querySelectorAll('.message-row[data-message-id]').forEach(row => { if (ids.has(Number(row.dataset.messageId))) dissolveMessage(row); }); } loadConversations(); }); state.socket.on('presence:update', p => { if (state.currentUser && state.currentUser.id === p.userId) $('chatState').textContent = p.online ? 'Online' : 'Offline'; }); }
  async function loadConversations() { try { const result = await api('/conversations'); state.conversations = result.conversations; renderConversations(); } catch (e) { toast(e.message); } }
  function renderConversations() { const q = $('search').value.trim().toLowerCase(); const list = state.conversations.filter(c => c.user.username.toLowerCase().includes(q)); $('chatCount').textContent = `${state.conversations.length} conversation${state.conversations.length === 1 ? '' : 's'}`; if (!list.length) { $('conversationList').innerHTML = `<div class="empty">${q ? 'No matching conversations.' : 'No conversations yet.'}</div>`; return; } $('conversationList').innerHTML = list.map(c => `<button class="conversation" data-id="${c.id}"><div class="avatar">${escapeHTML(initials(c.user.username))}</div><div class="conv-main"><div class="conv-top"><span class="conv-name">${escapeHTML(c.user.username)}</span><span class="conv-time">${c.lastMessageAt ? timeLabel(c.lastMessageAt) : ''}</span></div><div class="conv-preview">${c.lastMessage ? escapeHTML(c.lastMessage) : 'No messages yet'}</div></div>${c.unreadCount ? '<span class="unread"></span>' : ''}</button>`).join(''); $('conversationList').querySelectorAll('.conversation').forEach(button => button.addEventListener('click', () => openConversation(Number(button.dataset.id)))); }
  async function openConversation(id) { clearTimeout(state.readTimer); state.currentId = id; const conversation = state.conversations.find(c => c.id === id); if (!conversation) return; state.currentUser = conversation.user; $('chatName').textContent = conversation.user.username; $('chatAvatar').textContent = initials(conversation.user.username); $('chatState').textContent = 'Private conversation'; showView('chatView'); $('messages').innerHTML = '<div class="empty">Loading…</div>'; try { const result = await api(`/conversations/${id}/messages`); if (state.currentId !== id) return; renderMessages(result.messages); conversation.unreadCount = 0; scheduleRead(); } catch (e) { toast(e.message); } }
  function renderMessages(messages) { $('messages').innerHTML = messages.length ? messages.map(messageHTML).join('') : '<div class="empty">No messages yet.</div>'; $('messages').scrollTop = $('messages').scrollHeight; }
  function messageHTML(m) {
    const mine = m.senderId === state.user.id;
    const lifespan = Number(m.lifespanSeconds || 30);
    const countdown = m.expiresAt ? `<div class="message-countdown" data-expires-at="${Number(m.expiresAt)}" data-lifespan="${lifespan}"><div class="countdown-top"><span class="countdown-label">${lifespan}s remaining</span><span class="countdown-value">${lifespan}s</span></div><div class="countdown-track"><div class="countdown-fill"></div></div></div>` : `<div class="message-countdown waiting" data-lifespan="${lifespan}"><div class="countdown-top"><span class="countdown-label">${mine ? 'Waiting for recipient' : 'Timer starts when opened'}</span><span class="countdown-value">${lifespan}s</span></div><div class="countdown-track"><div class="countdown-fill"></div></div></div>`;
    return `<div class="message-row ${mine ? 'mine' : ''}" data-message-id="${m.id}"><div class="bubble">${escapeHTML(m.body)}</div><div class="message-meta">${timeLabel(m.createdAt)}</div>${countdown}</div>`;
  }
  function appendMessage(m) { if (document.querySelector(`[data-message-id="${m.id}"]`)) return; const empty = $('messages').querySelector('.empty'); if (empty) empty.remove(); $('messages').insertAdjacentHTML('beforeend', messageHTML(m)); $('messages').scrollTop = $('messages').scrollHeight; }
  function applyMessageDeadlines(messages) {
    for (const message of messages || []) {
      const row = document.querySelector(`[data-message-id="${Number(message.id)}"]`);
      if (!row) continue;
      let timer = row.querySelector('.message-countdown');
      if (!timer) {
        timer = document.createElement('div');
        timer.className = 'message-countdown';
        timer.innerHTML = '<div class="countdown-top"><span class="countdown-label">Timer running</span><span class="countdown-value"></span></div><div class="countdown-track"><div class="countdown-fill"></div></div>';
        timer.dataset.lifespan = String(Number(message.lifespanSeconds || 30));
        row.appendChild(timer);
      }
      timer.classList.remove('waiting');
      timer.dataset.expiresAt = String(Number(message.expiresAt));
      timer.dataset.lifespan = String(Number(message.lifespanSeconds || timer.dataset.lifespan || 30));
      updateCountdown(timer);
    }
  }
  function updateCountdown(timer) {
    const expiresAt = Number(timer.dataset.expiresAt);
    const remaining = Math.max(0, expiresAt - Date.now());
    const seconds = Math.ceil(remaining / 1000);
    const lifespan = Math.max(1, Number(timer.dataset.lifespan || 30));
    const fraction = Math.max(0, Math.min(1, remaining / (lifespan * 1000))); 
    const label = timer.querySelector('.countdown-label');
    const value = timer.querySelector('.countdown-value');
    const fill = timer.querySelector('.countdown-fill');
    if (label) label.textContent = `${seconds}s remaining`;
    if (value) value.textContent = `${seconds}s`;
    if (fill) fill.style.transform = `scaleX(${fraction})`;
    if (remaining <= 0) dissolveMessage(timer.closest('.message-row'));
  }
  function dissolveMessage(row) {
    if (!row || row.classList.contains('disintegrating')) return;
    row.classList.add('disintegrating');
    setTimeout(() => row.remove(), 760);
  }
  function updateCountdowns() {
    document.querySelectorAll('.message-countdown[data-expires-at]').forEach(updateCountdown);
  }
  async function markConversationRead() {
    const id = state.currentId;
    if (!id || document.hidden) return;
    try {
      const result = await api(`/conversations/${id}/read`, { method:'POST', body:JSON.stringify({}) });
      if (state.currentId === id) applyMessageDeadlines(result.messages);
    } catch (e) { console.error(e); }
  }
  function scheduleRead() {
    clearTimeout(state.readTimer);
    if (!state.currentId || document.hidden) return;
    state.readTimer = setTimeout(() => markConversationRead(), 150);
  }
  function sendMessage(lifespanSeconds = 30) { const body = $('messageInput').value.trim(); if (!body || !state.currentId || !state.socket?.connected) { if (body && !state.socket?.connected) toast('Reconnecting. Message not sent.'); return; } $('sendBtn').disabled = true; state.socket.emit('message:send', {conversationId:state.currentId,body,lifespanSeconds}, result => { $('sendBtn').disabled = false; if (!result?.ok) { toast(result?.error || 'Message not sent.'); return; } $('messageInput').value = ''; $('messageInput').style.height = '42px'; }); }
  function closeLifespanMenu() { const menu = $('lifespanMenu'); if (menu) menu.remove(); }
  function showLifespanMenu() {
    closeLifespanMenu();
    const menu = document.createElement('div');
    menu.id = 'lifespanMenu'; menu.className = 'lifespan-menu';
    menu.setAttribute('role','menu'); menu.setAttribute('aria-label','Message lifespan');
    menu.innerHTML = '<div class="lifespan-menu-title">Disappear after read</div>' + [10,15,45,60].map(seconds => `<button type="button" class="lifespan-option" data-seconds="${seconds}" role="menuitem">${seconds} seconds</button>`).join('');
    $('sendBtn').parentElement.appendChild(menu);
    menu.querySelectorAll('.lifespan-option').forEach(option => option.addEventListener('click', () => { const seconds = Number(option.dataset.seconds); closeLifespanMenu(); sendMessage(seconds); }));
  }
  function startSendPress(event) {
    if (event.button !== undefined && event.button !== 0) return;
    state.pointerDown = true; state.longPressOpened = false;
    clearTimeout(state.pressTimer);
    state.pressTimer = setTimeout(() => { if (!state.pointerDown) return; state.longPressOpened = true; showLifespanMenu(); }, 500);
  }
  function endSendPress() {
    if (!state.pointerDown) return;
    state.pointerDown = false; clearTimeout(state.pressTimer);
    if (!state.longPressOpened) sendMessage(30);
  }
  function cancelSendPress() { state.pointerDown = false; clearTimeout(state.pressTimer); }
  function keyboardSend(event) { if (event.detail === 0) { event.preventDefault(); sendMessage(30); } }
  async function createConversation(event) { event.preventDefault(); $('newError').textContent = ''; const inviteCode = $('contactHandle').value.trim().toUpperCase(); try { const result = await api('/conversations', { method:'POST', body:JSON.stringify({inviteCode}) }); $('contactHandle').value = ''; await loadConversations(); await openConversation(result.conversation.id); } catch (e) { $('newError').textContent = e.message; } }
  function signOut(showMessage = true) { clearTimeout(state.readTimer); if (state.socket) state.socket.disconnect(); state.socket = null; state.token = null; state.user = null; state.currentId = null; state.currentUser = null; state.conversations = []; localStorage.removeItem('afterdark-token'); $('topActions').hidden = true; $('bottomNav').hidden = true; showView('authView'); authMode('login'); if (showMessage) toast('Signed out.'); }
  $('copyInvite').addEventListener('click', async () => { const code = state.user?.inviteCode; if (!code) return; try { await navigator.clipboard.writeText(code); toast('Invitation ID copied.'); } catch { toast('Could not access clipboard.'); } }); $('authForm').addEventListener('submit', submitAuth); $('authSwitch').addEventListener('click', () => authMode(state.authMode === 'login' ? 'register' : 'login')); $('newTop').addEventListener('click', () => { $('newError').textContent = ''; $('contactHandle').value = ''; showView('newView'); $('contactHandle').focus(); }); $('logoutTop').addEventListener('click', () => signOut()); $('settingsLogout').addEventListener('click', () => signOut()); $('backBtn').addEventListener('click', () => { clearTimeout(state.readTimer); state.currentId = null; state.currentUser = null; showView('inboxView'); loadConversations(); }); $('sendBtn').addEventListener('pointerdown', startSendPress); $('sendBtn').addEventListener('pointerup', endSendPress); $('sendBtn').addEventListener('pointerleave', cancelSendPress); $('sendBtn').addEventListener('pointercancel', cancelSendPress); $('sendBtn').addEventListener('click', keyboardSend); document.addEventListener('pointerdown', event => { if (!event.target.closest('#lifespanMenu') && !event.target.closest('#sendBtn')) closeLifespanMenu(); }); $('messageInput').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); } }); $('messageInput').addEventListener('input', e => { e.target.style.height = '42px'; e.target.style.height = `${Math.min(e.target.scrollHeight,110)}px`; }); $('search').addEventListener('input', renderConversations); $('newForm').addEventListener('submit', createConversation); document.querySelectorAll('.nav-btn').forEach(button => button.addEventListener('click', () => showView(button.dataset.view))); document.addEventListener('visibilitychange', () => { if (!document.hidden && state.currentId) scheduleRead(); });
  async function boot() { if (!state.token) { showView('authView'); return; } try { const result = await api('/me'); state.user = result.user; await enterApp(); } catch { signOut(false); } }
  state.countdownInterval = setInterval(updateCountdowns, 250);
  boot();
})();
