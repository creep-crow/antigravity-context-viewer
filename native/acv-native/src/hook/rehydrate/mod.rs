pub mod ancestors;
pub mod files;
pub mod git;
pub mod livelock;
pub mod redact;
pub mod render;
pub mod scan;
pub mod state;
pub mod stream;

use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::path::Path;
use std::time::{Duration, Instant};

use crate::emit::{emit_hook_empty_once, emit_hook_once, to_py_json};
use crate::fsguard::{file_identity, is_link, is_reg_nosym, open_rb_nofollow, safe_cid};
use crate::hook::rehydrate::ancestors::walk_ancestors;
use crate::hook::rehydrate::files::{is_sensitive_path_str, resolve_workspace_roots};
use crate::hook::rehydrate::git::{active_rel_paths_for_git, collect_git_context, GitContext};
use crate::hook::rehydrate::livelock::{check_reread_livelock, LIVELOCK_WINDOW_STEPS};
use crate::hook::rehydrate::render::{
    build_degraded_anchor, build_message, compute_dynamic_budget, BuildMessageOpts,
};
use crate::hook::rehydrate::scan::{
    anchor_digest, parse_tok, peek_tail_checkpoint, scan_transcript, value_eq_u64,
};
use crate::hook::rehydrate::state::{load_state, save_state};
use crate::hook::rehydrate::stream::{stream_full, DeltaResumeOpts, Segment};
use crate::hook::{read_stdin_payload, resolve_transcript, Abort};
use crate::py::int::{env_float, py_int_parse};
use crate::py::json::{py_str, py_truthy, strict_int};
use crate::py::strs::{py_prefix_chars, py_strip, u8len, u8slice};

fn clear_waits(sb: &mut Map<String, Value>, tok: &str) {
    sb.shift_remove("pending_cp_token");
    if let Some(Value::Object(mw)) = sb.get_mut("missing_waits") {
        mw.shift_remove(tok);
    }
    if let Some(Value::Object(pw)) = sb.get_mut("parent_waits") {
        let prefix = format!("{}:", tok);
        let keys: Vec<String> = pw
            .keys()
            .filter(|k| k.starts_with(&prefix))
            .cloned()
            .collect();
        for k in keys {
            pw.shift_remove(&k);
        }
    }
}

fn keep_last_16_map(map: Map<String, Value>) -> Map<String, Value> {
    if map.len() <= 16 {
        return map;
    }
    let skip = map.len() - 16;
    let mut out = Map::new();
    for (k, v) in map.into_iter().skip(skip) {
        out.insert(k, v);
    }
    out
}

fn micro_backoff_delays() -> Vec<Duration> {
    let raw = match std::env::var("AGY_REHYDRATE_MICRO_BACKOFF_MS") {
        Ok(s) => s,
        Err(_) => {
            return vec![
                Duration::from_millis(80),
                Duration::from_millis(150),
                Duration::from_millis(250),
            ];
        }
    };
    let stripped = py_strip(&raw);
    if stripped.is_empty() || stripped == "0" {
        return Vec::new();
    }
    let mut delays: Vec<Duration> = Vec::new();
    let mut total_sec = 0.0f64;
    for part in stripped.split(',') {
        let p = py_strip(part);
        if p.is_empty() {
            continue;
        }
        let Some(ms_raw) = py_int_parse(p) else {
            continue;
        };
        let ms = ms_raw.clamp(0, 500);
        if ms <= 0 {
            continue;
        }
        let mut sec = (ms as f64) / 1000.0;
        if total_sec + sec > 0.6 {
            sec = (0.6 - total_sec).max(0.0);
        }
        if sec > 0.0 {
            delays.push(Duration::from_secs_f64(sec));
            total_sec += sec;
        }
        if delays.len() >= 4 || total_sec >= 0.6 {
            break;
        }
    }
    delays
}

