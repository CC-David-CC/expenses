# Expenses for WebOS

Capture a receipt image, enter the merchant and amount, assign the expense to a report, and reopen the report and its receipt in **Management → Finance & Sales → Expenses**. The editor also supports manual statement reconciliation.

Signed in, use **Save** and **Open** in Expenses. PostgreSQL keeps the accepted report, expense, and statement facts. **Download** generates an editable `.expensebook` with the original receipts. **Open from My files** opens an existing named book. Anon files last for the guest session. Receipt amounts are entered manually. The WebOS editor uses Rust/Wasm to validate expense records and resolve receipt references on Open and Save. The editor and report controls use JavaScript.

## Enter and reopen an expense

1. Choose **Manual entry**. Enter the merchant, check **Currency**, and enter the amount. Use a decimal point or comma, such as `12.50` or `12,50`. Tax can be blank.
2. Choose **Save expense** to add the entry to the open book. If the form flags a field, correct it in place. A pasted amount like `EUR 40` requires EUR in the currency selector. Entering a currency label never converts your amount.
3. Choose **Save** in the WebOS toolbar to keep the book. If the save fails, keep the window open and try again. After a successful save, use **Open** to find the book by name or displayed reference and check the revision.

## Browser checks on December 13, 2026

The manual-entry workflow passed in isolated Chromium sessions using Intel UHD Graphics 620 and SwiftShader software rendering. Both ran at 390 and 1366 CSS pixels wide. Software rendering also ran at 820. The tests covered correcting an amount and tax, a currency mismatch, a canceled edit, search, a failed project save, retry, keeping unsaved work, and reopening the second revision. These workflows worked without hardware acceleration. The phone tests used touch emulation.

The previous project save message can linger after a later edit. Use **Save** again to keep changes. Closing an unfinished entry can discard its fields, and several phone controls are small. Receipt capture, imported statements, approval and reimbursement need separate checks. No real payments or postings were made.

The [manual entry regression tests](tests/expense-entry.test.js) exercise the form and field parsing. Statement imports retain their separate parser. This review rebuilt the editor with Vite using the same verified Rust/Wasm binary and bindings as the installed version. It reproduced all 19 original native files before changing the form.

## Expense report corrections

Assign expenses to draft reports. Record submission, approval, and reimbursement locally. A reimbursed report locks its expenses. **Start correction** creates a numbered draft with a reason and keeps the prior CSV, totals, and receipt bytes available in **Reimbursement history**. Review the difference by currency before recording the correction as settled.

Set a location and IANA time zone on a report to use its local calendar for expense dates and reimbursements. Filter Reports by location. The CSV identifies the report revision, location, time zone, currency, and local reimbursement date.

## Accounting posting

A signed-in business manager can open a saved Expenses project and use **Accounting posting** to select a saved Accounting book for the same currency. Choose the expense, payable, and settlement accounts. Confirm that any prior approvals and reimbursements are already reflected in the chosen book. New approvals create payables. Reimbursements clear those payables, and later corrections post the difference. Use **Refresh journal receipts** to check which events reached Accounting.

## Build

With Rust 1.100.0, its wasm32-unknown-unknown target, wasm-bindgen-cli 0.2.129, and Node 24.22.3, run `npm ci`, `npm test -- --maxWorkers=2 --testTimeout=30000`, and `npm run build`. The resulting assets in `dist/` run inside the WebOS Desktop document host. [File format and review workflow](WEBOS.md)

The original expense tracker comes from HeyPuter. [Pinned upstream source](https://github.com/HeyPuter/everything/tree/4942b165249ac1bec4109063cee242824877309e/src/expense) · [MIT license](LICENSE) · [Third-party notices](public/legal)
