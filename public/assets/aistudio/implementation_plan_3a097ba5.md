# DarkRed Cloud Native S3 & Zero-Render-Storage Architecture

Move all APK/mod file uploads, cropped cover photos, and store metadata exclusively into DarkRed Cloud Native S3 and DarkRed Cloud Database via `DARKRED_DB_URL`, eliminating Render disk storage and Render RAM file buffering completely.

---

## User Review & Critical Decisions

> [!IMPORTANT]
> All three architectural choices below were confirmed and govern this plan. Please review and approve to begin implementation.

- **Confirmed Decision 1 — Direct Streaming Through Server**: Browser uploads stream directly through the server to DarkRed Native S3 in real time using small socket buffers, keeping `DARKRED_DB_URL` strictly private on the server while avoiding Render disk writes and Render RAM file buffering.
- **Confirmed Decision 2 — Full Cloud Migration (Files, Covers & Metadata)**: APK/mod releases, multi-file attachments, cropped cover images, release metadata (titles, versions, categories, descriptions, YouTube links, file labels), and Love/Download analytics all persist in DarkRed Cloud Native S3 and DarkRed Cloud DB so nothing is lost when Render restarts.
- **Confirmed Decision 3 — Strict Cloud-Only Failure Policy**: All local Render fallback storage is removed. If DarkRed Native S3 is disconnected or fails mid-upload, the upload stops immediately with a clear error message and never saves a single byte to Render disk.

---

## 1. Overview & Core Concept

- **What It Does**: Transforms the storefront and admin dashboard into a pure cloud-backed release vault powered entirely by `DARKRED_DB_URL`. Every APK, XAPK, ZIP, LUA file, and cropped cover photo streams directly into the DarkRed Cloud Native S3 bucket, every download redirects visitors directly to Native S3 without passing file bytes through Render, and every release record and interaction counter syncs with DarkRed Cloud DB.
- **Target Audience / Persona**: Store administrators deploying on Render Free/Standard tiers (where local disk is ephemeral and RAM is strictly capped at 512 MB) and mobile/desktop visitors downloading single-file or multi-file APK releases.
- **Key Value**: Prevents Render out-of-memory crashes and disk-full failures during large uploads, guarantees permanent persistence across Render redeploys/restarts, and preserves every existing storefront capability (multi-file releases with identical filenames, Photo Crop editor, 5 categories, Share pages, and live SSE sync).

---

## 2. User Experience & Visual Design

### Key User Flows

1. **Cloud-Ready Upload (Admin)**:
   - Admin drops or selects one or multiple APK/mod files (using the existing **One Release** / **Separate** toggle), optionally crops a cover photo, fills in title/version/category/labels, and clicks **Publish**.
   - If a cover photo is attached, it streams directly to DarkRed Native S3 first (`mediafire-covers` prefix) and receives its cloud S3 URL.
   - Each APK/mod file then streams directly through the server to DarkRed Native S3 with a live percentage progress bar (`Uploading file 1 of 2 — 48%`) and an active **Cancel** button that aborts the upstream network stream immediately.
   - Once Native S3 confirms the object ID, release metadata and multi-file attachment links save directly to DarkRed Cloud DB, and the Storefront updates in real time via SSE.
2. **Cloud Disconnected / Upload Error State**:
   - If `DARKRED_DB_URL` is missing or DarkRed Native S3 cannot be reached, an inline error notice (combining an explicit icon + plain-language text message, never color alone) explains that Native S3 Cloud Storage is required and blocks publishing until reconnected.
   - If an upload fails or loses connection mid-transfer, progress halts cleanly, the release is not partially saved to Render disk, and Admin can retry immediately.
3. **Editing & Managing Releases (Admin)**:
   - Inside **Edit Release**, Admin can replace/crop the cover photo (streaming the new image straight to Native S3), attach additional APK files (streaming straight to Native S3), edit per-file labels, switch categories (`mod`, `xapk`, `apk`, `zip`, `lua`), or remove files while guaranteeing at least one active file remains.
4. **Storefront & Share Page Downloads (Visitors)**:
   - Visitors browse cards with full cropped cover photos, clean unboxed metadata separated by `·`, and per-file **Download** buttons for multi-file releases.
   - Clicking **Download** records one unique device download per release in DarkRed Cloud DB and redirects (`302`) straight to the DarkRed Native S3 download URL so zero download bytes pass through Render RAM or disk.

