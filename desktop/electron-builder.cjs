module.exports = {
  appId: 'com.mk.afterdark',
  productName: 'Afterdark',
  files: ['main.js', 'preload.js', 'assets/**', 'www/**', 'package.json'],
  win: { icon: 'build/icon.ico' },
  nsis: { oneClick: true, perMachine: false, artifactName: 'Afterdark-Setup-${version}.${ext}' },
  // Copy these three values from Partner Center > Product identity.
  appx: {
    identityName: process.env.MS_IDENTITY_NAME || 'Afterdark.Test',
    publisher: process.env.MS_PUBLISHER || 'CN=Afterdark-Test',
    publisherDisplayName: process.env.MS_PUBLISHER_DISPLAY_NAME || 'Afterdark',
    displayName: 'Afterdark',
    applicationId: 'Afterdark',
    backgroundColor: '#111016',
    languages: ['en-US'],
    artifactName: 'Afterdark-Store-${version}.${ext}'
  }
};
