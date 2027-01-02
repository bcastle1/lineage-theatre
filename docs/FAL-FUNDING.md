# Production credit before payment

New production invoices require enough existing fal credit for the saved film and every outstanding reserved production budget. Pricing remains available when funding is unavailable. The customer receives a generic, retryable production availability message; balances, billing responses and credentials are never returned.

## Automatic release on completion

Lineage checks the reservation immediately after saving a verified final film, including approved review deliveries. It reads the private job again, matches the owner, preparation and manifest, validates the playback record and confirms the stored MP4 path, size and type. A conditional ledger update releases that film's main and supplemental reservations together. A verified partial correction may close only its linked original reservation. The latest 64 releases are recorded in the private ledger with the order and quote references, amount, timestamp and revision.

If a worker stops after saving a film or a write fails, the authenticated payment reconciliation task retries every minute in rotating groups of up to eight plans. It uses the outstanding holds themselves as its retry list. No new invoice, customer notification, provider submission or browser session is required for release. A completed film awaiting purchase still requires payment for playback. Its original grant, unpaid-film limit, saved files and payment history are unchanged.

PAC uses its own verified upload and pending queue. A completed shared fal job stays pending for release only until the exact reservation is gone. Repeated callbacks or a lost response cannot issue a second render. Runway jobs do not use this ledger.

An unfinished plan, an uncertain submission or a different film with a similar name does not count as completion. A separately uploaded edition on another plan needs an explicit link or a reviewed retirement before its predecessor can release funds. Repeated verification warnings should be investigated against the stored job and private media.

## Retiring a paid owner test

Retirement closes production on a prepared owner test. The captured order, its original invoice, receipt, and any historical attempt stay intact. Moving an item to Trash alone never retires an order. A retired film cannot be started, retried or used for correction coverage.

There is no public retirement endpoint. After the owner identifies the tests and approves closing production, verify the exact order and plan, the unstarted shots, and the absence of queued work, active requests or an unreviewed delivery. Reconcile any uncertain earlier attempt before retrying anything. Deploy matching web and worker readers before closing the holds.

Save a private approval record. Conditionally mark each unchanged plan with its retirement timestamp and the digest of its immutable `retired-owner-test-order` receipt at the existing order and quote release path. Verify both records before removing only the approved entries by conditional ledger update. Stop on conflicts and check the saved records before resuming. A partial close must leave the funds protected.

Both PAC and customer funding checks verify the owner, plan, recorded sale, billing account and matching receipt before omitting a retired test from later imports. Missing or inconsistent proof keeps the commitment counted. Verify the original payment receipts, the library status, both funding paths and the refreshed PAC balance after closing the tests.

## Required configuration

Configure these server-only values in the production web checkout runtime:

- `FAL_BILLING_KEY`: a separate fal key with only `billing:usage:read`.
- `FAL_BILLING_ACCOUNT`: the exact `username` returned by the billing endpoint for the account that owns the production generation keys.

The account must be verified during installation. A key for a different account is rejected even when it has sufficient credit. This read-only key cannot add credit or authorize generation. Keep `FAL_KLING_KEY` separate. Customer production does not require the billing key for quoting, worker execution, payment reconciliation, existing invoice reads, or the explicitly authorized operator canary.

