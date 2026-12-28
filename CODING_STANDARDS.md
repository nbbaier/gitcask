# Coding Standards

Ultracite (Biome) formats and lints everything; `bun run fix` applies its rules, so write code and let it correct style. Spend your attention on what it cannot check: business logic, edge cases, and architecture (see `ARCHITECTURE.md`).

## Tooling

Bun is the local package manager and CLI runtime; production runs on Cloudflare Workers.

- Run files with `bun <file>`, scripts with `bun run <script>`, packages with `bunx`.
- Bun loads `.env` automatically, so read env vars directly.
- Use `Bun.file` for file I/O and `` Bun.$`cmd` `` for shell calls in local tooling.

## Dependency security

`bun audit` is the source of truth for vulnerable versions; fixes go through in-range
`bun update <pkg>` (direct parents first, transitive resolutions refreshed within their
declared specs). Never force a version or bypass the global `minimum-release-age`
trust policy — a resolution older than the advisory's reference version is acceptable
when it still clears the advisory.

Known accepted finding (dev-only, unreachable): `drizzle-kit` pulls the deprecated
`@esbuild-kit` chain, whose terminal release pins `esbuild@0.18.20` (GHSA-67mh,
moderate — esbuild dev-server SSRF). Nothing in this repo starts an esbuild dev
server; drizzle-kit uses esbuild as a library to load `drizzle.config.ts`. Upstream
fixed this in the `drizzle-kit@beta` line for Drizzle v1 and froze the stable line,
so the fix lands with the drizzle-orm/drizzle-kit 1.0 migration — take it then, do
not pin an override.
