# Private film production from PAC

A signed-in founder can ask a PAC assistant such as Mason to quote a film, review the exact shots and selected library photos, and approve a paid start. PAC calls `POST /api/pac-film` with the dedicated server credential. Customers keep the existing production, checkout and delivery flow. Local previews keep their own tool and credential.

| PAC selection | Worker route | Estimate |
| --- | --- | --- |
| `runway-kling-4` (PAC default) | Runway `kling_4` for every shot | 1080p SDR without video input, 23.5 credits per second, rounded up per shot at one cent per credit |
| `fal` (on request) | Seedance 2.6 for dialogue or narration, Kling 4.5 Preview for wordless action | Existing reviewed hybrid allowance, with live fal pricing verification |

PAC supplies the default before calling Lineage Theater. The API requires an explicit provider on every request. Keep using `fal` for existing fal.ai quotes, jobs and history. If the selected provider is unavailable, PAC does not switch providers automatically.

The Runway rate is a versioned estimate. Review [Runway pricing](https://docs.dev.runwayml.com/guides/pricing/) before enabling, and update the rate, fingerprint and tests together when prices change. fal token charges can vary. Approval caps apply to the reviewed generation estimates. Neither service controls provider prices, tax, credit purchases or unrelated use of a wallet. The worker never buys credits.

## Scene charges and failures

Ask the PAC assistant for film status or history with the selected provider. For new failed films the message names the scene, the failure stage, the provider-reported charge for that scene and the film charges so far. Preparation, assembly and storage errors can affect a whole film. Input and output moderation are reported separately when the provider identifies the stage. The message omits the private prompt, photo, provider identifier, raw response and media URLs.

Runway amounts come from terminal task receipts in credits. For new completed and failed PAC films on fal.ai, ask for **fal.ai film status or history**. Each numbered line is the post-discount USD charge for that scene, including fractions of a cent. The worker matches the private request ID and model against [fal billing events](https://fal.ai/docs/platform-apis/v1/models/billing-events). The film total includes all submitted scenes. Missing or ambiguous charges stay pending and the confirmed subtotal excludes them. A reported zero or a verified local stop before submission can count as zero. A quote, approval ceiling or released hold cannot establish what was charged.

Status and history read saved amounts. Each idle worker pass can check one due film, with delays increasing from one minute to six hours while charges are pending. After the first complete set the worker checks again after a day for adjustments. The billing schedule survives restarts and history rollover. These checks cannot retry generation, change payments or hold up delivery. Review any unresolved amount in the provider account before authorizing further work.

Lineage checks the private account, provider, normalized generation prompt and image content before saving a quote, accepting a start and processing a queued plan. A conditional claim links each scene to its provider receipt before dispatch. An active or uncertain submission blocks a second dispatch. After a moderation rejection, changing the title, request ID, duration, whitespace or photo library ID cannot re-submit the same content. Review and revise the affected scene, request a fresh quote and obtain new approval. No provider switch or automatic generation retry occurs.

History also includes explicitly imported test film receipts. An archived entry has no approval, estimate, playback link or generation action. Its status is available by the same ID even after it falls outside the ten most recent results. For an edit using earlier footage, the source amounts show what the original shots cost. Count only new generation when totaling across films. Runway receipts are in credits, with a USD equivalent at the historical purchase rate. Provider charges are distinct from customer invoices.

The release operator verifies private exports, the shot sequence, unique provider tasks and posted billing amounts before writing the owner-scoped receipt collection once. Source references are hashes. Status and history never return those references. No archive record enters the render, reservation or payment queues. There is no public import route.

## Activation after release approval

Keep both feature flags off until the matching PAC Worker, Lineage application and private render worker are installed. Store secrets in the approved vault and inject only into the indicated runtimes. Never put generation keys in PAC or public browser configuration.

| Runtime | Configuration |
| --- | --- |
| Lineage server and dedicated render worker | Same private Blob store and approved `PAC_FILM_ACCOUNT_EMAIL`, identical `PAC_FILM_MAX_COST_CENTS` (integer 1–100000, no default), `PAC_FILM_ENABLED=true` |
| Lineage server | `PAC_FILM_KEY`, an independent 43–128 character base64url secret, distinct from the free preview key |
| PAC Worker | Matching `LINEAGE_PAC_FILM_KEY`, then `PAC_LINEAGE_FILM_ENABLED=true`. Keep existing signed-in founder authority and encrypted action storage. |
| Render worker for Runway | `RUNWAYML_API_SECRET` for the intended funded API project. Verify the output hostname against [Runway delivery documentation](https://docs.dev.runwayml.com/assets/outputs/) before pinning any additional hosts in `RUNWAY_ADDITIONAL_MEDIA_HOSTS`. |
| Render worker for fal | `PAC_FILM_FAL_KEY` scoped to routed generation and pricing, read-only `PAC_FILM_FAL_BILLING_KEY`, `PAC_FILM_FAL_BILLING_ACCOUNT`, and `PAC_FILM_FAL_QUALIFICATION` following [the routed video checks](ROUTED-VIDEO.md). Supply the customer billing name in `FAL_BILLING_ACCOUNT` for comparison. Both keys and the four samples must belong to the same qualified account. |
| Private fal itemization | `PAC_FILM_FAL_EVENTS_KEY` on the worker only, from the same qualified account. Grant only `billing:usage:read`, `auth:keys:read` and `account:users:read`. Verify against existing qualification request IDs. Keep the generation and balance credentials separate. Missing access leaves amounts pending. |

### Choosing the fal.ai account

Leave `PAC_FILM_FAL_FUNDING` unset for a separate funded account. Sharing the Lineage account requires explicit owner approval. On the private render worker only, set `PAC_FILM_FAL_FUNDING=shared-ledger-v1` and use the same billing name and private Blob store as customer production. Use only the restricted routed video and read-only billing credentials. Never copy the entire customer environment. Unknown modes, mismatched accounts and missing or invalid reservation ledgers disable shared access.

Shared quotes exclude every recorded reservation. Use the quoted cents as the requested maximum unless a different maximum is approved. Before the first paid shot the worker checks active orders and reserves the approved maximum in the [customer funding ledger](FAL-FUNDING.md) with a separate PAC identifier. Each later shot must find that same hold and enough funds for all other commitments and the remaining estimate. A new customer order or lower balance can block dispatch after a quote. PAC does not expire orders or release customer funds.

Only a verified MP4 and saved completion allow the worker to remove the PAC hold. Reconcile interrupted, rejected or uncertain jobs and any failed release against provider records before changing a hold. Check the queue before switching funding modes or rolling back. A change of mode requires new quotes. Runway stays the PAC default and uses its own credits.

Run a separate process with `node scripts/pac-film-worker.mjs` on the protected render host. The existing image includes the scripts. Override the image entrypoint with `node` and pass `scripts/pac-film-worker.mjs` as the command, leaving the customer service unchanged. Restrict temporary storage to the worker. The `--once` option can process a real queued job. Use the offline tests for a no-spend check.

Provider availability is independent. Check both via PAC `capabilities`, then try `quote` without a start. An absent key, failed funding check, invalid fal qualification or stale worker heartbeat leaves the affected choice unavailable. An approved account is required for both private history and playback. Only that one Lineage account can play the film. Use a dedicated account and library for this team.

## Request and recovery

1. Ask Mason to quote the same timed shots on both providers and wait. Each quote takes a title, film and request UUIDs, and 1–30 shots. A shot has an integer duration of 4–15 seconds, visual direction, optional dialogue or narration and an optional private library photo UUID. Specify self-contained shots and reuse the same photo for recurring actors. Allow at most 3.2 spoken words per second. The bridge accepts no caller-provided files or external media URLs.
2. Select one provider. The PAC start review covers the chosen model, title, exact scene text, any photo IDs, quote, request and spending limit. The quote lasts 15 minutes. PAC uses the reviewed arguments with explicit consent. A changed photo, model or plan requires a fresh quote. Reuse the original request ID to reconcile a lost response. A second paid version requires a separate request and approval.
3. Check `status` or the ten latest jobs in `history` for that provider. A queued film has no playback URL. The worker serializes each provider queue, verifies the remaining estimated cost before each generation, and stores durable per-shot receipts. If outcome is uncertain, reconcile receipts and billing with the provider. Never clear a claim or change the request ID to retry automatically. No automatic fallback or paid repair occurs.
4. A completed film links to authenticated Lineage playback. FFmpeg checks audio, duration, dimensions and full decode. Compatible video streams are copied. Frame timing or codec differences may require re-encoding. The private MP4 is read back and verified by SHA-256. Review likeness, scene continuity, speech and motion before sharing. This internal workflow does not perform the customer studio's full creative review, invoice, publication or automatic speech repair.

To pause new work disable PAC tool exposure first. Reconcile queued or active requests before stopping the worker. Disabling the Lineage flag also disables authenticated playback. Keep job and provider receipts intact across rollback.

Run `node --test tests/pac-film*.test.mjs tests/fal-pac-funding.test.mjs tests/fal-funding*.test.mjs tests/runway-kling.test.mjs` with FFmpeg and FFprobe installed. The integration test uses synthetic clips and in-memory provider responses. It cannot verify a live account balance, production worker or output quality.
