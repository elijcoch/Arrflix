# Working on Arrflix

- **Verify before finishing:** run `npm run typecheck`, `npm test`, `npm run build`, and `npm run build:api`. Fix failures before reporting completion.
- **Shared contracts first:** any API response change updates `packages/shared` before the API and clients.
- **No dead code:** when replacing or renaming a component, hook, route, or module, delete the old one and its unused imports, types, and styles.
- **Don't regress working flows** (sign-in, invites, profiles/PINs, source discovery and playback, D1 schema) unless the task is to change them; add or update tests in `apps/api/test` when you do.
- **Migrations are append-only:** add a new numbered file in `apps/api/migrations` and mirror the change in `apps/api/schema.sql`.
- **Secrets never reach clients:** debrid, media-server, and request-service keys stay in the Worker; anything the browser or app receives must not contain them.
- **Debrid cleanup deletes real downloads:** never trigger the scheduled job (or `/__scheduled`) against a real account while testing.
