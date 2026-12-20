# EntraShift — Brand Identity & Design System Guidelines
**Product:** Custom Open Source M365 to M365 Tenant Migration Tool  
**Target Audience:** Enterprise IT Administrators, Managed Service Providers (MSPs), Cloud Architects  
**Similar Products:** Quest, BitTitan, ShareGate, AvePoint.

---

## 1. Brand Core & Positioning

### 1.1 Brand Essence
**EntraShift** is a secure, cloud-native utility built to streamline complex Microsoft 365 tenant-to-tenant migrations. The name bridges **"Entra"** (the anchor of modern Microsoft identity and directory security) with **"Shift"** (action, progression, and the seamless movement of workloads from source to destination).

### 1.2 Core Pillars
* **Security-First Architecture:** Eliminates global admin credential exposure by utilizing native Microsoft Entra ID App Registrations and scoped Graph API permissions.
* **Decoupled Efficiency:** Leverages high-performance edge computing (Cloudflare Workers) for management, backed by powerful, isolated compute (Azure/Hyper-V) for heavy data movement.
* **Zero-Friction UX:** Replaces bloated, legacy migration screens with an intuitive, minimalist UI that simplifies complex data mapping and bulk CSV discovery.

### 1.3 Voice & Tone
The EntraShift voice should be **Authoritative, Reassuring, and Highly Technical but Accessible**.
* **Do:** Use precise migration vocabulary (e.g., "delta sync," "pre-provisioning," "secret expiry"). Keep copy concise and utility-focused.
* **Do:** Describe the task and its effect, not the infrastructure behind it. "Changes are paused until 00:00 UTC" tells an engineer what to do; "the control plane refused a D1 write" does not. Infrastructure names (D1, Queues, control plane, OAuth handshake) belong on the Settings screen only.
* **Do:** Name tenants by display name first ("Source · Contoso Ltd"); GUIDs are secondary detail.
* **Don't:** Use over-the-top marketing hype, ambiguous buzzwords, or overly casual/playful language that might undermine the perceived security of data-handling enterprise software.

---

## 2. Visual Identity & Logo Design

### 2.1 The Concept
The logo should visually convey security, data transfer, and the Microsoft ecosystem without cloning native Microsoft iconography.

* **Primary Motif:** Two overlapping geometric nodes or brackets representing the Source and Destination tenants, connected by a dynamic, directional "shift" element (a sharp arrow or a bridge of light).
* **Abstract Alternative:** A stylized typography treatment of the letter **"E"** transitioning into an arrow or a fast-forward symbol pointing right, signifying data velocity and progress.

### 2.2 Logo Usage Guidelines
* **Clear Space:** The logo must always be surrounded by clear space equal to at least 50% of the logo's total width to maintain visual integrity in dense IT dashboards.
* **Minimum Size:** 24px height in digital UI layout to ensure the directional elements remain sharp and identifiable.

---

## 3. Color Palette

The EntraShift palette draws loose inspiration from the deep indigos/purples found in Microsoft Entra's branding, balanced with a hyper-modern edge computing aesthetic (slate and deep electric blues).

### 3.1 Primary Brand Colors
* **Entra Indigo (Core Brand Identity & Primary Buttons)**
    * Hex: `#5046E5`
    * RGB: `80, 70, 229`
    * Usage: The logo, primary call-to-action buttons, and "you are here" (current nav item, selected row, active sort header). Nothing else. Labels, static pills and informational badges are neutral, so indigo keeps meaning "act here" or "you are here".
* **Shift Cyan (Data Path & Accents)**
    * Hex: `#0EA5E9`
    * RGB: `14, 165, 233`
    * Usage: Data in motion only: running progress fills, the throughput line, and the source → destination arrow. Never for static values or success; success is green.

### 3.2 UI & Neutrals (Dark/Light Interface)
* **Console Slate (Deep Dark Backgrounds)**
    * Hex: `#0F172A`
    * RGB: `15, 23, 42`
    * Usage: Left-hand navigation sidebar, dark-mode terminal windows, and heavy data table headers.
