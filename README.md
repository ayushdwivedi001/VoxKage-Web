# VoxKage Web

VoxKage Web is a full-stack agentic AI workspace for the browser, pairing a Next.js client with a FastAPI tool-execution backend. It runs multi-step tool calls, live frontend code sandboxing, formatted `.docx` document authoring, OAuth-connected productivity integrations, persistent memory, and scheduled background tasks—engineered on a **Zero-OpEx architecture** that eliminates recurring server, vector-database, and infrastructure costs.

Live application: [voxkage-ai.vercel.app](https://voxkage-ai.vercel.app)

---

## Zero-OpEx Architecture

Most hosted AI applications hit hard quota walls or incur heavy recurring bills because the server holds long-lived streaming connections open, runs embedding models in RAM, and rents managed vector databases. VoxKage Web removes those bottlenecks by shifting state, streaming, and orchestration across free-tier boundaries:

1. **Managed Kilo Code Gateway & Encrypted Supabase Key Vault**
   - Users sign in via Google OAuth, email/password, or OTP and land directly in the workspace with instant access to the **Kilo Code Gateway** (`https://api.kilo.ai/api/gateway`) catalog—no BYOK onboarding gate and no manual API key copy-pasting in Settings.
   - The platform's Kilo Code API key is stored **AES-256-GCM encrypted** inside Supabase (`user_settings` system record `__voxkage_system_config__` via `backend/crypto.py`, with `KILO_API_KEY` env fallback) and is never sent to browser `localStorage`.
   - User-selected models, reasoning variants, and starred favourites (zero default highlights; strictly account-owned) persist in Supabase so laptop and mobile sessions stay identical.

2. **Client-Orchestrated Agent Loop & Server-Side Next.js Streaming Proxy**
   - In the primary web execution path (`src/hooks/useAgentCompletion.ts`), the browser orchestrates the multi-turn agent loop (up to 12 tool iterations) and streams completions through the Next.js Route Handler (`src/app/api/completions/proxy/route.ts`).
   - `/api/completions/proxy` resolves the server-side Kilo key (via `KILO_API_KEY` or AES-GCM decryption from Supabase) and streams directly from `https://api.kilo.ai/api/gateway/chat/completions`, keeping long-running LLM streams off Hugging Face Spaces to prevent container timeouts.
   - FastAPI executes short, stateless bursts:
     - `GET /user/boot-payload` — hydrates user profile, synced favourites, MCP schemas, and cached Kilo models.
     - `POST /sessions/{id}/prepare` — loads history, Soul memories, active MCP schemas, and parsed attachments.
     - `POST /sessions/{id}/execute-tools` — runs requested tool calls concurrently and returns structured widget/source metadata.
     - `POST /sessions/{id}/log` — persists the assistant response and virtual workspace files.

3. **Zero-Cost RAG, Search, Media, and Email Relays**
   - **SQLite FTS5 instead of Vector Databases**: `backend/rag_engine.py` and `backend/sqlite_db.py` use in-process SQLite FTS5 (`bm25` ranking with `LIKE` fallback) instead of `pgvector` or external vector stores. No embedding model is loaded into memory, keeping RAM usage minimal on free-tier CPU containers.
   - **Web Search & Extraction**: `backend/websearch_engine.py` uses concurrent DuckDuckGo queries (`ddgs`) and `trafilatura` extraction backed by a 15-minute in-memory TTL cache—requiring no paid search APIs.
   - **Image Retrieval**: `backend/image_engine.py` and `backend/image_search_engine.py` resolve images via optional Pexels, DuckDuckGo Image Search, and Pinterest scraping, served through `/api/image-proxy`.
   - **Resilient OTP Delivery**: `backend/auth.py` cascades email verification across Brevo HTTP API, Resend HTTP API, and Gmail SMTP SSL/TLS over cloud-safe ports.

4. **Free-Tier Hosting & Automated Keep-Alive**
   - **Frontend**: Next.js 16 on Vercel.
   - **Backend**: FastAPI Docker container on Hugging Face Spaces (`port 7860`, `backend/Dockerfile`).
   - **Primary Database**: Supabase Postgres free tier for auth profiles, encrypted system config, sessions, messages, schedules, and `user_memories`.
   - **Automated Heartbeat**: `.github/workflows/keep_alive.yml` runs every 12 hours (~3% of GitHub Actions' free monthly quota) to ping the HF Space `/health` endpoint (preventing 48-hour sleep), query Supabase REST (preventing 7-day project pauses), and refresh a repository timestamp every 45 days (preventing GitHub's 60-day schedule deactivation).

5. **Optional Local Desktop Bridge (`laptop_bridge.py`)**
   - Running `laptop_bridge.py` connects a local Windows machine to `/ws/laptop`, enabling local desktop execution tools (`open_application`, `close_application`, `laptop_command`) without proxying LLM completions.

```mermaid
flowchart TB
    subgraph Client["Browser Client (Next.js 16 on Vercel)"]
        UI["Workspace UI + Live Sandbox"]
        LOOP["Client Agent Loop (useAgentCompletion)"]
        EDGE["Next.js SSE Proxy (/api/completions/proxy)"]
    end

    subgraph Gateways["External Model Gateway"]
        LLM["Kilo Code AI Gateway (api.kilo.ai/api/gateway)"]
    end

    subgraph Backend["FastAPI Backend (HF Spaces Docker :7860)"]
        ROUTERS["9 Modular Routers (/sessions, /auth, /mcp, /models, /ws...)"]
        TOOLS["Engines: DuckDuckGo + Trafilatura · Word MCP · CronAgent"]
        MCP["MCP OAuth Pool (Gmail · Drive · Calendar · Notion · Custom)"]
        SQLITE[("In-Process SQLite FTS5 (RAG + Problem Memory)")]
    end

    subgraph Persistence["Free-Tier Cloud & Automation"]
        SUPA[("Supabase Postgres (Users · Encrypted Kilo Key · Favourites · Sessions · Soul Memory)")]
        KEEP["GitHub Actions Keep-Alive (12h Heartbeat)"]
        LAPTOP["Optional laptop_bridge.py (/ws/laptop)"]
    end

    UI --> LOOP
    LOOP -->|SSE Stream + User JWT| EDGE
    EDGE -->|Server-Side Kilo Key| LLM
    EDGE -.->|Encrypted Key Lookup| SUPA
    LOOP -->|"/prepare · /execute-tools · /log"| ROUTERS
    ROUTERS --> TOOLS
    ROUTERS --> MCP
    TOOLS --> SQLITE
    ROUTERS --> SUPA
    KEEP -->|"/health & REST ping"| ROUTERS
    KEEP --> SUPA
    ROUTERS <-->|"Optional Desktop Tools WS"| LAPTOP
```

---

## Core Capabilities

### Execution Modes, Live Tasks & Context Control
- **Plan Mode & Work Mode**: Plan Mode (`src/components/PlanOutputCard.tsx`) generates structured `<plan>` specifications without mutating files or executing search loops. Users can attach inline review comments to a plan and click **Proceed** to execute it in Work Mode.
- **Session-Scoped Live Task Progress (`update_task_list`, `src/components/TaskListWidget.tsx`)**: Multi-step plans emit `<task_list>` checklists above the prompt bar that update in real time via the `update_task_list` tool (`backend/tool_schemas.py`, `backend/agent_loop.py`), remain isolated per session, and auto-dismiss once all tasks complete. Active thinking and `"Thought for ..."` timers format durations cleanly across seconds, minutes, and hours (`5s`, `1m 30s`, `1h 5m`).
- **Kilo Code Model Catalog, Synced Favourites & Reasoning Variants**: Searches the live Kilo Code catalog directly (filtering free models via `"free"` and marking paid models with `Upgrade`), persists user-starred favourites per account across desktop and mobile without hardcoded defaults, and supports reasoning presets (`Low`, `Medium`, `High`, `Max`) that tune temperature, `max_tokens` (`2048` to `32768`), and penalties (`backend/agent_loop.py`).
- **Context Compaction (`/compact`)**: Summarizes long conversation histories into a dense technical brief (`backend/compaction.py`) using the user's selected Kilo model first (with `kilo-auto/free` fallback), prunes older messages, and updates the live context window percentage indicator.

### Virtual Coding Workspace & Live Sandbox
- **5-Stage Agentic Coding Pipeline**: `create_code_file`, `read_code_file`, `update_code_file` (supporting `SEARCH/REPLACE` diff blocks), and `verify_code_file`.
- **Automated Syntax Verification**: `verify_code_file` checks bracket and quote balance, HTML tag nesting, JSON validity, Python `compile()`, and runs `node --check` on JavaScript files and `<script>` blocks extracted from HTML with accurate line offsets.
- **Split-Pane File Inspector (`src/components/FileInspectorPanel.tsx`)**: Displays Prism syntax-highlighted code, version switching across edits, line-level comments sent back as targeted context, a multi-file artifact tree, and a live `HTML/CSS/JS/JSX/TSX` iframe preview with a resizable console log terminal.

### OAuth MCP Integrations & Microsoft Word Authoring
- **Connected Apps (`src/components/ConnectModal.tsx`, `backend/mcp_client.py`)**: PKCE OAuth 2.1 with AES-encrypted token persistence (`backend/crypto.py`) and automatic token refresh for **Gmail**, **Google Drive**, **Google Calendar**, and **Notion**, plus custom remote MCP servers over SSE or Streamable HTTP (`backend/mcp_pool.py`).
- **Built-in Microsoft Word MCP (`backend/word_mcp.py`, `src/components/WordDocumentViewer.tsx`)**: Creates and version-edits structured documents (`v1`, `v2`), renders a paginated A4 preview with KaTeX math in the inspector, and exports native `.docx` binaries with LaTeX equations compiled to Word OMML via `backend/MML2OMML.XSL`.

### Dual-Track Memory & Document Parsing
- **User Soul Profile**: Stores persistent user preferences, identity facts, habits, and pre-approved trusted actions in Supabase `user_memories` (`backend/memory_engine.py`).
- **Self-Learning Problem Memory**: Logs encountered bugs, fixes, and prevention rules into SQLite FTS5 (`log_problem`, `log_solution`, `search_memory`).
- **Document Parsing & RAG (`backend/rag_parser.py`, `backend/rag_engine.py`)**: Parses uploaded files up to 50 MB (`PDF`, `DOCX`, `XLSX`, `PPTX`, and plain text/code) and indexes chunks into SQLite FTS5 for scoped or cross-session retrieval.

### Background Cron Scheduler (`/schedule`)
- Typing `/schedule <timing and task>` parses local time (defaulting to IST `+05:30` when unspecified) into a UTC cron expression and presents a confirmation card (`src/components/ScheduleSetupWidget.tsx`).
- `backend/scheduler.py` evaluates active schedules in the background and spawns isolated `CronTaskAgent` loops (`backend/cron_agent.py`), prioritizing the user's selected Kilo Code model first (including free models) and falling back to `kilo-auto/free` only if the chosen model fails.

### Rich Inline Widgets, Sharing & Native PDF Export
- **Interactive Response Widgets**: Maps (`Leaflet` / `MapLibre`), analytics charts (`Recharts`), collapsible timelines, weather cards, Mermaid diagrams, KaTeX math, live image search grids, and a consulted-sources drawer.
- **3-Dots Menu & Browser Print-to-PDF (`src/components/ChatHeader.tsx`, `src/components/ChatPrintView.tsx`)**: The chat header menu provides **Download PDF** and **Share as link**. Print-to-PDF triggers `window.print()` with `@media print` document styling, converting non-printable widgets (`Map`, `Weather`, `Chart`, `Timeline`, `FunctionPlot`, `ScheduleSetup`, MCP workspace cards, galleries, Mermaid specs, and generated code files) into readable static print blocks without raw markup.
- **Signed Share Links & Recipient Cloning (`backend/routers/sessions_router.py`, `backend/database.py`)**:
  - `POST /sessions/{id}/share` mints HS256-signed `chat_share` tokens bound to `session_id` and owner while keeping private `/sessions/{id}` routes locked behind user ownership checks.
  - **Logged-out visitors** (`GET /sessions/shared/{id}?share_token=...`) open the conversation and inspect/download generated workspace artifacts in strict read-only mode (sidebar hidden; edits/retries/comments disabled) with a `"Want access to modify the chat? Sign-up to VoxKage"` CTA that preserves the pending share link across sign-up/OAuth.
  - **Signed-in recipients** (`POST /sessions/shared/clone`) automatically clone the shared conversation, messages, generated code artifacts, and session attachments into their own sidebar sessions (with duplicate-clone prevention via `cloned_shares` in `settings_profile`).
- **Authentication & Hardening (`backend/auth.py`, `backend/config.py`)**: Email OTP (signup, login, password reset), `bcrypt` password login, Google OAuth, 365-day JWT with hashed refresh-token rotation, CSRF `Origin`/`Referer` validation on `/auth/*`, and per-endpoint rate limiting.

---

## Tech Stack

| Layer | Technologies |
|---|---|
| **Frontend** | Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS 4, PrismJS, Recharts, Leaflet, MapLibre GL, Mermaid, KaTeX |
| **Backend** | Python 3.11, FastAPI, Uvicorn, WebSockets, `httpx`, `ddgs`, `trafilatura`, `python-docx`, `pypdf`, `openpyxl`, `python-pptx`, `latex2mathml`, `lxml`, `mcp` |
| **Storage** | Supabase (Postgres) + In-process SQLite FTS5 (`backend/voxkage_memory.db`) |
| **Model Gateway** | Kilo Code AI Gateway (`api.kilo.ai/api/gateway`) |
| **Deployment** | Vercel (frontend), Hugging Face Spaces Docker SDK (backend), GitHub Actions (12h keep-alive) |

---

## Running Locally

### Prerequisites
- Node.js 20+ and npm
- Python 3.11+
- A Supabase project (tables: `sessions`, `messages`, `user_settings`, `user_memories`, `schedules`, `oauth_sessions`, `message_feedback`)
- A Kilo Code API key from [kilo.ai](https://kilo.ai)

### 1. Clone and Install Dependencies

```bash
git clone https://github.com/ayushdwivedi001/VoxKage-Web.git
cd VoxKage-Web

# Frontend
npm install

# Backend
cd backend
pip install -r requirements.txt
```

### 2. Configure Environment Variables

Create `.env.local` in the repository root:

```env
NEXT_PUBLIC_BACKEND_URL=http://localhost:8000
# Optional: enables Google Sign-In button on login screen
NEXT_PUBLIC_GOOGLE_CLIENT_ID=your_google_oauth_client_id
NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION=

# Server-side credentials for Next.js /api/completions/proxy (never exposed to browser)
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_KEY=your_supabase_service_or_anon_key
KILO_API_KEY=your_kilo_api_key
```

Create `backend/.env`:

```env
# Required — backend will not start without these
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_KEY=your_supabase_service_or_anon_key
JWT_SECRET_KEY=generate_a_strong_random_secret
KILO_API_KEY=your_kilo_api_key

# Optional — CORS & token encryption
ALLOWED_ORIGINS=http://localhost:3000,https://voxkage-ai.vercel.app
TOKEN_ENCRYPTION_KEY=generate_a_fernet_or_32byte_secret

# Optional — OAuth & MCP integrations
GOOGLE_CLIENT_ID=your_google_client_id
GOOGLE_CLIENT_SECRET=your_google_client_secret
NOTION_CLIENT_ID=your_notion_client_id
NOTION_CLIENT_SECRET=your_notion_client_secret

# Optional — Email OTP relays (configure any one for signup/reset emails)
BREVO_API_KEY=
RESEND_API_KEY=
SMTP_SERVER=smtp.gmail.com
SMTP_USERNAME=
SMTP_PASSWORD=
SMTP_SENDER=

# Optional — stock image search before DuckDuckGo fallback
PEXELS_API_KEY=
```

### 3. Start the Application

```bash
# Terminal 1 — FastAPI backend (port 8000)
cd backend
uvicorn main:app --reload --port 8000

# Terminal 2 — Next.js frontend (port 3000)
npm run dev
```

Optional — connect the local laptop bridge for local desktop execution tools:

```bash
python laptop_bridge.py --local
```

### 4. Using VoxKage
1. Open [http://localhost:3000](http://localhost:3000) and sign in via Email OTP, Password, or Google OAuth.
2. You enter the workspace directly—open the model selector to pick from Kilo Code's free or upgrade models, star favourites to sync them across devices, and pick a reasoning variant (`Low`–`Max`).
3. Toggle between **Work** and **Plan** mode in the prompt bar, attach documents up to 50 MB, or connect Gmail, Google Drive, Google Calendar, Notion, and Microsoft Word from the connectors menu.
4. Use `/schedule <when> <task>` to create recurring cron automations, `/compact` to compress long conversation histories, and the header `⋮` menu to export a clean PDF or share a conversation link.

---

## Deployment

| Component | Platform | Setup |
|---|---|---|
| **Frontend** | Vercel | Link the repo to Vercel and set `NEXT_PUBLIC_BACKEND_URL`, `NEXT_PUBLIC_GOOGLE_CLIENT_ID`, `NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION`, `SUPABASE_URL`, `SUPABASE_KEY`, and `KILO_API_KEY` in Vercel Environment Variables. |
| **Backend** | Hugging Face Spaces (Docker) | Configure `HF_TOKEN` in `backend/.env` and run `python deploy.py` (syncs secrets and pushes `backend/` to a Docker Space on port `7860`), or deploy `backend/Dockerfile` directly. |
| **Keep-Alive** | GitHub Actions | Add `VOXKAGE_WEB_SPACE_URL`, `SUPABASE_URL`, and `SUPABASE_KEY` to repository secrets to enable the 12-hour heartbeat in `.github/workflows/keep_alive.yml`. |

---

## Project Structure

```text
VoxKage-Web/
├── .github/workflows/
│   └── keep_alive.yml              # 12h HF Space + Supabase heartbeat & 45d repo keep-alive
├── src/
│   ├── app/
│   │   ├── api/completions/proxy/  # Server-side Next.js SSE streaming proxy (Kilo Code Gateway)
│   │   ├── oauth/callback/         # OAuth callback handler
│   │   ├── [sessionId]/            # Direct session route
│   │   ├── layout.tsx              # Root layout, theme boot script, KaTeX styles
│   │   └── page.tsx                # Main application shell
│   ├── components/                 # Chat workspace, ChatPrintView, TaskListWidget, FileInspectorPanel, widgets, modals
│   ├── hooks/                      # useAgentCompletion, useAttachments, useAuth, useChatSessions, usePanelResizer
│   └── lib/                        # api.ts, modelsHelper.ts, chatHelpers.tsx, buildModeStore.ts
├── backend/
│   ├── main.py                     # FastAPI entry point, CORS/CSRF middleware, router registration
│   ├── routers/                    # auth, health, mcp, media, models, schedules, sessions, user, websocket
│   ├── mcp_servers/                # Bundled Gmail, Google Calendar, Google Drive, and Notion MCP handlers
│   ├── agent_loop.py               # Tool execution, virtual file verification, WebSocket agent loop
│   ├── auth.py                     # JWT, refresh tokens, bcrypt, multi-relay OTP delivery
│   ├── compaction.py               # /compact session summarization (user-selected Kilo model + fallback)
│   ├── config.py                   # CORS, CSRF middleware, ConnectionManager, rate limiting
│   ├── cron_agent.py               # Isolated background agent for scheduled tasks
│   ├── crypto.py                   # AES-256-GCM encryption for OAuth tokens and system Kilo key
│   ├── database.py                 # Supabase Postgres persistence & encrypted system Kilo key helpers
│   ├── image_engine.py             # Pexels / DDG image search + verification
│   ├── image_search_engine.py      # Pinterest + research-chip image search
│   ├── kilo_client.py              # Kilo AI gateway client, 5-min model cache, dynamic model resolution
│   ├── mcp_client.py               # OAuth PKCE & MCP server introspection
│   ├── mcp_pool.py                 # Pooled SSE / Streamable HTTP MCP client connections
│   ├── memory_engine.py            # Soul Profile (Supabase) + Problem/Solution memory (SQLite FTS5)
│   ├── prompt_utils.py             # Shared system instructions & history role sanitization
│   ├── rag_engine.py               # SQLite FTS5 document indexing & BM25 querying
│   ├── rag_parser.py               # PDF, DOCX, XLSX, PPTX, image, and text extraction + chunking
│   ├── scheduler.py                # Cron expression parser & background loop
│   ├── sqlite_db.py                # SQLite FTS5 schema initialization
│   ├── tool_schemas.py             # Function-calling schemas exposed to models
│   ├── websearch_engine.py         # Concurrent DuckDuckGo search + trafilatura fetcher + TTL cache
│   ├── word_mcp.py                 # Microsoft Word MCP + LaTeX-to-OMML .docx exporter
│   ├── Dockerfile                  # Python 3.11 Docker build for port 7860
│   └── requirements.txt            # Backend Python dependencies
├── deploy.py                       # Hugging Face Space & Dataset deployment script
├── laptop_bridge.py                # Optional local WebSocket daemon for desktop execution tools
└── package.json                    # Next.js 16 / React 19 frontend dependencies
```
