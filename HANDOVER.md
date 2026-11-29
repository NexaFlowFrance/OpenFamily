# Circe Session Handover

## Current Status
- **Phase 0 (Complete):** Forked `NexaFlowFrance/OpenFamily` to `davanlind/Circe`, running live on iMac via OrbStack Docker (`openfamily-db`, `openfamily-server`, `openfamily-client`) and accessible over Tailscale Serve HTTPS from Pixel 8 Pro.
- **Phase 1 (Active):** Finalizing multi-agent scaffolding, integrating Circe Icon Pack v1.0, and establishing the Apple Liquid Glass design system before building custom household features.

## Up Next
1. Place unmodified **Circe Icon Pack v1.0** in `packaging/branding/circe-icon-pack-v1.0/`.
2. Integrate Circe Icon Pack v1.0 across Web/PWA (favicon, manifest, login/app chrome), Android adaptive/legacy/monochrome resources, and iOS Xcode asset catalogue + Icon Composer layers per its `README.md`.
3. Establish base Liquid Glass CSS/Tailwind tokens for floating controls + Galaxy Tab A fallback.
4. Configure AU locale / AUD currency, test built-in Gemini assistant & barcode scanner, then build first custom vertical slice (Shared Notes with `D`/`M` author badges or Gemini Receipt OCR).

## Open Notes / Constraints
- Do not modify `POSTGRES_PASSWORD` on the iMac `.env` without resetting the Postgres volume.
- Preserve all master assets in `packaging/branding/circe-icon-pack-v1.0/` untouched.