### Visual Identity & Theme

- **Aesthetic Direction**: Preserves the established deep-slate dark vault theme and structured e-commerce catalog discipline—generous whitespace, hairline borders (`1px solid`), single-level card elevation, zero pill-badge clutter on static metadata, and no decorative telemetry tickers.
- **Color Palette & Mood**: 60% dark neutral canvas (`--bg`), 30% structural dark slate card surfaces (`--panel`, `--line`), 10% disciplined crimson accent (`--accent`) reserved strictly for primary actions and active states, with explicit text labels alongside semantic error/success colors.
- **Typography & Hierarchy**: Existing display and body typography preserved cleanly with tabular numerals (`tabular-nums`) for file sizes, upload percentages, download counts, and love counts.
- **Touch & Interaction Targets**: All upload, cancel, edit, and download buttons maintain $\ge 44\text{px}$ tap targets on mobile with smooth $\le 200\text{ms}$ compositor-only feedback transitions (`transform`, `opacity`).

---

## 3. Key Product Decisions & Trade-Offs

- **Decision 1 — True Passthrough HTTP Streaming vs. Disk-Chunk Staging**
  - *Chosen Approach*: Stream the incoming `multipart/form-data` request body straight from the Admin browser socket to DarkRed Native S3 (`POST /api/hosted/upload`) using backpressure-aware Node stream piping, passing `Content-Type` and `Content-Length` through verbatim while injecting `X-DarkRed-DB-URL` on the server.
  - *Why*: Uses zero bytes of Render disk and only tiny (~64 KB) transient socket buffers in RAM, keeps `DARKRED_DB_URL` completely hidden from client browsers, and avoids reading files into memory or creating temporary `.part` files on Render.
  - *Alternatives Considered*: Disk-staged chunking (violates the zero Render storage requirement); direct browser-to-DarkRed uploads (would require exposing `DARKRED_DB_URL` to client browsers).

- **Decision 2 — Dedicated Cloud Prefixes & Metadata Collections**
  - *Chosen Approach*: Upload APK/mod files under unique collision-free object keys (so identical filenames like two `ModApp.apk` builds never overwrite each other in S3), upload cropped cover photos under a dedicated `mediafire-covers` prefix (automatically excluded from the public APK catalog), and persist all release metadata, multi-file attachment lists, hidden/deleted IDs, and unique device analytics in DarkRed Cloud DB collections.
  - *Why*: Ensures 100% of store state survives Render container restarts and redeploys while keeping cover images cleanly separated from downloadable releases.
  - *Alternatives Considered*: Keeping JSON metadata or cover images on Render disk (would break images and wipe titles, multi-file links, and counts on every Render restart).

- **Decision 3 — Strict Cloud-Only Policy with Clean Removal of Legacy Local Disk Storage**
  - *Chosen Approach*: Remove all `LOCAL_FALLBACK` code paths, temp chunk directories, local vault directories, and local cover directories from upload and edit pipelines. Return an explicit `503` / `502` error whenever Native S3 is unavailable.
  - *Why*: Guarantees the Render container remains stateless and disk-free for all uploaded content, preventing silent fallback to ephemeral storage.

---

## 4. Technical Architecture & Data Strategy *(Technical Reference)*

### Architecture & Streaming Data Flow

```text
┌─────────────────────────────┐         ┌──────────────────────────────────────┐
│      Admin Browser UI       │         │     Render Node/Express Server       │
│                             │         │  (Stateless · Zero File Disk/RAM)    │
│  [File Picker / Dropzone]   │         │                                      │
│  [Photo Cropper (Canvas)]   │         │  1. Verify Admin Auth + Same-Origin  │
│  [One Release / Separate]   │         │  2. Validate External URL & Prefix   │
│                             │         │  3. Pipe Raw Stream (No Multer/Disk) │
│  XHR multipart/form-data ───┼────────►│     Inject X-DarkRed-DB-URL Header   │
│  (live upload % + abort)    │         └──────────────────┬───────────────────┘
└──────────────┬──────────────┘                            │
               │                                           │ Raw Stream Pipe
               │ JSON Metadata Only (~1 KB)                │ (~64 KB socket buffer,
               ▼                                           │  0 bytes Render disk)
┌─────────────────────────────┐                            ▼
│   Storefront & Share UI     │         ┌──────────────────────────────────────┐
│                             │         │   DarkRed Cloud Terminal & Native S3 │
│  GET /api/store/mods ───────┼────────►│                                      │
│  GET /download/:id/:fileId ─┼── 302 ─►│  [Native S3 Bucket]                  │
│   (Direct S3 Download)      │         │   ├─ mediafire-render/<uid>/<file>   │
│  <img src="S3 Cover URL"> ──┼────────►│   └─ mediafire-covers/<uid>/<img...> │
│                             │         │                                      │
│  Live SSE Catalog Sync ◄────┼── SSE ──│  [DarkRed Cloud DB Collections]      │
└─────────────────────────────┘         │   ├─ vault_store_meta (releases,     │
                                        │   │    multi-file links, covers)     │
                                        │   └─ vault_store_analytics (loves,   │
                                        │        unique device downloads)      │
                                        └──────────────────────────────────────┘
```

