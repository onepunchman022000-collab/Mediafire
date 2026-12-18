# DarkRed MediaFire Vault (Render Deployment)

Standalone MediaFire File Hosting Website connected to DarkRed Terminal via `DARKRED_DB_URL`.

## Deploy on Render
1. Push this folder to a GitHub repository (or deploy Blueprint via `render.yaml`).
2. In Render (**New Web Service**):
   - **Build Command**: `npm install`
   - **Start Command**: `npm start`
   - **Health Check Path**: `/api/health`
3. Set Environment Variables on Render:
   - `SITE_NAME` = `DarkRed MediaFire Vault`
   - `DARKRED_HOSTED_URL` = `https://darkred-terminal-7xlf.onrender.com`
   - `DARKRED_DB_URL` = `https://darkred-terminal-7xlf.onrender.com/api/ext/db/proj-0?key=Admin_db_user%3AKEtMEAnWDYRmoEPe&bucket=darkred-cluster0-aws-ap-southeast-7`

## Run Locally / Termux
```bash
npm install
npm start
```
Open `http://localhost:10000`.
