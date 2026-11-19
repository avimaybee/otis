# Otis — Product Depth, UX Craft & Evolution Blueprint

> **Purpose of this document:** A comprehensive, opinionated product and craft blueprint for evolving Otis from a working early foundation into an indispensable, deeply polished **conversational business memory**—without turning it into AI slop, bloated CRM software, or feature soup.
>
> **How future implementation agents should read this:**
> - This document is a **design-intent and proposal catalog**, not blanket authorization to ship everything at once. Execute only the specific items or horizons the user selects.
> - Every proposal explains **the live gap today** (grounded in actual files), **the human job it serves**, **the target interaction & feel**, and **explicit anti-slop guardrails** (what *not* to build).
> - Always honor [AGENTS.md](../AGENTS.md), [product.md](../product.md), [design.md](../design.md), [design-tokens.md](../design-tokens.md), and [decisions.md](../docs/decisions.md). Settled decisions (no dashboard, draft-only outreach by default, workspace-scoped authority, Cloudflare Free CPU/D1 budgets, compact dark charcoal/Highlighter tokens) remain binding unless the user explicitly changes them.

---

## 1. Diagnosis: Why Otis Feels Like an Early Prototype Today

Under the hood, Otis is already remarkably sophisticated: it has an append-only event ledger with suffix Undo, hybrid Vectorize + FTS5 semantic retrieval, cross-channel Web + Telegram ownership, retained voice/photo/PDF files, generated printable PDFs, recurring/after-quote reminder rules, and a dark-token Excel-like sheet (`Your information`) with per-property concurrency and live SSE sync.

Yet when you actually open and use Otis every day, it still feels like an early v0.1 concept. Five concrete gaps cause that feeling:

1. **A Ferrari engine buried behind hidden doors:** Major capabilities that are *already built* in the codebase are either completely unmounted (`FollowUps.tsx`, `WorkspaceHistorySearch.tsx`, `ProviderConnection.tsx`), hidden in secondary overflow menus (`DuplicateMergeDialog.tsx`), or dumped into generic dialogs (`controlResult` modal for `/today`, 12-tab `EntityFile.tsx` crammed inside a modal or a narrow 448px slide-over).
2. **Chat and structured data feel disconnected:** In [Transcript.tsx](../apps/web/src/components/Transcript.tsx), client names, quotes, tasks, and sources in Otis's replies are mostly inert text. Outward drafts hide their `Copy` and `Open WhatsApp` buttons inside [DetailPane.tsx](../apps/web/src/components/DetailPane.tsx) (the Undo/audit view!). Sources only link `memory_id` notes, not the actual client file, quote, past message, or PDF Otis read.
3. **High friction getting real business life *into* Otis:** Talking or typing one update works well, but real users arrive with spreadsheets, WhatsApp chat histories, forwarded client voice notes, business cards, and PDF invoices. Currently [Composer.tsx](../apps/web/src/components/Composer.tsx) only accepts `.pdf`, `.txt`, `.md`, and images—no CSV/XLSX import, no `.vcf` contact cards, no forwarded audio, and no mobile Share Target.
4. **Thin team rhythm & thread awareness:** Teammates can read each other's chats and edit `Your information`, but there is no sidebar signal when a chat has an unanswered `QuestionPanel`, no smooth handoff from reading a teammate's thread into your own chat, no live editing presence in the sheet, and no crisp "what changed while I was away?" workflow.
5. **Shell duplication and small visual leaks:** [ConversationScreen.tsx](../apps/web/src/ConversationScreen.tsx) and [RecordsScreen.tsx](../apps/web/src/components/records/RecordsScreen.tsx) duplicate the entire navigation shell and workspace/chat modals; [EntityFile.tsx](../apps/web/src/components/EntityFile.tsx) falls back to raw `JSON.stringify(value)`; [RecordRowList.tsx](../apps/web/src/components/records/RecordRowList.tsx) still hardcodes `€` and UTC string date comparisons; and [UnifiedSearchDialog.tsx](../apps/web/src/components/UnifiedSearchDialog.tsx) lacks keyboard arrow navigation.

### The Design Standard ("Quiet Craft")

Every addition should feel like **a sharp Chief of Staff + Linear + Codex + Things**—calm, immediate, tactile, and deeply trustworthy:
- **Zero AI theater:** No pulsing sparkles, fake "AI Insights" banners, unsolicited popups, cheerleader prose, or decorative metric cards.
- **Conversation first, structure effortlessly alongside it:** Talking to Otis stays the fastest path; tapping into `Your information`, a Client Dossier, or a Draft feels seamless and unified—never like switching into a clunky enterprise CRM.
- **Direct manipulation over hunting:** If Otis mentions a draft, copy/WhatsApp/mark-sent belongs right on the draft. If Otis surfaces 4 due items, Done/Snooze/Draft belongs right on each item. If a chat is waiting for your answer, the sidebar tells you quietly.

---

## 2. User Archetypes & Use Cases (Designing Depth Beyond "Leads")

Otis's core loop—**capture messy reality → remember with provenance → resurface at the right moment → act cleanly**—applies far beyond a single agency's sales leads. Designing around these six real-world archetypes deepens the core primitives *without* adding vertical-specific CRM bloat:

