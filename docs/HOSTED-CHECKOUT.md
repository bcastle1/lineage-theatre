# QuickBooks-hosted checkout

The customer checkout uses QuickBooks Online invoices. Card entry is on Intuit's payment page; Lineage Theatre does not collect card numbers, security codes, or payment tokens. This flow is separate from the legacy Payments API adapter and its signed review controls. The internal review format is not an Intuit requirement.

## Owner setup

Open Administration > Pricing or Payments > QuickBooks-hosted checkout. Load the company's service catalog and select its active film-production Service item. The item's income account is managed in QuickBooks. This release accepts USD invoices with the explicitly selected NON tax treatment only; it does not determine tax liability.

Enter delivery and refund terms, confirm the company's payment capability and review of hosted-checkout PCI responsibilities, and verify that **Automatically send imported invoices** is off in QuickBooks Sales settings. Save the settings before enabling checkout. Disabled drafts can be saved with incomplete setup. Settings are versioned and bound to the current OAuth company, environment, and grant. Reconnection requires reviewing and saving setup again. `LINEAGE_PAYMENT_ACCESS=owner` restricts initial production checkout to the persisted active owner.

For new finished-film purchases, the delivery terms explain that watch and download unlock as soon as QuickBooks confirms payment. Checkout uses the merchant's saved refund terms. The owner requested non-taxable invoices and full refund requests within 10 calendar days after payment through admin@brocotech.ai. Previously accepted orders keep their original delivery and refund terms, including any 24-hour delivery commitment.

## Customer flow and records

1. Prepare pricing saves the opted-in film plan and computes the fixed price from a verified live provider quote plus markup. Planning rates no longer price customer films (`api/_lib/film-pricing.mjs`). A later pricing change does not alter an existing invoice.
2. GET `checkoutConfiguration` reads saved availability. POST `prepareCheckout` may refresh the current accounting grant. Both return either `{available:false}` or a hosted method, environment, and delivery/refund terms. Neither creates an invoice.
3. POST `quote` accepts the project, prepared reference, and idempotency key. It validates the saved preparation and returns the server-computed total, order identity, expiry, and policy snapshot. No client amount or account mapping is accepted.
4. POST `checkoutCheck` obtains a short-lived one-use CAPTCHA proof for that account and quote. POST `checkout` accepts only the quote reference, idempotency key, proof, and explicit consent. The browser durably saves the order reference before this request.
5. The studio reserves production credit when the customer starts rendering. A new finished-film invoice requires a current purchase quote at the frozen price and a verified private film for that exact account and saved version. Existing pay-then-render orders follow their original funding checks. [Render before checkout](RENDER-BEFORE-CHECKOUT.md) · [Production credit](FAL-FUNDING.md)
6. A durable claim precedes each customer/invoice write. The invoice uses one selected service line, the fixed USD total, the account email, and a generic Film production description. Family materials and the private film title are not included. Only a validated Intuit invoice link is returned. Unknown write results are retained for review and never automatically resubmitted.
7. QuickBooks opens in a separate tab. The film page checks the existing order on arrival and when the customer returns. It checks frequently at first, then spaces out requests while the invoice is pending. The customer can also select **Check payment status**. A verified payment opens the matching finished film in the library. If the browser is closed, the `/api/payment-reconcile` job checks saved orders each minute.
8. Confirmation requires the matching QuickBooks invoice and its linked accounting payment covering the full amount. The receipt becomes available with confirmation. For a finished film, the reconciliation job handles receipt email separately from unlocking playback.

Production order identity is shared with the legacy flow and excludes the OAuth grant, preventing reconnection or switching payment methods from silently creating another order for the same film. Ownership, preparation, amount, currency, environment, item, and invoice/customer references must match. Expired quotes cannot create new invoices.

If the durable order proves that no invoice submission was attempted, an explicit CAPTCHA-backed retry may resume the original request while its price, terms, connection, and consent remain valid. It keeps the same quote, order, and request identity. A recorded invoice attempt never permits a creation retry. Pausing new checkout does not stop reading an existing invoice, and reconnecting the same company permits a verified read without changing its original creation binding.

An expired funding-blocked request can obtain a fresh price only after an explicit status POST identifies its exact quote cycle and the server durably fences that unattempted order. The immutable release receipt allows one new quote to take the same film order; it never replaces an attempted invoice. The browser clears only the exact reference for which the server returned `checkoutRestartAllowed:true`. Full recovery and credit-reservation limits are described in [Production credit before payment](FAL-FUNDING.md).

## Confirmation and operational limits

A matched accounting Payment is displayed as **Payment recorded by QuickBooks**. It may have been entered manually in QuickBooks; it is not independent processor capture or settlement evidence. Downloaded records preserve that distinction. Hosted accounting records do not authorize the legacy rendering adapter. For a new purchase, confirmation unlocks the finished film immediately in the customer's library. Older pay-then-render orders with production consent still queue their saved film after confirmation. [Legacy automatic production](AUTOMATIC-PAID-PRODUCTION.md)

Refunds are managed in QuickBooks. Hosted invoice IDs and accounting Payment IDs must never be sent to the legacy card refund API. The application does not infer a refund from a changed invoice balance or claim that stored payment records reflect all later refunds. No duplicate journal entry or invoice is posted by the accounting export.

The application never calls Invoice `/send`. QuickBooks can nevertheless email API-created invoices if its company-wide automatic imported-invoice setting is turned on; `EmailStatus: NotSet` alone does not prevent this. Keep the setting off. The owner acknowledgment records a reviewed setting, not continuous remote enforcement. Intuit documents automatic reminders as applying to invoices already emailed.

Setup and mocked tests do not establish a live successful invoice payment, bank settlement, refund, or completed film. Verify each separately and do not use the merchant's own card to manufacture a sale. New films use Seedance through fal. The November 18 status record covers the earlier Kling pipeline. [Historical verification](../README.md#current-status-november-18-2026)

## Official references

- [Invoice API, invoice links, and imported-invoice email behavior](https://developer.intuit.com/app/developer/qbo/docs/api/accounting/most-commonly-used/invoice)
- [Accounting Payment API](https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/Payment)
- [Automatic invoice reminders](https://quickbooks.intuit.com/learn-support/en-us/help-article/invoicing/send-invoice-reminders-automatically-manually/L84cQjpxo_US_en_US)
- [QuickBooks PCI responsibilities](https://quickbooks.intuit.com/learn-support/en-us/help-article/data-security/quickbooks-pci-service-faqs/L7ipNg7n9_US_en_US)
- [Intuit merchant terms](https://www.intuit.com/legal/terms/en-us/quickbooks/online/)
