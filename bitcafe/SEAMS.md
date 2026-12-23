# bitcafe's Plane fork: seams

This is `callgideon/plane`: upstream [makeplane/plane](https://github.com/makeplane/plane) at the tag in `BASE`, plus our changes.
Our code lives in folders named `bitcafe` (`bitcafe/`, `apps/api/bitcafe/`, `apps/web/bitcafe/`) and in `.github/workflows/bitcafe*.yml`.
An upstream file changes only at a seam listed below, by at most its budget of lines (added + removed).
`python3 bitcafe/drift_check.py` enforces this in CI. To take a new upstream release, merge its tag, move `BASE`, and re-apply any seam that conflicts.

| File | Lines | Why |
|---|---|---|
| `apps/api/Dockerfile.api` | 1 | copy `apps/api/bitcafe` into the backend image |
| `apps/api/bin/docker-entrypoint-worker.sh` | 2 | celery `--concurrency` from `CELERY_CONCURRENCY` (default 2; upstream starts one process per core) |
| `apps/api/plane/bgtasks/work_item_link_task.py` | 3 | link previews fetch outside URLs only if `PLANE_ALLOW_LINK_PREVIEW=1` |
| `apps/api/plane/license/bgtasks/telemetry_metrics.py` | 4 | OTLP telemetry to telemetry.plane.so only if `PLANE_ALLOW_TELEMETRY=1` |
| `apps/api/plane/license/management/commands/register_instance.py` | 6 | no GitHub release check unless `PLANE_ALLOW_UPDATES=1`; no telemetry queued on start unless allowed |

## No phone-home

`apps/api/bitcafe/egress.py` is the one switch for every call Plane makes on its own to an outside server; each is off unless `PLANE_ALLOW_<NAME>=1`.
`bitcafe/egress-test/run.sh` proves it: the backend built from this tree, behind a DNS sink with forwarding dropped and captured, must make no outside call while a positive control is seen.
Measured in Plane v1.5.3 Community Edition: no PostHog, no remote instance registration, no outside requests from the web app; telemetry and the GitHub check were the only calls.
User-configured integrations (OAuth providers, SMTP, Unsplash, LLM keys, webhooks) call out only when an admin sets them up; the deploy leaves them unset.
