# Outline plugin

`@bitsentry/plugin-outline` searches and reads Outline, and creates, updates or deletes Markdown documents. Its action ids, field keys and result fields are a contract with hosts and saved runbooks: add, never rename.

## Hard stops

- Never run the debug CLI with `--action`, or any action, against a real Outline workspace unless asked, and never pass `--confirm-write` on your own.
- Never commit an auth file or put credentials on the command line (use `BITSENTRY_PLUGIN_AUTH_FILE`). Never log or echo API keys, raw server error bodies, or document content; only redacted allowlisted Outline error code/message fields may be returned in action error results.
- Keep the mutation defaults: new documents are unpublished drafts, delete needs `confirmDelete: true` and only trashes. Omitting `text` keeps the body; an empty string clears it. After a write times out, reconcile before retrying.
- Requests go only to Outline cloud or an exact HTTPS base in `OUTLINE_ALLOWED_BASE_URLS` (or backwards-compatible `OUTLINE_ALLOWED_API_BASES`), with redirects refused.

## Verify

CI runs plain `pnpm`. When checked out inside Desktop CE, add `--ignore-workspace` after `pnpm`.

```sh
pnpm install --frozen-lockfile && pnpm run format && pnpm run typecheck && pnpm run lint && pnpm run knip && pnpm test && pnpm run build && pnpm pack --dry-run
```

`build` fails when a `create_`, `update_`, `delete_` or `apply_` action is not `write`, or when `package.json` and `src/plugin.ts` versions differ.

## PRs

- Never push to `main`. Branch from the latest `origin/main` and open a draft PR only when asked. Body: `## Problem`, `## Change`, `## Verification`.
- No `Co-Authored-By` lines or AI attribution. Do not request reviewers or assign anyone.