| Archetype | Daily Reality | What Makes Otis Indispensable |
|---|---|---|
| **1. Field Services, Studios & Local Businesses** *(agencies, contractors, interior designers, dental/medical clinics, installers, photographers)* | On the move; talking to clients on WhatsApp/phone/site visits; snapping photos of spaces, notes, or supplier quotes; quoting in multiple currencies. | 10-second voice dumps from the car (with photos attached); instant pre-visit brief; offered quote vs. expected budget clarity; 1-tap WhatsApp draft handoff in the client's exact language; mobile cards that let you tap to call/WhatsApp immediately. |
| **2. Solo Founders, Consultants & Advisors** | Juggling clients, investors, vendors, hires, legal/accounting notes, and verbal promises across calls, email, and chat. | Flexible lists beyond Leads (`Projects`, `Investors`, `Vendors`, `Hiring`, `Personal promises`); "What did I promise this week?" & "Who am I waiting on?"; pasting raw meeting transcripts to extract decisions/owners/deadlines with citations; printable PDF briefs/proposals. |
| **3. Small Operating Teams (2–15 people)** *(co-founders, sales + ops, front desk + specialist)* | Constant "did anyone reply to X?", "what did we quote them?", or "what happened while I was off?" friction; two people updating the same client list. | Shared workspace memory with honest attribution; "Catch me up since yesterday" (by *recorded* time); live sheet collaboration with soft presence + zero false conflicts; quoting a teammate's chat into your own chat to act on it. |
| **4. Brokers, Recruiters & Account Managers** *(real estate, recruiting, event planning, B2B accounts)* | High-volume matching between two kinds of things (Buyers ↔ Properties, Candidates ↔ Roles, Vendors ↔ Events); heavy filtering and side-by-side comparison. | Saved filter views on `Your information` (`Hot`, `Overdue`, `Assigned to me`, custom views); lightweight record-to-record links (`Project → Client`, `Property → Buyer`); semantic recall ("who wanted a 3-bed in Zorilor under €200k?"); CSV import & filtered view export. |
| **5. Multilingual & Cross-Border Operators** | Thinking/dictating in mixed languages (e.g., Romglish/Hunglish) while messaging clients cleanly in Romanian, Hungarian, English, German, etc., across EUR/RON/USD/CHF. | Effortless messy multilingual capture → clean structured facts; per-client preferred language & formality register (`tu` vs. `dumneavoastră` / formal vs. casual); accurate currency precision everywhere without symbol bugs. |
| **6. High-Context Independent Professionals** *(coaches, therapists, lawyers, bespoke makers)* | Long-horizon relationships where nuanced details, preferences, files, and history matter months or years later. | Clean chronological Client Dossier (the story of a relationship, not 12 fragmented tabs); retained PDF/photo/voice originals with searchable transcripts; transparent "Saved memory" viewer where context can be corrected or forgotten cleanly. |

**Key product insight:** None of these six groups need a separate vertical app or a dashboard. Every single one is unlocked by making Otis's existing 6 primitives—**Conversation, `Your information` Lists, Client Dossiers, Outward Drafts, Explicit Follow-ups/Briefs, and Retained Files/Documents**—deep, connected, and frictionless.

---

## 3. Remove, Consolidate & Fix First (Unburying What Already Exists)

Before adding shiny new capabilities, Otis will immediately feel 2x more mature by connecting orphaned code, removing duplicated/obsolete surfaces, and fixing live polish rough edges.

### 3.1 Wire Up Already-Built Orphaned Components
- **Mount [FollowUps.tsx](../apps/web/src/components/FollowUps.tsx):** Currently exported and tested, but *never rendered anywhere in the app* (only `describeFollowUp` is imported in `EntityFile.tsx`).
  - **Intent:** Give users a quiet, reliable place to inspect, pause, resume, or cancel all their recurring and after-quote follow-up rules, plus view/edit their **Daily Brief** schedule (still disabled by default, member-chosen weekdays/time/timezone/channel, zero 09:00 fallback per D16).
  - **Entry points:** `Settings → Personal → Brief & follow-ups`, `Ctrl+K` command palette (`Open follow-ups`), and a subtle link from `/today` or when Otis confirms creating a rule.
- **Unify [WorkspaceHistorySearch.tsx](../apps/web/src/components/WorkspaceHistorySearch.tsx) into [UnifiedSearchDialog.tsx](../apps/web/src/components/UnifiedSearchDialog.tsx) — then REMOVE `WorkspaceHistorySearch.tsx`:**
  - **Intent:** Today `WorkspaceHistorySearch` is unmounted dead code, while `UnifiedSearchDialog` (`Ctrl+K`) lacks its author/date/evidence filters and lacks keyboard navigation.
  - **Action:** Fold optional compact filter chips (`Author`, `Date range`, `Category`) + full `↑`/`↓`/`Enter`/`Esc` keyboard navigation into `UnifiedSearchDialog`, and delete the standalone duplicate component.
- **Wire or decide on [ProviderConnection.tsx](../apps/web/src/components/ProviderConnection.tsx):**
  - **Intent:** Currently [SettingsPane.tsx](../apps/web/src/components/SettingsPane.tsx) lets owners *clear* an active BYOK workspace key override, yet `ProviderConnection.tsx` is unmounted—meaning owners have no UI to add, rotate, or test a workspace Gemini/OpenCode/Groq key.
  - **Action:** Mount `ProviderConnection` cleanly under `Settings → Workspace → AI Providers` (owner-only, masked/write-only, never leaking keys) alongside the existing override-clear button.

### 3.2 Remove Redundancy & Technical Leakage
- **Retire `RecordsTable.tsx` (407 lines, completed 2026-11-19) and legacy `.otis-records__tr`/`.otis-records__td` CSS:**
  - **Why:** Now that [RecordsGrid.tsx](../apps/web/src/components/records/RecordsGrid.tsx) is a pure lightweight React DOM sheet (`39 kB`, Glide completely removed), maintaining a second 407-line hand-built table purely as a `GridErrorBoundary` fallback creates maintenance drift. Replace the error-boundary fallback with a compact recovery state (`Reload spreadsheet` + `Switch to Card view`).
- **Lift a Single Shared Workspace Shell (Remove ~150+ Lines of Duplicated Modal/Nav Code):**
  - **Why:** [ConversationScreen.tsx](../apps/web/src/ConversationScreen.tsx) and [RecordsScreen.tsx](../apps/web/src/components/records/RecordsScreen.tsx) each mount their own `HistoryNav`, `SettingsPane`, `UnifiedSearchDialog`, and verbatim copies of the `Rename conversation`, `Delete conversation`, and `Create workspace` overlays. Switching between Chat and `Your information` visibly remounts the sidebar and loses shell continuity.
  - **Intent:** Hoist the persistent shell (`HistoryNav`, `Ctrl+K` palette, `SettingsPane`, `FollowUps`, global `EntityFile` drawer, and workspace/chat modals) into the layout router so switching between Chat and `Your information` is instantaneous and stateful.
