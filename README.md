# DarkRed MediaFire Vault

Standalone MediaFire File Hosting Website using:
- **Cloud MongoDB (`MONGODB_URI`)** — stores only small JSON metadata (`vault_store_state` and `vault_store_auth`): Admin Login credentials/sessions, Google Drive vault link info, Visits, Loves, Downloads, and published Release metadata. Nothing resets on Render upgrades or redeploys.
- **Google Drive Vault** — stores all large files (APKs, XAPKs, ZIPs, LUAs) and cover images via direct chunked streaming with zero Render disk or RAM buffering and zero MongoDB file storage.

## Deploy on Render (Recommended Setup)
1. Push this repository to GitHub (or deploy Blueprint via `render.yaml`).
2. In Render **Environment Variables**, set:
   - `MONGODB_URI`: your MongoDB Atlas connection string (`mongodb+srv://...`)
   - `MONGODB_DB_NAME`: `darkred_mediafire_vault` (optional)
   - `ADMIN_EMAIL`: your permanent admin email
   - `ADMIN_PASSWORD`: your permanent admin password
   - `DEVICE_SALT`: any random long string (keeps unique Visit/Love/Download counts consistent across deploys)
3. Add your Render domain (`your-app.onrender.com`) to **Firebase Console → Authentication → Settings → Authorized domains** so Google Drive Sign-In works directly in the Admin Panel.

## Run Locally
```bash
npm install
npm start
```
Open `http://localhost:3000`.
