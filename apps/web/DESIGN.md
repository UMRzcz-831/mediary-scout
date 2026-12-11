# Design System — Scheme C: 鸢尾流光紫 (Iris Lavender & Periwinkle Aura)

## 1. Visual Theme & Atmosphere

Mediary Scout's web interface uses **Scheme C (鸢尾流光紫 — Iris Lavender & Periwinkle Aura)**: a luminous, high-key light-mode frosted glassmorphism design system. The full-viewport canvas displays a fixed multi-point aurora mesh gradient blending soft iris lavender (`#DDD6FE`), periwinkle (`#C7D2FE`), and blush rose (`#FBCFE8`) over an airy gradient base (`#EDE9FE → #E0E7FF → #FCE7F3`).

Frosted translucent panels (`backdrop-filter: blur(...)`, crisp white glass borders `rgba(255, 255, 255, 0.88)`, and soft indigo-tinted elevation shadows) float above the aurora canvas so the ambient color visibly shines through the `.main` container (`rgba(255, 255, 255, 0.48)`) while keeping content cards (`rgba(255, 255, 255, 0.78)`) and typography (`#1E1B4B`) crisp and WCAG AA compliant (`>= 4.5:1` contrast).

**Key Characteristics:**
- **Luminous aurora mesh canvas** (`color-scheme: light`, `background-attachment: fixed`) — airy, never flat gray or dark
- **Iris Indigo → Violet brand gradient** (`#6366F1 → #9333EA`) with `#ffffff` ink for active navigation, primary CTAs, active tabs/pills, and progress fills
- **Frosted glassmorphism containers** — `.sidebar` (`blur(20px)`), `.main` (`blur(12px)`, 48% opacity), cards (`blur(16px)`, 78% opacity -> 94% on hover)
- **High-contrast deep-indigo ink** (`#1E1B4B`, `#3B3F63`, `#52587A`) and indigo-tinted translucent borders (`rgba(99, 102, 241, 0.18)`)
- **Offline/LAN-safe system + local geometric sans stack** (no external Google Fonts `<link>` or `@import`)

## 2. Color Palette & Roles

### Canvas & Glass Surfaces
- **Base** (`--bg-base: #EDE9FE`): Base lavender tint behind the aurora mesh
- **Surface** (`--bg-surface: rgba(255, 255, 255, 0.72)`): Sidebar & elevated frosted containers
- **Raised** (`--bg-raised: rgba(255, 255, 255, 0.62)`): Secondary surface & chips
- **Card** (`--bg-card: rgba(255, 255, 255, 0.78)`): Primary cards (hover `rgba(255, 255, 255, 0.94)`)
- **Card Alt** (`--bg-card-alt: rgba(248, 247, 255, 0.85)`): Nested details & drawers
- **Main Container** (`.main`): `rgba(255, 255, 255, 0.48)` with `blur(12px)` so the aurora mesh shines through
- **Chip Hover** (`--bg-chip-hover: rgba(99, 102, 241, 0.14)`): Interactive pill/list hover

### Primary Brand Accent
- **Iris Indigo** (`--accent: #6366F1`): Focus rings, active underlines, links
- **Violet Strong** (`--accent-strong: #7C3AED` / `--accent-hover: #7C3AED`): Active tab labels & badges
- **Deep Indigo Press** (`--accent-press: #4F46E5`): Pressed button state
- **Brand Gradient** (`--accent-gradient: linear-gradient(135deg, #6366F1 0%, #9333EA 100%)`): `.brand-mark`, `.nav-item.is-active`, `.primary-button`, `.filter-pill.is-active`, `.library-type-tab.is-active`, `.obtained-track`, `.act-bar-fill`, `.demo-banner`
- **Soft Accent Tint** (`--accent-soft: rgba(99, 102, 241, 0.12)`): Hover & focus halos

### Text & Borders (WCAG AA >= 4.5:1)
- **Primary Ink** (`--text: #1E1B4B`): Headings, titles, primary copy
- **Soft Ink** (`--text-soft: #3B3F63`): Secondary body text, inactive pills
- **Muted Ink** (`--text-muted: #52587A`): Metadata, labels, inactive nav
- **Faint Ink** (`--text-faint: #6D7394`): Fine print, placeholders
- **Border** (`--border: rgba(99, 102, 241, 0.18)`): Input & chip borders
- **Border Soft** (`--border-soft: rgba(99, 102, 241, 0.34)`): Hover/active borders
- **Divider** (`--divider: rgba(99, 102, 241, 0.14)`): Hairline separators
- **Glass Highlight** (`--glass-border: rgba(255, 255, 255, 0.88)`): Specular edge on glass cards

### Semantic & Media Type Badges
- **Success / Obtained** (`#047857` on `#DCFCE7`): Completed library items, obtained episodes, healthy drives
- **In-Progress / Indigo** (`#4338CA` on `#E0E7FF`): Airing / tracking shows, active stepper stage
- **Warning / Amber** (`#B45309` on `#FEF3C7`): Missing episodes, frozen drives, cautions
- **Negative / Error** (`--negative: #B91C1C` on `#FEE2E2`): Missing aired episodes, swap requests, errors
- **Media Type Tags**:
  - **电影 (Movie)**: `.wall-type-tag.is-movie` (`#0284C7` + `#ffffff`), `.media-type-tag.is-movie` (`#0369A1` on `#E0F2FE`)
  - **剧集 (TV)**: `.wall-type-tag.is-tv` (`#EA580C` + `#ffffff`), `.media-type-tag.is-tv` (`#C2410C` on `#FFEDD5`)
  - **动漫 (Anime)**: `.wall-type-tag.is-anime` (`#9333EA` + `#ffffff`), `.media-type-tag.is-anime` (`#7E22CE` on `#F3E8FF`)

### Shadows
- **Card Shadow** (`--shadow-card: 0 4px 20px rgba(99, 102, 241, 0.07)`): Resting frosted cards
- **Heavy Shadow** (`--shadow-heavy: 0 10px 30px rgba(99, 102, 241, 0.12)`): Hover elevation, dropdown menus, dialogs

## 3. Typography Rules

- **Font Stack**: `"Outfit", "Plus Jakarta Sans", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`
- **Network Safety**: Never add external Google Fonts `<link>` or `@import` URLs; rely on locally installed fonts and CJK system stacks so LAN/offline Docker deployments render instantly.

## 4. Layout & Component Rules

- **Library Toolbar & Poster Wall**:
  - `.library-toolbar` aligns `.library-type-tabs` (left) and `.library-status-filters` (right), wrapping cleanly on narrow viewports.
  - `.wall-poster` keeps `position: relative; overflow: hidden;` with `.wall-type-tag` pinned top-left (`8px, 8px`) and `.wall-states` pinned top-right (`8px, 8px`).
  - `.trending-poster` places `.wall-type-tag` top-left (`8px, 8px`) and `.trending-rank` top-right (`8px, 8px`) so they never collide.
- **Show Detail Hero**: `.hub-hero::before` uses a bright lavender-white translucent scrim fading into the transparent `.hub-body`, keeping dark-indigo typography legible over backdrop art without dark vignettes.
- **Responsive Mobile (`<= 860px`)**: Bottom tab bar uses frosted white glass (`rgba(255, 255, 255, 0.88)`, `blur(20px)`) with `--accent-strong` on `--accent-soft` for the active tab.
