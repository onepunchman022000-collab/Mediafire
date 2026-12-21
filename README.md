# DarkRed MediaFire Vault

Standalone MediaFire File Hosting Website supporting **TeraBox Cloud Storage** and **DarkRed Native S3** (`DARKRED_DB_URL`), streaming all uploads and downloads directly without using Render disk storage or RAM.

## Connect TeraBox Cloud Storage
1. **Quick Connect (Session Cookie `ndus`)**:
   - Open Admin Panel -> **Cloud Storage Connection** -> **TeraBox** -> **Session Cookie (ndus)**.
   - Sign in at `terabox.com`, copy the `ndus` cookie value from DevTools -> Application -> Cookies, and paste it in **Connect TeraBox** (or set `TERABOX_COOKIE` as an environment variable).
2. **Open Platform OAuth**:
   - Set `APP_URL`, `TERABOX_CLIENT_ID`, `TERABOX_CLIENT_SECRET`, and `TERABOX_PRIVATE_SECRET`.
   - Register your exact callback URL(s) in the TeraBox Open Platform Console:
     - Dev: `https://ais-dev-okpuynyukhrmdlozsuqh57-260636237937.asia-northeast1.run.app/auth/terabox/callback`
     - Shared: `https://ais-pre-okpuynyukhrmdlozsuqh57-260636237937.asia-northeast1.run.app/auth/terabox/callback`

## Deploy on Render
1. Push this folder to a GitHub repository (or deploy Blueprint via `render.yaml`).
2. In Render (**New Web Service**):
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Health Check Path**: `/api/health`
3. Set Environment Variables as needed (`SITE_NAME`, `DARKRED_HOSTED_URL`, `DARKRED_DB_URL`, `TERABOX_COOKIE`, `TERABOX_FOLDER`).

## Run Locally / Termux
```bash
npm install
npm start
```
Open `http://localhost:3000`.

