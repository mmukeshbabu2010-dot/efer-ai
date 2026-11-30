# EFER AI

A privacy-first, local-first AI workspace built with React, TypeScript, Tailwind CSS (Palette 027), and a framework-agnostic orchestration core (`src/brain/`).

## Key Capabilities

- **EFER Brain (`src/brain/`)**: Pure TypeScript AI routing layer completely decoupled from React (`ModelRegistry`, `AdapterRegistry`, `ContextManager`, `ErrorNormalizer`, permission-based fallback, and streaming turn execution).
- **Provider Adapters**:
  - **EFER Demo** (`mock-demo`): Built-in deterministic streaming simulator for offline testing and flow verification.
  - **Local Ollama** (`local-ollama`): Connects directly to your local Ollama HTTP runtime (default `http://localhost:11434`, requires Ollama CORS access when running in a browser).
  - **Server Proxy** (`/api/chat`, `server-proxy`): Routes requests through the Node production server (`server.js`) using server-side environment variables (`GROQ_API_KEY`, `OPENROUTER_API_KEY`) without ever storing secrets in the browser.
- **EFER Memory & Privacy Controls**:
  - Add, search, edit, categorize, and delete long-term notes stored in browser `localStorage` (`efer-memory-v1`).
  - Save non-Incognito conversation messages to Memory and pause/resume memory injection per thread (`Remember this chat`).
  - **Incognito Mode**: Strictly isolated in temporary RAM, excluded from normal history, exports, Activity Logs, and EFER Memory reads/writes, and wiped cleanly on exit.
- **Active Workspace Tools**:
  - **Code & Engineering**: Capability routing with copyable fenced code blocks.
  - **Documents & Files**: Local text/code document uploads (up to 100 KB per file, 3 attachments per prompt) and local image/camera previews, scanned client-side for accidental secrets before sending.
  - **Voice Interaction**: Web Speech API microphone dictation and browser `speechSynthesis` Read Aloud playback where supported by the browser.
  - **Exports**: Client-side Markdown (`.md`) and JSON (`.json`) exports for normal conversations (blocked in Incognito).


## Local conversation storage

- Normal conversation history is stored on the current browser profile and origin in IndexedDB (`efer-ai-local-workspace`, schema version 1). It is not uploaded to an EFER server or synced to another device.
- The local workspace snapshot is restored when the app opens and updates are written after a short debounce. Interrupted streaming messages are restored with an `aborted` status while preserving any partial response text.
- Conversation data is not encrypted by EFER AI. Anyone with access to the browser profile or code executing on the same origin may be able to read it; do not treat IndexedDB as a secure vault.
- Incognito conversations are never included in the IndexedDB snapshot. Composer drafts, temporary attachment previews, API keys, and provider credentials are also excluded from this conversation store.
- BYOK provider metadata and credentials continue to use their separately documented browser-storage policy. Browser storage is not a secure vault; same-origin malicious scripts or browser extensions may access it.
- If IndexedDB is blocked or unavailable, the app remains usable for the current session and Settings reports that conversations may not survive a refresh. Clearing this browser's site data can permanently remove local conversations.
- This phase is local-only. There is no account login, cloud database, automatic upload, or cross-device synchronization in this implementation.

## Server Environment Variables

To enable live external providers behind `server.js` (`/api/chat` and `/api/health`):

```bash
=...
GROQ_API_KEY=...
OPENROUTER_API_KEY=...
```

Keys are read exclusively on the server and are never exposed to client code or browser storage. When an env key is absent, `/api/chat` returns an explicit `503` error rather than simulating live provider responses.

## Scripts

```bash
npm run dev         # Start Vite dev server on port 3000
npm run typecheck   # Run TypeScript type checking
npm run lint        # Run ESLint
npm test            # Run Vitest unit & component tests
npm run build       # Build production bundle into dist/
npm start           # Serve dist/ and /api/* routes via server.js
```

## Architecture Direction & AI Coding-Agent Instructions

> **This section is the project direction for future work. It is not a claim that every item is already implemented.** Read the existing source code and verify the current behavior before changing anything.

### Product direction

EFER AI should remain **browser-first, privacy-first, and zero-budget where practical**. Prefer a static frontend deployable to GitHub Pages, Cloudflare Pages, or another static host. Do not add a database, paid service, account system, or backend dependency unless a feature genuinely requires it and the project owner approves it.

### Bring Your Own API Key (BYOK)

