// Connects the Afterdark interface to Android and iPhone features.
// Bundled into www/native.js by scripts/build-web.mjs.
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { Browser } from '@capacitor/browser';
import { FirebaseMessaging } from '@capacitor-firebase/messaging';
import { SecureStorage } from '@aparajita/capacitor-secure-storage';

const TOKEN_KEY = 'session-token';
const platform = Capacitor.getPlatform();
let deviceIdHandler = () => {};

FirebaseMessaging.addListener('registered', event => deviceIdHandler(event.installationId));

// Firebase can only register an iPhone after Apple has issued its push token.
const appleTokenReady = platform !== 'ios' ? Promise.resolve() : Promise.race([
  new Promise(resolve => FirebaseMessaging.addListener('apnsTokenReceived', resolve)),
  new Promise(resolve => setTimeout(resolve, 10000))
]);

if (platform === 'android') {
  FirebaseMessaging.createChannel({
    id: 'messages', name: 'Messages', description: 'New messages', importance: 4, visibility: 0
  }).catch(console.error);
}

async function permission(request) {
  try {
    const { receive } = request
      ? await FirebaseMessaging.requestPermissions()
      : await FirebaseMessaging.checkPermissions();
    return receive.startsWith('prompt') ? 'prompt' : receive;
  } catch (error) {
    console.error(error);
    return 'unavailable';
  }
}

window.AfterdarkNative = {
  platform,
  // The session is kept in the iPhone Keychain or encrypted with the Android Keystore.
  loadToken: () => SecureStorage.getItem(TOKEN_KEY),
  saveToken: token => SecureStorage.setItem(TOKEN_KEY, token),
  clearToken: () => SecureStorage.removeItem(TOKEN_KEY),

  notificationStatus: () => permission(false),
  requestNotifications: () => permission(true),
  async enableNotifications() {
    try {
      await appleTokenReady;
      await FirebaseMessaging.register();
      return 'granted';
    } catch (error) {
      // Expected when the app was built without a Firebase configuration file.
      console.error('Notifications are not available:', error);
      return 'unavailable';
    }
  },
  disableNotifications: () => { FirebaseMessaging.unregister().catch(() => {}); },
  clearNotifications: () => { FirebaseMessaging.removeAllDeliveredNotifications().catch(() => {}); },
  onDeviceId: handler => { deviceIdHandler = handler; },
  onOpenConversation: handler => {
    FirebaseMessaging.addListener('notificationActionPerformed', event => {
      const id = Number(event.notification?.data?.conversationId);
      if (id) handler(id);
    });
  },
  onBack: handler => { App.addListener('backButton', () => { if (!handler()) App.minimizeApp(); }); },
  openExternal: url => { Browser.open({ url }).catch(console.error); }
};
