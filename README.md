# Expenses for WebOS

Capture a receipt image, enter the merchant and amount, assign the expense to a report, and reopen the report and its receipt in **Management → Finance & Sales → Expenses**. The editor also supports manual statement reconciliation.

Signed in, use **Save** and **Open** in Expenses. PostgreSQL keeps the accepted report, expense, and statement facts. **Download** generates an editable `.expensebook` with the original receipts. **Open from My files** opens an existing named book. Anon files last for the guest session. Receipt amounts are entered manually. The WebOS editor uses Rust/Wasm to validate expense records and resolve receipt references on Open and Save. The editor and report controls use JavaScript.

## Expense report corrections

Assign expenses to draft reports. Record submission, approval, and reimbursement locally. A reimbursed report locks its expenses. **Start correction** creates a numbered draft with a reason and keeps the prior CSV, totals, and receipt bytes available in **Reimbursement history**. Review the difference by currency before recording the correction as settled.

Set a location and IANA time zone on a report to use its local calendar for expense dates and reimbursements. Filter Reports by location. The CSV identifies the report revision, location, time zone, currency, and local reimbursement date.

## Accounting posting

A signed-in business manager can open a saved Expenses project and use **Accounting posting** to select a saved Accounting book for the same currency. Choose the expense, payable, and settlement accounts. Confirm that any prior approvals and reimbursements are already reflected in the chosen book. New approvals create payables. Reimbursements clear those payables, and later corrections post the difference. Use **Refresh journal receipts** to check which events reached Accounting.

## Build

With Rust 1.100.0, its wasm32-unknown-unknown target, wasm-bindgen-cli 0.2.129, and Node 24.22.3, run `npm ci`, `npm test -- --maxWorkers=2 --testTimeout=30000`, and `npm run build`. The resulting assets in `dist/` run inside the WebOS Desktop document host. [File format and review workflow](WEBOS.md)

The original expense tracker comes from HeyPuter. [Pinned upstream source](https://github.com/HeyPuter/everything/tree/4942b165249ac1bec4109063cee242824877309e/src/expense) · [MIT license](LICENSE) · [Third-party notices](public/legal)