fn update_phase_anchors(
    prev_anchors: Option<&Value>,
    cp: i64,
    uid: &str,
    segments: &[Segment],
    git_ctx: Option<&GitContext>,
) -> Vec<Value> {
    let mut anchors: Vec<Map<String, Value>> = match prev_anchors {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|v| v.as_object().cloned())
            .collect(),
        _ => Vec::new(),
    };
    let all_prompts: Vec<&str> = segments
        .iter()
        .flat_map(|s| s.prompts.iter().map(|p| p.as_str()))
        .collect();
    let mut first_intent = anchors
        .first()
        .and_then(|a| a.get("first_intent"))
        .and_then(|v| v.as_str())
        .map(|s| py_strip(s).to_string())
        .unwrap_or_default();
    if first_intent.is_empty() {
        if let Some(p0) = all_prompts.first() {
            first_intent = u8slice(p0, 100).to_string();
        }
    }
    let last_user = if let Some(pl) = all_prompts.last() {
        u8slice(pl, 100).to_string()
    } else {
        anchors
            .last()
            .and_then(|a| a.get("last_user"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };

    let mut key_files: Vec<String> = Vec::new();
    if let Some(gc) = git_ctx {
        for (rel_p, _) in gc.dirty_order.iter().take(3) {
            key_files.push(u8slice(rel_p, 36).to_string());
        }
    }
    if key_files.is_empty() {
        if let Some(last_seg) = segments.last() {
            for raw in last_seg.mods.iter().rev() {
                if !is_sensitive_path_str(raw, None) {
                    let leaf_raw = Path::new(raw)
                        .file_name()
                        .and_then(|s| s.to_str())
                        .unwrap_or("");
                    let leaf = u8slice(leaf_raw, 36).to_string();
                    if !leaf.is_empty() && !key_files.contains(&leaf) {
                        key_files.push(leaf);
                    }
                }
                if key_files.len() >= 3 {
                    break;
                }
            }
        }
    }
    key_files.truncate(3);

    let mut fi_val = u8slice(&first_intent, 96).to_string();
    let mut lu_val = u8slice(&last_user, 96).to_string();

    let make_entry = |fi: &str, lu: &str, kf: &[String]| -> Map<String, Value> {
        let mut m = Map::new();
        m.insert("cp".to_string(), json!(cp));
        m.insert(
            "uid".to_string(),
            Value::String(py_prefix_chars(uid, 12).to_string()),
        );
        m.insert("first_intent".to_string(), Value::String(fi.to_string()));
        m.insert("last_user".to_string(), Value::String(lu.to_string()));
        m.insert(
            "key_files".to_string(),
            Value::Array(kf.iter().map(|s| Value::String(s.clone())).collect()),
        );
        m
    };

    let mut entry = make_entry(&fi_val, &lu_val, &key_files);
    while to_py_json(&Value::Object(entry.clone())).len() > 300 && !key_files.is_empty() {
        key_files.pop();
        entry = make_entry(&fi_val, &lu_val, &key_files);
    }
    while to_py_json(&Value::Object(entry.clone())).len() > 300 && u8len(&lu_val) > 32 {
        lu_val = u8slice(&lu_val, u8len(&lu_val) - 16).to_string();
        entry = make_entry(&fi_val, &lu_val, &key_files);
    }
    while to_py_json(&Value::Object(entry.clone())).len() > 300 && u8len(&fi_val) > 32 {
        fi_val = u8slice(&fi_val, u8len(&fi_val) - 16).to_string();
        entry = make_entry(&fi_val, &lu_val, &key_files);
    }

    anchors.retain(|a| strict_int(a.get("cp")) != Some(cp));
    anchors.push(entry);
    let skip = anchors.len().saturating_sub(4);
    anchors
        .into_iter()
        .skip(skip)
        .map(Value::Object)
        .collect()
}

fn full_file_sig(full_path: &Path) -> Option<(u64, u64, i64)> {
    if !is_reg_nosym(full_path) {
        return None;
    }
    let f = open_rb_nofollow(full_path).ok()?;
    let id = file_identity(&f).ok()?;
    Some((id.ino, id.size, id.mtime_ns))
}

fn run_inner(
    scan_deadline: Instant,
    hard_deadline: Instant,
    start_ts: Instant,
) -> Result<(), Abort> {
    let Some(payload) = read_stdin_payload() else {
        emit_hook_empty_once();
        return Ok(());
    };
    let Some((t_path, inf_cid)) = resolve_transcript(&payload) else {
        emit_hook_empty_once();
        return Ok(());
    };
    let Some(logs_dir) = t_path.parent() else {
        emit_hook_empty_once();
        return Ok(());
    };
    let full_path = logs_dir.join("transcript_full.jsonl");
    let state_path = logs_dir.join("rehydrate_state.json");
    let (mut state, existed) = load_state(&state_path);
    let self_cid_val = if !inf_cid.is_empty() {
        inf_cid.clone()
    } else {
        match payload.get("conversationId") {
            Some(Value::String(s)) => py_strip(s).to_string(),
            _ => String::new(),
        }
    };
    let saved_has_user_input = state
        .get("session_has_user_input")
        .map(py_truthy)
        .unwrap_or(false);
    let saved_is_delegated = state
        .get("session_is_delegated")
        .map(py_truthy)
        .unwrap_or(false);
    let mut saved_known_sub_cids: Vec<String> = Vec::new();
    if let Some(Value::Array(arr)) = state.get("known_subagent_cids") {
        for v in arr {
            if let Value::String(s) = v {
                let st = py_strip(s);
                if !st.is_empty() {
                    saved_known_sub_cids.push(st.to_string());
                }
            }
        }
        let skip = saved_known_sub_cids.len().saturating_sub(64);
        if skip > 0 {
            saved_known_sub_cids.drain(0..skip);
        }
    }
    let saved_known_sub_set: HashSet<String> = saved_known_sub_cids.iter().cloned().collect();

    let first_ws = match payload.get("workspacePaths") {
        Some(Value::Array(arr)) => arr.first().and_then(|v| v.as_str()).unwrap_or(""),
        Some(Value::String(s)) => s.as_str(),
        _ => "",
    };
    let fallback_cwd_raw = match payload.get("cwd") {
        Some(v) if py_truthy(v) => py_str(v),
        _ => first_ws.to_string(),
    };
    let fallback_cwd = py_strip(&fallback_cwd_raw).to_string();

    let scan = scan_transcript(&t_path, &state, scan_deadline)?;
    if scan.timed_out {
        if scan.offset > 0 {
            let prev_max = strict_int(state.get("max_step")).unwrap_or(-1);
            state.insert("checked_offset".to_string(), json!(scan.offset));
            state.insert("checked_ino".to_string(), json!(scan.ino));
            state.insert("checked_dev".to_string(), json!(scan.dev));
            state.insert("checked_mtime_ns".to_string(), json!(scan.mtime_ns));
            state.insert("checked_digest".to_string(), Value::String(scan.digest.clone()));
            state.insert("max_step".to_string(), json!(prev_max.max(scan.max_step)));
        }
        let tail = peek_tail_checkpoint(&t_path);
        let done_tok = match state.get("done_cp_token") {
            Some(Value::String(s)) => s.clone(),
            _ => String::new(),
        };
        let done_parsed = parse_tok(state.get("done_cp_token"))?;
        let done_step = done_parsed.map(|(s, _)| s);

        let mut candidates: Vec<(i64, String, String)> = Vec::new();
        if let Some(cp_s) = scan.latest_cp {
            candidates.push((
                cp_s,
                scan.latest_uid.clone(),
                format!("{}:{}", cp_s, scan.latest_uid),
            ));
        }
        if let Some((ps, pu)) = parse_tok(state.get("pending_cp_token"))? {
            let tok_s = format!("{}:{}", ps, pu);
            candidates.push((ps, pu, tok_s));
        }
        if let Some(tcp) = tail.cp {
            candidates.push((tcp, tail.uid.clone(), format!("{}:{}", tcp, tail.uid)));
        }

        let best_cand = candidates.into_iter().max_by_key(|c| c.0);
        let is_unprocessed_cp = match &best_cand {
            Some((b_cp, _, b_tok)) => {
                b_tok != &done_tok && done_step.map(|ds| *b_cp >= ds).unwrap_or(true)
            }
            None => false,
        };

        if is_unprocessed_cp {
            if let Some((d_cp, d_uid, tok_out)) = best_cand {
                let eff_max_step = scan.max_step.max(tail.max_step).max(d_cp);
                let prev_max = strict_int(state.get("max_step")).unwrap_or(-1);
                state.insert("latest_cp_token".to_string(), Value::String(tok_out.clone()));
                state.insert("max_step".to_string(), json!(prev_max.max(eff_max_step)));

                let prev_checked_off = strict_int(state.get("checked_offset"))
                    .filter(|&v| v > 0)
                    .map(|v| v as u64)
                    .unwrap_or(0);
                if tail.cp == Some(d_cp)
                    && tail.cp_end_offset > prev_checked_off
                    && !tail.cp_end_digest.is_empty()
                {
                    state.insert("checked_offset".to_string(), json!(tail.cp_end_offset));
                    state.insert("checked_ino".to_string(), json!(tail.ino));
                    state.insert("checked_dev".to_string(), json!(tail.dev));
                    state.insert("checked_mtime_ns".to_string(), json!(tail.mtime_ns));
                    state.insert(
                        "checked_digest".to_string(),
                        Value::String(tail.cp_end_digest.clone()),
                    );
                    state.insert("done_cp_t_offset".to_string(), json!(tail.cp_end_offset));
                    state.insert("done_cp_t_ino".to_string(), json!(tail.ino));
                    state.insert("done_cp_t_dev".to_string(), json!(tail.dev));
                    state.insert(
                        "done_cp_t_digest".to_string(),
                        Value::String(tail.cp_end_digest.clone()),
                    );
                }

                let pending_matches =
                    matches!(state.get("pending_cp_token"), Some(Value::String(s)) if s == &tok_out);
                if !existed && !pending_matches && (eff_max_step - d_cp) > 16 {
                    state.insert("done_cp_token".to_string(), Value::String(tok_out));
                    state.insert("last_cp_step".to_string(), json!(d_cp));
                    state.shift_remove("pending_cp_token");
                    let _ = save_state(&state_path, &state);
                    emit_hook_empty_once();
                    return Ok(());
                }

                let degraded_msg = build_degraded_anchor(
                    &t_path,
                    Some(d_cp),
                    &d_uid,
                    &payload,
                    &state,
                    &[],
                    hard_deadline,
                    &self_cid_val,
                    false,
                );
                state.insert("done_cp_token".to_string(), Value::String(tok_out));
                state.insert("last_cp_step".to_string(), json!(d_cp));
                state.shift_remove("pending_cp_token");
                state.insert(
                    "last_telemetry".to_string(),
                    json!({
                        "cp": d_cp,
                        "scan_mode": "partial_timeout",
                        "scanned_bytes": scan.offset,
                        "injected_bytes": u8len(&degraded_msg),
                        "elapsed_ms": start_ts.elapsed().as_millis() as i64,
                    }),
                );
                let saved_deg = save_state(&state_path, &state);
                if !degraded_msg.is_empty() && saved_deg {
                    emit_hook_once(&json!({
                        "injectSteps": [{
                            "systemMessage": {
                                "systemMessage": degraded_msg
                            }
                        }]
                    }));
                } else {
                    emit_hook_empty_once();
                }
                return Ok(());
            }
        }
        if scan.offset > 0 {
            let _ = save_state(&state_path, &state);
        }
        emit_hook_empty_once();
        return Ok(());
    }

    let mut sb = state.clone();
    sb.insert("checked_offset".to_string(), json!(scan.offset));
    sb.insert("checked_ino".to_string(), json!(scan.ino));
    sb.insert("checked_dev".to_string(), json!(scan.dev));
    sb.insert("checked_mtime_ns".to_string(), json!(scan.mtime_ns));
    sb.insert("checked_digest".to_string(), Value::String(scan.digest.clone()));
    sb.insert("max_step".to_string(), json!(scan.max_step));
    sb.insert(
        "latest_cp_native_has_reqs".to_string(),
        json!(scan.native_has_reqs),
    );
    sb.insert(
        "latest_cp_native_has_subagents".to_string(),
        json!(scan.native_has_subagents),
    );
    sb.insert(
        "latest_cp_native_summary_bytes".to_string(),
        json!(scan.native_summary_bytes),
    );
    if scan.latest_cp_t_offset > 0 {
        sb.insert("latest_cp_t_offset".to_string(), json!(scan.latest_cp_t_offset));
    }

    let Some(cp) = scan.latest_cp else {
        let _ = save_state(&state_path, &sb);
        emit_hook_empty_once();
        return Ok(());
    };
    let uid = scan.latest_uid;
    let tok = format!("{}:{}", cp, uid);
    sb.insert("latest_cp_token".to_string(), Value::String(tok.clone()));
    sb.shift_remove("in_progress_cp_token");

    let finish_done = |sb: &mut Map<String, Value>, msg: &str| {
        sb.insert("done_cp_token".to_string(), Value::String(tok.clone()));
        if scan.latest_cp_t_offset > 0 {
            sb.insert("done_cp_t_offset".to_string(), json!(scan.latest_cp_t_offset));
            sb.insert("done_cp_t_ino".to_string(), json!(scan.ino));
            sb.insert("done_cp_t_dev".to_string(), json!(scan.dev));
            if let Ok(mut tf) = open_rb_nofollow(&t_path) {
                let d = anchor_digest(&mut tf, scan.latest_cp_t_offset);
                sb.insert("done_cp_t_digest".to_string(), Value::String(d));
            }
        }
        clear_waits(sb, &tok);
        let saved = save_state(&state_path, sb);
        if !msg.is_empty() && saved {
            emit_hook_once(&json!({
                "injectSteps": [{
                    "systemMessage": {
                        "systemMessage": msg
                    }
                }]
            }));
        } else {
            emit_hook_empty_once();
        }
    };

    if matches!(state.get("done_cp_token"), Some(Value::String(s)) if s == &tok) {
        let mut nudge_msg = String::new();
        let diff_steps = scan.max_step - cp;
        if diff_steps > 0 && diff_steps <= LIVELOCK_WINDOW_STEPS {
            nudge_msg = check_reread_livelock(
                &t_path,
                cp,
                &tok,
                &mut sb,
                &payload,
                &fallback_cwd,
                hard_deadline,
                &self_cid_val,
                saved_has_user_input,
                &saved_known_sub_set,
            );
        }
        if !nudge_msg.is_empty() {
            if save_state(&state_path, &sb) {
                emit_hook_once(&json!({
                    "injectSteps": [{
                        "systemMessage": {
                            "systemMessage": nudge_msg
                        }
                    }]
                }));
            } else {
                emit_hook_empty_once();
            }
            return Ok(());
        }
        if !value_eq_u64(state.get("checked_offset"), scan.offset)
            || !existed
            || sb.get("livelock_tracker") != state.get("livelock_tracker")
        {
            let _ = save_state(&state_path, &sb);
        }
        emit_hook_empty_once();
        return Ok(());
    }

    if matches!(state.get("in_progress_cp_token"), Some(Value::String(s)) if s == &tok) {
        finish_done(&mut sb, "");
        return Ok(());
    }
    let pending_is_tok = matches!(state.get("pending_cp_token"), Some(Value::String(s)) if s == &tok);
    if !existed && !pending_is_tok && scan.max_step - cp > 16 {
        finish_done(&mut sb, "");
        return Ok(());
    }

    if is_link(&full_path) || is_link(logs_dir) {
        emit_hook_empty_once();
        return Ok(());
    }

    let delta_start_offset = strict_int(state.get("full_scan_offset"))
        .filter(|&v| v > 0)
        .map(|v| v as u64)
        .unwrap_or(0);
    let delta_start_digest = match state.get("full_scan_digest") {
        Some(Value::String(s)) => s.clone(),
        _ => String::new(),
    };
    let delta_start_ino = strict_int(state.get("full_scan_ino"))
        .filter(|&v| v >= 0)
        .map(|v| v as u64);
    let delta_start_dev = strict_int(state.get("full_scan_dev"))
        .filter(|&v| v >= 0)
        .map(|v| v as u64);
    let delta_prior_cp = strict_int(state.get("last_cp_step"));

    let try_stream_full = |dl: Instant| -> Result<Segment, Abort> {
        if !is_reg_nosym(&full_path) {
            return Ok(Segment::empty());
        }
        stream_full(
            &full_path,
            Some(cp),
            &uid,
            cp - 1,
            true,
            dl,
            &fallback_cwd,
            DeltaResumeOpts {
                start_offset: delta_start_offset,
                start_digest: &delta_start_digest,
                start_ino: delta_start_ino,
                start_dev: delta_start_dev,
                prior_cp_step: delta_prior_cp,
                self_cid: &self_cid_val,
                prior_has_user_input: saved_has_user_input,
                prior_known_subagent_cids: &saved_known_sub_cids,
            },
        )
    };

    let mut last_full_sig = full_file_sig(&full_path);
    let mut seg = if last_full_sig.is_some() {
        let mut sb_in_prog = sb.clone();
        sb_in_prog.insert("in_progress_cp_token".to_string(), Value::String(tok.clone()));
        let _ = save_state(&state_path, &sb_in_prog);
        try_stream_full(scan_deadline)?
    } else {
        Segment::empty()
    };

    if !seg.found_target && !seg.timed_out && !seg.already_done {
        for delay in micro_backoff_delays() {
            if Instant::now() + delay + Duration::from_millis(50) >= scan_deadline {
                break;
            }
            std::thread::sleep(delay);
            if is_link(&full_path) || is_link(logs_dir) {
                emit_hook_empty_once();
                return Ok(());
            }
            let cur_sig = full_file_sig(&full_path);
            let Some(cs) = cur_sig else {
                continue;
            };
            if let Some(prev) = last_full_sig {
                if cs.0 == prev.0 && cs.1 <= prev.1 {
                    continue;
                }
            }
            last_full_sig = Some(cs);
            let mut sb_in_prog = sb.clone();
            sb_in_prog.insert("in_progress_cp_token".to_string(), Value::String(tok.clone()));
            let _ = save_state(&state_path, &sb_in_prog);
            seg = try_stream_full(scan_deadline)?;
            if seg.found_target || seg.timed_out || seg.already_done {
                break;
            }
        }
    }

    if seg.already_done {
        finish_done(&mut sb, "");
        return Ok(());
    }
    if seg.timed_out {
        let degraded_msg = build_degraded_anchor(
            &t_path,
            Some(cp),
            &uid,
            &payload,
            &state,
            &seg.prompts,
            hard_deadline,
            &self_cid_val,
            seg.is_delegated,
        );
        sb.insert(
            "last_telemetry".to_string(),
            json!({
                "cp": cp,
                "scan_mode": "partial_timeout",
                "scanned_bytes": seg.scanned_bytes,
                "injected_bytes": u8len(&degraded_msg),
                "elapsed_ms": start_ts.elapsed().as_millis() as i64,
            }),
        );
        finish_done(&mut sb, &degraded_msg);
        return Ok(());
    }

    if !seg.found_target {
        let mut mw = Map::new();
        if let Some(Value::Object(existing)) = sb.get("missing_waits") {
            for (k, v) in existing {
                if let Some(iv) = strict_int(Some(v)) {
                    if iv >= 0 {
                        mw.insert(k.clone(), json!(iv));
                    }
                }
            }
        }
        let raw_mc = strict_int(mw.get(&tok)).filter(|&v| v >= 0).unwrap_or(0);
        let cnt = raw_mc + 1;
        if cnt <= 3 {
            mw.insert(tok.clone(), json!(cnt));
            sb.insert(
                "missing_waits".to_string(),
                Value::Object(keep_last_16_map(mw)),
            );
            sb.insert("pending_cp_token".to_string(), Value::String(tok.clone()));
            let _ = save_state(&state_path, &sb);
            emit_hook_empty_once();
            return Ok(());
        }
        sb.insert("missing_waits".to_string(), Value::Object(mw));
        finish_done(&mut sb, "");
        return Ok(());
    }

    let brain_opt = if logs_dir.file_name().and_then(|s| s.to_str()) == Some("logs") {
        logs_dir
            .parent()
            .filter(|p| p.file_name().and_then(|s| s.to_str()) == Some(".system_generated"))
            .and_then(|p| p.parent())
            .and_then(|p| p.parent())
    } else {
        None
    };

    let cand_cid_val: Option<String> = if !inf_cid.is_empty() {
        Some(inf_cid)
    } else {
        match payload.get("conversationId") {
            Some(Value::String(s)) if py_truthy(&Value::String(s.clone())) => Some(s.clone()),
            _ => None,
        }
    };
    seg.cid = match cand_cid_val {
        Some(c) if safe_cid(&c) => c,
        _ => "session".to_string(),
    };

    let seg_scan_mode = seg.scan_mode;
    let seg_scanned_bytes = seg.scanned_bytes;
    let seg_target_end_offset = seg.target_end_offset;
    let seg_target_end_digest = seg.target_end_digest.clone();
    let seg_full_ino = seg.full_ino;
    let seg_full_dev = seg.full_dev;
    let seg_native_has_reqs = seg.native_has_reqs;
    let seg_native_has_subagents = seg.native_has_subagents;
    let seg_native_summary_bytes = seg.native_summary_bytes;
    let seg_prompts_backup = seg.prompts.clone();
    let seg_is_delegated_backup = seg.is_delegated;

    let cid_for_walk = seg.cid.clone();
    let (segs, diag, hold) = walk_ancestors(
        seg,
        brain_opt,
        &cid_for_walk,
        &tok,
        &mut sb,
        scan_deadline,
        &fallback_cwd,
    )?;
    if hold {
        sb.insert("pending_cp_token".to_string(), Value::String(tok.clone()));
        let _ = save_state(&state_path, &sb);
        emit_hook_empty_once();
        return Ok(());
    }
    if diag == "timed_out" {
        let degraded_msg = build_degraded_anchor(
            &t_path,
            Some(cp),
            &uid,
            &payload,
            &state,
            &seg_prompts_backup,
            hard_deadline,
            &self_cid_val,
            seg_is_delegated_backup,
        );
        sb.insert(
            "last_telemetry".to_string(),
            json!({
                "cp": cp,
                "scan_mode": "partial_timeout",
                "scanned_bytes": seg_scanned_bytes,
                "injected_bytes": u8len(&degraded_msg),
                "elapsed_ms": start_ts.elapsed().as_millis() as i64,
            }),
        );
        finish_done(&mut sb, &degraded_msg);
        return Ok(());
    }

    let (roots, _) = resolve_workspace_roots(&payload, hard_deadline);
    let (active_mods, active_reads) = if let Some(first_root) = roots.first() {
        active_rel_paths_for_git(&segs, first_root)
    } else {
        (Vec::new(), Vec::new())
    };
    let git_dl = hard_deadline
        .checked_sub(Duration::from_millis(100))
        .unwrap_or(hard_deadline)
        .min(Instant::now() + Duration::from_millis(500));
    let (git_ctx, git_ms) = collect_git_context(
        &roots,
        git_dl,
        Some(&active_mods),
        Some(&active_reads),
        Some(logs_dir),
    );

    let native_has_reqs = seg_native_has_reqs || scan.native_has_reqs;
    let native_has_subagents = seg_native_has_subagents || scan.native_has_subagents;
    let native_summary_bytes = seg_native_summary_bytes.max(scan.native_summary_bytes);
    let compact_timeline = native_has_reqs && native_summary_bytes >= 2048;
    let has_failures = segs.last().map(|s| !s.failures.is_empty()).unwrap_or(false);
    let has_git_dirty = git_ctx.as_ref().map(|g| g.dirty_total > 0).unwrap_or(false);
    let budget_bytes = compute_dynamic_budget(
        native_summary_bytes,
        has_failures,
        has_git_dirty,
        native_has_reqs,
    );

    let phase_anchors_slice = match state.get("phase_anchors") {
        Some(Value::Array(arr)) => Some(arr.as_slice()),
        _ => None,
    };
    let saved_first_prompt = match state.get("first_user_prompt") {
        Some(Value::String(s)) => s.as_str(),
        _ => "",
    };
    let saved_latest_prompt = match state.get("latest_user_prompt") {
        Some(Value::String(s)) => s.as_str(),
        _ => "",
    };

    let msg = build_message(
        &segs,
        cp,
        &uid,
        diag,
        &payload,
        budget_bytes,
        hard_deadline,
        BuildMessageOpts {
            compact_timeline,
            git_ctx: git_ctx.as_ref(),
            phase_anchors: phase_anchors_slice,
            suppress_subagents: native_has_subagents,
            saved_first_prompt,
            saved_latest_prompt,
            saved_is_delegated,
        },
    )?;
    if msg.is_empty() && Instant::now() > hard_deadline {
        finish_done(&mut sb, "");
        return Ok(());
    }

    if seg_target_end_offset > 0 && !seg_target_end_digest.is_empty() {
        sb.insert("full_scan_offset".to_string(), json!(seg_target_end_offset));
        sb.insert("full_scan_ino".to_string(), json!(seg_full_ino));
        sb.insert("full_scan_dev".to_string(), json!(seg_full_dev));
        sb.insert(
            "full_scan_digest".to_string(),
            Value::String(seg_target_end_digest),
        );
    }
    sb.insert("last_cp_step".to_string(), json!(cp));

    let is_delta_scan = seg_scan_mode == "delta";
    let any_seg_user = segs.iter().any(|s| s.has_user_input);
    let any_seg_deleg = segs.iter().any(|s| s.is_delegated);
    let next_has_user = if is_delta_scan {
        saved_has_user_input || any_seg_user
    } else {
        any_seg_user
    };
    let next_is_deleg =
        !next_has_user && (any_seg_deleg || (is_delta_scan && saved_is_delegated));
    let mut merged_known_subs: Vec<String> = Vec::new();
    if is_delta_scan {
        for sc in &saved_known_sub_cids {
            if !sc.is_empty() && !merged_known_subs.contains(sc) {
                merged_known_subs.push(sc.clone());
            }
        }
    }
    for s in &segs {
        for sc in &s.known_subagent_cids {
            let trimmed = py_strip(sc);
            if !trimmed.is_empty() && !merged_known_subs.iter().any(|x| x == trimmed) {
                merged_known_subs.push(trimmed.to_string());
            }
        }
    }
    let m_skip = merged_known_subs.len().saturating_sub(64);
    let known_arr: Vec<Value> = merged_known_subs
        .into_iter()
        .skip(m_skip)
        .map(Value::String)
        .collect();
    sb.insert("session_has_user_input".to_string(), json!(next_has_user));
    sb.insert("session_is_delegated".to_string(), json!(next_is_deleg));
    sb.insert("known_subagent_cids".to_string(), Value::Array(known_arr));

    let all_seg_prompts: Vec<&str> = segs
        .iter()
        .flat_map(|s| s.prompts.iter().map(|p| p.as_str()))
        .collect();
    let mut next_first = py_strip(saved_first_prompt).to_string();
    if next_first.is_empty() {
        if let Some(p0) = all_seg_prompts.first() {
            next_first = u8slice(p0, 1200).to_string();
        }
    } else {
        next_first = u8slice(&next_first, 1200).to_string();
    }
    if !next_first.is_empty() {
        sb.insert("first_user_prompt".to_string(), Value::String(next_first));
    }
    if let Some(pl) = all_seg_prompts.last() {
        sb.insert(
            "latest_user_prompt".to_string(),
            Value::String(u8slice(pl, 4000).to_string()),
        );
    } else if !py_strip(saved_latest_prompt).is_empty() {
        sb.insert(
            "latest_user_prompt".to_string(),
            Value::String(u8slice(py_strip(saved_latest_prompt), 4000).to_string()),
        );
    }

    let next_anchors =
        update_phase_anchors(state.get("phase_anchors"), cp, &uid, &segs, git_ctx.as_ref());
    sb.insert("phase_anchors".to_string(), Value::Array(next_anchors));
    sb.insert(
        "last_telemetry".to_string(),
        json!({
            "cp": cp,
            "scan_mode": seg_scan_mode,
            "scanned_bytes": seg_scanned_bytes,
            "injected_bytes": u8len(&msg),
            "native_summary_bytes": native_summary_bytes,
            "budget_bytes": budget_bytes,
            "elapsed_ms": start_ts.elapsed().as_millis() as i64,
            "git_ms": git_ms,
        }),
    );

    finish_done(&mut sb, &msg);
    Ok(())
}

pub fn run_rehydrate() {
    let start_ts = Instant::now();
    let hard_sec = env_float("AGY_REHYDRATE_HARD_BUDGET_SEC", 7.0, 0.05, 12.0);
    let scan_hi = (hard_sec - 0.04).max(0.0);
    let scan_sec = env_float("AGY_REHYDRATE_SCAN_BUDGET_SEC", 5.8, 0.0, scan_hi);
    let scan_deadline = if scan_sec <= 0.0 {
        start_ts
            .checked_sub(Duration::from_millis(10))
            .unwrap_or(start_ts)
    } else {
        start_ts + Duration::from_secs_f64(scan_sec)
    };
    let hard_deadline = start_ts + Duration::from_secs_f64(hard_sec);
    if run_inner(scan_deadline, hard_deadline, start_ts).is_err() {
        emit_hook_empty_once();
    }
}
