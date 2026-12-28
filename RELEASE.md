# Publishing the Afterdark apps

The Android, iPhone and Windows apps share the website's interface (`index.html`, `app.js`, `styles.css`) and talk to the same server. GitHub builds them, so you don't need a Mac or Android Studio.

Do the steps in this order. The apps can't sign in until step 1 is live.

## 1. Update the server and website

1. Merge these changes into `main`.
2. Wait until Render has redeployed `afterdark-test`. New database tables are added automatically and existing accounts are kept.
3. Check that <https://mihailkolevbsn-beep.github.io/afterdark-test/> still works.

## 2. Check your details

Read `privacy.html`, `terms.html`, `support.html` and `delete-account.html`. They are a starting point, not legal advice. They say that:

- Afterdark is run by an independent developer, reachable at support.afterdark.app@gmail.com. EU privacy law generally expects the operator to be named, so get advice on this before a public launch.
- Users must be at least 18.
- Reports are reviewed within 48 hours. Apple has told developers of similar apps to act within 24 hours, so aim for that.

**App ID:** `com.mk.afterdark` can't be changed after the first store upload. To use another one, change it now in `mobile/capacitor.config.json`, `mobile/android/app/build.gradle` (twice), the folder and first line of `MainActivity.java`, `mobile/ios/App/App.xcodeproj/project.pbxproj` (twice), `desktop/electron-builder.cjs` and `desktop/main.js`.

## 3. Try the apps

In GitHub open **Actions**, choose a workflow, then **Run workflow** with the box unticked. When it finishes, download the result from the bottom of the run's page.

| Workflow | Result |
|---|---|
| Android app | An `.apk` you can open on an Android phone |
| Windows app | An installer. Windows warns about it because it isn't signed. The Store version won't have this warning. |
| iPhone app | Only checks that the app compiles. To put it on an iPhone, use TestFlight (step 6). |

Uninstall an earlier test `.apk` before you install a new one.

## 4. Turn on notifications

Windows notifications work without setup. Phones need Firebase, which is free for this:

1. Create a project at <https://console.firebase.google.com>. You don't need Analytics.
2. Add an **Android** app and an **Apple** app, both with the ID `com.mk.afterdark`.
3. Download `google-services.json` and `GoogleService-Info.plist`. In GitHub, open **Settings > Secrets and variables > Actions** and paste the full contents into two secrets:
   - `GOOGLE_SERVICES_JSON`
   - `GOOGLE_SERVICE_INFO_PLIST`
4. In Firebase, open **Project settings > Service accounts** and choose **Generate new private key**. In Render, add the file's contents to `afterdark-test` as the environment variable `FIREBASE_SERVICE_ACCOUNT`. This is a password for your project: never put it in GitHub.
5. For iPhone, create an **APNs key** in your Apple developer account (**Certificates, IDs & Profiles > Keys**) and upload it in Firebase under **Project settings > Cloud Messaging**.

## Before you open store accounts: your public name

Google Play and the App Store show your legal name on the listing if you register as an individual. To show a company name instead, register as an organization, which needs a registered company and a D-U-N-S number. Decide this first.

If you move the website to another address, update `AFTERDARK_SITE` in `config.js`, the links in this guide, and `CLIENT_ORIGIN` in Render.

## 5. Google Play

1. Register at <https://play.google.com/console> (a one-time $25 fee).
2. Create your signing key once, on a computer with Java:

   ```bash
   keytool -genkeypair -v -keystore afterdark.jks -alias afterdark -keyalg RSA -keysize 4096 -validity 10000
   ```

   Keep the file and its password somewhere safe.
3. Turn the file into text. In Windows PowerShell:

   ```powershell
   [Convert]::ToBase64String([IO.File]::ReadAllBytes("afterdark.jks")) | Set-Clipboard
   ```

   Save it as the secret `ANDROID_KEYSTORE_BASE64`, and the password as `ANDROID_KEYSTORE_PASSWORD`.
4. Run **Android app** with the box ticked and upload the `.aab` file.
5. New personal accounts must first run a closed test with at least 12 people for 14 days in a row. Invite them early.

Icons for the listing are in `store/`.

## 6. App Store

1. Join the Apple Developer Program at <https://developer.apple.com/programs/> (a yearly fee).
2. Under **Certificates, IDs & Profiles > Identifiers**, register `com.mk.afterdark` with **Push Notifications** turned on.
3. In App Store Connect, create the app with that ID.
4. Under **Users and Access > Integrations > App Store Connect API**, create a key with the **Admin** role. Add these GitHub secrets:
   - `APP_STORE_KEY_ID`
   - `APP_STORE_ISSUER_ID`
   - `APP_STORE_PRIVATE_KEY` (the contents of the `.p8` file)
   - `APPLE_TEAM_ID` (from your membership page)
5. Run **iPhone app** with the box ticked. The build appears in TestFlight, where you can install it on your iPhone.

## 7. Microsoft Store

1. Register at <https://storedeveloper.microsoft.com> and reserve the name.
2. Copy three values from **Product identity**. In GitHub, add them under **Settings > Secrets and variables > Actions > Variables**: `MS_IDENTITY_NAME`, `MS_PUBLISHER` (starts with `CN=`) and `MS_PUBLISHER_DISPLAY_NAME`.
3. Run **Windows app** with the box ticked and upload the `.appx` file. Microsoft signs it.

## What to enter in the store forms

- **Privacy policy:** `https://mihailkolevbsn-beep.github.io/afterdark-test/privacy.html`
- **Support:** `.../support.html`
- **Account deletion (Google):** `.../delete-account.html`
- **Child safety standards (Google):** `.../support.html`
- **Data collected:** username (user ID), messages, reports, and an installation ID for notifications. All are linked to the user. None are used for tracking or ads.
- **User-generated content:** yes, with a language filter, reporting, blocking and suspension.
- **For the reviewers:** give them two test accounts that already have a conversation, and explain that people connect only by sharing an invitation ID. Apple is strict about anonymous and random chat, and Afterdark is neither open nor random.
- **Age:** choose 18 and over as the target audience and the matching age rating. The app asks people to confirm their age but doesn't verify it.
- **Encryption:** the app only uses standard HTTPS.

Render's free server sleeps when unused and can take about a minute to wake up. A reviewer may take that for a broken app, so use a paid plan before you submit.

## Handling reports

New reports appear in Render's logs. To handle them, use a computer with this project and the same `DATABASE_URL` in `.env`:

```bash
npm install
npm run moderation -- list
npm run moderation -- suspend some_username
npm run moderation -- close 12
```

Closing a report also erases the messages saved with it. To cover offensive words in other languages, set `BLOCKED_TERMS` in Render, for example `word one,word two`. The built-in list is English only.

## Releasing an update

Change the website's files as usual, then run the workflows again. Raise the visible version in `mobile/android/app/build.gradle` (`versionName`), in the Xcode project file (`MARKETING_VERSION`, twice) and in `desktop/package.json`. Android and iPhone build numbers go up by themselves.

For the Microsoft Store, the version must be higher each time.
