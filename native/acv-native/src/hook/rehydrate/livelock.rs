use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::Path;
use std::time::Instant;

use crate::fsguard::{file_identity, open_rb_nofollow};
use crate::hook::rehydrate::files::{
    display_path_or_redacted, is_sensitive_path_str, resolve_workspace_roots,
};
use crate::hook::rehydrate::redact::clean_inline;
use crate::hook::rehydrate::scan::{anchor_digest, bytes_contains, value_eq_u64};
use crate::hook::rehydrate::stream::{
    extract_batch_mod_paths, extract_delegated_task_messages, extract_read_targets, extract_text,
    extract_tool_calls, norm_path_key, resolve_tool_name_str, resolve_tool_path, tool_args,
    BATCH_MODIFY_TOOLS, MODIFY_TOOLS, PATH_KEYS, READ_TOOLS,
};
use crate::py::int::env_flag;
use crate::py::json::{parse_json_py, py_str, py_truthy, strict_int};
use crate::py::strs::{py_strip, u8slice};

pub const LIVELOCK_WINDOW_STEPS: i64 = 40;
pub const LIVELOCK_THRESHOLD: i64 = 3;
pub const LIVELOCK_MSG_MAX_BYTES: usize = 380;

pub fn reread_bucket(rng: Option<(i64, i64)>, tag: &str) -> String {
    if tag == "outline"
        || tag == "skeleton"
        || tag.starts_with("sym:")
        || tag.starts_with("page:")
        || tag.starts_with("sheet:")
        || tag.starts_with("audio:")
        || tag.starts_with("video:")
    {
        return tag.to_string();
    }
    let mut byte_suffix = String::new();
    let mut base_tag = tag;
    if let Some((lhs, rhs)) = tag.split_once("@b") {
        if !rhs.is_empty() && rhs.chars().all(|c| c.is_ascii_digit()) {
            base_tag = lhs;
            byte_suffix = format!("@b{}", rhs);
        }
    } else if let Some(rest) = tag.strip_prefix('b') {
        if !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()) {
            base_tag = "";
            byte_suffix = format!("@{}", tag);
        }
    }
    if base_tag.starts_with('L') && base_tag.ends_with('+') && base_tag.len() > 2 {
        let mid = &base_tag[1..base_tag.len() - 1];
        if mid.chars().all(|c| c.is_ascii_digit()) {
            if let Ok(s) = mid.parse::<i64>() {
                let bs = ((s.max(1) - 1) / 50) * 50 + 1;
                return format!("L{}+{}", bs, byte_suffix);
            }
        }
    }
    let Some((s, e)) = rng else {
        return format!("full{}", byte_suffix);
    };
    let bs = ((s - 1) / 50) * 50 + 1;
    let be = (((e - 1) / 50) + 1) * 50;
    format!("L{}-{}{}", bs, be, byte_suffix)
}

fn upsert_count(counts: &mut Vec<(String, i64)>, key: String) -> i64 {
    if let Some((_, v)) = counts.iter_mut().find(|(k, _)| *k == key) {
        *v += 1;
        *v
    } else {
        counts.push((key, 1));
        1
    }
}