- Users should be able to connect their own provider account and use their own API key.
- Keep provider configuration (provider ID, endpoint, model, and supported capabilities) separate from credentials.
- **Default credential storage:** keep API keys in `sessionStorage`. This survives a page refresh in the same tab but normally clears when that tab session ends.
- Offer an explicit **“Remember API key on this device”** choice to store a key in `localStorage`. Explain that this is less private on shared devices and is not secure storage.
- Provide a clear **“Clear API key”** action and a way to clear all saved provider credentials.
- Never put API keys in source code, Git, URLs, query strings, analytics, logs, error reports, chat history, or exported conversation files.
- Never send a user's BYOK key to EFER's own server. Send requests directly from the browser to the chosen provider only when that provider officially supports browser-side requests and the required CORS behavior.
- Provider browser support, CORS, authentication headers, model availability, pricing, rate limits, and age/terms eligibility must be checked against current official documentation before enabling an adapter. Do not assume all providers support direct browser calls.
- Use HTTPS for remote provider endpoints. Permit plain HTTP only for explicitly supported loopback/local development connections. Validate custom endpoints and do not silently follow redirects that could disclose credentials or prompts.
- Do not load unnecessary third-party scripts, trackers, or ad scripts. Treat any script running on the EFER origin as potentially able to read browser-stored keys.
- Browser storage is isolated by browser profile, origin, and device; it is **not** a secure vault. XSS, malicious extensions, or compromised same-origin scripts may expose stored keys. Never promise zero risk.

### Static hosting and optional server features

- A static deployment is possible only for features that run entirely in the browser and use providers that allow direct browser requests.
- The existing `server.js`, `/api/chat`, and server-side environment-variable provider path are part of the current codebase. Do not delete or bypass them without inspecting dependencies and tests.
- Keep server-proxy mode optional and clearly distinguish it from direct BYOK mode. Server-side provider keys must remain server-only and must never be bundled into frontend code.
- Document which deployment mode is required by each feature. Do not claim that a fully static host can run Node server routes or protect server-side secrets.

### Accounts and cross-device sync — future, not a prerequisite

- Do not add login or cloud storage just to support BYOK.
- If cross-device chat sync is approved later, evaluate a free-tier service such as Supabase or Firebase for authentication and chat data.
- Prefer **syncing chats only** while keeping API keys local to each device.
- Do not sync API keys by default. Server-side encryption and key sync would introduce additional security, recovery, access-control, and operational responsibilities and require a separate explicit product decision.
- If cloud chat sync is added, enforce per-user authorization (for example, Supabase Row Level Security) and test that one user cannot read or modify another user's data.
- Keep local-only mode functional without an account or cloud connection.

### Instructions for Google AI Studio and other coding assistants

When working on EFER AI:

1. Read this README and inspect the actual files involved before proposing or editing code. Treat source code and tests as the truth about current implementation.
2. Preserve the framework-agnostic TypeScript Brain in `src/brain/`. UI components must not call provider SDKs directly; use the provider adapter and Brain contracts.
3. Make small, focused changes. Do not rewrite the application or replace working architecture without a clear reason and approval.
4. Do not introduce paid dependencies, paid APIs, databases, telemetry, or new backend services without explicit approval.
5. Implement the BYOK storage policy above: session-only by default, optional explicit device persistence, clear-key controls, and accurate privacy explanations.
6. Keep provider adapters honest about capabilities. Never label a provider as supporting image, audio, video, or other features unless its request and response paths actually implement and test those capabilities.
7. Preserve explicit consent for fallback. Never silently send prompts, files, or conversation content to a different provider or destination.
8. Add or update tests for storage lifecycle, key clearing, provider routing, error handling, and privacy boundaries whenever those areas change.
9. Run the relevant tests, typecheck, lint, and production build. Report exactly what ran and whether it passed; never claim checks passed if they were not run.
10. Update this README when architecture, supported providers, deployment requirements, or privacy behavior changes. Clearly label planned features versus implemented features.
11. Do not enable a provider until its official terms and age eligibility have been reviewed for the intended users and use case.
12. Do not merge branches, change unrelated features, or make destructive changes unless the project owner explicitly asks.



## Deployment boundaries

- The Vercel configuration builds and serves the static Vite frontend from `dist/`. It does **not** deploy `server.js` as a Vercel Function.
- On Vercel static hosting, `/api/*` is intentionally excluded from the SPA rewrite and will not be backed by the Node API. The app can still use browser-based BYOK providers that support direct browser access.
- To use the server-side provider proxy, deploy the project as a Node.js service using `npm run build` followed by `npm start`, or provide a same-origin reverse proxy to that Node service. The current browser adapter expects `/api/*` on the same origin.
- Apply equivalent security headers at any alternate hosting layer. Do not configure provider secrets on a static-only frontend deployment.
