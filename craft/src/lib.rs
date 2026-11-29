//! Validate expensebook v1 before replacing an open report or preparing a save.
//! Return receipt references only. The native backup retains its extension fields.
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashSet};
use wasm_bindgen::prelude::*;

#[derive(Deserialize)]
struct Backup {
    app: String,
    version: u32,
    settings: Map<String, Value>,
    reports: Vec<Report>,
    categories: Vec<Record>,
    statements: Vec<Record>,
    expenses: BTreeMap<String, Vec<Expense>>,
}

#[derive(Deserialize)]
struct Record {
    id: String,
}

#[derive(Deserialize)]
struct Report {
    id: String,
    title: String,
    status: Option<String>,
    revision: Option<u32>,
    #[serde(default)]
    revisions: Vec<Settlement>,
    settlement: Option<Settlement>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Settlement {
    revision: u32,
    title: String,
    reimbursed_at: u64,
    corrected_at: Option<u64>,
    reason: Option<String>,
    categories: Vec<Record>,
    expenses: Vec<Expense>,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Expense {
    id: String,
    date: String,
    amount: f64,
    currency: String,
    report_id: Option<String>,
    receipt_path: Option<String>,
    receipt_mime: Option<String>,
}

#[derive(Serialize)]
struct Receipt {
    path: String,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    mime: Option<String>,
}

fn record_ids(records: &[Record]) -> Result<HashSet<&str>, String> {
    let mut ids = HashSet::new();
    for r in records {
        if r.id.is_empty() || !ids.insert(r.id.as_str()) {
            return Err("Invalid expense records.".into());
        }
    }
    Ok(ids)
}

fn valid_token(token: &str) -> bool {
    !token.is_empty()
        && token
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

fn add_receipt(
    expense: &Expense,
    directory: &str,
    receipts: &mut BTreeMap<String, Receipt>,
) -> Result<(), String> {
    let Some(path) = expense.receipt_path.as_ref().filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    let prefix = format!("{directory}/{}.", expense.id);
    let suffix = path.strip_prefix(&prefix).ok_or("Invalid receipt path.")?;
    let extension = if let Some((token, ext)) = suffix.split_once('.') {
        if !valid_token(token) || token.len() > 64 {
            return Err("Invalid receipt revision path.".into());
        }
        ext
    } else {
        suffix
    };
    if !(1..=10).contains(&extension.len())
        || !extension
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_')
    {
        return Err("Invalid receipt path.".into());
    }
    if let Some(existing) = receipts.get(path) {
        if existing.mime != expense.receipt_mime {
            return Err("Conflicting receipt metadata.".into());
        }
    } else {
        receipts.insert(
            path.clone(),
            Receipt {
                path: path.clone(),
                mime: expense.receipt_mime.clone(),
            },
        );
    }
    Ok(())
}

fn validate_expense(expense: &Expense) -> bool {
    valid_token(&expense.id)
        && expense.date.len() == 10
        && NaiveDate::parse_from_str(&expense.date, "%Y-%m-%d").is_ok()
        && expense.amount.is_finite()
        && expense.currency.len() == 3
        && expense.currency.bytes().all(|c| c.is_ascii_uppercase())
}

#[wasm_bindgen(js_name=receiptInventory)]
pub fn receipt_inventory(encoded: &str, directory: &str) -> Result<String, String> {
    let backup: Backup = serde_json::from_str(encoded).map_err(|_| "Invalid Expenses backup.")?;
    if backup.app != "expenses" || backup.version != 1 {
        return Err("Invalid Expenses backup.".into());
    }
    let _ = backup.settings;
    let mut reports = HashSet::new();
    let mut receipts = BTreeMap::new();
    let mut settled_expenses = BTreeMap::new();
    for report in &backup.reports {
        if !valid_token(&report.id)
            || report.title.trim().is_empty()
            || !reports.insert(report.id.as_str())
        {
            return Err("Invalid or duplicate expense report.".into());
        }
        let rev = report.revision.unwrap_or(1);
        let status = report.status.as_deref().unwrap_or("draft");
        if !matches!(status, "draft" | "submitted" | "approved" | "reimbursed")
            || rev as usize != report.revisions.len() + 1
            || (report.settlement.is_some() && status != "reimbursed")
            || (report.revision.is_some() && status == "reimbursed" && report.settlement.is_none())
        {
            return Err("Invalid expense report status or revision.".into());
        }
        for (index, archived) in report.revisions.iter().enumerate() {
            if archived.revision as usize != index + 1
                || archived
                    .reason
                    .as_ref()
                    .is_none_or(|reason| reason.trim().is_empty() || reason.chars().count() > 500)
                || archived
                    .corrected_at
                    .is_none_or(|at| at < archived.reimbursed_at)
            {
                return Err("Invalid reimbursement revision history.".into());
            }
        }
        if report
            .settlement
            .as_ref()
            .is_some_and(|settled| settled.revision != rev)
        {
            return Err("Invalid current reimbursement revision.".into());
        }
        for settled in report.revisions.iter().chain(report.settlement.iter()) {
            if settled.title.trim().is_empty() || settled.reimbursed_at == 0 {
                return Err("Invalid reimbursement revision.".into());
            }
            record_ids(&settled.categories)?;
            let mut ids = HashSet::new();
            for expense in &settled.expenses {
                if !validate_expense(expense)
                    || expense.report_id.as_deref() != Some(report.id.as_str())
                    || !ids.insert(&expense.id)
                {
                    return Err("Invalid expense in a reimbursement revision.".into());
                }
                add_receipt(expense, directory, &mut receipts)?;
            }
        }
        if let Some(settled) = &report.settlement {
            settled_expenses.insert(
                report.id.as_str(),
                settled
                    .expenses
                    .iter()
                    .map(|expense| (expense.id.as_str(), expense))
                    .collect::<BTreeMap<_, _>>(),
            );
        }
    }
    record_ids(&backup.categories)?;
    record_ids(&backup.statements)?;
    let mut ids = HashSet::new();
    for (month, rows) in backup.expenses {
        if month.len() != 7
            || NaiveDate::parse_from_str(&format!("{month}-01"), "%Y-%m-%d").is_err()
        {
            return Err("Invalid expense month.".into());
        }
        for e in rows {
            if !validate_expense(&e)
                || !e.date.starts_with(&format!("{month}-"))
                || e.report_id
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .is_some_and(|s| !reports.contains(s))
            {
                return Err("Invalid expense.".into());
            }
            add_receipt(&e, directory, &mut receipts)?;
            if let Some(revision) = e
                .report_id
                .as_deref()
                .and_then(|id| settled_expenses.get_mut(id))
            {
                if revision.remove(e.id.as_str()) != Some(&e) {
                    return Err("Expense does not match the settled revision.".into());
                }
            }
            if !ids.insert(e.id) {
                return Err("Duplicate expense.".into());
            }
        }
    }
    if settled_expenses
        .values()
        .any(|revision| !revision.is_empty())
    {
        return Err("Settled revision is missing live expenses.".into());
    }
    serde_json::to_string(&receipts.into_values().collect::<Vec<_>>())
        .map_err(|_| "Invalid receipt inventory.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn backup() -> Value {
        json!({"app":"expenses","version":1,"settings":{},"reports":[{"id":"r","title":"Fixture report"}],"categories":[],"statements":[],
        "expenses":{"2024-02":[{"id":"e","reportId":"r","date":"2024-02-29","amount":12.5,"currency":"USD","receiptPath":"receipts/e.png","receiptMime":"image/png","merchant":"Synthetic"}]}})
    }
    #[test]
    fn lists_owned_receipts_in_v1_backups() {
        let refs = receipt_inventory(&backup().to_string(), "receipts").unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&refs).unwrap(),
            json!([{"path":"receipts/e.png","type":"image/png"}])
        );
    }
    #[test]
    fn rejects_bad_dates_report_links_and_paths() {
        for (field, invalid) in [
            ("date", "2024-02-30"),
            ("reportId", "missing"),
            ("receiptPath", "receipts/other.png"),
        ] {
            let mut b = backup();
            b["expenses"]["2024-02"][0][field] = json!(invalid);
            assert!(receipt_inventory(&b.to_string(), "receipts").is_err());
        }
    }
    #[test]
    fn rejects_duplicate_expenses_and_reports() {
        let mut b = backup();
        let rows = b["expenses"]["2024-02"].as_array_mut().unwrap();
        rows.push(rows[0].clone());
        assert!(receipt_inventory(&b.to_string(), "receipts").is_err());
        let mut b = backup();
        b["reports"] = json!([{"id":"r","title":"First"},{"id":"r","title":"Second"}]);
        assert!(receipt_inventory(&b.to_string(), "receipts").is_err());
    }

    #[test]
    fn retains_archived_receipts_and_requires_live_rows_to_match_current_settlement() {
        let mut b = backup();
        let original = b["expenses"]["2024-02"][0].clone();
        b["expenses"]["2024-02"][0]["receiptPath"] = json!("receipts/e.replacement.png");
        let current = b["expenses"]["2024-02"][0].clone();
        b["reports"][0] = json!({"id":"r","title":"Fixture","status":"reimbursed","revision":2,
            "revisions":[{"revision":1,"title":"Fixture","reimbursedAt":5,"correctedAt":6,"reason":"Correction","categories":[],"expenses":[original]}],
            "settlement":{"revision":2,"title":"Fixture","reimbursedAt":7,"categories":[],"expenses":[current]}});
        let refs = receipt_inventory(&b.to_string(), "receipts").unwrap();
        assert_eq!(serde_json::from_str::<Vec<Value>>(&refs).unwrap().len(), 2);
        b["expenses"]["2024-02"][0]["amount"] = json!(99);
        assert_eq!(
            receipt_inventory(&b.to_string(), "receipts").unwrap_err(),
            "Expense does not match the settled revision."
        );
    }
}
