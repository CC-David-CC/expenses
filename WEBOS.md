# Expenses on WebOS

This app imports src/expense and the repository MIT license from HeyPuter/everything at 4942b165249ac1bec4109063cee242824877309e. Run npm ci, npm test -- --maxWorkers=2 --testTimeout=30000 and npm run build. Dependency pins and third-party notices are included.

The .expensebook file contains the native versioned backup of expenses, reports, categories and statements, plus receipt metadata and checked binary content. The editor validates monthly records, report references, reimbursement revisions, location calendars, receipt ownership and sizes. Prior settlements retain their receipt bytes. Correcting an amount, currency, or date clears the current statement match so it can be reviewed again. The host's mountFramedJsonProject scopes the native store to each opened file, and projectAttachments handles the receipt bytes. webos/index.mjs delegates workspace identity, conflict checks and Files access to Desktop. Capture works by camera or file, with manual fields. Online OCR and external reimbursement are service candidates. Invoicing and Accounting overlap expense and reconciliation reporting.

## PostgreSQL editions

Each project key belongs to a Files item and owner. The latest and prior revisions use independently versioned field values and positions. Ordered arrays preserve stable row identity where the format supplies one. Each accepted statement match is a relationship between a statement row and an expense. The generated document reconstructs the reciprocal references from that relationship. Receipt bytes keep the original SHA-256 and are independently tracked across accepted revisions. Routine saves keep the validated facts and the accepted Files revision. My files generates the complete project when opened or exported.

Signed-in edits use the existing project grants and revision checks. The owner can approve, reimburse, and start a correction. The native app can run its manual workflows without an Accounting connection. A connected book uses the existing Accounting posting queue and accepted-revision receipts. It can retry a blocked delivery. A copy cannot claim a second posting origin in the same business.

At retirement, the accepted editions of approved and reimbursed reports, archived corrections and Accounting source events stay reconstructible at their original digests. Unissued drafts, unused posting routes and unreferenced receipts can be removed. An existing document grant can reopen an explicitly shared book as a read-only copy. The posting route itself confers no read permission. When the same account owns the Accounting destination, Accounting defers retirement while approved postings are still pending.

## Event reports

Use **Reports → New event report** to set the dates. Add the confirmed rooms, meals, staff, transport and vendor services with their providers, references and agreed quotes. Capture each final invoice through Expenses and link its gross expense to the booking. Record deposits, balance payments and refunds with their own dated references. The event shows actual cost from the linked invoices and calculates net paid, balance due and refunds due in each booking currency.

Submit the report once its expenses match the bookings. An approved event can record remaining payments. Closing it requires each booking to be paid or refunded to its final cost. Settlements retain the bookings, original invoice receipts and payment history in the saved edition.

## Physical phone replay

1. Open Management → Finance & Sales → Expenses, create a report, tap Capture receipt and choose a small test image. Enter the merchant and amount, select the report and save.
2. Add Los Angeles and Tokyo reports with their respective time zones. Move the first expense into the Los Angeles draft. Add a JPY receipt to Tokyo. Compare local dates and filter Reports by location.
3. Submit, approve and mark Los Angeles reimbursed. Download its CSV. Start a correction, change its amount and compare the currency difference. Check the first CSV and original receipt under Reimbursement history. Save as Review.expensebook and verify both revisions after a fresh sign-in.
4. With another edit pending try Save as at an occupied path. Verify both files and the pending edit survive, then save the original.
5. In Anon create a separate report and expense, save and reopen it in the same tab, then verify the earlier guest file and signed-in file are absent from a fresh guest session.