The [private PAC worker](PAC-FILM.md#choosing-the-falai-account) uses its own `PAC_FILM_FAL_BILLING_KEY` setting to check credit before quotes and paid shots. In shared mode its reservations count against the same ledger. Leave any uncertain PAC hold in place until the provider outcome is reconciled.

The guard reads `GET https://api.fal.ai/v1/account/billing?expand=credits` using `Authorization: Key …`. It requires the configured username, USD and a finite nonnegative numeric `credits.current_balance`. Available cents are rounded down. Missing configuration, redirects, failed requests, malformed responses and oversized responses fail closed. The request has a 15-second timeout and a 64 KiB response limit.

## Reservations and retry behavior

Checkout first saves an unattempted order, then reserves the full saved provider budget in the private `production/fal/funding-reservations-v1.json` ledger before any new accounting customer/invoice write. The reservation binds the order, quote cycle, owner hash, prepared film, exact manifest hash and budget. Conditional writes and exact readback prevent concurrent app checkouts from admitting more total budget than the fresh balance. Conflicts trigger at most three complete attempts.

The guard also enumerates existing production orders, including those created before this change. It reads at most 1,000 order records, in batches of eight, and fails closed if the list is incomplete, larger than that bound, or contains an unknown order schema. Explicit sandbox and declined/cancelled orders are excluded from historical imports. Existing ledger holds are not erased by those statuses. Merchant allowances increase the reserved provider cost.

An outstanding unpaid invoice, uncertain invoice attempt, partially rendered film, refunded order, or missing-job obligation retains its full budget. Issued invoices and recorded attempts never expire out of the ledger merely because their quote is old: an external payment link may still be payable. The exact completed film with its matching saved manifest and private, content-addressed MP4 record releases its production hold.

An expired hosted order that has **no invoice attempt, invoice identity, capture or linked payment** can be released only by first conditionally writing a terminal fence into that exact order and quote cycle. This invalidates a stalled invoice claimant's old ETag. The guard then writes and reads back an immutable receipt under `production/fal/funding-releases/{orderId}/{quoteId}.json`. A release receipt for an earlier quote never releases a newer quote's budget. A missing-order hold cannot use this recovery path and remains reserved for investigation.

The same reservation is checked against a fresh balance again immediately before the invoice attempt is durably claimed. If either funding check fails, no invoice POST occurs. The existing order is retained without an invoice-attempt marker, so its original request can be retried while its quote, consent, merchant binding and terms remain valid. The customer record is reused.

After a funding-blocked quote expires, an explicit `checkPayment` POST with the exact `expectedQuoteId` can create the fence and release receipt. Only then does the server return `checkoutRestartAllowed:true`. The client may clear that exact saved reference and request a new price. Quote rollover keeps the film's order ID and uses a new quote cycle; a conditional write selects one winner among concurrent refreshes. Old quote IDs and stale order ETags cannot submit an invoice. GET order remains read-only.

If the fresh quote response is lost before payment, a later pricing request recovers that exact unclaimed quote while its saved plan, price, terms and merchant binding remain valid. An expired unused rollover quote is fenced before another replacement. This avoids requiring an invoice attempt merely to recover a price after a reload.

An existing invoice or recorded invoice attempt is recovered before the new funding guard runs. It is never replaced, voided or resubmitted because credit later changes. Existing paid orders, receipt reads, and live payment reconciliation retain their previous authorization checks.

## Operational limits

This is a conservative application reservation, not a reservation in the fal wallet. It can overcount costs already spent on an unfinished film; this deliberately blocks new payment requests instead of risking underfunded fulfillment. Other applications, manual provider use, newly approved merchant allowances, or changes outside this checkout ledger can consume credit after the check. Use dedicated production credentials/account practices and keep sufficient operating credit available.

Previously issued payment links may remain payable while the wallet is low; this guard does not void them or refund existing customers. Funding must still be available to finish those obligations. QuickBooks receipts do not transfer money into fal, and the app does not automatically buy provider credit.

The 1,000-record bound is appropriate for the current small account. Before that bound is reached, implement an audited archival/indexing approach instead of raising limits without reviewing checkout latency and reservation integrity.

For a read-only deployment check, import `readFalCreditCents` with the configured runtime environment and compare the result to the needed provider cents. Print only the boolean result:

```sh
node --input-type=module -e "import {readFalCreditCents} from './api/_lib/fal-funding.mjs'; console.log(JSON.stringify({funded:(await readFalCreditCents())>=1980}));"
```

This example performs one billing read and no record writes, invoices or provider generation. `false` establishes that the full reservation must reject that 1,980-cent budget; `true` alone does not establish admission because outstanding commitments are also counted.

## Source

[fal account billing API: credits expansion, response schema and required permission](https://fal.ai/docs/platform-apis/v1/account/billing)