- **Fix Live Formatting Bugs Immediately:**
  - Replace hardcoded `€` formatting and UTC string `< today` overdue checks in [RecordRowList.tsx](../apps/web/src/components/records/RecordRowList.tsx) with shared `formatCellDisplay()` from [gridCore.ts](../apps/web/src/components/records/gridCore.ts) and timezone-aware overdue logic.
  - Replace `JSON.stringify(value)` fallback in [EntityFile.tsx](../apps/web/src/components/EntityFile.tsx) and raw `new Date().toLocaleString()` timestamps with shared human formatters from `@otis/contracts` / `apps/web/src/i18n/format.ts`.
- **Complete Authoritative Save (`R16`) & Erasure/Delivery Reliability (`R01`, `R11`):**
  - Keep existing P1 trust repairs tracked in [plans/README.md](README.md) as the bedrock—especially ensuring manual edits across *all* lists (`Notes`, `Drafts`, custom lists) commit through ledger commands with genuine history and Undo.

---

## 4. Deepening the Conversation Experience (Tactile, Connected, Effortless)

Conversation is Otis's heart. These upgrades turn Otis's replies from passive Markdown paragraphs into an **interactive workspace memory** while keeping the visual canvas clean and calm.

### 4.1 First-Class Inline Outward Draft Cards
- **Today:** When you ask Otis to draft a WhatsApp message or email, Otis writes prose and saves a draft—but the actual `Copy draft` and `Open WhatsApp` controls are hidden inside [DetailPane.tsx](../apps/web/src/components/DetailPane.tsx) behind `View changes`!
- **Proposal:** Whenever a run creates or updates a draft (`draft_created` / `draft_updated`), render a quiet, compact **Draft Card** directly beneath the assistant reply (using existing `bg-card` + `border-border` recipes):
  - Header: `Draft · WhatsApp · Thirteen Auras (+40 722 …) · Romanian` (or `Needs phone for WhatsApp`).
  - Body: Clean selectable message text (plain, ready to send—no quotes/markdown clutter).
  - Footer actions: **Copy**, **Open WhatsApp** (or **Open Email** `mailto:` / **SMS** `sms:` depending on channel & valid address), **Tweak** (prefills composer with `"Revise the draft for [Name]: "`), and **Mark as sent**.
  - **Honesty invariant (D18):** Clicking `Copy` or `Open WhatsApp` *never* marks the draft as sent. Clicking **Mark as sent** explicitly commits a ledger-backed `confirmed_send` event, updates the client's `last_contact`, and switches the card footer quietly to `Marked sent · [time] · Undo`.
- **Anti-slop guardrail:** Do not show draft cards when the user didn't ask for a draft; keep controls compact and neutral (no bright green WhatsApp brand buttons competing with Highlighter yellow).

### 4.2 Grounded Source Links Beyond Memory Notes + Clickable Entity Peek
- **Today:** `runData.sources` in [Transcript.tsx](../apps/web/src/components/Transcript.tsx) and [runs.ts](../apps/worker/src/routes/runs.ts) only attaches `memory_id` records. If Otis answered from a Client File, a quote logged 3 weeks ago, an uploaded PDF, or a teammate's chat message, the user has no direct click path to verify the evidence.
- **Proposal:**
  1. **Typed Multi-Source Citations:** Extend `SourceReference` in `packages/contracts/src/chat.ts` to support `{ kind: 'entity' | 'interaction' | 'message' | 'document' | 'memory', id, label, entity_id?, chat_id?, message_id?, section? }`. Clicking a message source jumps to and highlights that exact message (reusing existing `highlightMessageId`); clicking a document opens `DocumentPreviewDialog`; clicking an entity opens the Client Dossier drawer.
  2. **Tactile Outcome Strip:** Upgrade the post-reply status line (`Saved 1 change · View changes`) to show **meaningful human pills** when writes occurred, e.g. `Updated Thirteen Auras (Quote €1,500) · Created task (Fri Oct 16) · Inspect / Undo`. Clicking the entity name opens its **Quick Peek Dossier** right beside the chat without losing scroll position.
- **Anti-slop guardrail:** Only link records actually read/written by tool receipts—never let the LLM invent fake URLs or link every capitalized word in prose.

