# Architectural Decisions Log

## 2026-11-29 — Core Hosting & Sync Architecture
- **Decision:** Run Circe on the 2019 iMac via Docker/OrbStack, exposed privately over HTTPS using Tailscale Serve (`tailscale serve --bg 3000`).
- **Why:** Keeps all household data self-hosted, avoids public port-forwarding, and unlocks mobile camera barcode/receipt scanning and web push notifications over valid TLS.

## 2026-11-29 — Single Source of Truth for AI Agents
- **Decision:** Store shared instructions in `AGENTS.md`, import via `@AGENTS.md` in `CLAUDE.md`, store durable decisions in `.agent-memory/decisions.md`, session state in `HANDOVER.md`, and UI/branding rules in `.agents/skills/ui-design-system/SKILL.md`.
- **Why:** Allows Codex, Claude Code, and Antigravity to collaborate without instruction drift.

## 2026-11-29 — Apple Liquid Glass UI & Circe Icon Pack v1.0
- **Decision:** Adopt Apple Liquid Glass strictly on floating control layers (never content layers, never glass-on-glass) with a reduced-transparency fallback for the Galaxy Tab A kiosk. Lock Circe Icon Pack v1.0 as official branding without AI regeneration.
- **Why:** Delivers a cohesive, modern feel across iOS, Android, and desktop while keeping lists legible and preserving approved brand artwork.

## 2026-11-29 — Liquid Glass implementation shape
- **Decision:** Glass lives in `client/src/design/liquid-glass.css` as CSS variables plus role classes (`glass-bar`, `glass-tabbar`, `glass-dock`, `glass-button`, `glass-sheet`). Reduced transparency is driven by the OS media query, `:root[data-transparency='reduced']` (set per device via `?transparency=reduced`, stored in `localStorage`), `.glass-solid`, or missing `backdrop-filter` support. Scrims under glass sheets never blur.
- **Why:** One switch flips every glass surface to solid for the Galaxy Tab A kiosk without a settings UI, and role classes keep glass off content layers.
