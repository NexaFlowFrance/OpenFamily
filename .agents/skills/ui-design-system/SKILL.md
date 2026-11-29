---
name: ui-design-system
description: Circe visual identity, Apple Liquid Glass CSS/Tailwind rules, and Circe Icon Pack v1.0 branding constraints. Use when editing any UI component, theme, layout, CSS token, icon, splash screen, PWA manifest, or mobile asset.
---

# Circe UI Design System & Branding Rules

## 1. Apple Liquid Glass Principles (Web / PWA Translation)
Translate Apple's Liquid Glass material into clean CSS/Tailwind utilities without sacrificing readability or kiosk frame rates:

- **Control layer only:** Apply translucent glass solely to floating navigation and chrome (bottom tab bar, top headers, floating action buttons, popovers, command sheets, search bars).
- **Solid content layer:** Keep primary reading surfaces (shopping lists, pantry inventory, calendar cards, notes, forms) crisp, opaque or near-opaque, and high-contrast.
- **No glass-on-glass:** Never nest translucent glass surfaces inside or directly over another glass layer.
- **Specular edges & concentric radii:** Use a subtle 1px translucent top/outer highlight border (`border-white/20` in dark mode, `border-white/60` in light mode), soft depth shadow, and concentric corner radii (`innerRadius = outerRadius - padding`).
- **Restrained Circe accent palette:** Derive accents from the approved Circe icon—deep twilight indigo (`#182359` / `#24347A`) for night/dark depth, luminous moon-silver highlights, and warm hearth gold (`#F5B841` / `#FFB84D`) reserved strictly for active states, primary CTAs, and focus highlights.
- **Kiosk / Performance Fallback:** Respect `@media (prefers-reduced-transparency: reduce)` and expose a lightweight low-blur / solid-surface fallback class so the 2019 Samsung Galaxy Tab A (SM-T510) renders smoothly without backdrop-filter jank.

## 2. Circe Icon Pack v1.0 Preservation Rules
- **Source of truth:** Store the unmodified master pack in `packaging/branding/circe-icon-pack-v1.0/` and follow its included `README.md`.
- **Do not alter artwork:** Never regenerate, re-trace, recolor, or redesign the Circe crest, moon, laurel, or glowing home silhouette.
- **Platform mapping:**
  - **Android:** Use the supplied adaptive launcher resources (foreground/background), legacy icons, and monochrome themed icon.
  - **iOS:** Use the supplied Xcode asset catalogue and retain the unmasked transparent artwork layers for native Liquid Glass via Apple Icon Composer.
  - **Web / PWA:** Wire the approved artwork into OpenFamily's web manifest (`manifest.webmanifest` / `manifest.json`), favicon, `apple-touch-icon`, and login/brand header so iMac, Pixel 8 Pro, iPhone 15, and Galaxy Tab A immediately display Circe branding.
- **Verification checklist:** Confirm rendering across light/dark modes, Android adaptive shapes (circle, squircle, rounded square), monochrome themed icons, PWA home-screen install, and high-DPI displays.
