# Contributing

Thanks for helping improve Arrflix!

1. Fork the repo and create a branch from `main`.
2. `npm ci`, then follow **Development** in the README to run it locally.
3. Keep changes focused and follow [AGENTS.md](AGENTS.md) (it applies to people too): shared types first, tests for API changes, no dead code.
4. Run `npm run typecheck && npm test && npm run build && npm run build:api` before opening a pull request. CI runs the same checks.
5. Describe what changed and why in the pull request. Screenshots help for UI changes.

New debrid services implement `DebridProvider` in `apps/api/src/lib/debrid/`; new request services go in `apps/api/src/lib/library/requests.ts`.
