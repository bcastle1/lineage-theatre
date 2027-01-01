# Film engine routing

A new customer preparation requires the version 1 processing disclosure and
affirmative consent. The private manifest stores `productionPlan.engineRoutingVersion`
in its hash. An existing preparation, retry, quote or order keeps its saved
version. The original Seedance provider and recipe identifiers remain the
compatibility contract for timing, staging and assembly. Inspect the version
and shot endpoint to identify the actual engine.

New routed plans set `productionPlan.sceneSeparationVersion` to `1`. The
planner keeps each scene's scripted duration and spoken lines in order.
When the scene has room for at least four seconds per shot and enough time
to speak the lines, it can give an independent action or reaction its own
Kling shot. A gesture during a line stays with the speaker on Seedance.
Short scenes keep the action and speech together when a split would rush
the words. Saved plans without this field keep their original cuts on retry.

New routed preparations also set `productionPlan.shotContinuityVersion` to 1.
Each visual direction belongs to a single cut. Adjacent performances hold
the starting or resulting state. Recurring roles keep their cast number,
approved appearance description and selected photo binding across both engines.
Each request numbers only the distinct photos it actually sends.

The visual reviewer checks for premature or repeated action and changes of
performer. It can compare up to two earlier frames of shared roles from
the same film, verified against the previous review receipts. A mismatch
or an unverifiable required comparison blocks acceptance. A saved plan without
this version keeps its existing prompts and review requirements.

| Final timed shot | Without a selected photo | With selected photos |
| --- | --- | --- |
| Dialogue or narration, including speech during action | [Seedance 2.6 text](https://fal.ai/models/bytedance/seedance-2.6/text-to-video/api) | [Seedance 2.6 reference](https://fal.ai/models/bytedance/seedance-2.6/reference-to-video/api) |
| Wordless action, establishing shot or approved cutaway | [Kling 4.5 Preview text](https://fal.ai/models/kling/v4.5-preview/text-to-video/api) | [Kling 4.5 Preview reference](https://fal.ai/models/kling/v4.5-preview/reference-to-video/api) |

Only selected photos bound to the visible cast go to fal. Wordless cutaway
replacements use text only. Action shots accept up to nine photos. All routes
request 16:9 video at 1080p with native audio. Processing can occur outside the
US. A review or rejection never grants permission to switch engines.

## Deployment

Keep the existing `FAL_KEY`, billing controls and [saved US plan qualification](SEEDANCE-QUALIFICATION.md).
Only the protected rendering worker needs `FAL_ROUTED_VIDEO_KEY`. Restrict it to
the four exact model IDs above and request submit and read permissions.
The web runtime checks rates with its existing credential. New quotes sum
generated seconds including edit handles at the reviewed allowance of $1.30
per second for Seedance and $0.246 per second for Kling. Round up once to
whole cents. Existing markup and funding controls still apply.

After reviewing commercial use for each endpoint, verify four distinct
fictional production-account samples. Follow the original MP4 probe, full
decode, native audio and browser playback procedure in the US qualification.
Use one private worker environment entry named `FILM_ROUTING_QUALIFICATION`.
Its JSON object contains `version` 1, `source` set to `production-account`,
`account` matching the billing account, `commercialUse` true, a UTC
`reviewedAt` and a `samples` array. Each sample records the exact `endpoint`,
`requestId`, `mediaSha256`, `durationMs`, `width`, `height`, `videoCodec`,
`audioCodec`, `nativeAudio`, `fullDecodePassed` and `browserPlaybackPassed`.
Keep all account records and media outside source control.

Check that a fresh worker heartbeat reaches the web app with
`engineRoutingVersion`, `sceneSeparationVersion` and `shotContinuityVersion`
set to 1 for new plans.
A stale or unsupported worker blocks a new quote or reservation.
The web authorizer independently rejects an
older worker claiming a routed job. Preserve the routed worker for queued
films during a rollback. Never remove the version from a saved manifest.
Fictional samples verify transport and media compatibility. They cannot
guarantee provider approval of an individual family photo.
