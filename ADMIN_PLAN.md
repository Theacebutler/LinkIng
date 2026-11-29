# Admin Panel Access Plan

## Goal

Protect every admin API endpoint on the server before adding an admin UI. A
client-side route guard will improve navigation later, but it must never be the
authorization boundary.

## Current state

- The application uses Bun, SQLite, Drizzle, and custom JWT authentication.
- `users_table.role` already supports `user` and `admin` values.
- `GET /api/admin` exists, but its authorization is implemented inline rather
  than as a reusable guard.
- No frontend `/admin` page currently exists.

## Delivery plan

1. **Server authorization** — create a reusable admin guard that first validates
   the access token, then reads the user's current role from SQLite for every
   admin request. Return `401` for unauthenticated requests and `403` for
   authenticated non-admin users. **Complete.**
2. **Admin provisioning** — replace automatic startup promotion with an explicit
   operator-only command that grants/revokes roles and fails for an unknown user.
3. **Admin UI** — add `/admin`, authenticated data loading, login redirect, and
   a `403` access-denied state. The API guard remains authoritative.
4. **Release verification** — test anonymous, normal-user, admin, and role-
   revocation cases; document the production operator procedure.

## Decisions

- Roles are stored in SQLite, not in the JWT. The role is therefore checked
  against the database on every privileged request, so removing a role takes
  effect without waiting for an access token to expire.
- Admin role assignment is never available through registration or a public API.
- This plan intentionally leaves the existing user identity model unchanged;
  future identity-model work can migrate JWT subjects from usernames to immutable
  user IDs separately.

## Progress log

- 2026-11-28: Created branch `plan/admin-panel-access` and reviewed the current
  auth, database, route, and deployment configuration.
- 2026-11-28: Started step 1 by replacing inline authorization with a reusable
  server-side admin guard and adding authorization tests.
- 2026-11-28: Completed step 1. `bun test tests/admin_auth.test.ts` passes (5
  tests), including immediate denial after role revocation. `bunx tsc --noEmit`
  remains blocked by a pre-existing strict-null error in
  `utils/paresCockies.ts:14`.
