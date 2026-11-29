# Circe agent guide

Circe is a smart-home project based on OpenFamily. Read the [README](README.md) for the inherited app, the [contribution guide](CONTRIBUTING.md) for development, and the [licence](licence.md) for the upstream project's AGPL-3.0 terms.

## Shared workflow

- Check `git status --short --branch` before editing. Start a task branch from the latest `origin/main` and use a separate Git worktree for each simultaneous editing session. Preserve other sessions' local changes.
- When publishing, push the task branch to `origin` (`davanlind/Circe`). Use `davanlind/Circe:main` as the pull request base so the review stays in the fork.
- Record what changed, the checks run, and any open work in the pull request or commit message. Add decisions that future sessions need to the relevant repository documentation.

## Development

- The workspaces are `client` (React and Vite), `server` (Express and PostgreSQL), and `shared` (TypeScript types). The toolchain requirements are in `package.json`.
- Follow `CONTRIBUTING.md` for local setup and run `npm run build` for build verification. Use a disposable PostgreSQL database for server tests because the tests clear the data.
- Keep `.env` files, credentials, and household data local. Put only example values in `.env.example`.
