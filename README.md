# Afterdark 1.2

A two-person real-time messaging application with username/password accounts, shareable invitation IDs, Socket.IO messaging, and server-side deletion of incoming messages after they are read.

## Architecture

- **Frontend:** static HTML/CSS/JavaScript in `docs/` (deployable to Render Static Sites or GitHub Pages).
- **Backend:** Express + Socket.IO in `backend/server.js`.
- **Database:** managed PostgreSQL (Neon recommended). The backend creates its schema automatically at startup.
- **Authentication:** bcrypt password hashes and signed JWT sessions.

SQLite and `better-sqlite3` have been removed. This avoids native Node module compilation failures on Render and avoids relying on Render's ephemeral local filesystem for account storage.

## Android, iPhone and Windows apps

- `mobile/` holds the Android and iPhone apps (Capacitor).
- `desktop/` holds the Windows app (Electron).
- `scripts/build-web.mjs` copies the website's files into each app, so there is one interface to maintain.

See [RELEASE.md](RELEASE.md) to build and publish them.

## Requirements

- Node.js 22.x for local development and Render.
- A PostgreSQL database. Neon free tier is suitable for a small test deployment.
- A long random JWT secret (at least 32 characters).

## Run locally

1. Install Node.js 22.x.
2. Create a PostgreSQL database (a Neon project works) and copy its connection string.
3. Copy `.env.example` to `.env`.
4. Set `DATABASE_URL` to the PostgreSQL connection string.
5. Generate a secret with:

   ```bash
   node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
   ```

6. Put that value in `JWT_SECRET`.
7. Run:

   ```bash
   npm install
   npm start
   ```

8. Visit `http://localhost:3000`.

The database schema is created automatically. Create two accounts in separate browser profiles to test messaging.

## Deploy with Render Blueprint (recommended)

The included `render.yaml` describes two free-tier Render services: `afterdark-api` (Node web service) and `afterdark-web` (static site).

1. Push the complete project to a GitHub repository. Keep `.env`, passwords, and database credentials out of GitHub.
2. Create a Neon project at <https://neon.com/>. Choose a region in Europe if available.
3. Copy the Neon PostgreSQL connection string. Keep it private.
4. In Render, choose **New → Blueprint** and connect the GitHub repository containing `render.yaml`.
5. Render will create the API and static frontend services. During setup, provide the `DATABASE_URL` value when prompted. Render generates `JWT_SECRET` automatically.
6. Confirm the API service's `CLIENT_ORIGIN` is exactly the static site's origin, for example `https://afterdark-web.onrender.com` (no trailing slash and no path).
7. Open `docs/config.js` in GitHub and confirm `window.AFTERDARK_API` matches the API service's public URL, for example `https://afterdark-api.onrender.com`. If Render assigned a different URL, use that exact URL.
8. Commit and push the config change. Render will redeploy the static site.
9. Open the static site's URL and register two accounts in separate browser profiles.
10. Check `https://YOUR-API-URL/api/health`. It should return JSON with `ok: true` and `database: "connected"`.

If the service names or URLs differ because a name is unavailable, update both `CLIENT_ORIGIN` in the API service's Render environment and `docs/config.js` to match the actual URLs.

## Manual Render setup

### API service

- New → Web Service → connect the repository.
- Runtime: Node.
- Build command: `npm install`.
- Start command: `npm start`.
- Health check path: `/api/health`.
- Environment variables:
  - `NODE_VERSION` = `22.16.0`
  - `NODE_ENV` = `production`
  - `JWT_SECRET` = a random secret of at least 32 characters
  - `DATABASE_URL` = Neon connection string
  - `CLIENT_ORIGIN` = exact static frontend origin, no trailing slash

### Static frontend

- New → Static Site → connect the same repository.
- Build command: `echo "Publishing Afterdark frontend"`.
- Publish directory: `docs`.
- Set `docs/config.js` to the API's HTTPS URL and push the change.

## GitHub Pages alternative

The `docs/` directory can also be published using GitHub Pages. GitHub Pages hosts only the static frontend; the API must remain deployed separately. If using a GitHub Pages project site, set `CLIENT_ORIGIN` to the origin only, e.g. `https://YOUR-NAME.github.io`, not the repository path. Set `docs/config.js` to the backend URL.

## Account and invitation ID behaviour

- Usernames are 3–24 characters and may contain letters, numbers, and underscores.
- Usernames are case-insensitively unique.
- Passwords must be 10–128 characters.
- The backend generates a cryptographically random `AD-XXXX-XXXX` invitation ID at registration.
- Invitation IDs are unique, stored in PostgreSQL, and remain stable for the account lifetime.
- Users add contacts using invitation IDs. The invitation ID is a contact locator, not a password or authentication credential.

## Disappearing messages

- Unread messages are stored in PostgreSQL until the recipient opens that conversation.
- The frontend waits 2.2 seconds after displaying incoming messages, then calls the read endpoint.
- The backend deletes messages sent by the other participant and broadcasts the deleted message IDs to both users through Socket.IO.
- This is server-side deletion from the application's database. It cannot prevent screenshots, copying, notification previews, browser extensions, or a modified client.

## Free-tier notes

- Render's free web service can sleep after inactivity, so the first connection after a quiet period may be slow.
- Neon free-tier quotas and policies can change. Check the current plan limits before relying on it.
- No local database file is used in production; PostgreSQL is the persistent store.
- Free hosting is suitable for testing, not a reliability or privacy guarantee.

## Security limitations

This is an MVP, not a security-audited messenger. Passwords are hashed with bcrypt and sessions use signed JWTs. Messages are stored as plaintext on the server while unread. This is **not end-to-end encryption**. Use HTTPS, protect `DATABASE_URL` and `JWT_SECRET`, restrict `CLIENT_ORIGIN` to the exact frontend origin, and perform a security review before public use.

## Updating the frontend

The deployable `docs/` frontend is a copy of `frontend/`. After editing the source frontend files, copy `index.html`, `styles.css`, and `app.js` from `frontend/` into `docs/`, preserving the production `docs/config.js` API URL.