* **Canvas Gray (Main Application Background)**
    * Hex: `#F8FAFC`
    * RGB: `248, 250, 252`
    * Usage: Main application workspace background, keeping the focus entirely on user tables and configuration settings.
* **Border Gray (Subtle UI Enclosures)**
    * Hex: `#E2E8F0`
    * RGB: `226, 232, 240`
    * Usage: Input box borders, card outlines, and dividers between table columns.

### 3.3 Functional States (Alerts & Indicators)
* **Success (Migration Completed):** Emerald Green (`#10B981`)
* **Warning (Delta Required / Sync Interrupted):** Amber (`#F59E0B`)
* **Error (Auth Expired / Provisioning Failed):** Crimson (`#EF4444`)

**The 700-step rule.** The hues above are for fills, borders and bars. In light mode, state TEXT and state ICONS on white or on their tints use the 700 step: `#047857` success, `#B45309` warning, `#B91C1C` error (tokens `--color-*-text`). The base hues fail 4.5:1 as small text (amber is 2.1:1). In dark mode the dark-palette hues (§6.4) are already text-safe.

**Red means failure.** Crimson is for things that failed or will destroy data. An action that is sensitive but succeeded (a secret rotation, a disconnect in the audit log) is neutral with an icon (e.g. a shield), not red. A healthy screen should be calm; colour is how the console gets loud when something needs attention.

---

## 4. Typography

Typography must prioritize extreme legibility, crisp alignment for data grids, and a native SaaS feel.

### 4.1 UI & Display Sans-Serif
* **Primary Font:** `Inter` (or system fallback: `Segoe UI`, `-apple-system`)
* **Weights & Application:**
    * **Bold (700):** Page titles, primary numbers (e.g., "Active Migrations: 1,242").
    * **Medium (500):** Form labels, table headings, menu choices, email addresses/UPNs in tables.
    * **Regular (400):** Description text, long-form help modals, tooltip text.
