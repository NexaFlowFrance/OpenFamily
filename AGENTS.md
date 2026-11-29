# Circe Agent Guide

Circe ("Home Base" / "Slindster") is a self-hosted, AI-powered household command center forked from OpenFamily. Read [README.md](README.md) for the inherited app, [CONTRIBUTING.md](CONTRIBUTING.md) for local development, and [licence.md](licence.md) for upstream AGPL-3.0 terms.

## Project Context & Living Docs
- Read `HANDOVER.md` and `.agent-memory/decisions.md` before starting any feature or UI task.
- Before modifying UI, themes, icons, or branding, read `.agents/skills/ui-design-system/SKILL.md`.
- Target devices: 2019 iMac (Docker/OrbStack server + Tailscale Serve HTTPS), Pixel 8 Pro, iPhone 15, and Samsung Galaxy Tab A (SM-T510 always-on wall kiosk).
- Household defaults: Australian English, AUD currency, and clear `D` / `M` author attribution on shared household notes/entries where applicable.

## Branding & Design Rules (Non-Negotiable)
- **Apple Liquid Glass UI:** Apply translucent Liquid Glass strictly to floating control layers (nav bars, toolbars, buttons, modals, sheets, search). Keep content layers (lists, pantry items, calendars, notes, text) solid and high-contrast. Never stack glass on glass. Always provide a reduced-transparency/low-blur fallback for older kiosk hardware (Galaxy Tab A).
- **Circe Icon Pack v1.0 Lock:** Official master assets live under `packaging/branding/circe-icon-pack-v1.0/`. Preserve the approved artwork, colors, and composition verbatim. **Never regenerate, redraw, or redesign the icon.** Always follow the icon pack's included `README.md` and retain unmodified master assets.

## Shared Workflow
- Check `git status --short --branch` before editing. Start a task branch from the latest `origin/main` and use a separate Git worktree for simultaneous sessions. Preserve other sessions' local changes.
- Push task branches to `origin` (`davanlind/Circe`) and target `davanlind/Circe:main` for PRs so review stays in the fork.
- Update `HANDOVER.md` at the end of every meaningful session and log lasting architectural choices in `.agent-memory/decisions.md`.

## Development
- Workspaces: `client` (React 19, Vite, Tailwind, shadcn/ui), `server` (Express, PostgreSQL 16), and `shared` (TypeScript types). Check `package.json` for toolchain versions.
- Follow `CONTRIBUTING.md` and run `npm run build` for verification. Use a disposable PostgreSQL database for server tests because tests clear data.
- Keep `.env` files, API keys, credentials, and household data local. Put only safe placeholders in `.env.example`.
