This is a Blood package (`package.blood` + `.blood` files).
Run `blood guide` for syntax/laws, `blood guide std` for typed stdlib signatures, and `blood guide list` for all topics.
Run `blood check` and `blood test` after edits (both auto-sync disk).

## Knowledge base

Finish the task first. If you need help solving a problem, consult `knowledge-base/INDEX.md` and look up new information only as needed. Add useful, reusable findings from that work to `knowledge-base/` when practical. Do not research just to expand the knowledge base.

## Architecture

`core/` is the public API and shared primitives for building custom analytics engines. Keep the common path simple. Let callers compose the same primitives for specialized queries without importing a built-in engine.

- `core/storage/` owns durable column pages, codecs, and compaction. Keep physical layout and I/O decisions here.
- `core/analytics/` owns shared contracts, reusable analytical SQL, expressions, and query execution. Keep dependencies pointing from engines to core to storage.
- `core/remote/` handles S3, remote tables, checkpoints, and remote parts.
- `engines/product/` owns product analytics: events, actors, sessions, and their specialized query paths.
- `engines/logs/` owns log records, ingestion, filtering, and retrieval.
- `protocols/otlp/` owns OpenTelemetry protocol handling. Route decoded logs through the logs API. Keep protocol details out of core.

Keep workload-specific schemas and policies in their engine. Exercise the public API from a consumer that does not import product analytics, logs, or OpenTelemetry.
Use `tests/custom_engine/` for this check. Its only dependency is `microlytics.core`. Cover each new public primitive with a behavior test, and use the same public API in built-in engines where the behavior fits.

For new query work, favor typed batches and row selections so operators can share results and skip unused columns. Keep index choice, projection layout, and storage placement independent of query semantics. Distinguish persistent local data from an evictable cache. For performance changes, measure cold and warm reads separately in `lab/` and verify that results agree.
