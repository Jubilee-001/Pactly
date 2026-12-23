# Database migrations

Pactly's SQLite schema is managed by numbered, transactional migrations under
`backend/src/db/migrations/`. The applied version is stored in the
`schema_migrations` table (and mirrored to `PRAGMA user_version`).

## Adding a migration

1. Create the next numbered file, for example
   `backend/src/db/migrations/006_your_change.ts`.
2. Export a `Migration` object with the next integer `version`, a short
   `name`, and an `up(sqlite)` function. `up` may contain both DDL and data
   changes (for example backfilling a new column).
3. Register the migration in `backend/src/db/migrations/registry.ts`, keeping
   the list in ascending version order. Versions must be contiguous from 1.
4. Add or update tests in `backend/test/db.test.ts`. The schema comparison
   test checks every table, column, nullability and default against
   `backend/src/db/schema.ts`, so update `schema.ts` and the baseline/migration
   together.

## Rules

- Never edit an already-released migration; add a new numbered one.
- Each migration runs inside its own transaction with its `schema_migrations`
  row. If it throws, everything it changed is rolled back and the previous
  version stays current.
- A database whose recorded version is newer than the code's latest version
  refuses to open (`SchemaVersionError`). Do not downgrade a database in
  place; deploy matching code.
- Existing databases created before the versioned runner are recognized by
  their baseline tables and stamped with version 1 without replaying baseline
  DDL. Pending migrations after version 1 still run.
- `openDatabase(":memory:")` in tests goes through the same runner, so fresh
  test databases always start at `LATEST_SCHEMA_VERSION`.
- Never store secrets or user documents in migration SQL or logs.
