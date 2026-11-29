# Expenses on WebOS

This app imports src/expense and the repository MIT license from HeyPuter/everything at 4942b165249ac1bec4109063cee242824877309e. Run npm ci, npm test -- --maxWorkers=2 --testTimeout=30000 and npm run build. Dependency pins and third-party notices are included.

The .expensebook file contains the native versioned backup of expenses, reports, categories and statements, plus receipt metadata and checked binary content. The editor validates monthly records, report references, reimbursement revisions, location calendars, receipt ownership and sizes. Prior settlements retain their receipt bytes. Correcting an amount, currency, or date clears the current statement match so it can be reviewed again. The host's mountFramedJsonProject scopes the native store to each opened file, and projectAttachments handles the receipt bytes. webos/index.mjs delegates workspace identity, conflict checks and Files access to Desktop. Capture works by camera or file, with manual fields. Online OCR and external reimbursement are service candidates. Invoicing and Accounting overlap expense and reconciliation reporting.

## Physical phone replay

1. Open Office → Expenses, create a report, tap Capture receipt and choose a small test image. Enter the merchant and amount, select the report and save.
2. Add Los Angeles and Tokyo reports with their respective time zones. Move the first expense into the Los Angeles draft. Add a JPY receipt to Tokyo. Compare local dates and filter Reports by location.
3. Submit, approve and mark Los Angeles reimbursed. Download its CSV. Start a correction, change its amount and compare the currency difference. Check the first CSV and original receipt under Reimbursement history. Save as Review.expensebook and verify both revisions after a fresh sign-in.
4. With another edit pending try Save as at an occupied path. Verify both files and the pending edit survive, then save the original.
5. In Anon create a separate report and expense, save and reopen it in the same tab, then verify the earlier guest file and signed-in file are absent from a fresh guest session.
