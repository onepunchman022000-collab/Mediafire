# DarkRed MediaFire Vault

Standalone MediaFire File Hosting Website using:
- **Cloud MongoDB (`MONGODB_URI`)** — stores only small JSON metadata (`vault_store_state` and `vault_store_auth`): Admin Login credentials/sessions, Google Drive vault link info, Visits, Loves, Downloads, and published Release metadata. Nothing resets on Render upgrades or redeploys.
- **Google Drive Vault** — stores all large files (APKs, XAPKs, ZIPs, LUAs) and cover images via direct chunked streaming with zero Render disk or RAM buffering and zero MongoDB file storage.

## Deploy with GitHub + Render (Recommended Setup)
> Note: **GitHub Pages** only hosts static HTML/CSS/JS and cannot run `server.js` (Node.js/Express + MongoDB + `/api/*` routes + secrets). Push your code to **GitHub** and connect **Render** to auto-deploy every push.

1. Push this repository to **GitHub** (keep it **Private** if possible; `.gitignore` already excludes `.env`, `node_modules/`, and `data/*.json`).
2. A GitHub Actions workflow (`.github/workflows/ci-deploy.yml`) automatically runs `npm run build` and `npm run lint` on every push to `main`.
   - *(Optional)* Add a repository secret named `RENDER_DEPLOY_HOOK_URL` (from **Render → Service → Settings → Deploy Hook**) to trigger redeploys from GitHub Actions too.
3. Connect your GitHub repository to **Render** (or deploy Blueprint via `render.yaml`) and set these **Environment Variables**:
   - `MONGODB_URI`: your MongoDB Atlas connection string (`mongodb+srv://...`)
   - `MONGODB_DB_NAME`: `darkred_mediafire_vault` (optional)
   - `ADMIN_EMAIL`: your permanent admin email
   - `ADMIN_PASSWORD`: your permanent admin password
   - `DEVICE_SALT`: any random long string (keeps unique Visit/Love/Download counts consistent across deploys)
   - `GOOGLE_DRIVE_API_KEY`: optional server-side Drive API key
   - `CLOUDFLARE_DOWNLOAD_WORKER_URL`: optional Cloudflare Worker base URL for warning-free APK downloads (deploy `cloudflare-worker/worker.js` to Cloudflare Workers and paste the `https://*.workers.dev` URL here; optionally add `GOOGLE_DRIVE_API_KEY` as a Worker Secret for 1-hop API downloads).
4. Add your Render domain (`your-app.onrender.com` and custom domain) to **Firebase Console → Authentication → Settings → Authorized domains** so Google Drive Sign-In works directly in the Admin Panel.

## Run Locally
```bash
npm install
npm start
```
Open `http://localhost:3000`.

