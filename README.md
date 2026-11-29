# Expenses for WebOS

Capture a receipt image, enter the merchant and amount, assign the expense to a report, and reopen the report and its receipt in **Office → Expenses**. The editor also supports manual statement reconciliation.

Use **Save As** to create an editable `.expensebook` in **My files**. The project contains report and expense records and the associated receipt bytes. Signed-in files belong to the owner's workspace. Anon files last for the guest session. Receipt amounts are entered manually. This review build uses Rust/Wasm to validate expense records and resolve receipt references on Open and Save. The editor and report controls use JavaScript.

## Build

With Rust 1.100.0, its wasm32-unknown-unknown target, wasm-bindgen-cli 0.2.129, and Node 24.22.3, run `npm ci`, `npm test -- --maxWorkers=2 --testTimeout=30000`, and `npm run build`. The resulting assets in `dist/` run inside the WebOS Desktop document host. [File format and review workflow](WEBOS.md)

The original expense tracker comes from HeyPuter. [Pinned upstream source](https://github.com/HeyPuter/everything/tree/4942b165249ac1bec4109063cee242824877309e/src/expense) · [MIT license](LICENSE) · [Third-party notices](public/legal)
