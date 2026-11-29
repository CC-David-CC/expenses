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
    reports: Vec<Record>,
    categories: Vec<Record>,
    statements: Vec<Record>,
    expenses: BTreeMap<String, Vec<Expense>>,
}

#[derive(Deserialize)]
struct Record {
    id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Expense {
    id: String,
    date: String,
    amount: f64,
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

#[wasm_bindgen(js_name=receiptInventory)]
pub fn receipt_inventory(encoded: &str, directory: &str) -> Result<String, String> {
    let backup: Backup = serde_json::from_str(encoded).map_err(|_| "Invalid Expenses backup.")?;
    if backup.app != "expenses" || backup.version != 1 {
        return Err("Invalid Expenses backup.".into());
    }
    let _ = backup.settings;
    let reports = record_ids(&backup.reports)?;
    record_ids(&backup.categories)?;
    record_ids(&backup.statements)?;
    let mut ids = HashSet::new();
    let mut receipts = Vec::new();
    for (month, rows) in backup.expenses {
        if month.len() != 7
            || NaiveDate::parse_from_str(&format!("{month}-01"), "%Y-%m-%d").is_err()
        {
            return Err("Invalid expense month.".into());
        }
        for e in rows {
            if e.id.is_empty()
                || !e
                    .id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
                || !e.date.starts_with(&format!("{month}-"))
                || e.date.len() != 10
                || NaiveDate::parse_from_str(&e.date, "%Y-%m-%d").is_err()
                || !e.amount.is_finite()
                || e.report_id
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .is_some_and(|s| !reports.contains(s))
            {
                return Err("Invalid expense.".into());
            }
            if let Some(path) = e.receipt_path.filter(|s| !s.is_empty()) {
                let prefix = format!("{directory}/{}.", e.id);
                let extension = path.strip_prefix(&prefix).ok_or("Invalid receipt path.")?;
                if !(1..=10).contains(&extension.len())
                    || !extension
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || c == b'_')
                {
                    return Err("Invalid receipt path.".into());
                }
                receipts.push(Receipt {
                    path,
                    mime: e.receipt_mime,
                });
            }
            if !ids.insert(e.id) {
                return Err("Duplicate expense.".into());
            }
        }
    }
    serde_json::to_string(&receipts).map_err(|_| "Invalid receipt inventory.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn backup() -> Value {
        json!({"app":"expenses","version":1,"settings":{},"reports":[{"id":"r"}],"categories":[],"statements":[],
        "expenses":{"2024-02":[{"id":"e","reportId":"r","date":"2024-02-29","amount":12.5,"receiptPath":"receipts/e.png","receiptMime":"image/png","merchant":"Synthetic"}]}})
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
        b["reports"] = json!([{"id":"r"},{"id":"r"}]);
        assert!(receipt_inventory(&b.to_string(), "receipts").is_err());
    }
}
