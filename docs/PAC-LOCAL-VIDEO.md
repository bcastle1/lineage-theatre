# Private PAC local-video connection

`POST /api/pac-local-video` lets the PAC film tool use the existing in-house
archive/LTX queues. Kimi can prepare the script and scene direction through PAC;
the existing outbound worker performs the render with FFmpeg or its fixed local
ComfyUI graph. The endpoint has no paid-provider action or arbitrary workflow,
model, URL, shell-command or account parameter.

This is a private preview connection. It does not switch the customer's paid
Seedance production pipeline. Both existing public local-video creation handlers
remain retired, while signed-in playback of saved local films remains available.
No worker installation, live render or production activation is established by
the code change itself.

## Configure and deploy

Use the existing Vercel project and the existing dedicated local worker. Keep
credentials in their server/host secret configuration, outside source control.

| Setting | Location | Purpose |
| --- | --- | --- |
| `PAC_LOCAL_VIDEO_ENABLED=true` | Web runtime | Explicitly enable the private connection. Omit or set false to stop private actions and worker polling. |
| `PAC_LOCAL_VIDEO_ACCOUNT_EMAIL` | Web runtime | One existing approved account, normalized lowercase. The live account is reread for every request; suspended or password-setup accounts are refused. |
| `PAC_LOCAL_VIDEO_KEY` | Web runtime | Dedicated PAC caller key: 43–128 URL-safe base64 characters. Use a new random key, independent of worker, session and provider keys. |
| `PAC_LINEAGE_LOCAL_VIDEO_ENABLED=true` | PAC Worker runtime | Enable the matching PAC tool adapter. |
| `PAC_LINEAGE_LOCAL_VIDEO_KEY` | PAC Worker runtime | Same value as `PAC_LOCAL_VIDEO_KEY`; sent only to this fixed Lineage endpoint. |
| `LINEAGE_LOCAL_VIDEO_WORKER_KEY` | Web runtime and archive worker | Existing archive-worker key, at least 40 characters. |
| `LINEAGE_AI_VIDEO_WORKER_KEY` | Web runtime and LTX worker | Existing LTX-worker key, at least 40 characters. |
| `LINEAGE_VIDEO_PRIVATE_PAC=true` | Local worker | Opt into the new private queue endpoint instead of the retired customer creation endpoint. |
| `LINEAGE_VIDEO_ENGINE=ltx` | LTX worker | Existing selection for the fixed ComfyUI renderer; omit for archive rendering. |
| `LINEAGE_VIDEO_ORIGIN` | Local worker | Existing exact production origin: `https://lineagetheater.com` or `https://www.lineagetheater.com`. |

Deploy the web route before installing the modified worker script and enabling
the PAC adapter. The route needs the existing Blob, account and local-renderer
dependencies. Its Vercel maximum duration is 180 seconds; video generation runs
outside Vercel. Preserve the existing model files, private ComfyUI bindings,
source ownership checks, scoped upload grants, worker configuration and process
supervision described in [LOCAL-VIDEO.md](LOCAL-VIDEO.md).

The new worker mode reuses the existing `local-video/` and `ai-video/` queues and
keys. The private worker only claims jobs for the configured PAC account and
refuses another account's source/lease operations. Unrelated historical queued
jobs remain unclaimed. It does not make a new public job-creation path. Use one active worker per renderer and keep ComfyUI
on loopback. The PAC caller key cannot claim worker jobs, and the worker keys
cannot submit PAC render actions.

## API contract

Send `Authorization: Bearer <PAC_LOCAL_VIDEO_KEY>` and `Content-Type:
application/json`. The exact top-level body is:

```json
{"action":"capabilities","profile":"archive","input":{}}
```

| Action | Input | Result |
| --- | --- | --- |
| `capabilities` | `{}` | Current worker heartbeat availability and output profile. |
| `start` | Existing local-film or AI-scene input | HTTP 202 and the durable queued job. |
| `status` | `{"id":"<64 lowercase hex render id>"}` | Fixed account's saved job status. |
| `history` | `{}` | At most ten recent job metadata records, with `truncated` and `limit`. |
| `review` | Existing full-film review input: `id`, `sha256`, `decision`, optional `notes`/`checks` | Save review against the exact local artifact. This is not a paid-film quality approval. |

`profile` is `archive` or `ltx`. The initial PAC adapter exposes capabilities,
start, status and history, with archive and single-scene LTX inputs. The endpoint
also preserves the underlying local service's full-film/review contract for
existing trusted clients; it adds no new final-production authority.

For example, an archive preview uses fictional text:

```json
{
  "action": "start",
  "profile": "archive",
  "input": {
    "filmId": "a0000000-0000-4000-8000-000000000001",
    "requestId": "a0000000-0000-4000-8000-000000000002",
    "consent": true,
    "title": "Fictional family garden",
    "duration": 15,
    "scenes": [{
      "title": "Harvest",
      "narration": "A fictional family shares a harvest.",
      "visual": "A garden at sunset"
    }]
  }
}
```

Generate fresh UUIDs for `filmId` and `requestId` for a new draft. Reconcile an
uncertain enqueue using the same request identity and status; changing
`requestId` creates a separate render. Render IDs returned by the service are
SHA-256 strings, not UUIDs. Existing ownership, input validation, idempotency,
five-minute renewable leases, three-attempt worker reclaim, exact output hashes
and daily limits remain in force. Agent requests are limited to 60/minute,
archive starts to 12/day and LTX starts to 6/day for this private account. Repeated
start requests count toward that start limit, so use `status` for polling.

Responses add `source: "Lineage Theatre private renderer"`, `action`, `profile`,
`preview: true`, `paidProviderCalls: false` and `finalQualityVerified: false`.
Job responses omit full screenplay/cast plans and review notes; use the
signed-in Lineage view to inspect those details. History is a bounded recent
snapshot, not a complete archive export.
Saved playback URLs require normal sign-in as the configured account. Neither
the caller key nor an arbitrary email grants browser playback to another account.
Failures return an HTTP error with `error_code` and `message`; unexpected internal
errors redact provider bodies and instruct reconciliation. Audit records contain
operation/profile/job/status metadata, not scripts or credentials. An audit
failure does not erase a successfully saved enqueue result.

The worker uses its existing worker key at
`/api/pac-local-video?worker=1&profile=archive` (or `ltx`). Worker actions and
source streaming pass through the existing local-video handler. Its output
upload and completion checks stay unchanged.

## Quality and acceptance

- Archive rendering produces 1280×720 photo motion, authored titles/captions and
  eSpeak narration. It does not generate new character performances.
- The existing LTX profile produces 1024×576 at 24 fps. It is useful for motion,
  framing and pacing previews. Equivalence to approved Seedance 1080p finals has
  not been established.
- This endpoint does not alter or replace an approved commercial film. Keep the
  existing clip-preservation, exact-payment and final visual/audio checks for
  that workflow. A local review flag does not establish final-film quality.
- Rendering has no paid video-provider call. Existing hardware, electricity,
  storage, PAC model inference and hosting still have their normal costs.

Run `node --test tests/pac-local-video.test.mjs` and the existing
`tests/local-video.test.mjs`, then the normal repository build/checks. Focused
bridge tests use synthetic accounts/services and do not prove GPU rendering or
playback. Before reporting this connection live, verify an authenticated
`capabilities` response after the worker heartbeat, one fictional job through
queue/render/checksum publication, signed-in playback after reload, and rejection
of the wrong account/key. Inspect both picture and sound before promoting any
new generation model to final film production.
