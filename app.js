(() => {
  const API_BASE = window.AFTERDARK_API || '';
  const SITE = window.AFTERDARK_SITE || './';
  // Set by the Android, iPhone and Windows apps. It is null on the website.
  const native = window.AfterdarkNative || null;
  const session = {
    load: async () => native ? native.loadToken() : localStorage.getItem('afterdark-token'),
    save: async token => native ? native.saveToken(token) : localStorage.setItem('afterdark-token', token),
    clear: async () => native ? native.clearToken() : localStorage.removeItem('afterdark-token')
  };
  const $ = id => document.getElementById(id);
  const state = { token: null, user: null, socket: null, conversations: [], currentId: null, currentUser: null, readTimer: null, toastTimer: null, authMode: 'login', wasConnected: false, deviceId: null, pendingConversation: null };
  const api = async (path, options = {}) => {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    const response = await fetch(`${API_BASE}/api${path}`, { ...options, headers });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) { if (response.status === 401 && path !== '/auth/login' && path !== '/auth/register') signOut(false); const error = new Error(data.error || 'Request failed.'); error.status = response.status; throw error; }
    return data;
  };
  // A closed Windows app keeps running in the tray, where document.hidden is not reliable.
  const isHidden = () => document.hidden || Boolean(native?.isHidden?.());
  const escapeHTML = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const initials = name => name.trim().split(/\s+/).slice(0,2).map(x => x[0] || '').join('').toUpperCase() || '?';
  const timeLabel = stamp => { const d = new Date(stamp), now = new Date(); return d.toDateString() === now.toDateString() ? d.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}) : d.toLocaleDateString([], {month:'short',day:'numeric'}); };
  function toast(message) { $('toast').textContent = message; $('toast').classList.add('show'); clearTimeout(state.toastTimer); state.toastTimer = setTimeout(() => $('toast').classList.remove('show'), 2200); }
  function showView(id) { document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === id)); $('bottomNav').hidden = !state.user || id === 'chatView'; $('topActions').hidden = !state.user || id === 'chatView'; document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.view === id)); }
  function authMode(mode) { state.authMode = mode; const login = mode === 'login'; $('authHeading').textContent = login ? 'Sign in' : 'Create account'; $('authDescription').textContent = login ? 'Enter your account details.' : 'Choose a username and password.'; $('authSubmit').textContent = login ? 'Sign in' : 'Create account'; $('authPassword').autocomplete = login ? 'current-password' : 'new-password'; $('authSwitchText').textContent = login ? 'New here?' : 'Already registered?'; $('authSwitch').textContent = login ? 'Create an account' : 'Sign in'; $('authLegal').hidden = login; $('authError').textContent = ''; }
  async function submitAuth(event) { event.preventDefault(); $('authError').textContent = ''; const username = $('authUsername').value.trim(), password = $('authPassword').value; try { const result = await api(`/auth/${state.authMode === 'login' ? 'login' : 'register'}`, { method:'POST', body:JSON.stringify({username,password}) }); state.token = result.token; state.user = result.user; await session.save(state.token); $('authPassword').value = ''; await enterApp(); } catch (e) { $('authError').textContent = e.message; } }
  async function enterApp() { $('accountName').textContent = `@${state.user.username}`; $('inviteCode').textContent = state.user.inviteCode || 'Unavailable'; showView('inboxView'); connectSocket(); await loadConversations(); setUpNotifications(false); if (state.pendingConversation) openFromNotification(state.pendingConversation); }
  function connectSocket() { if (state.socket) state.socket.disconnect(); state.wasConnected = false; state.socket = io(API_BASE || undefined, { auth:{token:state.token} }); state.socket.on('connect', () => { if (state.wasConnected) refresh(); state.wasConnected = true; }); state.socket.on('connect_error', handleConnectError); state.socket.on('conversation:removed', payload => { if (state.currentId === payload.conversationId) { leaveChat(); toast('This conversation is no longer available.'); } loadConversations(); }); state.socket.on('message:new', message => { const conversation = state.conversations.find(c => c.id === message.conversationId); notifyDesktop(message); if (!conversation) { loadConversations(); return; } conversation.lastMessage = message.body; conversation.lastMessageSensitive = message.sensitive && message.senderId !== state.user.id; conversation.lastMessageAt = message.createdAt; if (state.currentId === message.conversationId) { appendMessage(message); scheduleRead(); } else { conversation.unreadCount = (conversation.unreadCount || 0) + (message.senderId === state.user.id ? 0 : 1); } renderConversations(); }); state.socket.on('messages:read', payload => { if (state.currentId === payload.conversationId) applyMessageDeadlines(payload.messages); }); state.socket.on('messages:disappear', payload => { if (state.currentId === payload.conversationId) { const ids = new Set(payload.messageIds.map(Number)); document.querySelectorAll('.message-row[data-message-id]').forEach(row => { if (ids.has(Number(row.dataset.messageId))) dissolveMessage(row); }); } loadConversations(); }); state.socket.on('presence:update', p => { if (state.currentUser && state.currentUser.id === p.userId) $('chatState').textContent = p.online ? 'Online' : 'Offline'; }); }
  async function loadConversations() { try { const result = await api('/conversations'); state.conversations = result.conversations; renderConversations(); } catch (e) { toast(e.message); } }
  function renderConversations() { const q = $('search').value.trim().toLowerCase(); const list = state.conversations.filter(c => c.user.username.toLowerCase().includes(q)); $('chatCount').textContent = `${state.conversations.length} conversation${state.conversations.length === 1 ? '' : 's'}`; if (!list.length) { $('conversationList').innerHTML = `<div class="empty">${q ? 'No matching conversations.' : 'No conversations yet.'}</div>`; return; } $('conversationList').innerHTML = list.map(c => `<button class="conversation" data-id="${c.id}"><div class="avatar">${escapeHTML(initials(c.user.username))}</div><div class="conv-main"><div class="conv-top"><span class="conv-name">${escapeHTML(c.user.username)}</span><span class="conv-time">${c.lastMessageAt ? timeLabel(c.lastMessageAt) : ''}</span></div><div class="conv-preview">${c.lastMessageSensitive ? 'Hidden message' : c.lastMessage ? escapeHTML(c.lastMessage) : 'No messages yet'}</div></div>${c.unreadCount ? '<span class="unread"></span>' : ''}</button>`).join(''); $('conversationList').querySelectorAll('.conversation').forEach(button => button.addEventListener('click', () => openConversation(Number(button.dataset.id)))); }
  async function openConversation(id) { clearTimeout(state.readTimer); state.currentId = id; const conversation = state.conversations.find(c => c.id === id); if (!conversation) return; state.currentUser = conversation.user; $('chatName').textContent = conversation.user.username; $('chatAvatar').textContent = initials(conversation.user.username); $('chatState').textContent = 'Private conversation'; showView('chatView'); $('messages').innerHTML = '<div class="empty">Loading…</div>'; try { const result = await api(`/conversations/${id}/messages`); if (state.currentId !== id) return; renderMessages(result.messages); conversation.unreadCount = 0; scheduleRead(); native?.clearNotifications(); setUpNotifications(true); } catch (e) { toast(e.message); } }
  function renderMessages(messages) { $('messages').innerHTML = messages.length ? messages.map(messageHTML).join('') : '<div class="empty">No messages yet.</div>'; $('messages').scrollTop = $('messages').scrollHeight; }
  function messageHTML(m) {
    const mine = m.senderId === state.user.id;
    const lifespan = Number(m.lifespanSeconds || 30);
    const countdown = m.expiresAt ? `<div class="message-countdown" data-expires-at="${Number(m.expiresAt)}" data-lifespan="${lifespan}"><div class="countdown-top"><span class="countdown-label">${lifespan}s remaining</span><span class="countdown-value">${lifespan}s</span></div><div class="countdown-track"><div class="countdown-fill"></div></div></div>` : `<div class="message-countdown waiting" data-lifespan="${lifespan}"><div class="countdown-top"><span class="countdown-label">${mine ? 'Waiting for recipient' : 'Timer starts when opened'}</span><span class="countdown-value">${lifespan}s</span></div><div class="countdown-track"><div class="countdown-fill"></div></div></div>`;
    return `<div class="message-row ${mine ? 'mine' : ''} ${m.sensitive && !mine ? 'covered' : ''}" data-message-id="${m.id}"><div class="bubble">${escapeHTML(m.body)}</div>${m.sensitive && !mine ? '<button type="button" class="text-button reveal">May be offensive. Show message</button>' : ''}<div class="message-meta">${timeLabel(m.createdAt)}</div>${countdown}</div>`;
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
    if (!id || isHidden()) return;
    try {
      const result = await api(`/conversations/${id}/read`, { method:'POST', body:JSON.stringify({}) });
      if (state.currentId === id) applyMessageDeadlines(result.messages);
    } catch (e) { console.error(e); }
  }
  function scheduleRead() {
    clearTimeout(state.readTimer);
    if (!state.currentId || isHidden()) return;
    state.readTimer = setTimeout(() => markConversationRead(), 150);
  }
  function sendMessage(lifespanSeconds) { const body = $('messageInput').value.trim(); if (!body || !state.currentId || !state.socket?.connected) { if (body && !state.socket?.connected) toast('Reconnecting. Message not sent.'); return; } $('sendBtn').disabled = true; state.socket.emit('message:send', {conversationId:state.currentId,body,lifespanSeconds}, result => { $('sendBtn').disabled = false; if (!result?.ok) { toast(result?.error || 'Message not sent.'); return; } $('messageInput').value = ''; $('messageInput').style.height = '42px'; }); }
  function closeLifespanMenu() { const menu = $('lifespanMenu'); if (menu) menu.remove(); }
  function showLifespanMenu() {
    closeLifespanMenu();
    const menu = document.createElement('div');
    menu.id = 'lifespanMenu'; menu.className = 'lifespan-menu';
    menu.setAttribute('role','menu'); menu.setAttribute('aria-label','Message lifespan');
    menu.innerHTML = '<div class="lifespan-menu-title">Disappear after read</div>' + [5,10,15,30,45,60].map(seconds => `<button type="button" class="lifespan-option" data-seconds="${seconds}" role="menuitem">${seconds} seconds</button>`).join('');
    $('sendBtn').parentElement.appendChild(menu);
    menu.querySelectorAll('.lifespan-option').forEach(option => option.addEventListener('click', () => { const seconds = Number(option.dataset.seconds); closeLifespanMenu(); sendMessage(seconds); }));
  }
  function toggleLifespanMenu() { if ($('lifespanMenu')) closeLifespanMenu(); else showLifespanMenu(); }
  async function createConversation(event) { event.preventDefault(); $('newError').textContent = ''; const inviteCode = $('contactHandle').value.trim().toUpperCase(); try { const result = await api('/conversations', { method:'POST', body:JSON.stringify({inviteCode}) }); $('contactHandle').value = ''; await loadConversations(); await openConversation(result.conversation.id); } catch (e) { $('newError').textContent = e.message; } }
  function signOut(showMessage = true) { clearTimeout(state.readTimer); document.querySelectorAll('dialog[open]').forEach(d => d.close()); if (showMessage) removeDevice(); state.deviceId = null; native?.disableNotifications(); if (state.socket) state.socket.disconnect(); state.socket = null; state.token = null; state.user = null; state.currentId = null; state.currentUser = null; state.conversations = []; session.clear().catch(console.error); $('topActions').hidden = true; $('bottomNav').hidden = true; showView('authView'); authMode('login'); if (showMessage) toast('Signed out.'); }
  $('copyInvite').addEventListener('click', async () => { const code = state.user?.inviteCode; if (!code) return; try { await navigator.clipboard.writeText(code); toast('Invitation ID copied.'); } catch { toast('Could not access clipboard.'); } }); $('authForm').addEventListener('submit', submitAuth); $('authSwitch').addEventListener('click', () => authMode(state.authMode === 'login' ? 'register' : 'login')); $('newTop').addEventListener('click', () => { $('newError').textContent = ''; $('contactHandle').value = ''; showView('newView'); $('contactHandle').focus(); }); $('logoutTop').addEventListener('click', () => signOut()); $('settingsLogout').addEventListener('click', () => signOut()); $('backBtn').addEventListener('click', leaveChat); $('sendBtn').addEventListener('click', toggleLifespanMenu); document.addEventListener('pointerdown', event => { if (!event.target.closest('#lifespanMenu') && !event.target.closest('#sendBtn')) closeLifespanMenu(); }); document.addEventListener('keydown', event => { if (event.key === 'Escape') closeLifespanMenu(); }); $('messageInput').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); toggleLifespanMenu(); } }); $('messageInput').addEventListener('input', e => { e.target.style.height = '42px'; e.target.style.height = `${Math.min(e.target.scrollHeight,110)}px`; }); $('search').addEventListener('input', renderConversations); $('newForm').addEventListener('submit', createConversation); document.querySelectorAll('.nav-btn').forEach(button => button.addEventListener('click', () => { showView(button.dataset.view); if (button.dataset.view === 'settingsView') openSettings(); })); document.addEventListener('visibilitychange', () => { if (!document.hidden && state.currentId) scheduleRead(); });

  // Fetch everything again after a dropped connection, so nothing sent meanwhile is missed.
  async function refresh() {
    await loadConversations();
    const id = state.currentId;
    if (!id) return;
    try {
      const result = await api(`/conversations/${id}/messages`);
      if (state.currentId !== id) return;
      renderMessages(result.messages);
      scheduleRead();
    } catch (e) { console.error(e); }
  }
  function handleConnectError() {
    toast('Live connection unavailable. Reconnecting…');
    // Socket.IO stops retrying when the server refuses the session, so check it here.
    if (!state.socket || state.socket.active) return;
    const socket = state.socket;
    setTimeout(async () => {
      if (state.socket !== socket) return;
      try { await api('/me'); } catch { /* A 401 has already signed the user out. */ }
      if (state.socket === socket && !socket.connected) socket.connect();
    }, 3000);
  }
  function leaveChat() { clearTimeout(state.readTimer); $('chatMenu').hidden = true; closeLifespanMenu(); state.currentId = null; state.currentUser = null; showView('inboxView'); loadConversations(); }

  function notifyDesktop(message) {
    if (native?.notify && message.senderId !== state.user.id) native.notify(message.conversationId);
  }
  async function openFromNotification(id) {
    state.pendingConversation = id;
    if (!state.user) return;
    if (!state.conversations.some(c => c.id === id)) await loadConversations();
    state.pendingConversation = null;
    if (state.currentId !== id) await openConversation(id);
  }
  async function setUpNotifications(ask) {
    if (!native?.notificationStatus || !state.user) return;
    let status = await native.notificationStatus();
    if (status === 'prompt' && ask) status = await native.requestNotifications();
    if (status === 'granted') status = await native.enableNotifications();
    $('notifySetting').hidden = false;
    $('notifyBtn').hidden = status !== 'prompt';
    $('notifyText').textContent = {
      granted: 'On. Notifications never show who wrote or what they said.',
      denied: 'Off. Allow notifications for Afterdark in your phone’s settings.',
      unavailable: 'Not available on this device.'
    }[status] || 'Get a notification when a message arrives. It never shows who wrote or what they said.';
  }
  async function saveDevice(installationId) {
    if (!state.user) return;
    state.deviceId = installationId;
    try { await api('/devices', { method:'POST', body:JSON.stringify({ installationId, platform:native.platform }) }); } catch (e) { console.error(e); }
  }
  function removeDevice() {
    if (state.deviceId && state.token) api('/devices/remove', { method:'POST', body:JSON.stringify({ installationId:state.deviceId }) }).catch(console.error);
  }

  async function openSettings() {
    try {
      const { blocked } = await api('/blocks');
      $('blockedEmpty').hidden = blocked.length > 0;
      $('blockedList').innerHTML = blocked.map(u => `<div class="blocked-row"><span>${escapeHTML(u.username)}</span><button type="button" class="text-button" data-unblock="${u.id}">Unblock</button></div>`).join('');
    } catch (e) { toast(e.message); }
  }
  async function blockCurrent() { await api('/blocks', { method:'POST', body:JSON.stringify({ conversationId:state.currentId }) }); }
  $('blockedList').addEventListener('click', async event => {
    const id = Number(event.target.dataset.unblock);
    if (!id) return;
    try { await api('/blocks/remove', { method:'POST', body:JSON.stringify({ userId:id }) }); toast('Unblocked.'); await openSettings(); await loadConversations(); } catch (e) { toast(e.message); }
  });
  $('chatMenuBtn').addEventListener('click', () => { $('chatMenu').hidden = !$('chatMenu').hidden; });
  document.addEventListener('pointerdown', event => { if (!event.target.closest('#chatMenu') && !event.target.closest('#chatMenuBtn')) $('chatMenu').hidden = true; });
  $('blockBtn').addEventListener('click', () => { $('chatMenu').hidden = true; $('blockTitle').textContent = `Block ${state.currentUser.username}?`; $('blockDialog').showModal(); });
  $('blockConfirm').addEventListener('click', async () => {
    try { await blockCurrent(); $('blockDialog').close(); leaveChat(); toast('Blocked.'); } catch (e) { $('blockDialog').close(); toast(e.message); }
  });
  $('reportBtn').addEventListener('click', () => { $('chatMenu').hidden = true; $('reportTitle').textContent = `Report ${state.currentUser.username}`; $('reportForm').reset(); $('reportError').textContent = ''; $('reportDialog').showModal(); });
  $('reportForm').addEventListener('submit', async event => {
    event.preventDefault();
    const block = $('reportBlock').checked;
    try {
      await api('/reports', { method:'POST', body:JSON.stringify({ conversationId:state.currentId, reason:$('reportReason').value, details:$('reportDetails').value }) });
      if (block) await blockCurrent();
      $('reportDialog').close();
      if (block) leaveChat();
      toast(block ? 'Report sent and person blocked.' : 'Report sent.');
    } catch (e) { $('reportError').textContent = e.message; }
  });
  $('deleteAccountBtn').addEventListener('click', () => { $('deleteForm').reset(); $('deleteError').textContent = ''; $('deleteDialog').showModal(); });
  $('deleteForm').addEventListener('submit', async event => {
    event.preventDefault();
    try { await api('/account/delete', { method:'POST', body:JSON.stringify({ password:$('deletePassword').value }) }); signOut(false); toast('Your account was deleted.'); } catch (e) { $('deleteError').textContent = e.message; }
  });
  document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()));
  $('messages').addEventListener('click', event => { if (event.target.closest('.reveal')) { event.target.closest('.message-row').classList.remove('covered'); event.target.closest('.reveal').remove(); } });
  $('notifyBtn').addEventListener('click', () => setUpNotifications(true));
  $('connectRetry').addEventListener('click', boot);
  document.querySelectorAll('[data-page]').forEach(link => {
    link.href = SITE + link.dataset.page;
    link.target = '_blank';
    link.rel = 'noopener';
    link.addEventListener('click', event => { if (native) { event.preventDefault(); native.openExternal(link.href); } });
  });

  if (native) {
    document.documentElement.classList.add('native', `native-${native.platform}`);
    native.onDeviceId?.(saveDevice);
    native.onOpenConversation(openFromNotification);
    native.onShown?.(() => { if (state.currentId) { native.clearNotifications(); scheduleRead(); } });
    // Android's back button. Returning false lets the app move to the background.
    native.onBack?.(() => {
      const dialog = document.querySelector('dialog[open]');
      if (dialog) { dialog.close(); return true; }
      if (!$('chatMenu').hidden) { $('chatMenu').hidden = true; return true; }
      if ($('lifespanMenu')) { closeLifespanMenu(); return true; }
      if (state.currentId) { leaveChat(); return true; }
      if (state.user && !$('inboxView').classList.contains('active')) { showView('inboxView'); return true; }
      return false;
    });
    // Phones cut the connection in the background without telling the page.
    let hiddenAt = 0;
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { hiddenAt = Date.now(); return; }
      if (state.currentId) native.clearNotifications();
      if (native.platform !== 'windows' && state.socket && Date.now() - hiddenAt > 15000) state.socket.disconnect().connect();
    });
  }

  function showConnecting(failed) {
    $('connectSpinner').hidden = failed;
    $('connectRetry').hidden = !failed;
    $('connectHeading').textContent = failed ? 'Can’t reach Afterdark' : 'Connecting…';
    $('connectText').textContent = failed ? 'Check your internet connection and try again.' : 'This can take up to a minute if the server was asleep.';
    showView('connectView');
  }
  async function boot() {
    showConnecting(false);
    try { state.token = await session.load(); } catch (e) { console.error(e); }
    if (!state.token) { showView('authView'); return; }
    try {
      const result = await api('/me');
      state.user = result.user;
      if (result.token) { state.token = result.token; await session.save(result.token); }
    } catch (e) {
      // Only a refused session signs the user out. Being offline doesn't.
      if (state.token) showConnecting(true);
      return;
    }
    await enterApp();
  }
  state.countdownInterval = setInterval(updateCountdowns, 250);
  boot();
})();