pub fn check_reread_livelock(
    t_path: &Path,
    cp: i64,
    tok: &str,
    sb: &mut Map<String, Value>,
    payload: &Map<String, Value>,
    fallback_cwd: &str,
    deadline: Instant,
    self_cid: &str,
    session_has_user_input: bool,
    own_subagent_cids: &HashSet<String>,
) -> String {
    if !env_flag("AGY_REHYDRATE_LIVELOCK_GUARD", true) {
        return String::new();
    }

    let mut tracker = match sb.get("livelock_tracker") {
        Some(Value::Object(m)) => m.clone(),
        _ => Map::new(),
    };
    let same_tok = matches!(tracker.get("cp_token"), Some(Value::String(s)) if s == tok);
    if !same_tok {
        let init_off = strict_int(sb.get("done_cp_t_offset"))
            .filter(|&v| v > 0)
            .unwrap_or(0);
        tracker = Map::new();
        tracker.insert("cp_token".to_string(), Value::String(tok.to_string()));
        tracker.insert("scan_offset".to_string(), json!(init_off));
        tracker.insert(
            "scan_ino".to_string(),
            sb.get("done_cp_t_ino").cloned().unwrap_or_else(|| json!(0)),
        );
        tracker.insert(
            "scan_dev".to_string(),
            sb.get("done_cp_t_dev").cloned().unwrap_or_else(|| json!(0)),
        );
        tracker.insert(
            "scan_digest".to_string(),
            sb.get("done_cp_t_digest")
                .cloned()
                .unwrap_or_else(|| Value::String(String::new())),
        );
        tracker.insert("counts".to_string(), Value::Object(Map::new()));
        tracker.insert("warned".to_string(), Value::Array(Vec::new()));
    }

    let mut counts: Vec<(String, i64)> = Vec::new();
    if let Some(Value::Object(cm)) = tracker.get("counts") {
        for (k, v) in cm {
            if let Some(iv) = strict_int(Some(v)) {
                if iv > 0 {
                    counts.push((k.clone(), iv));
                }
            }
        }
    }
    let mut warned: Vec<String> = Vec::new();
    if let Some(Value::Array(arr)) = tracker.get("warned") {
        for v in arr {
            if let Value::String(s) = v {
                warned.push(s.clone());
            }
        }
    }

    let mut key_display: HashMap<String, (String, String)> = HashMap::new();
    let (roots, _) = resolve_workspace_roots(payload, deadline);

    let Ok(mut f) = open_rb_nofollow(t_path) else {
        return String::new();
    };
    let Ok(st) = file_identity(&f) else {
        return String::new();
    };
    let s_off = strict_int(tracker.get("scan_offset")).unwrap_or(0);
    let s_dig = match tracker.get("scan_digest") {
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    };
    let can_resume = s_off > 0
        && st.size >= s_off as u64
        && value_eq_u64(tracker.get("scan_ino"), st.ino)
        && value_eq_u64(tracker.get("scan_dev"), st.dev)
        && !s_dig.is_empty()
        && anchor_digest(&mut f, s_off as u64) == s_dig;

    let mut start: u64 = if can_resume {
        s_off as u64
    } else {
        counts.clear();
        st.size.saturating_sub(65_536)
    };
    if f.seek(SeekFrom::Start(start)).is_err() {
        return String::new();
    }
    let mut reader = BufReader::new(f);
    if start > 0 && !can_resume {
        let mut partial = Vec::new();
        if let Ok(n) = reader.read_until(b'\n', &mut partial) {
            start += n as u64;
        }
    }
    let mut off = start;
    let mut seen_cp = can_resume;
    let mut seen_real_user = session_has_user_input;
    let self_cid_ll = if !self_cid.is_empty() {
        self_cid.to_string()
    } else {
        match payload.get("conversationId") {
            Some(Value::String(s)) => py_strip(s).to_string(),
            _ => String::new(),
        }
    };
    let mut line = Vec::new();

    loop {
        if Instant::now() > deadline {
            break;
        }
        line.clear();
        let Ok(n) = reader.read_until(b'\n', &mut line) else {
            break;
        };
        if n == 0 || line.last() != Some(&b'\n') {
            break;
        }
        off += n as u64;
        if !seen_cp {
            if bytes_contains(&line, b"\"CHECKPOINT\"") {
                let ls = String::from_utf8_lossy(&line);
                if let Ok(Value::Object(rec)) = parse_json_py(&ls) {
                    if matches!(rec.get("type"), Some(Value::String(t)) if t == "CHECKPOINT")
                        && strict_int(rec.get("step_index")) == Some(cp)
                    {
                        seen_cp = true;
                    }
                }
            }
            continue;
        }
        if !bytes_contains(&line, b"\"USER_INPUT\"")
            && !bytes_contains(&line, b"\"PLANNER_RESPONSE\"")
            && !(!seen_real_user
                && bytes_contains(&line, b"\"SYSTEM_MESSAGE\"")
                && bytes_contains(&line, b"[Message]"))
        {
            continue;
        }
        let ls = String::from_utf8_lossy(&line);
        let Ok(Value::Object(rec)) = parse_json_py(&ls) else {
            continue;
        };
        let rtype = match rec.get("type") {
            Some(Value::String(s)) => s.as_str(),
            _ => continue,
        };
        if rtype == "USER_INPUT" {
            seen_real_user = true;
            counts.clear();
            continue;
        }
        if rtype == "SYSTEM_MESSAGE" {
            if !seen_real_user {
                if let Ok(delegs) = extract_delegated_task_messages(
                    &extract_text(rec.get("content")),
                    own_subagent_cids,
                    &self_cid_ll,
                ) {
                    if !delegs.is_empty() {
                        counts.clear();
                    }
                }
            }
            continue;
        }
        if rtype == "PLANNER_RESPONSE" {
            let p_status = match rec.get("status") {
                Some(v) if py_truthy(v) => py_strip(&py_str(v)).to_uppercase(),
                _ => String::new(),
            };
            if p_status == "ERROR" || p_status == "CANCELED" {
                continue;
            }
            let tcs = extract_tool_calls(&rec);
            for tc in &tcs {
                let tn = match resolve_tool_name_str(tc) {
                    Ok(s) => s,
                    Err(_) => continue,
                };
                let args = match tool_args(tc) {
                    Ok(m) => m,
                    Err(_) => continue,
                };
                if MODIFY_TOOLS.contains(&tn.as_str()) || BATCH_MODIFY_TOOLS.contains(&tn.as_str()) {
                    let fps = if BATCH_MODIFY_TOOLS.contains(&tn.as_str()) {
                        extract_batch_mod_paths(&args, fallback_cwd)
                    } else {
                        let raw_p = PATH_KEYS
                            .iter()
                            .find_map(|k| match args.get(*k) {
                                Some(Value::String(s)) if !py_strip(s).is_empty() => {
                                    Some(py_strip(s).to_string())
                                }
                                _ => None,
                            })
                            .unwrap_or_default();
                        let base_raw = match args.get("cwd") {
                            Some(v) if py_truthy(v) => py_str(v),
                            _ => fallback_cwd.to_string(),
                        };
                        let resolved = resolve_tool_path(&raw_p, py_strip(&base_raw));
                        if resolved.is_empty() {
                            Vec::new()
                        } else {
                            vec![resolved]
                        }
                    };
                    for fp in fps {
                        let pfx = format!("{}::", norm_path_key(&fp));
                        counts.retain(|(k, _)| !k.starts_with(&pfx));
                    }
                } else if READ_TOOLS.contains(&tn.as_str()) {
                    let targets = extract_read_targets(&tn, &args, fallback_cwd);
                    for (fp, rng, tag) in targets {
                        if is_sensitive_path_str(&fp, Some(&roots)) {
                            continue;
                        }
                        let bkt = reread_bucket(rng, &tag);
                        let key = format!("{}::{}", norm_path_key(&fp), bkt);
                        upsert_count(&mut counts, key.clone());
                        let disp = display_path_or_redacted(&fp, Some(&roots));
                        key_display.insert(key, (disp, bkt));
                    }
                }
            }
        }
    }

    let mut f_back = reader.into_inner();
    let new_dig = if can_resume && off == start {
        s_dig
    } else {
        anchor_digest(&mut f_back, off)
    };

    let mut counts_map = Map::new();
    let skip_c = counts.len().saturating_sub(32);
    for (k, v) in counts.iter().skip(skip_c) {
        counts_map.insert(k.clone(), json!(*v));
    }
    let warn_skip = warned.len().saturating_sub(16);
    let warned_val: Vec<Value> = warned
        .iter()
        .skip(warn_skip)
        .map(|s| Value::String(s.clone()))
        .collect();

    let mut next_tracker = Map::new();
    next_tracker.insert("cp_token".to_string(), Value::String(tok.to_string()));
    next_tracker.insert("scan_offset".to_string(), json!(off));
    next_tracker.insert("scan_ino".to_string(), json!(st.ino));
    next_tracker.insert("scan_dev".to_string(), json!(st.dev));
    next_tracker.insert("scan_digest".to_string(), Value::String(new_dig));
    next_tracker.insert("counts".to_string(), Value::Object(counts_map));
    next_tracker.insert("warned".to_string(), Value::Array(warned_val));

    sb.insert(
        "livelock_tracker".to_string(),
        Value::Object(next_tracker.clone()),
    );

    for (key, cnt) in &counts {
        if *cnt >= LIVELOCK_THRESHOLD && !warned.iter().any(|w| w == key) {
            warned.push(key.clone());
            let wskip = warned.len().saturating_sub(16);
            next_tracker.insert(
                "warned".to_string(),
                Value::Array(
                    warned
                        .iter()
                        .skip(wskip)
                        .map(|s| Value::String(s.clone()))
                        .collect(),
                ),
            );
            sb.insert("livelock_tracker".to_string(), Value::Object(next_tracker));

            let (disp, bkt) = if let Some((d, b)) = key_display.get(key) {
                (d.clone(), b.clone())
            } else if let Some((raw_p, b)) = key.split_once("::") {
                (
                    display_path_or_redacted(raw_p, Some(&roots)),
                    b.to_string(),
                )
            } else {
                (display_path_or_redacted(key, Some(&roots)), "full".to_string())
            };
            let safe_disp = clean_inline(&disp, 240);
            let bkt_desc = if bkt == "full" {
                "full file".to_string()
            } else {
                let c = clean_inline(&bkt, 64);
                if c.is_empty() {
                    "range".to_string()
                } else {
                    c
                }
            };
            let msg = format!(
                "[POST-COMPACT REREAD GUARD] You have read `{}` ({}) {} times \
                 since checkpoint {} without modifying it. Avoid repeating identical reads; \
                 apply your edit, run verification, or inspect a different range.",
                safe_disp, bkt_desc, cnt, cp
            );
            return u8slice(&msg, LIVELOCK_MSG_MAX_BYTES).to_string();
        }
    }

    String::new()
}