### Data Model & State

- **Native S3 Objects (DarkRed Cloud Storage)**:
  - *Release Files*: Stored under unique `mediafire-render/<unique-prefix>` keys so multiple files sharing the same filename (e.g., two `ModApp.apk` builds) coexist cleanly in S3 with distinct object IDs and download URLs.
  - *Cover Photos*: Cropped cover images (capped at 8 MB, validated image MIME types) stored under `mediafire-covers/<unique-prefix>` and automatically excluded from the downloadable catalog list.
- **Release Metadata Document (`vault_store_meta` in DarkRed Cloud DB)**:
  - Stores per-release fields keyed by primary S3 object ID: `title`, `category` (`mod` | `xapk` | `apk` | `zip` | `lua`), `version`, `owner`, `description`, `videoUrl`, `photoUrl` (full validated DarkRed S3 URL), `photoWidth`, `photoHeight`, `primaryLabel`, `primaryRemoved`, `attachments[]` (each referencing its own Native S3 `remoteId`, `originalName`, `label`, `sizeBytes`, `uploadedAt`), plus `hiddenRemoteIds[]` for deleted or child-attached objects.
- **Analytics Document (`vault_store_analytics` in DarkRed Cloud DB)**:
  - Tracks hashed device tokens for unique per-device Love toggles, Downloads, and Visits so counts persist permanently across Render restarts while staying fast via a lightweight in-memory read-through cache (kilobytes of JSON only).

### Interactive Component & State Mapping

- **Admin Upload Streamer (`One Release` / `Separate`)**:
  - Validates inputs client-side (YouTube URL format, category, non-empty file list) before opening any stream.
  - Streams cover photo (if selected/cropped) to `POST /api/cloud/upload-cover` -> receives S3 `photoUrl` + dimensions.
  - Streams lead file to `POST /api/cloud/upload-file` with live `xhr.upload.onprogress` percentage tracking and `AbortController` / `xhr.abort()` cancellation -> server pipes stream straight to DarkRed Native S3 -> returns S3 object metadata.
  - Commits release metadata to `POST /api/admin/releases` (and streams any additional grouped APK files via `POST /api/cloud/upload-file` followed by attaching them to the parent release in DarkRed Cloud DB).
  - On any Native S3 error, halts cleanly, shows an explicit error banner, and leaves zero files on Render.
- **Edit Release Modal**:
  - Streams newly added APK files and newly cropped cover photos directly to DarkRed Native S3 with inline progress feedback.
  - Saves metadata edits, per-file label changes, and file removals (`PUT /api/admin/mods/:id`) directly to DarkRed Cloud DB while enforcing that at least 1 active file remains.
- **Storefront & Share Page**:
  - Renders cards from merged Native S3 objects + DarkRed Cloud DB metadata, displaying full S3 cover photos (with CSS fallback if an image fails to load) and per-file `Download` links redirecting directly to Native S3.

### Security & Reliability Safeguards

- **Server-Only Secrets**: `DARKRED_DB_URL` and `DARKRED_HOSTED_URL` stay exclusively on the server and are never exposed in client-side code or browser responses.
- **Authenticated Admin Mutations**: Every upload stream, metadata save, cover upload, and release deletion requires a verified admin session with same-origin request validation, and all outbound URLs and redirect targets are validated against safe `http:`/`https:` external hosts.
- **Zero Disk Footprint & Stream Cleanup**: Aborting a browser upload immediately tears down the upstream Native S3 connection without leaving temporary files or orphaned memory buffers on Render.