* **Scale (rem, so the console follows the browser's text size):** `0.75rem` (12px) helper text, badges, kickers · `0.8125rem` (13px) table cells and mono data · `0.875rem` (14px) body · `1rem` · `1.25rem` section titles · `1.5rem` page titles · `2rem` dashboard numbers.
* **12px floor.** Nothing is smaller than 12px, including uppercase kickers.
* **Numbers that change** (counts, sizes, percentages, timestamps, durations) use tabular figures (`.tabular-nums`) so columns and live values don't jitter.

### 4.2 Data & Log Monospace
* **Code Font:** `JetBrains Mono` (fallback: `Fira Code`, `SFMono-Regular`)
* **Application:** GUIDs (tenant and client IDs), secrets, CSV previews, error classes, and audit-log detail. Nothing else.
* Email addresses and UPNs are **not** mono: they are read as names, so they use Inter 13px Medium. Mono is for values that are copied or compared character by character.

---

## 5. UI & Component Design Patterns

Since the frontend runs via Cloudflare Workers Web UI, design components must remain highly functional, lightweight, and structured for complex data tasks.

### 5.1 Connection Status Cards
When connecting to Source and Destination tenants, status elements should feature a dual-state container layout:
* **Disconnected:** 2px dashed input border (`--color-border-input`, at least 3:1 so the outline is visible) on the inset surface, with an empty state that says what to add: "No source tenant connected. Add the App Registration's tenant ID, client ID and secret."
* **Connected:** A subtle, solid 1px border with an inline green badge reading `Connected via App Reg`. The tenant's display name is the title ("Source · Contoso Ltd"); the tenant ID and a live client-secret expiry sit in the detail list. Fall back to the GUID only when the name is unknown.

### 5.2 User Selection & Workload Grid
The data layout for choosing users should resemble a hybrid spreadsheet/dashboard layout:
* **Zebra Striping:** Alternating rows (surface and `--row-alt`: `#F1F5F9` light, `#172033` dark) to help admins track long lines of user identities across wide screens.
* **Row states:** hover is a 4% text-colour tint (`--row-hover`), shown only when rows are interactive; selected is the indigo tint (`--row-selected`) plus a 3px inset bar in the indigo text tone on the first cell; keyboard focus is an outline only. Numeric columns are right-aligned with tabular figures.
* **Workload Selectors:** Clean, interactive pill-toggle boxes for `Exchange` and `OneDrive` workloads.
    * *Active State:* Filled with Entra Indigo (`#5046E5`) with white text. **Do not place white text on Shift Cyan** — `#0EA5E9` fails WCAG AA contrast (~2.8:1) for text-bearing fills. Cyan is reserved for non-text accents (progress fills, arrows, glows); where a cyan-toned text chip is required, use Cyan 700 (`#0369A1`) fill with white text.
    * *Inactive State:* Light neutral gray fill with muted text.
    * *Static (read-only) State:* Where a workload is only being reported, not chosen, it is a quiet label: 16px icon plus 13px secondary text, no fill, no border. The indigo fill is reserved for the toggle you can press.

### 5.3 Live Migration Progress Bars
* Instead of standard blocky native browser bars, progress bars must utilize a sleek, thin 6px track design (`#E2E8F0`) with a smooth gradient fill moving from `Entra Indigo` to `Shift Cyan` to simulate real-time cloud data flow.
* **The gradient means "running".** Every other state has its own tone, so the bar alone tells you whether work is moving:
    * *Active* (running): the Indigo → Cyan gradient (`#5046E5 → #0284C7` light, `#818CF8 → #38BDF8` dark; both ends keep 3:1 against the track). Only an active job with an unknown total shows the indeterminate sweep.
    * *Idle* (queued): empty track, no motion.
    * *Success:* green. *Warning* (paused, backing off): amber. *Error:* red, frozen at the last value. *Neutral* (cancelled): grey.
* The progress bar must be paired with contextual text updating the user on the specific phase (e.g., `Provisioning OneDrive Site...`, `Migrating Inbox [1.2 GB / 4.5 GB]`).
* **Budget meters** use state colours, not the gradient: indigo text tone when normal, amber 700 (`#B45309` light, `#FBBF24` dark) from 70%, red 700 (`#B91C1C` light, `#F87171` dark) near the cap, with a text note and icon from 70% so colour is never the only signal.

---

## 6. Layout & Design Tokens

### 6.1 Spacing Scale
4px base unit. Permitted steps: `4, 8, 12, 16, 24, 32, 48, 64`. No arbitrary values — dense data grids use 8px cell padding vertical / 12px horizontal; page gutters 24px (desktop), 16px (narrow).

### 6.2 Grid & Breakpoints
* App shell: 240px sidebar (Console Slate) + fluid content area, max content width 1440px.
* Breakpoints: `≥1280px` 240px sidebar; `1024–1279px` 200px sidebar, **labels still visible** (icon-only navigation makes engineers guess); `<1024px` sidebar becomes an overlay drawer that behaves as a modal dialog (the page behind it is inert, focus starts on the first link, `Esc` closes it). Data grids scroll horizontally below 1024px rather than reflowing — admins prefer intact columns.
* **Icon rail (64px) is the user's choice, never automatic.** A "Collapse sidebar" control in the sidebar footer switches to the rail and is remembered per browser. In the rail, each icon shows its label as a tooltip on hover and on keyboard focus.
* **Navigation order:** Dashboard; **Migrate** (Tenant Connections, User Discovery, Mapping & Provisioning, Migration Monitor, numbered 1–4 because they are a sequence); **Review** (Reports, Audit Log); then Settings. Hovering an item gives a faint lift (white at 5%), clearly lighter than the current page's solid fill and indigo bar. The sidebar footer shows the version and build, not the product name again.
* Page titles match the nav labels exactly, and the browser tab reads "<page> · <project> · EntraShift".
* Designed for 1024×768 and up. This is an admin console, not a consumer app; phone layouts are out of scope, but the viewport is responsive so zoom and narrow windows still work.

### 6.3 Radius & Elevation
* Border radius: `6px` inputs/buttons, `8px` cards, `12px` modals, `9999px` pills/badges.
* Elevation (light mode): Level 1 cards `0 1px 2px rgb(15 23 42 / 0.06)`; Level 2 dropdowns/popovers `0 4px 12px rgb(15 23 42 / 0.10)`; Level 3 modals `0 12px 32px rgb(15 23 42 / 0.18)`. Dark mode replaces shadows with 1px borders (`#334155`) plus subtle background lightening.
* Stacking order uses tokens, never raw `z-index` values: sticky 10, top bar 30, drawer scrim 40, sidebar/drawer 50, modal 300, toast 400, skip link 1000.

### 6.4 Dark Mode Palette
Dark mode is a first-class theme (admins run consoles at night), not just the sidebar.

**The theme follows the operating system.** With no choice stored, the console matches the OS light/dark setting and switches live when it changes. The top-bar toggle switches to the opposite of what is on screen: that choice is remembered only while it differs from the OS, and toggling back returns to following the OS. A remembered choice is kept even if the OS later switches to match it, so day/night automation can't undo it.

**Primary fill and primary text are separate tokens.** White text needs a deep indigo fill, but deep indigo is unreadable as text on dark surfaces. Fills use the primary token; links, the selected-row bar, active sort headers and any indigo text use the primary-text token. Hover always darkens a fill, in both themes.

| Token | Light | Dark |
| :--- | :--- | :--- |
| Background | `#F8FAFC` | `#0F172A` |
| Surface / card | `#FFFFFF` | `#1E293B` |
| Zebra row | `#F1F5F9` | `#172033` |
| Border | `#E2E8F0` | `#334155` |
| Input border (inputs, selects, secondary buttons; ≥3:1) | `#7C8799` | `#6E7D93` |
| Text primary | `#0F172A` | `#F1F5F9` |
| Text secondary | `#475569` | `#94A3B8` |
| Text muted | `#5B6779` | `#94A3B8` |
| Primary fill (white text) | `#5046E5` | `#4F46E5` |
| Primary fill hover / pressed | `#4338CA` / `#3730A3` | `#4338CA` / `#3730A3` |
| Primary text (links, selection, indigo labels) | `#4F46E5` | `#A5B4FC` |
| Focus ring | `#5046E5` | `#818CF8` |
| Accent (non-text) | `#0EA5E9` | `#38BDF8` |
| Data line (sparkline) | `#0369A1` | `#38BDF8` |
| Success / Warning / Error (fills, borders) | `#10B981` / `#F59E0B` / `#EF4444` | `#34D399` / `#FBBF24` / `#F87171` |
| Success / Warning / Error (text, icons) | `#047857` / `#B45309` / `#B91C1C` | `#34D399` / `#FBBF24` / `#F87171` |

The sidebar is Console Slate in both themes. Its secondary text (group labels, build string) is `#94A3B8`, and its current-page bar and focus ring are `#818CF8`.

### 6.5 Iconography
* **Icon set: Lucide** (open source, stroke-based, consistent with the palette's modern-slate aesthetic). Single set only — no mixing.
* Sizes: 16px inline/table, 20px buttons/nav, 24px page headers, 48px empty states. Stroke width 1.75.
* Workload glyphs: envelope = Exchange, cloud/folder = OneDrive — used consistently in grids, reports, and progress views.

---

## 7. Component States & Feedback Patterns

### 7.1 Interactive States (all controls)
* **Hover:** background shifts one step darker (e.g., Indigo darkens to `#4338CA`), in both themes; never color-only on table rows — add background tint.
* **Pressed:** every button variant has a visible pressed state (Indigo `#3730A3`).
* **Focus-visible:** 2px outline at 2px offset on every focusable element: `#5046E5` in light, `#818CF8` in dark and on the sidebar. Keyboard operability is a hard requirement for an admin console.
* **Input boundaries:** anything the user types into or operates (inputs, selects, segmented controls, secondary buttons) uses the input border token so its edge reaches 3:1. The light border gray is for cards and dividers only.
* **Disabled:** 50% opacity + `not-allowed` cursor; disabled buttons keep their label (no spinner-only states).
* **Loading:** buttons show inline spinner + retain label (`Connecting…`); grids use skeleton rows (shimmer on `#E2E8F0`), never blank screens.
* **Motion:** micro-interactions run at 150–200ms. Movement (slides, shimmer, entrance animations) is opted into only when the user has not asked for reduced motion; colour and opacity changes stay. Under reduced motion, spinners and indeterminate bars slow down rather than stop, and an indeterminate bar never looks full.

### 7.2 Empty States
Centered layout: 48px muted icon, one-line explanation, one primary action. E.g., no users discovered → "No users discovered yet. Connect a source tenant to begin." + `Connect Tenant` button.

### 7.3 Error & Alert Patterns
* **Inline field errors:** Crimson border + 12px helper text below field. Never rely on color alone — include icon + text.
* **Banner alerts:** full-width, functional-state colored left border (4px), icon, message, optional action. Auth-expiry and quota warnings persist until resolved (no auto-dismiss).
* **Banner policy:** at most one page banner plus one global (console-wide) banner at a time. When several jobs need attention, group them into one "Needs attention (n)" panel with a row per problem instead of stacking banners. Banners are not live regions unless they report something the user just did and must hear now.
* **Errors inside a dialog stay in the dialog** (above its buttons), never in a toast behind it.
* **Toasts:** bottom-right, auto-dismiss 5s, success/info only. Errors never auto-dismiss.
* **Destructive confirmation:** cancelling a running migration or disconnecting a tenant requires a modal with explicit consequence text and a typed confirmation for tenant disconnect.

### 7.4 Data-Sensitive Display Rules
* Client secrets: masked (`••••`) in JetBrains Mono, never revealable after save; show expiry metadata only.
* Temporary password CSV download: modal must state that the file contains credentials and is a one-time download, with an acknowledge checkbox before the download button enables.

---

## 8. Screen Inventory (v1)

The complete set of screens the design system must cover:

1. **Sign-in** — Entra ID SSO redirect page: centered logo, single `Sign in with Microsoft` button, security posture one-liner. No local credential fields, ever.
2. **Dashboard** — connection status cards (§5.1), active migration count, throughput sparkline, recent errors summary, daily usage against the free-tier allowance (§5.3 budget meters; the per-service breakdown lives in Settings).
3. **Tenant Connections** — source/destination setup, permission-consent checklist with per-scope pass/fail, connection test results.
4. **User Discovery & Selection** — workload grid (§5.2), CSV import with line-level validation error table.
5. **Mapping & Provisioning** — source→target mapping table showing resolved target UPN (destination primary domain), auto-create toggles, temp-password CSV download modal (§7.4).
6. **Migration Monitor** — a dense table with one row per job: user, workload, status, inline progress bar (§5.3) with size and percentage, phase, last update, and retry/delta/cancel actions; one grouped "Needs attention" panel (§7.3); throttle-state indicator (Amber when engine is backing off).
7. **Migration Reports** — per-user drill-down: items succeeded/skipped/failed, error classes, data volume, duration; CSV export.
8. **Audit Log** — read-only, filterable (actor, action, date), monospace detail column, CSV export before retention pruning.
9. **Settings** — secret rotation, VM/service-token status, retention configuration.

---

## 9. Accessibility Baseline

* WCAG 2.2 AA minimum: text contrast ≥ 4.5:1, large text/UI components ≥ 3:1. Shift Cyan is decorative/accent only (§5.2 rule).
* All functional states (§3.3) pair color with icon + text label.
* Full keyboard navigation: logical tab order, focus-visible everywhere, `Esc` closes modals, grids navigable by arrow keys.
* Progress bars expose their value (`<progress>` or `role="progressbar"` with `aria-valuenow`). Phase text is not a live region; a polled screen announces one summary sentence per refresh ("2 jobs completed, 1 failed since last refresh").
* Respect `prefers-reduced-motion`, per animation (see §7.1 Motion), never with a global "kill all animation" rule.
* On every page change the tab title updates and focus moves to the main content, so screen-reader users hear where they landed.
* Keyboard shortcuts: `?` lists them, `/` focuses the page's search field, `g` then a letter opens a page (`d` Dashboard, `t` Tenants, `u` Users, `m` Mapping, `o` Monitor, `r` Reports, `a` Audit, `s` Settings). They never fire while typing in a field or with Ctrl/Cmd/Alt held.