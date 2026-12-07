# Production queue and private delivery

> **Status note, November 18, 2026:** The activation boundary and requirements below describe the MagicLight state in September. The worker was later activated on the IONOS host and produces films with Kling O3 Pro through fal ([automatic realistic production](AUTOMATIC-REALISTIC-PRODUCTION.md)); it was recorded active with a fresh heartbeat on October 23 (PR #74 and #75). An ongoing paid Kling film can renew expired pricing within its fixed ceiling ([film quality](film-quality-reliability.md)). See the [current status](../README.md#current-status-november-18-2026) for what has been verified live.

The studio now saves an idempotent production request instead of depending on the customer keeping the page open. The request uses the saved plan and captured order. A separate worker continues provider jobs, assembles verified clips with FFmpeg, publishes an immutable private MP4, verifies its stored bytes, and marks the film complete. The studio reads status and serves authenticated range playback/download through its existing API function. No new public worker or completion endpoint exists.

## Current activation boundary

The default full-film MagicLight adapter is still unavailable. The saved account key and 80,000 credits were confirmed; further research found concrete published Bearer-token submission/status examples at MagicLight's production and test origins. The isolated [protocol client and private runtime checks](MAGICLIGHT-PROTOCOL.md) implement that connection without claiming verified account cost, quality or retry behavior. Erik confirmed the affiliate/partner relationship and commercial permission; no new agreement or key is requested. Real in-app rendering remains unavailable for both customers and internal tests; sample-clip assembly and simulated provider flows are available for testing. Do not represent those as MagicLight render success.

The worker is implemented and tested locally, and the existing IONOS server has been verified as a suitable host. See [worker host packaging and acceptance](WORKER-HOST.md) for the exact staged/runtime state. Live owner checkout and receipt delivery have been tested separately; the customer-production capability remains unavailable. This branch adds hosted payment authorization with recorded Accounting reversal reconciliation, pending live company acceptance. Launching film delivery still requires the verified provider, a configured monitored worker against the intended private storage, and actual delivery acceptance.

## Worker deployment

Use a dedicated durable Node 22+ host with FFmpeg on its executable path and access to the existing private Blob store. Keep provider, Blob and payment configuration in that host's secret manager. Do not export Vercel secrets into the repository. The deployed owner-only status diagnostic can use the existing provider key without enabling generation; the worker still requires a verified adapter selected in both server and worker composition.

```text
node scripts/production-worker.mjs --check
node scripts/production-worker.mjs --once
```

`--check` is read-only and reports configuration presence, never credential values. `--once` processes one paginated pass, one provider operation per due ticket. Run passes under the host's supervised scheduler at a short interval after activation. A stopped customer browser does not stop a queued job. This repository does not silently provision a paid compute service or install a local unattended task.

Queue claims renew every 30 seconds during processing. Stale workers cannot commit after losing their claim. A restarted worker reconciles ambiguous submissions by the original stable request ID; it never blindly replays a generation POST. Normal progress is eligible again after five seconds. Transient failures back off; repeated ambiguous outcomes request attention. An authorized customer can resume their same saved request after its prerequisites are restored; this does not reset provider state or create another payment.

Temporary clips live only in a dedicated `lineage-production-worker` system-temp directory. Successful and failed invocations remove their own work directory. Startup cleanup removes only marked directories on the same host that are over an hour old and belong to a dead process. Unrecognized paths, active processes, and symlinks are left untouched. Prefer an encrypted ephemeral volume; configure the host to clear that volume on reboot. Do not put private temporary media in logs, shared folders, backups or a web root.

## Private output

The [September 22 media development change](MAGICLIGHT-MEDIA-INTEGRATION.md) adds native-profile assembly and optional separate reviewed audio tracks. Those checks operate on real decoded media and retain verified dimensions/frame rate; they do not establish a working Magiclight API connection.

Outputs use `production/media/<owner hash>/<job id>/<SHA-256>.mp4` with private Blob access and overwrite disabled. Actual byte length/hash, manifest binding, audio and decoded duration must pass verification before completion. Provider output URLs are allowlisted HTTPS, redirects are rejected, and downloads are bounded. The browser receives only its same-origin authenticated playback URL. Working sources and cloud archive consent remain separate.

Captions are generated and retained privately alongside the MP4 when upload succeeds. A customer caption-download UI and retention/deletion operations are not added by this change. Media streaming enforces session ownership, exact storage path, content type, byte count and requested range; no provider/storage URL is exposed.

## Still required for real operation

- Supported MagicLight authentication, generation/output/reference-asset instructions, account quality/cost limits, and idempotency or lookup.
- A provider pricing contract that covers the whole production. The current captured-order grant stops fresh shot submissions after the original quote expires (currently capped at 15 minutes). A long job must not silently extend that budget or invent a new price.
- Live acceptance of the implemented recorded Accounting reversal verifier for hosted orders; invoice/payment allocation alone does not establish the absence of a separate refund. The verifier cannot detect refunds not recorded in QuickBooks. See [the current integration checkpoint](MAGICLIGHT-MEDIA-INTEGRATION.md). The separately tested owner payment flow does not establish automatic fulfillment readiness or expand customer checkout access.
- Provisioned worker host, monitored scheduling, intended private storage, recovery operations, and real authenticated provider/output acceptance.

On September 20, the signed-in Intuit dashboard showed the existing Lineage Theater assessment as **Completed / Approved**. Its read-only questionnaire had the corrected In-App receipt delivery and supported receipt fields; email, fees and card last-four were unselected. That historical review did not verify a transaction. On September 23, the live app showed the owner's $3.30 test payment recorded by QuickBooks, and Erik confirmed successful payment plus customer and merchant receipt delivery. No new transaction or refund was performed during this integration continuation.

## Implementation verification — September 20, 2026

- All 299 automated tests and the TypeScript/Vite production build passed. The existing large-bundle advisory remains.
- The real-handler workflow, checkout-fixture and delivery-fixture checks passed with zero outbound provider calls. Delivery checks verify private ranges, HEAD, exact downloaded bytes and cross-account denial.
- FFmpeg assembled and decoded a 15-second technical sample with audio and 450 frames. This is assembly evidence only.
- In-browser fictional-account checks confirmed completed status, private MP4 metadata, advancing playback and a download event. Desktop and 390-pixel mobile delivery layouts fit without overflow; the recovered verification tab had no warning/error console entries. One earlier browser tab crashed during the playback/viewport-switch sequence; a fresh tab completed the mobile checks.
- The default worker's read-only check still reports the missing provider/storage configuration. No real render, charge, refund, signed merchant review or Intuit submission occurred during these checks.

## Private fabric color correction

For a wordless shot with a verified wardrobe-only failure, the worker first checks whether the original footage contains a usable continuous segment. If the independent reviewer finds none, a studio editor can register a tracked grayscale matte for the garment and original clip. Run `node scripts/register-garment-grade.mjs` with the owner, preparation ID, manifest hash, shot ID, private original file and its approved SHA-256, then the private matte file and its approved SHA-256. The default checks eligibility and media. Adding `--apply` registers the correction after editorial review.

The queue picks up a registered correction automatically. The worker verifies the original and matte, grades the tracked fabric, retains the original sound, and sends nine frames and the preceding boundary to visual review. The reviewer must confirm the specified black garment, packing action, and natural skin and fabric edges. Other outstanding picture or dialogue findings still require their own corrections.

## Shot directions for new films

New staged Seedance plans record the approved action and supporting visual details for each cut. For example, when the screenplay identifies one recurring garment, later shots can carry its established color and material forward. An unambiguously wordless shot of an object can use the text-to-video route while character shots retain their selected photo references. The worker reports `cutGroundingVersion: 2` before the studio reserves generation credit for one of these new plans. Saved plans replay using the version with which they were prepared.