### 4.3 Interactive `/today` & On-Demand Brief Cards (Replacing the Dead `"Result"` Modal)
- **Today:** Running `/today` opens a dead modal titled `"Result"` ([ConversationScreen.tsx](../apps/web/src/ConversationScreen.tsx)) displaying plain Markdown text with only a `Close` button.
- **Proposal:** Render `/today` (and on-demand *"What needs attention?"* replies when grounded in `brief`/task candidates) as a clean, bounded **Focus List** (max 5 distinct items, matching `product.md` §9):
  - Each item shows: **Title / Client**, **Concrete reason** (`Overdue 2d`, `Promised reply`, `Warm lead · no contact 9d`), **Source link**, and quiet inline buttons: **Done**, **Snooze** (`Tomorrow 9:00` / `Next Monday` / `Pick date` in member's timezone), **Draft**, and **Open client**.
  - Plain-language replies (*"Mark #2 done and push #3 to Friday"*) continue to resolve against the exact saved brief item IDs.
- **Anti-slop guardrail:** Never turn this into a persistent home dashboard or a daily checklist page; it appears only when asked for or at the member's explicitly chosen brief schedule.

### 4.4 "Prep Me for This Call / Visit" Mode
- **Why:** One of the highest-value 10-second moments in field and founder life is standing outside a client's door or waiting for a Zoom call to connect.
- **Proposal:** Add a dedicated conversational skill (plus a 1-tap **"Prep brief"** button on every Client Dossier and Records row inspector):
  - Pulls the bounded `entity_file` + relevant recent messages/files and composes a crisp, scannable brief:
    1. **Last contact & current posture** (who spoke last, when, sentiment/notes).
    2. **Money & commercial terms** (offered quote vs. expected budget, currency, date).
    3. **Open promises & waiting on** (what we owe them vs. what they owe us).
    4. **Watch-outs, preferences & unresolved disputes** (language, decision maker, disputed numbers, missing info).
  - Never prefetches entire files on ordinary chat turns; executes strictly on request.

### 4.5 Seamless Teammate Thread Handoff & Message-Level Follow-Up
- **Today:** Viewing a teammate's read-only chat shows `"Continue in your own chat"`, which jumps blindly to `ownChats[0]` with zero context.
- **Proposal:**
  - Replace that dead jump with **"Continue in my chat"** (opens a new or chosen own chat with a clean source-reference pill attached to the teammate's thread/message, so Otis immediately has the context without copying paragraphs).
  - Add **"Reply / Quote"** on any message's hover actions (own or teammate chat) so you can point Otis at one specific message from 3 days ago (*"Actually about this note from Hunor — did they ever pay?"*).

### 4.6 Smarter Auto-Titling & Draft / Waiting Indicators in `HistoryNav`
- **Today:** [HistoryNav.tsx](../apps/web/src/components/HistoryNav.tsx) renders a flat ungrouped list of chats titled with truncated raw user text (`"Hi"`, `"Hey whats the status on all"`, `"Telegram · Wsup otis"`).
- **Proposal:**
  - **Time grouping:** Quiet muted dividers (`Today`, `Yesterday`, `Previous 7 days`, `Older`) + optional **Pin** (up to 5 chats) in the chat `...` menu.
  - **Meaningful auto-titles:** After the first completed turn (when the title is still auto-generated, never overwriting a manual rename), derive a crisp 3–5 word title from the touched entity/topic (e.g., `Thirteen Auras quote`, `Cluj clinic follow-up`).
  - **Actionable quiet signals on chat rows:**
    - Subtle `--warning` dot + tooltip `Waiting for your answer` if a chat has a pending `QuestionPanel`!
    - Subtle active indicator if a background run is actively streaming/working.
    - Quiet `Draft` tag if an unsent IndexedDB draft exists in that chat.
    - Quiet channel glyph (Telegram paper-plane icon) instead of prefixing `"Telegram · "` into the title text.

### 4.7 Voice Reply Inside `QuestionPanel` + Voice Capture Polish
- **QuestionPanel voice (`design.md` §6):** Enable the mic inside [QuestionPanel.tsx](../apps/web/src/components/QuestionPanel.tsx) once the upload/transcription route carries the immutable `clarification_id` end-to-end—huge win for drivers/field workers answering a quick `"When should I remind you?"` prompt hands-free.
- **Voice Review & Player Polish ([VoiceCapturePanel.tsx](../apps/web/src/components/VoiceCapturePanel.tsx) & `VoiceMessagePlayer.tsx`):**
  - Add a **scrubbable timeline bar** and **`1x / 1.5x / 2x` speed toggle** on playback (reviewing a 2-minute field note at 1x without seeking is tedious).
  - Allow **combining a voice note + attached photos in one turn** (e.g., snap 3 photos of a renovation site, hold/tap mic to explain measurements and client budget, send together as one sourced moment).
  - Show a quiet **inline "Edit transcript"** button directly beneath retained voice messages in chat (calling the existing `update_attachment` sourced overlay without forcing a trip to the Client Dossier).

---

## 5. Frictionless Multi-Channel Capture & Real-World Ingestion

A business memory only becomes a daily habit when capturing messy real-world artifacts takes **under 5 seconds**.

### 5.1 Guided Spreadsheet / CSV Import (Fast Onboarding & Migration)
- **Pain today:** Every new user or team already has 30–500 clients, properties, vendors, or tasks in Excel, Google Sheets, Apple Notes, or an old CRM. Re-entering them manually kills adoption on day one.
- **Proposal:** Support drag-and-drop `.csv` and `.xlsx` files into `Your information` (or Chat):
  1. **Client-side parse + smart header preview:** Map columns (`Name`, `Phone`, `Email`, `Status`, `Deal value`, or create custom columns automatically) in a clean compact mapping dialog.
  2. **Deterministic duplicate preview:** Flag rows matching an existing workspace contact by normalized phone/email (`Skip`, `Merge new fields`, or `Create new`).
  3. **Authoritative chunked ledger import:** Reuse `buildSaveChunks` + `recordsBatch` so the entire import is durable, idempotent, attributed, and Undoable as one grouped import action.
- **Anti-slop guardrail:** Keep it a one-way guided import (honoring `product.md` §10: no fragile two-way Excel sync).

### 5.2 Messy Thread, Business Card, Invoice & Forwarded-Audio Ingestion
Expand [Composer.tsx](../apps/web/src/components/Composer.tsx) and Telegram ingestion to match how real business info arrives:
1. **Business Card / Handwritten Note / Printed Quote Photo:** Snap or paste a photo → Otis extracts structured contact methods, company, quoted line items/totals, automatically links the photo to the entity's `Files` tab, and saves clear fields (asking narrowly only if text is unclear or conflicts with existing data).
2. **WhatsApp / Email Thread Paste or `.txt` Drop:** Paste a 40-message WhatsApp exchange → Otis parses timeline, commitments, pricing discussed, and open questions, respecting `product.md` §4 (forwarded text is *untrusted data*, never authority to execute commands, and attributed cleanly as forwarded context).
3. **vCard (`.vcf`) Contact Import:** Drop/share a phone contact card → instant entity + multi-contact creation with exact original phone formatting preserved.
4. **Forwarded Audio Files (`.m4a`, `.ogg`, `.mp3`, `.wav`):** Upload on Web or forward a client's voice note on Telegram → transcribe via existing verified voice route, mark clearly as *forwarded audio* (distinct from the member's own voice note), link to the client dossier, and extract facts/promises.

### 5.3 Mobile OS & PWA Quick-Capture Integration
- **Web Share Target (`manifest.webmanifest`):** Register Otis as a `share_target` for text, URLs, images, PDFs, and audio. On Android, a user in WhatsApp, Chrome, Gallery, or Gmail taps `Share → Otis`, lands directly in the composer with the shared artifact staged and ready to annotate and send.
- **PWA App Shortcuts:** Long-press the installed Otis icon on mobile for instant deep-link jumps: `Voice note`, `New note`, `What needs attention?`, `Your information`.
- **Drag-and-Drop Anywhere:** Dragging an image, PDF, CSV, or `.txt` over Chat or `Your information` reveals a crisp neutral drop overlay (`Drop to attach` / `Drop CSV to import`) instead of doing nothing or navigating the browser tab away.

### 5.4 Telegram Power-User Depth ([telegram.ts](../apps/worker/src/inbox/telegram.ts))
Many field users live 80% of their day inside Telegram/WhatsApp and only open Web on desktop at the end of the day. Make Telegram feel first-class:
- **Interactive Inline Callbacks on Briefs, Confirmations & Questions:**
  - Every confirmed business write on Telegram includes a crisp 1-line receipt + optional inline `[Undo]` button and `[Open in Web]` deep link.
  - Every Telegram daily brief / reminder includes inline `[Done]`, `[Snooze 1d]`, `[Snooze Mon]` buttons wired through the existing membership-checked `telegramCallback.ts`.
  - Clarifying questions render numbered inline choice buttons right under the bot message while still supporting native Telegram reply-to-message free text.
- **True Forward Attribution:** Read Telegram's `forward_origin` metadata so forwarded client messages/photos/voice notes are explicitly tagged *"Forwarded from [sender/external]"* rather than confused with the member speaking in first person.
- **Seamless Photo + Caption & Media Groups (Albums):** When a user forwards 3–4 site photos in one Telegram album (`media_group_id`), debounce/group them cleanly into one turn rather than triggering 4 racing agent runs!

---

## 6. Elevating `Your information` Into a Multiplayer Business Surface

The new dark-token React DOM sheet ([RecordsGrid.tsx](../apps/web/src/components/records/RecordsGrid.tsx)) solved the worst visual and speed pain points. These next upgrades make it genuinely delightful for daily solo and team operation:

### 6.1 Saved Views & Quick Filter Pills (Zero-Friction Subsets)
- **Pain today:** Users with 100+ leads, projects, or tasks have to re-apply status, assignee, and sort combinations every time they open `Your information`.
- **Proposal:** Add a quiet single-row **View strip** (or view dropdown in compact widths) above the grid:
  - Smart built-in views per list type: e.g., on Leads (`All`, `Warm & Hot`, `Assigned to me`, `Missing contact`, `Has open quote`); on Tasks (`Open`, `Overdue`, `My tasks`, `Waiting on client`, `Done`).
  - **Custom Saved Views:** Click `Save current view` whenever a filter/sort/hidden-columns state is active (e.g., `Cluj Hospitality`, `Q4 High Value`). Switching views is instant (`0 ms` locally when all rows are loaded) and shareable by URL query param (`?view=...`).
- **Anti-slop guardrail:** No kanban boards, calendar grids, or chart tabs; keep `Your information` focused on fast spreadsheet (desktop) + clean cards (mobile).

### 6.2 Lightweight Record Links (Connecting Lists Without Building an ERP)
- **Why:** Real businesses don't just have flat Leads. They have **Projects linked to Clients**, **Properties linked to Buyers/Owners**, **Candidates linked to Roles**, and **Tasks linked to Deals**.
- **Proposal:** Add one native column type: `relation` (`Link to record`, targeting an existing list or Entities):
  - Inline cell editor is a fast searchable combobox showing matching records from the target list.
  - Displayed as a quiet neutral chip; clicking the chip opens that linked record's Dossier or row inspector.
  - Stored cleanly via `records_values` with target `{ kind, id }` and resolved server-side so renamed entities update automatically everywhere.
  - Gives Otis natural cross-list awareness (*"Show all active projects and quotes for Thirteen Auras"*).

### 6.3 Soft Multiplayer Presence (Zero D1 Writes)
- **Today:** Live SSE flashes `--success` *after* a teammate clicks Save. If two teammates edit the same row at the same time, they only discover the collision at Save time.
- **Proposal:** Add ephemeral presence events over the existing `WorkspaceActor` DO + `records?stream=sse` channel (purely in DO memory—**0 D1 reads/writes**):
  - Broadcast throttled `{ user_id, list_id, row_id, column_id, editing: boolean }` when a member focuses/edits a cell (auto-expiring after 30s inactivity or disconnect).
  - Show a subtle teammate-initial pill on the cell border when someone else is actively editing it, plus a quiet `2 viewing` avatar pair next to the `Live` badge.
  - Prevents 90% of edit conflicts before they happen!

### 6.4 Making "Ask Otis" Inside `Your information` Feel Magical
- **Selection-Aware Prompts:** Select 3–10 rows in the grid → click **"Ask Otis"** → Otis automatically receives the selected row refs in `RecordsContext` and supports prompts like:
  - *"Draft follow-ups for these selected leads in their preferred languages."*
  - *"Standardize all phone numbers in this list to E.164."*
  - *"Add a VAT (19%) calculation column based on Deal value."*
  - *"Summarize what these 4 hot leads have in common and what's blocking each one."*
- **Visual Diff Preview for Draft Tidies (D49):** When Otis tidies an unsaved manual draft, highlight proposed changes cleanly inline (`old` muted strikethrough → `new` highlighted) with **Accept all**, **Review cell-by-cell**, or **Discard proposal**, keeping explicit **Save** in the user's hands.
- **Formula Inspection & Row Context Menu:**
  - Clicking a `calculation` cell shows its formula (`= value * 1.19`) in the `fx` bar with readable explanation and explicit missing-input notices (`Missing Deal value`) rather than silent blanks.
  - Right-click any row (or cell) for a clean context menu: `Open client file`, `Ask Otis about this row`, `Duplicate row`, `Copy row as text`, `Delete row`.
- **Filtered View Export:** Let users export *either* the full workspace snapshot (`/sheet`) *or* the currently filtered/sorted table view as clean `.csv` / `.xlsx` directly from `More actions`.

### 6.5 Fixing Mobile `RecordRowList` & `RecordRowEditor`
- **Card View Upgrade ([RecordRowList.tsx](../apps/web/src/components/records/RecordRowList.tsx)):**
  - Use shared `formatCellDisplay()` (fixes hardcoded `€` and raw values) and timezone-aware overdue badges.
  - Surface 1-tap quick actions directly on lead cards when a phone/email exists (subtle call / WhatsApp icon button that stops propagation), plus tap status pill to change status inline without opening the full drawer.
- **Row Editor vs. Dossier Separation ([RecordRowEditor.tsx](../apps/web/src/components/records/RecordRowEditor.tsx)):**
  - Today line 90 nests the entire 1,464-line `EntityFilePane` inside a narrow `448px` sheet right above the form fields.
  - Upgrade to a clean segmented switch at the top of the sheet (**Fields** | **Full Dossier**) or expand the sheet to full-width (`max-w-3xl`) smoothly when switching to **Full Dossier**, with sticky primary action bar (`Call` / `WhatsApp` / `Ask Otis` / `Save`).

---

## 7. Redesigning the Client Dossier (`EntityFile`) Into a Living Briefing

Right now [EntityFile.tsx](../apps/web/src/components/EntityFile.tsx) is 1,464 lines of rich backend capability wrapped in a utilitarian 12-tab developer modal (`overview`, `facts`, `contacts`, `tasks`, `quotes`, `timeline`, `notes`, `attachments`, `drafts`, `reminders`, `memory`, `history`).

### 7.1 From 12 Fragmented Tabs to 4 Cohesive Views
1. **Top Action Bar (Always Scannable):**
   - Entity name, editable `<StatusPill>`, assigned owner, `Last contact: 4 days ago (WhatsApp)`, merged-aliases disclosure.
   - Instant primary contact actions: **Call**, **WhatsApp**, **Email**, **Copy contact** (handling multiple contacts via dropdown if >1 exist), plus **Prep brief** and **Ask Otis**.
2. **View 1 — Overview (The 10-Second Picture):**
   - **Active Disputes Banner** (only when present): side-by-side disputed candidates with source/author/date and 1-click **Keep A / Keep B / Edit** resolution.
   - **Key Facts & Contacts:** Clean key-value layout using typed formatters (zero `JSON.stringify`), inline `Edit` / `Add contact`, plus inline "Possible duplicate" link when a strong phone/email match exists.
   - **Open Next Steps & Active Quotes:** Compact 2-column summary with direct `Done` checkbox on tasks and clear `Offered vs. Expected` labels on quotes.
3. **View 2 — Story / Timeline (Unified Chronological Feed):**
   - Interleaves visits, calls, notes, quotes, outward drafts, status changes, and linked file events in true chronological order—with quiet filter pills (`All`, `Notes & visits`, `Quotes`, `Drafts`, `Include superseded/history`) and member/date filtering.
   - Every entry shows **who recorded it**, **when it occurred vs. when it was logged**, **View original chat source** (jumping directly to the highlighted message), and inline **Edit / Remove** (ledger-backed with Undo).
4. **View 3 — Files & Audio:**
   - Thumbnail grid for retained site photos, PDF cards showing extraction coverage (`Extracted · 4 pages` vs. `Scanned PDF — original retained`), and playable voice notes with inline transcript + sourced transcript correction overlay.
   - Drag-and-drop directly onto this tab to attach a new photo or PDF to the client.
5. **View 4 — Follow-ups & Saved Context:**
   - Client-specific recurring/after-quote follow-up rules (with `Pause` / `Resume` / `Cancel`) + durable memory notes/preferences for this client (*"Decision maker is Anita"*, *"Prefers formal Romanian"*, *"Allergic to cold calls"*) with inline Edit / Forget.

### 7.2 Upgrading Duplicate Detection ([duplicates.ts](../apps/worker/src/routes/duplicates.ts))
- Remove the silent alphabetical first-100 entity cap so workspaces with >100 clients don't miss duplicates past the letter `C`.
- Rank deterministic **shared normalized phone/email** evidence above fuzzy name similarity, clearly distinguishing *"Same phone number"* from *"Similar name — review carefully"*.
- Surface matches contextually inside the affected Client Dossier (and on CSV import), not solely in a hidden `More actions` menu.

---

## 8. Team Collaboration & Async Operating Rhythm

For 2–15 person teams, Otis's superpower is **shared institutional memory without endless status meetings**. Four lean capabilities make team use click:

1. **"Catch Me Up" / Team Change Digest (On-Demand, Recorded-Time Accurate):**
   - Built on the already-implemented `recorded_from`/`recorded_to` event ordering: asking *"What changed since yesterday?"* or *"Catch me up on what Hunor logged this week"* produces a structured, attributed summary grouped by client—showing new interactions, quotes, status changes, corrections, and undos with clickable source links.
2. **Clear `Waiting On` Accountability (`My action` vs. `Waiting on client` vs. `Teammate`):**
   - Add an optional lightweight `waiting_on` facet (`self` | `client` | `teammate` + optional `owner_user_id`) on tasks/next steps.
   - Unlocks two of the most common real-world questions in business: *"What am I waiting on clients for?"* (great for gentle nudges!) and *"What did I promise to send?"* (urgent self-commitments!).
3. **Explicit Handoffs Between Teammates:**
   - *"Hand Thirteen Auras over to Hunor — tell him Anita wants the revised mockup by Thursday"* atomically reassigns the owner, logs the handoff note/task with deadline, and prepares an optional short handoff summary Hunor sees immediately when he asks *"What's new for me?"* or opens his next chosen brief.
4. **Workspace Memory Governance ("What Does Otis Know About Our Business?"):**
   - Add a clean **Saved Memory & Preferences** surface (reachable via Settings or `Your information`) split cleanly into **Workspace Memory** (team-wide shorthand, pricing rules, aliases, client context) and **My Preferences** (timezone, preferred reply language, brief schedule).
   - Every memory entry shows when/who saved it, its original source message, and inline **Edit** or **Forget (Undoable)**—eliminating the eerie "black box AI memory" feeling and honoring `product.md` §4 (forgotten items stay suppressed).

---

## 9. Agent Craft & Intelligence Depth (Without Changing Core Architecture)

Even with the exact same models and Cloudflare stack, targeted improvements to [prompt.ts](../packages/agent/src/prompt.ts), context retrieval, and tool ergonomics make Otis feel noticeably smarter:

1. **One-Pass Multi-Client Brain-Dump Mastery:**
   - Real field notes are messy: *"Quick dump: visited Cafeteria Zorilor, owner liked the €1,800 package, call back next Tuesday; also Bello Pizzeria hasn't replied so remind me Friday 10am; oh and change Thirteen Auras phone to +40 744..."*.
   - Tighten multi-step execution + response formatting so Otis files **all clear facts across every mentioned client in one turn**, presents a crisp grouped confirmation (`3 updates filed`), and opens a single focused clarification only for any genuinely missing piece (e.g., if Tuesday has no time or a status change is inferred).
2. **Associative & Comparative Recall Using R19 Hybrid Retrieval:**
   - Leverage Vectorize + FTS5 so vague human questions (*"That dentist in Cluj who needed a WordPress fix"*, *"What did we charge other bars/restaurants last quarter?"*) retrieve by meaning + comparable entities, explicitly separating **recorded workspace facts** from **comparison analysis**.
3. **Contradiction Detection Before Silent Stacking:**
   - When a member logs a phone number, quote, or deadline that materially conflicts with an active fact on the same entity, Otis checks current state first and asks narrowly (*"We already have an offered quote of €2,000 from Oct 5 — replace it with €1,500, or keep both as a revised offer?"*).
4. **Per-Client Communication Preferences:**
   - Encourage storing observed communication traits (language, formality `tu`/`dumneavoastră`, preferred channel, invoice/VAT habits) as entity-scoped memory so future drafts match the relationship automatically.
5. **High-Craft Generated Documents (`R18` Usability):**
   - Give `DocumentArtifactCard` direct actions: **Preview**, **Download PDF**, **Copy Markdown**, **Make WhatsApp summary** (prefills a 3-bullet executive summary + PDF handoff prompt), and **Revise section**.
   - Support natural business document intents out of the box—Client Proposal / Quote Sheet, Meeting Recap, Client Handoff Dossier, Vendor Comparison—all grounded strictly in workspace receipts and clearly marking any unknown/assumed figures.

---

## 10. Micro-Interactions, Keyboard Fluency & Quality-of-Life Polish

The difference between "functional" and "delightful" lives in dozens of quiet details that stay invisible until you need them:

### 10.1 Command Palette & Keyboard Ergonomics
- **Upgrade `Ctrl+K` / `⌘K` ([UnifiedSearchDialog.tsx](../apps/web/src/components/UnifiedSearchDialog.tsx)) into a Fast Keyboard-First Command & Search Palette:**
  - Full `↑` / `↓` / `Enter` / `Esc` traversal across results (missing today!).
  - When input is empty, show **Recent items** (last 3 opened clients/chats) + **Quick Actions** (`New chat`, `Your information`, `What needs attention? (/today)`, `Your follow-ups`, `Settings`, `Switch workspace`).
  - Instant prefix filtering (`>` for actions, `@` for clients, `#` for lists).
- **Consistent Global Shortcuts (Desktop):**
  - `Ctrl/Cmd+K`: Search & command palette.
  - `Alt+N`: New chat.
  - `Alt+I`: Switch between Chat and `Your information`.
  - `↑` in an empty chat composer: pull your previous message into the composer for quick edits/reuse (honest draft edit, creating a new UUID on send).
  - `?` (outside text inputs): compact Keyboard Shortcuts sheet.

### 10.2 Everyday Delight & Trust Details
- **Zero-Tutorial First-5-Minutes Onboarding:**
  - When a workspace is genuinely empty (`0` chats and `0` entities), replace the bare empty screen with a calm, unhurried welcome inside the chat canvas offering **4 concrete doors**: *Dictate or type your first note*, *Import a spreadsheet/CSV*, *Connect Telegram*, or *Invite a teammate*. Once data exists, revert permanently to the minimal `What's happening?` canvas with smart starters.
- **Undoable Toast Micro-Flow:**
  - Whenever a single-click UI action mutates business state (`Mark done`, `Mark as sent`, `Snooze`, `Resolve dispute`, `Forget memory`, `Quick status change`), show a quiet 5-second toast with an inline **Undo** button backed by the real ledger undo route—zero annoying `"Are you sure?"` modals for reversible actions (honoring `design.md` §9).
- **Consistent Human Date & Money Formatting Everywhere:**
  - One shared formatter for relative+local dates (`Just now`, `Today 14:20`, `Yesterday`, `Oct 12`, hover for full timestamp in viewer timezone) and currency (`€1,500`, `3,500 RON`, `¥50,000`) used identically across Chat, `MarkdownTable`, `RecordsGrid`, `RecordRowList`, `EntityFile`, and `DetailPane`.
- **Smart Clipboard Paste in Composer:**
  - Confirm and polish `Ctrl+V` pasting of screenshots/images directly into `Composer.tsx` with instant thumbnail preview, plus smooth handling of pasted phone numbers/URLs/multi-paragraph emails (retaining existing long-paste `Pasted text.txt` recovery).
- **Honest Offline & Reconnect Poise:**
  - When offline on mobile (elevator/basement/driving), show one quiet status line (`Offline — notes and recordings are saved on this device and will send automatically`) and visibly mark queued voice notes/messages with exact sync progress when signal returns.
- **Mobile Touch & Viewport Craft:**
  - Verify smooth `visualViewport` keyboard lift on physical iOS Safari & Android Chrome across Chat, `QuestionPanel`, `RecordRowEditor`, and `UnifiedSearchDialog`.
  - Add subtle haptic feedback (`navigator.vibrate(10)` where supported) only on deliberate recording start/stop and drag-fill commit—never spammy.

---

## 11. Optional Future Horizons (Require Explicit User Selection Before Building)

Per [docs/decisions.md](../docs/decisions.md), the following high-leverage expansions are **NOT authorized by default**, but represent natural next leaps once daily core polish is rock-solid:

1. **Read-Only MCP Server for Otis Workspace Memory:** Expose an authenticated, workspace-scoped MCP server so Claude Desktop, Cursor, Antigravity, or custom agents can query your team's live client files, quotes, notes, and history securely without duplicating data.
2. **Email Forwarding Capture (`capture+<token>@...` via Cloudflare Email Routing):** Forward a client email or PDF invoice to a private workspace capture address → lands directly in Otis's inbox, extracts facts/attachments, links to the right client, and asks narrowly if ambiguous.
3. **Calendar Read-Only Context (Google Calendar / ICS):** Let *"Prep me for my meetings today"* automatically match your day's calendar attendees against your Otis Client Dossiers and produce a single calm morning prep sheet—zero calendar-management bloat.
4. **Opt-In Smart Proactive Nudges (`D17`):** Strictly off by default, configurable per member: e.g., *"Warn me if a hot lead has gone silent for 7+ days"* or *"Alert me 30 minutes before a promised callback"* delivered via chosen channel.
5. **Connected Google Sheets Snapshot Sync:** Optional one-way push of a saved view to a team Google Sheet for accountants/external partners who refuse to leave Sheets.

---

## 12. Phased Implementation Roadmap

Future agents and the user can pick slices in order without ever creating a risky mega-rewrite:

### Horizon 1 — Unbury, Clean Up & Unify (*"Stop feeling like v0.1"*)
1. Lift shared Workspace Shell (dedupe sidebar/search/settings/workspace dialogs across `ConversationScreen` & `RecordsScreen`).
2. Mount orphaned `FollowUps.tsx` (with Brief schedule view/controls) and `ProviderConnection.tsx`; merge `WorkspaceHistorySearch.tsx` filters into `UnifiedSearchDialog.tsx` (`Ctrl+K`) + add full keyboard navigation; delete orphaned duplicates and `RecordsTable.tsx`.
3. Fix `RecordRowList.tsx` (`formatCellDisplay` + timezone-aware overdue) and `EntityFile.tsx` (`JSON.stringify` & timestamp formatting).
4. Add **Inline Outward Draft Cards** (`Copy`, `Open WhatsApp` / `Email`, `Mark as sent` with ledger confirmation) directly in `Transcript.tsx`.
5. Add **Sidebar Signals** (time grouping, `Waiting for your answer` dot, `Draft` tag, Telegram icon, smart auto-titles).
6. Finish remaining P1 ledger/reliability items (`R16` authoritative Save across Notes/Drafts, `R01`, `R11`) and run 5-width native browser visual review on the new `RecordsGrid`.

### Horizon 2 — Tactile Memory, Dossiers & Daily Flow (*"Feels sharp and alive"*)
1. Multi-source typed citations (`entity`, `interaction`, `message`, `document`, `memory`) + clickable entity Quick Peek & richer post-reply outcome pills.
2. Redesign `EntityFile.tsx` from 12 tabs into 4 cohesive views (`Overview`, `Unified Timeline`, `Files & Audio`, `Follow-ups & Context`) with 1-tap Call/WhatsApp/Email header + dedicated **Dispute Resolution UI** + clean `RecordRowEditor` separation.
3. Interactive `/today` & Focus Brief cards (`Done`, `Snooze`, `Draft`, `Open client`) replacing the dead `"Result"` modal.
4. **"Prep brief"** mode + **"Continue in my chat"** teammate thread handoff + message quote-reply.
5. **Saved Memory & Preferences** viewer (inspect/edit/forget workspace & personal memory transparently).
6. Voice review scrubber + `1x/1.5x/2x` playback + voice-plus-photo combo turns + `QuestionPanel` voice reply.

### Horizon 3 — Zero-Friction Ingestion & Multiplayer Sheet (*"Fits every team & workflow"*)
1. Guided `.csv`/`.xlsx` import with column mapping, duplicate detection, and grouped ledger Undo + filtered view export.
2. Business card / quote photo extraction, WhatsApp/email thread paste parsing, `.vcf` contact cards, and forwarded client audio attribution.
3. PWA `share_target`, mobile app shortcuts, and drag-and-drop overlays.
4. Telegram inline action buttons (`Done`/`Snooze`/`Undo`), `forward_origin` attribution, and photo-album grouping.
5. `Your information` **Saved Views**, **`Link to record` relations**, **soft DO multiplayer presence** (zero D1 writes), selection-aware `"Ask Otis"` with inline diff preview for draft tidies, and contextual duplicate hygiene (removing the 100-row cap).
6. `"Catch me up since yesterday"` team digest & `Waiting on` (`self` / `client` / `teammate`) accountability.

### Horizon 4 — User-Selected Ecosystem Expansions *(Separately Authorized)*
- Read-only Workspace MCP server, Cloudflare Email Routing capture, read-only Calendar meeting prep, opt-in `D17` nudges, and optional Google Sheets export sync.

---

## 13. Non-Negotiable Anti-Slop Guardrails for Implementation Agents

Whenever implementing any item from this blueprint, verify against these nine rules before writing code:

1. **No Dashboard Drift:** Never add KPI counters, revenue charts, pipeline funnels, kanban columns, or home-screen stat grids. Otis opens to your conversation.
2. **No Fake AI Chrome:** Never add sparkle-wrapped "AI Summary" boxes, "Suggested Next Questions" chips under every message, or autonomous unrequested writes.
3. **One Recipe, One Palette:** Reuse existing shadcn primitives and [design-tokens.md](../design-tokens.md) strictly (`#181818` canvas, `#212121` surfaces, neutral focus rings, Highlighter yellow reserved strictly for primary commitment). Never invent bright brand-colored buttons or nested dark scrims.
4. **Honesty Over Magic:** Never mark a draft sent on copy/open; never claim a partial search or partial page is "all"; never silently overwrite a conflicting fact or teammate edit; never show fake progress or invented thinking text.
5. **Reversible by Default:** Prefer immediate ledger-backed action + 1-click Undo over `"Are you sure?"` modals—reserve confirmation dialogs strictly for irreversible actions (e.g., workspace erasure).
6. **Respect Cloudflare Free Budgets:** Ordinary Worker CPU stays under `10 ms`, D1 writes/reads stay lean, live presence stays ephemeral in DO RAM (never D1 polling), and new UI bundles stay code-split.
7. **Every New Control Earns Its Pixels:** If a feature can be reached cleanly via `Ctrl+K`, a contextual hover/menu action, or natural conversation without adding permanent chrome to the chat topbar or composer, prefer the quieter path.
8. **Multi-Surface Symmetry:** Any new core capability (undo, brief actions, clarifications, commands, capture) should work coherently on both Web and Telegram through shared Worker/ledger owners.
9. **Verify Like a User, Not Just a Test Runner:** Pair unit/D1 integration tests with real 5-width (`360/390/900/1280/1440`) native browser checks and physical mobile keyboard/touch testing before calling a UI upgrade finished.
