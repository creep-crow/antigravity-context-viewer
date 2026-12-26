use fancy_regex::Regex as FancyRegex;
use regex::Regex;
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufReader, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Instant;

use serde_json::{Map, Value};

use crate::fsguard::{file_identity, open_rb_nofollow, safe_abs_path};
use crate::hook::rehydrate::redact::{
    clean_inline, redact, redact_sensitive_paths_in_text, strip_protocol_tags,
    strip_system_container_tags,
};
use crate::hook::rehydrate::render::open_fence;
use crate::hook::rehydrate::scan::{
    anchor_digest, bytes_contains, cp_uid, detect_native_summary, extract_cp_text,
    find_step_index_hint, read_bounded_line, BoundedLineRead, DEADLINE_CHECK_BYTES, MAX_LINE_BYTES,
};
use crate::hook::Abort;
use crate::py::int::env_flag;
use crate::py::json::{parse_json_py, py_is_no_error, py_str, py_truthy, strict_int};
use crate::py::strs::{
    py_bytes_is_blank, py_lstrip, py_prefix_chars, py_splitlines, py_strip, u8len, u8slice,
};

pub const READ_TOOLS: &[&str] = &[
    "read_file",
    "view_file",
    "read_slices",
    "mcp_agy-fast_fast_read_slices",
    "quick_outline",
    "mcp_agy-fast_fast_quick_outline",
];
pub const MODIFY_TOOLS: &[&str] = &[
    "edit_file",
    "write_file",
    "write_to_file",
    "replace_file_content",
    "multi_replace_file_content",
];
pub const BATCH_MODIFY_TOOLS: &[&str] = &["apply_edits", "mcp_agy-fast_fast_apply_edits"];
pub const SHELL_TOOLS: &[&str] = &["run_command", "execute_command", "bash", "terminal"];
pub const BATCH_CHECK_TOOLS: &[&str] = &["run_checks", "mcp_agy-fast_fast_run_checks"];
pub const SUBAGENT_TOOLS: &[&str] = &["invoke_subagent"];
pub const SWARM_TOOLS: &[&str] = &["swarm"];
pub const FINISH_TOOLS: &[&str] = &["finish"];
pub const MANAGE_SUBAGENT_TOOLS: &[&str] = &["manage_subagents", "manage_subagent"];
pub const MESSAGE_TOOLS: &[&str] = &["send_message"];
pub const DELEGATED_PROMPT_MAX_BYTES: usize = 2400;
pub const NON_TASK_SENDERS: &[&str] = &["system", "host", "timer", "cron", "scheduler", "hook"];
pub const NON_TASK_MSG_PREFIXES: &[&str] = &[
    "[POST-COMPACT REHYDRATION",
    "[EMPTY-RESPONSE RECOVERY GUARD]",
    "[POST-COMPACT REREAD GUARD]",
    "[swarm] new board message",
    "[board] the latest message",
    "Task id \"",
    "This is a periodic system reminder",
];
pub const IN_PROGRESS_STATUSES: &[&str] = &["RUNNING", "PENDING", "IN_PROGRESS", "QUEUED"];
pub const BG_TASK_PREFIX: &str = "Tool is running as a background task";
pub const PATH_KEYS: &[&str] = &[
    "Path",
    "path",
    "AbsolutePath",
    "TargetFile",
    "file_path",
    "target_file",
    "FilePath",
];
pub const ERR_PREFIXES: &[&str] = &[
    "Error:",
    "Failed to ",
    "Cannot ",
    "Permission denied",
    "Encountered error",
];

struct StreamRegexes {
    meta_re: Regex,
    req_re: Regex,
    host_meta_prefix_re: Regex,
    host_meta_line_re: Regex,
    inline_out_prefix_re: Regex,
    task_desc_block_re: FancyRegex,
    zero_exit_re: Regex,
    nonzero_exit_re: FancyRegex,
    cmd_nonzero_line_re: FancyRegex,
    exit_code_any_re: Regex,
    showing_lines_re: Regex,
    verify_cmd_re: Regex,
    err_line_signal_re: Regex,
    zero_fail_summary_re: Regex,
    nonzero_err_count_re: Regex,
    line_range_spec_re: Regex,
    uuid_re: Regex,
    uuid_full_re: Regex,
    uuid_prefix_re: Regex,
    subagent_cid_re: Regex,
    delegate_child_id_re: Regex,
    delegate_task_tool_re: Regex,
    system_msg_block_re: Regex,
    delegated_msg_re: Regex,
    sys_msg_close_re: Regex,
    sender_cid_re: FancyRegex,
    batch_fail_re: Regex,
    ws_collapse_re: Regex,
}

static STREAM_RES: OnceLock<StreamRegexes> = OnceLock::new();

fn stream_res() -> &'static StreamRegexes {
    STREAM_RES.get_or_init(|| StreamRegexes {
        meta_re: Regex::new(r"(?s)<ADDITIONAL_METADATA>.*?</ADDITIONAL_METADATA>").unwrap(),
        req_re: Regex::new(r"(?s)<USER_REQUEST>(.*?)</USER_REQUEST>").unwrap(),
        host_meta_prefix_re: Regex::new(
            r"(?i)^(?:(?:(?:Created|Completed) At:[^\r\n]*|Duration:[^\r\n]*|A pre-tool hook changed the arguments of this tool call before it ran[^\r\n]*)(?:\r?\n)+)+",
        )
        .unwrap(),
        host_meta_line_re: Regex::new(
            r"(?i)^(?:(?:Created|Completed) At:\s|Duration:\s|A pre-tool hook changed the arguments of this tool call before it ran\.?|Task logs are available at:\s|Command output:\s*$|Log output:\s*$|Tool is running as a background task\b|Task Description:\s*)",
        )
        .unwrap(),
        inline_out_prefix_re: Regex::new(r"(?i)^(?:Command|Log)\s+output:\s*").unwrap(),
        task_desc_block_re: FancyRegex::new(
            r"(?ms)^Task Description:.*?(?=^(?:Task logs are available at:|Log output:|Command exited with |Command output:))",
        )
        .unwrap(),
        zero_exit_re: Regex::new(
            r"(?i)^(?:Command exited with (?:code|status)|Exit(?:ed)?(?:\s+with)?\s+code:?)\s*0\b",
        )
        .unwrap(),
        nonzero_exit_re: FancyRegex::new(
            r"(?i)^Command exited with (?:code|status) (?!0\b)(-?\d+)",
        )
        .unwrap(),
        cmd_nonzero_line_re: FancyRegex::new(
            r"(?im)^(?:Command exited with (?:code|status)|Exit(?:ed)?(?:\s+with)?\s+code:?)\s*(?!0\b)(-?\d+)",
        )
        .unwrap(),
        exit_code_any_re: Regex::new(
            r"(?i)(?:Command exited with (?:code|status)|exit(?:ed)?(?:\s+with)?\s+code:?)\s+(-?\d+)",
        )
        .unwrap(),
        showing_lines_re: Regex::new(r"\bShowing lines (\d+)-(\d+)\b").unwrap(),
        verify_cmd_re: Regex::new(
            r"(?i)(?:\bnpm\s+(?:test|run\s+(?:test|build|lint|check|typecheck)[A-Za-z0-9:_-]*)|\bnode\s+--test\b|\bpytest\b|\bpy_compile\b|\bpython(?:3)?\s+-m\s+(?:unittest|pytest|py_compile)\b|\bcargo\s+(?:test|check|clippy)\b|\bgo\s+test\b|\b(?:jest|vitest|mocha|eslint|tsc)\b|\bgit\s+diff\s+--check\b)",
        )
        .unwrap(),
        err_line_signal_re: Regex::new(
            r"(?i)(?:\b(?:error|fail(?:ed|ure)?|assertionerror|typeerror|syntaxerror|referenceerror|exception|traceback|enoent|eacces|not ok)\b|✖|✗)",
        )
        .unwrap(),
        zero_fail_summary_re: Regex::new(
            r"(?i)(?:^|\W)(?:fail(?:ed|ures?)?\s*[:=]?\s*0\b|0\s+fail(?:ed|ures?)?\b)",
        )
        .unwrap(),
        nonzero_err_count_re: Regex::new(
            r"(?i)(?:\b[1-9]\d*\s+(?:error|errors|fail|failed|failures)\b|\b(?:assertionerror|typeerror|syntaxerror|referenceerror|runtimeerror|exception|traceback|fatal|enoent|eacces)\b)",
        )
        .unwrap(),
        line_range_spec_re: Regex::new(r"^\d+(?:\s*-\s*\d+)?(?:\s*,\s*\d+(?:\s*-\s*\d+)?)*$")
            .unwrap(),
        uuid_re: Regex::new(
            r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b",
        )
        .unwrap(),
        uuid_full_re: Regex::new(
            r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
        )
        .unwrap(),
        uuid_prefix_re: Regex::new(r"^[0-9a-fA-F][0-9a-fA-F-]{7,35}$").unwrap(),
        subagent_cid_re: Regex::new(
            r#"(?i)(?:conversation[_-]?id|agent[_-]?id)["']?\s*[:=]\s*["']?([A-Za-z0-9._-]{8,64})["']?"#,
        )
        .unwrap(),
        delegate_child_id_re: Regex::new(
            r#"(?i)(?:conversation[_-]?id|agent[_-]?id|task[_-]?id|child[_-]?thread[_-]?id)["']?\s*[:=]\s*["']?([A-Za-z0-9._-]{8,64})["']?"#,
        )
        .unwrap(),
        delegate_task_tool_re: Regex::new(r"(?i)(?:^|_)delegate_task$").unwrap(),
        system_msg_block_re: Regex::new(r"(?is)<SYSTEM_MESSAGE>\s*(.*?)\s*</SYSTEM_MESSAGE>")
            .unwrap(),
        delegated_msg_re: Regex::new(
            r"(?s)\[Message\][^\r\n]*?\bsender=([^\s\r\n=]+)[^\r\n]*?\bcontent=(.*)",
        )
        .unwrap(),
        sys_msg_close_re: Regex::new(r"(?i)\s*</SYSTEM_MESSAGE>\s*$").unwrap(),
        sender_cid_re: FancyRegex::new(r"\bsender=([A-Za-z0-9._-]{8,64})(?![/\w.-])").unwrap(),
        batch_fail_re: Regex::new(r"(?m)^(?:- \[FAIL\b|\[FAIL\b|Checks:\s*\d+/\d+\s+failed)")
            .unwrap(),
        ws_collapse_re: Regex::new(r"\s+").unwrap(),
    })
}

fn is_non_visible_dict_block(map: &Map<String, Value>, include_tool_types: bool) -> bool {
    if matches!(map.get("thought"), Some(Value::Bool(true))) {
        return true;
    }
    if let Some(Value::String(t)) = map.get("type") {
        if matches!(t.as_str(), "thinking" | "thought" | "reasoning") {
            return true;
        }
        if include_tool_types && matches!(t.as_str(), "tool_use" | "tool_call" | "function_call") {
            return true;
        }
    }
    false
}

pub fn extract_text(content: Option<&Value>) -> String {
    let Some(v) = content else {
        return String::new();
    };
    match v {
        Value::String(s) => s.clone(),
        Value::Object(map) => {
            if is_non_visible_dict_block(map, false) {
                return String::new();
            }
            match map.get("text") {
                Some(Value::String(s)) => s.clone(),
                _ => String::new(),
            }
        }
        Value::Array(arr) => {
            let mut parts: Vec<&str> = Vec::new();
            for x in arr {
                match x {
                    Value::String(s) => parts.push(s.as_str()),
                    Value::Object(m) => {
                        if is_non_visible_dict_block(m, true) {
                            continue;
                        }
                        if let Some(Value::String(s)) = m.get("text") {
                            parts.push(s.as_str());
                        }
                    }
                    _ => {}
                }
            }
            parts.join("\n")
        }
        _ => String::new(),
    }
}

pub fn extract_tool_calls(rec: &Map<String, Value>) -> Vec<Map<String, Value>> {
    let mut out: Vec<Map<String, Value>> = Vec::new();
    for key in ["tool_calls", "toolCalls", "function_calls", "functionCalls"] {
        if let Some(Value::Array(arr)) = rec.get(key) {
            for item in arr {
                if let Value::Object(m) = item {
                    out.push(m.clone());
                }
            }
        }
    }
    if let Some(Value::Array(arr)) = rec.get("content") {
        for item in arr {
            if let Value::Object(m) = item {
                if matches!(
                    m.get("type"),
                    Some(Value::String(t)) if matches!(t.as_str(), "tool_use" | "tool_call" | "function_call")
                ) {
                    out.push(m.clone());
                }
            }
        }
    }
    out
}

pub fn extract_error_obj_text(err: Option<&Value>, depth: usize) -> String {
    let Some(val) = err else {
        return String::new();
    };
    if depth > 6 || py_is_no_error(Some(val)) {
        return String::new();
    }
    match val {
        Value::String(s) => py_strip(s).to_string(),
        Value::Number(n) => {
            if let Some(i) = strict_int(Some(val)) {
                i.to_string()
            } else {
                n.to_string()
            }
        }
        Value::Object(map) => {
            let mut parts: Vec<String> = Vec::new();
            for k in [
                "code",
                "status",
                "message",
                "detail",
                "reason",
                "error",
                "details",
                "httpStatus",
                "http_status",
                "statusCode",
                "status_code",
                "errorCode",
                "error_code",
                "grpcCode",
                "grpc_code",
                "type",
                "cause",
                "metadata",
            ] {
                if let Some(sub_v) = map.get(k) {
                    let sub = extract_error_obj_text(Some(sub_v), depth + 1);
                    if !sub.is_empty() && !parts.iter().any(|p| p == &sub) {
                        parts.push(sub);
                    }
                }
            }
            py_strip(&parts.join(" ")).to_string()
        }
        Value::Array(arr) => {
            let mut parts: Vec<String> = Vec::new();
            for item in arr.iter().take(6) {
                let sub = extract_error_obj_text(Some(item), depth + 1);
                if !sub.is_empty() && !parts.iter().any(|p| p == &sub) {
                    parts.push(sub);
                }
            }
            py_strip(&parts.join(" ")).to_string()
        }
        other => py_strip(&py_str(other)).to_string(),
    }
}

fn first_truthy<'a>(map: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    for k in keys {
        if let Some(v) = map.get(*k) {
            if py_truthy(v) {
                return Some(v);
            }
        }
    }
    None
}

fn get_function_field<'a>(
    tc: &'a Map<String, Value>,
    field: &str,
) -> Result<Option<&'a Value>, Abort> {
    match tc.get("function") {
        Some(v) if py_truthy(v) => match v {
            Value::Object(fmap) => Ok(fmap.get(field)),
            _ => Err(Abort),
        },
        _ => Ok(None),
    }
}

pub fn tool_args(tc: &Map<String, Value>) -> Result<Map<String, Value>, Abort> {
    let raw_opt = match first_truthy(tc, &["arguments", "args", "input", "parameters"]) {
        Some(v) => Some(v),
        None => get_function_field(tc, "arguments")?,
    };
    let Some(raw) = raw_opt else {
        return Ok(Map::new());
    };
    match raw {
        Value::String(s) => match parse_json_py(s) {
            Ok(Value::Object(m)) => Ok(m),
            _ => Ok(Map::new()),
        },
        Value::Object(m) => Ok(m.clone()),
        _ => Ok(Map::new()),
    }
}

fn resolve_tool_name<'a>(tc: &'a Map<String, Value>) -> Result<Option<&'a Value>, Abort> {
    if let Some(v) = tc.get("name") {
        if py_truthy(v) {
            return Ok(Some(v));
        }
    }
    if let Some(v) = get_function_field(tc, "name")? {
        if py_truthy(v) {
            return Ok(Some(v));
        }
    }
    Ok(None)
}

pub fn resolve_tool_name_str(tc: &Map<String, Value>) -> Result<String, Abort> {
    let raw = match resolve_tool_name(tc)? {
        Some(v) => py_str(v),
        None => "tool".to_string(),
    };
    let trimmed = py_strip(&raw);
    if trimmed.is_empty() {
        Ok("tool".to_string())
    } else {
        Ok(trimmed.to_string())
    }
}

pub fn resolve_tool_path(raw_p: &str, base: &str) -> String {
    let mut p = py_strip(raw_p).to_string();
    if p.is_empty() {
        return String::new();
    }
    if !safe_abs_path(&p) && !base.is_empty() && safe_abs_path(base) {
        p = Path::new(base).join(&p).to_string_lossy().into_owned();
    }
    if safe_abs_path(&p) {
        p
    } else {
        String::new()
    }
}

pub fn extract_batch_mod_paths(args: &Map<String, Value>, fallback_cwd: &str) -> Vec<String> {
    if matches!(args.get("dryRun"), Some(Value::Bool(true))) {
        return Vec::new();
    }
    let Some(Value::Array(edits)) = args.get("edits") else {
        return Vec::new();
    };
    let base_raw = match args.get("cwd") {
        Some(v) if py_truthy(v) => py_str(v),
        _ => fallback_cwd.to_string(),
    };
    let base = py_strip(&base_raw);
    let mut out = Vec::new();
    for item in edits {
        let Value::Object(map) = item else {
            continue;
        };
        let p_raw = match map.get("path") {
            Some(v) if py_truthy(v) => py_str(v),
            _ => String::new(),
        };
        let p = resolve_tool_path(&p_raw, base);
        if !p.is_empty() {
            out.push(p);
        }
    }
    out
}

pub type ReadTarget = (String, Option<(i64, i64)>, String);

pub fn extract_read_targets(
    tn: &str,
    args: &Map<String, Value>,
    fallback_cwd: &str,
) -> Vec<ReadTarget> {
    let base_raw = match args.get("cwd") {
        Some(v) if py_truthy(v) => py_str(v),
        _ => fallback_cwd.to_string(),
    };
    let base = py_strip(&base_raw);
    let mut targets: Vec<ReadTarget> = Vec::new();

    if tn == "read_file" || tn == "view_file" {
        let raw_fp = PATH_KEYS
            .iter()
            .find_map(|k| match args.get(*k) {
                Some(Value::String(s)) if !py_strip(s).is_empty() => Some(py_strip(s).to_string()),
                _ => None,
            })
            .unwrap_or_default();
        let fp = resolve_tool_path(&raw_fp, base);
        if fp.is_empty() {
            return targets;
        }
        let mut media_tag = String::new();
        if let Some(Value::Object(doc_opts)) = args.get("DocumentOptions") {
            let sp = strict_int(doc_opts.get("StartPage"));
            let ep = strict_int(doc_opts.get("EndPage"));
            if let Some(s) = sp.filter(|&v| v >= 1) {
                if let Some(e) = ep.filter(|&v| v >= 1) {
                    media_tag = format!("page:{}-{}", s.min(e), s.max(e));
                } else {
                    media_tag = format!("page:{}+", s);
                }
            } else if let Some(e) = ep.filter(|&v| v >= 1) {
                media_tag = format!("page:1-{}", e);
            }
        }
        if media_tag.is_empty() {
            if let Some(Value::Object(ss_opts)) = args.get("SpreadsheetOptions") {
                let si_s = strict_int(ss_opts.get("SheetIndex"))
                    .filter(|&v| v >= 1)
                    .map(|v| v.to_string())
                    .unwrap_or_default();
                let vc_s = match ss_opts.get("VisibleCells") {
                    Some(Value::String(s)) if !py_strip(s).is_empty() => {
                        let red = redact(py_strip(s)).unwrap_or_else(|_| py_strip(s).to_string());
                        clean_inline(&red, 32)
                    }
                    _ => String::new(),
                };
                if !si_s.is_empty() || !vc_s.is_empty() {
                    let sheet_idx = if si_s.is_empty() { "1" } else { si_s.as_str() };
                    media_tag = if !vc_s.is_empty() {
                        format!("sheet:{}:{}", sheet_idx, vc_s)
                    } else {
                        format!("sheet:{}", sheet_idx)
                    };
                }
            }
        }
        if media_tag.is_empty() {
            if let Some(Value::Object(ao)) = args.get("AudioOptions") {
                let st_v = strict_int(ao.get("StartTime")).filter(|&v| v >= 0);
                let et_v = strict_int(ao.get("EndTime")).filter(|&v| v >= 0);
                if st_v.is_some() || et_v.is_some() {
                    let st_s = st_v.map(|v| v.to_string()).unwrap_or_else(|| "0".to_string());
                    let et_s = et_v.map(|v| v.to_string()).unwrap_or_else(|| "+".to_string());
                    media_tag = format!("audio:{}-{}", st_s, et_s);
                }
            }
        }
        if media_tag.is_empty() {
            if let Some(Value::Object(vo)) = args.get("VideoOptions") {
                let st_v = strict_int(vo.get("StartTime")).filter(|&v| v >= 0);
                let et_v = strict_int(vo.get("EndTime")).filter(|&v| v >= 0);
                if st_v.is_some() || et_v.is_some() {
                    let st_s = st_v.map(|v| v.to_string()).unwrap_or_else(|| "0".to_string());
                    let et_s = et_v.map(|v| v.to_string()).unwrap_or_else(|| "+".to_string());
                    media_tag = format!("video:{}-{}", st_s, et_s);
                }
            }
        }
        if !media_tag.is_empty() {
            targets.push((fp, None, media_tag));
            return targets;
        }

        let s_raw = args
            .get("StartLine")
            .or_else(|| args.get("start_line"))
            .or_else(|| args.get("startLine"));
        let e_raw = args
            .get("EndLine")
            .or_else(|| args.get("end_line"))
            .or_else(|| args.get("endLine"));
        let bo_raw = args
            .get("ByteOffset")
            .or_else(|| args.get("byte_offset"))
            .or_else(|| args.get("byteOffset"));
        let byte_off = strict_int(bo_raw).filter(|&v| v > 0).unwrap_or(0);
        let mut rng: Option<(i64, i64)> = None;
        let mut tag = String::new();
        if let Some(s) = strict_int(s_raw).filter(|&v| v >= 1) {
            if let Some(e) = strict_int(e_raw).filter(|&v| v >= 1) {
                rng = Some((s.min(e), s.max(e)));
            } else {
                tag = format!("L{}+", s);
            }
        } else if let Some(e) = strict_int(e_raw).filter(|&v| v >= 1) {
            rng = Some((1, e));
        }
        if byte_off > 0 {
            tag = if !tag.is_empty() {
                format!("{}@b{}", tag, byte_off)
            } else {
                format!("b{}", byte_off)
            };
        }
        targets.push((fp, rng, tag));
        return targets;
    }

    if tn == "read_slices" || tn == "mcp_agy-fast_fast_read_slices" {
        if let Some(Value::Array(slices)) = args.get("slices") {
            for item in slices {
                let Value::Object(map) = item else {
                    continue;
                };
                let p_raw = match map.get("path") {
                    Some(v) if py_truthy(v) => py_str(v),
                    _ => String::new(),
                };
                let fp = resolve_tool_path(&p_raw, base);
                if fp.is_empty() {
                    continue;
                }
                let mut added = false;
                if let Some(Value::Array(ranges)) = map.get("ranges") {
                    for pair in ranges {
                        if let Value::Array(arr) = pair {
                            if arr.len() >= 2 {
                                if let (Some(a), Some(b)) = (
                                    strict_int(arr.first()).filter(|&v| v >= 1),
                                    strict_int(arr.get(1)).filter(|&v| v >= 1),
                                ) {
                                    targets.push((fp.clone(), Some((a.min(b), a.max(b))), String::new()));
                                    added = true;
                                }
                            }
                        }
                    }
                }
                if !added {
                    targets.push((fp, None, String::new()));
                }
            }
        }
        let sres = stream_res();
        if let Some(Value::Array(line_ranges)) = args.get("lineRanges") {
            for spec_v in line_ranges {
                let Value::String(spec) = spec_v else {
                    continue;
                };
                let Some((raw_path, raw_span)) = spec.rsplit_once(':') else {
                    continue;
                };
                let span_trim = py_strip(raw_span);
                if !sres.line_range_spec_re.is_match(span_trim) {
                    continue;
                }
                let fp = resolve_tool_path(raw_path, base);
                if fp.is_empty() {
                    continue;
                }
                for seg in span_trim.split(',') {
                    let seg_t = py_strip(seg);
                    if seg_t.is_empty() {
                        continue;
                    }
                    if let Some((a, b)) = seg_t.split_once('-') {
                        if let (Ok(si), Ok(ei)) =
                            (py_strip(a).parse::<i64>(), py_strip(b).parse::<i64>())
                        {
                            if si >= 1 && ei >= 1 {
                                targets.push((fp.clone(), Some((si.min(ei), si.max(ei))), String::new()));
                            }
                        }
                    } else if let Ok(si) = seg_t.parse::<i64>() {
                        if si >= 1 {
                            targets.push((fp.clone(), Some((si, si)), String::new()));
                        }
                    }
                }
            }
        }
        if let Some(Value::Array(symbols)) = args.get("symbols") {
            for spec_v in symbols {
                let Value::String(spec) = spec_v else {
                    continue;
                };
                let Some((raw_path, sym_list)) = spec.split_once("::") else {
                    continue;
                };
                let fp = resolve_tool_path(raw_path, base);
                if fp.is_empty() {
                    continue;
                }
                let sym_red = redact(py_strip(sym_list)).unwrap_or_else(|_| py_strip(sym_list).to_string());
                let sym_clean = clean_inline(&sym_red, 40);
                let tag = if sym_clean.is_empty() {
                    "sym".to_string()
                } else {
                    format!("sym:{}", sym_clean)
                };
                targets.push((fp, None, tag));
            }
        }
        if let Some(Value::Array(outlines)) = args.get("outlines") {
            for raw_v in outlines {
                let Value::String(raw_p) = raw_v else {
                    continue;
                };
                let fp = resolve_tool_path(raw_p, base);
                if !fp.is_empty() {
                    targets.push((fp, None, "outline".to_string()));
                }
            }
        }
        return targets;
    }

    if tn == "quick_outline" || tn == "mcp_agy-fast_fast_quick_outline" {
        let mode_raw = match args.get("mode") {
            Some(v) if py_truthy(v) => py_str(v),
            _ => String::new(),
        };
        let mode_tag = if py_strip(&mode_raw).to_lowercase() == "skeleton" {
            "skeleton"
        } else {
            "outline"
        };
        if let Some(Value::Array(paths)) = args.get("paths") {
            for raw_v in paths {
                let Value::String(raw_p) = raw_v else {
                    continue;
                };
                let fp = resolve_tool_path(raw_p, base);
                if !fp.is_empty() {
                    targets.push((fp, None, mode_tag.to_string()));
                }
            }
        }
        return targets;
    }

    targets
}

pub fn merge_line_ranges(ranges: &[(i64, i64)], gap: i64) -> Vec<(i64, i64)> {
    let mut valid: Vec<(i64, i64)> = ranges
        .iter()
        .filter(|&&(a, b)| a >= 1 && b >= 1)
        .map(|&(a, b)| (a.min(b), a.max(b)))
        .collect();
    if valid.is_empty() {
        return Vec::new();
    }
    valid.sort();
    let mut merged: Vec<(i64, i64)> = vec![valid[0]];
    for (s, e) in valid.into_iter().skip(1) {
        let last = merged.last_mut().unwrap();
        if s <= last.1 + gap {
            last.1 = last.1.max(e);
        } else {
            merged.push((s, e));
        }
    }
    merged
}

pub fn format_read_annotation(ranges: &[(i64, i64)], tags: &[String]) -> String {
    let mut parts: Vec<String> = Vec::new();
    let merged = merge_line_ranges(ranges, 15);
    for &(s, e) in merged.iter().take(4) {
        if s == e {
            parts.push(format!("L{}", s));
        } else {
            parts.push(format!("L{}-{}", s, e));
        }
    }
    if merged.len() > 4 {
        parts.push(format!("+{} more", merged.len() - 4));
    }
    let mut seen_tags: Vec<&str> = Vec::new();
    for t in tags {
        if !t.is_empty() && !seen_tags.contains(&t.as_str()) {
            seen_tags.push(t.as_str());
        }
    }
    for t in seen_tags.into_iter().take(2) {
        parts.push(t.to_string());
    }
    if parts.is_empty() {
        String::new()
    } else {
        format!(" ({})", parts.join(", "))
    }
}

fn normalize_cmd_key(cmd: &str) -> String {
    let compact = stream_res().ws_collapse_re.replace_all(py_strip(cmd), " ");
    u8slice(&compact, 120).to_string()
}

pub fn strip_host_meta_prefix(text: &str) -> String {
    let cleaned = py_lstrip(text);
    let after = stream_res().host_meta_prefix_re.replacen(cleaned, 1, "");
    py_lstrip(&after).to_string()
}

fn is_zero_fail_only(ln: &str) -> bool {
    let sres = stream_res();
    sres.zero_fail_summary_re.is_match(ln) && !sres.nonzero_err_count_re.is_match(ln)
}

pub fn extract_error_snippet(raw_text: &str) -> (Option<i64>, String) {
    let sres = stream_res();
    let cleaned_pre = strip_host_meta_prefix(raw_text);
    let cleaned_cow = sres
        .task_desc_block_re
        .replace_all(&cleaned_pre, "");
    let cleaned = py_strip(&cleaned_cow);

    let mut exit_code: Option<i64> = None;
    if let Ok(Some(caps)) = sres.nonzero_exit_re.captures(cleaned) {
        if let Some(m) = caps.get(1) {
            exit_code = m.as_str().parse::<i64>().ok();
        }
    } else {
        let prefix_300 = py_prefix_chars(cleaned, 300);
        if let Some(caps) = sres.exit_code_any_re.captures(prefix_300) {
            if let Some(m) = caps.get(1) {
                if let Ok(code) = m.as_str().parse::<i64>() {
                    if code != 0 {
                        exit_code = Some(code);
                    }
                }
            }
        }
    }

    let mut lines: Vec<String> = Vec::new();
    for ln in py_splitlines(cleaned) {
        let st = py_strip(ln);
        if st.is_empty() || sres.host_meta_line_re.is_match(st) {
            continue;
        }
        let stripped = sres.inline_out_prefix_re.replace(st, "");
        let final_ln = py_strip(&stripped);
        if !final_ln.is_empty() {
            lines.push(final_ln.to_string());
        }
    }

    let mut chosen = String::new();
    for ln in &lines {
        if sres.nonzero_exit_re.is_match(ln).unwrap_or(false) && lines.len() > 1 {
            continue;
        }
        if is_zero_fail_only(ln) {
            continue;
        }
        if sres.err_line_signal_re.is_match(ln) {
            chosen = ln.clone();
            break;
        }
    }
    if chosen.is_empty() {
        for ln in &lines {
            if sres.nonzero_exit_re.is_match(ln).unwrap_or(false) && lines.len() > 1 {
                continue;
            }
            if is_zero_fail_only(ln) && lines.len() > 1 {
                continue;
            }
            chosen = ln.clone();
            break;
        }
    }
    if chosen.is_empty() {
        if let Some(first) = lines.first() {
            chosen = first.clone();
        }
    }
    let red1 = redact(&chosen).unwrap_or(chosen);
    let red2 = redact_sensitive_paths_in_text(&red1, None);
    (exit_code, clean_inline(&red2, 150))
}

fn summarize_tools_compact(tcs: &[Map<String, Value>], include_cmd: bool) -> Result<String, Abort> {
    let mut counts: Vec<(String, usize)> = Vec::new();
    let mut cmds: Vec<String> = Vec::new();

    for tc in tcs {
        let name = resolve_tool_name_str(tc)?;
        if let Some(entry) = counts.iter_mut().find(|(k, _)| *k == name) {
            entry.1 += 1;
        } else {
            counts.push((name.clone(), 1));
        }
        if include_cmd && SHELL_TOOLS.contains(&name.as_str()) {
            let args = tool_args(tc)?;
            let summary_raw = first_truthy(&args, &["toolSummary", "Description"])
                .map(py_str)
                .unwrap_or_else(|| name.clone());
            let s = strip_protocol_tags(&redact(py_strip(&summary_raw))?);
            let cmd = match args.get("CommandLine") {
                Some(Value::String(c)) => strip_protocol_tags(&redact(c)?),
                _ => String::new(),
            };
            if !cmd.is_empty() {
                cmds.push(format!("{} | cmd: {}", s, cmd));
            }
        }
    }

    if counts.is_empty() {
        return Ok(String::new());
    }
    let parts: Vec<String> = counts
        .into_iter()
        .map(|(k, v)| if v > 1 { format!("{} x{}", k, v) } else { k })
        .collect();
    let mut summary = format!("[tools: {}]", parts.join(", "));
    if !cmds.is_empty() {
        let cmd_lines: Vec<String> = cmds.into_iter().map(|c| format!("[cmd: {}]", c)).collect();
        summary.push('\n');
        summary.push_str(&cmd_lines.join("\n"));
    }
    Ok(summary)
}

struct ToolStreak {
    start: i64,
    end: i64,
    total: usize,
    counts: HashMap<String, usize>,
    cmds: Vec<String>,
}

fn format_tool_streak(streak: &ToolStreak) -> String {
    let mut items: Vec<(&String, &usize)> = streak.counts.iter().collect();
    items.sort_by(|a, b| b.1.cmp(a.1).then_with(|| a.0.cmp(b.0)));
    let detail: String = items
        .into_iter()
        .take(6)
        .map(|(k, v)| format!("{} x{}", k, v))
        .collect::<Vec<_>>()
        .join(", ");
    let step_span = if streak.start == streak.end {
        format!("step {}", streak.start)
    } else {
        format!("steps {}-{}", streak.start, streak.end)
    };
    let plural = if streak.total != 1 { "s" } else { "" };
    let mut line = format!(
        "[Tool streak | {}: {} call{} ({})]",
        step_span, streak.total, plural, detail
    );
    if !streak.cmds.is_empty() {
        let tail_start = streak.cmds.len().saturating_sub(3);
        let cmd_lines: Vec<String> = streak.cmds[tail_start..]
            .iter()
            .map(|c| format!("[cmd: {}]", c))
            .collect();
        line.push('\n');
        line.push_str(&cmd_lines.join("\n"));
    }
    line
}

pub fn is_confirmed_result(rec: &Map<String, Value>, is_cmd: bool, is_batch_check: bool) -> bool {
    if !matches!(rec.get("status"), Some(Value::String(s)) if s == "DONE") {
        return false;
    }
    if !py_is_no_error(rec.get("error")) {
        return false;
    }
    let res = stream_res();
    let txt = strip_host_meta_prefix(&extract_text(rec.get("content")));
    if ERR_PREFIXES.iter().any(|p| txt.starts_with(p)) {
        return false;
    }
    if res.nonzero_exit_re.is_match(&txt).unwrap_or(false) {
        return false;
    }
    if is_cmd
        && !res.zero_exit_re.is_match(&txt)
        && res.cmd_nonzero_line_re.is_match(&txt).unwrap_or(false)
    {
        return false;
    }
    if is_batch_check && res.batch_fail_re.is_match(&txt) {
        return false;
    }
    true
}

pub fn norm_path_key(raw: &str) -> String {
    let slash_norm = raw.replace('\\', "/");
    let mut prefix = String::new();
    let mut rest = slash_norm.as_str();
    #[cfg(windows)]
    {
        let bytes = rest.as_bytes();
        if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            prefix.push_str(&rest[..2]);
            rest = &rest[2..];
        }
    }
    let is_abs = rest.starts_with('/');
    let mut stack: Vec<&str> = Vec::new();
    for comp in rest.split('/') {
        if comp.is_empty() || comp == "." {
            continue;
        }
        if comp == ".." {
            if let Some(&top) = stack.last() {
                if top != ".." {
                    stack.pop();
                    continue;
                }
            }
            if !is_abs {
                stack.push("..");
            }
        } else {
            stack.push(comp);
        }
    }
    let mut out = prefix;
    if is_abs {
        out.push('/');
    }
    out.push_str(&stack.join("/"));
    if out.is_empty() {
        out.push('.');
    }
    #[cfg(windows)]
    {
        out.to_lowercase()
    }
    #[cfg(not(windows))]
    {
        out
    }
}

#[derive(Debug, Clone)]
pub struct ReadMetaEntry {
    pub raw: String,
    pub ranges: Vec<(i64, i64)>,
    pub tags: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct FailureItem {
    pub step: i64,
    pub kind: String,
    pub tool: String,
    pub raw_path: String,
    pub ec_tag: String,
    pub snippet: String,
    pub superseded: bool,
    pub summary: String,
}

#[derive(Debug, Clone)]
pub struct PassInfo {
    pub step: i64,
    pub cmd: String,
    pub cmd_key: String,
}

#[derive(Debug, Clone)]
pub struct SubagentItem {
    pub step: i64,
    pub role: String,
    pub cid: String,
    pub task: String,
}

#[derive(Debug, Clone)]
pub struct Segment {
    pub cid: String,
    pub first_step: Option<i64>,
    pub first_rec: Option<Map<String, Value>>,
    pub prompts: Vec<String>,
    pub entries: Vec<String>,
    pub has_user_input: bool,
    pub is_delegated: bool,
    pub known_subagent_cids: Vec<String>,
    pub reads: Vec<String>,
    pub read_meta: Vec<(String, ReadMetaEntry)>,
    pub mods: Vec<String>,
    pub prior_mods: Vec<String>,
    pub prior_reads: Vec<String>,
    pub failures: Vec<FailureItem>,
    pub last_pass: Option<PassInfo>,
    pub last_mod_step: i64,
    pub subagents: Vec<SubagentItem>,
    pub had_prior_cp: bool,
    pub found_target: bool,
    pub already_done: bool,
    pub max_step: i64,
    pub timed_out: bool,
    pub scan_mode: &'static str,
    pub scanned_bytes: u64,
    pub target_end_offset: u64,
    pub target_end_digest: String,
    pub full_ino: u64,
    pub full_dev: u64,
    pub native_has_reqs: bool,
    pub native_has_subagents: bool,
    pub native_summary_bytes: usize,
}

impl Segment {
    pub fn empty() -> Self {
        Self {
            cid: String::new(),
            first_step: None,
            first_rec: None,
            prompts: Vec::new(),
            entries: Vec::new(),
            has_user_input: false,
            is_delegated: false,
            known_subagent_cids: Vec::new(),
            reads: Vec::new(),
            read_meta: Vec::new(),
            mods: Vec::new(),
            prior_mods: Vec::new(),
            prior_reads: Vec::new(),
            failures: Vec::new(),
            last_pass: None,
            last_mod_step: -1,
            subagents: Vec::new(),
            had_prior_cp: false,
            found_target: false,
            already_done: false,
            max_step: -1,
            timed_out: false,
            scan_mode: "full",
            scanned_bytes: 0,
            target_end_offset: 0,
            target_end_digest: String::new(),
            full_ino: 0,
            full_dev: 0,
            native_has_reqs: false,
            native_has_subagents: false,
            native_summary_bytes: 0,
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct DeltaResumeOpts<'a> {
    pub start_offset: u64,
    pub start_digest: &'a str,
    pub start_ino: Option<u64>,
    pub start_dev: Option<u64>,
    pub prior_cp_step: Option<i64>,
    pub self_cid: &'a str,
    pub prior_has_user_input: bool,
    pub prior_known_subagent_cids: &'a [String],
}

#[derive(Debug, Clone)]
struct ToolCallMeta {
    name: String,
    kind: &'static str,
    step: i64,
    paths: Vec<String>,
    read_targets: Vec<ReadTarget>,
    cmd_key: String,
    cmd_disp: String,
    is_verify: bool,
    is_batch_check: bool,
    role: String,
    task: String,
    action: String,
    kill_all: bool,
    cids: Vec<String>,
    child_names: Vec<String>,
    recipient: String,
}

impl ToolCallMeta {
    fn new(name: String, step: i64) -> Self {
        Self {
            name,
            kind: "",
            step,
            paths: Vec::new(),
            read_targets: Vec::new(),
            cmd_key: String::new(),
            cmd_disp: String::new(),
            is_verify: false,
            is_batch_check: false,
            role: String::new(),
            task: String::new(),
            action: String::new(),
            kill_all: false,
            cids: Vec::new(),
            child_names: Vec::new(),
            recipient: String::new(),
        }
    }
}

fn upsert_ordered<T>(list: &mut Vec<(String, T)>, key: String, val: T) {
    if let Some(slot) = list.iter_mut().find(|(k, _)| *k == key) {
        slot.1 = val;
    } else {
        list.push((key, val));
    }
}

fn remove_ordered<T>(list: &mut Vec<(String, T)>, key: &str) {
    if let Some(pos) = list.iter().position(|(k, _)| k == key) {
        list.remove(pos);
    }
}

pub fn match_subagent_cid(stored_cid: &str, target_cid: &str) -> bool {
    if stored_cid.is_empty() || target_cid.is_empty() {
        return false;
    }
    if stored_cid == target_cid {
        return true;
    }
    let (short, long) = if stored_cid.len() <= target_cid.len() {
        (stored_cid, target_cid)
    } else {
        (target_cid, stored_cid)
    };
    if !(8..=36).contains(&short.len()) {
        return false;
    }
    let sres = stream_res();
    if !sres.uuid_prefix_re.is_match(short) || !sres.uuid_full_re.is_match(long) {
        return false;
    }
    long.to_ascii_lowercase()
        .starts_with(&short.to_ascii_lowercase())
}

pub fn truncate_delegated_brief(body: &str) -> String {
    let raw = body.as_bytes();
    if raw.len() <= DELEGATED_PROMPT_MAX_BYTES {
        return body.to_string();
    }
    let mut head = u8slice(body, 1600).to_string();
    let h_closer = open_fence(&head);
    if !h_closer.is_empty() {
        head = format!("{}\n{}", head, h_closer);
    }
    let mut tail_start = raw.len().saturating_sub(600);
    while tail_start < raw.len() && (raw[tail_start] & 0xC0) == 0x80 {
        tail_start += 1;
    }
    if tail_start > 0 && raw[tail_start - 1] != b'\n' {
        let line_start = raw[..tail_start]
            .iter()
            .rposition(|&b| b == b'\n')
            .map(|p| p + 1)
            .unwrap_or(0);
        let prefix_seg = &body[line_start..tail_start];
        let st_seg = prefix_seg.trim_start_matches(' ');
        if prefix_seg.len() - st_seg.len() <= 3
            && (st_seg.starts_with('`') || st_seg.starts_with('~'))
        {
            tail_start = line_start;
        }
    }
    let prefix_before_tail = &body[..tail_start];
    let tail_raw = &body[tail_start..];
    let t_opener = open_fence(prefix_before_tail);
    let tail_sec = if !t_opener.is_empty() {
        format!("{}\n{}", t_opener, tail_raw)
    } else {
        tail_raw.to_string()
    };
    let mut combined = format!(
        "{}\n... (delegated brief truncated) ...\n{}",
        head, tail_sec
    );
    let end_closer = open_fence(&combined);
    if !end_closer.is_empty() {
        combined = format!("{}\n{}", combined, end_closer);
    }
    combined
}

pub fn extract_delegated_task_messages(
    raw_txt: &str,
    own_subagent_cids: &HashSet<String>,
    self_cid: &str,
) -> Result<Vec<(String, String)>, Abort> {
    if !raw_txt.contains("[Message]") {
        return Ok(Vec::new());
    }
    let sres = stream_res();
    let mut blocks: Vec<&str> = sres
        .system_msg_block_re
        .captures_iter(raw_txt)
        .filter_map(|c| c.get(1).map(|m| m.as_str()))
        .collect();
    if blocks.is_empty() {
        blocks.push(raw_txt);
    }
    let mut out: Vec<(String, String)> = Vec::new();
    for blk in blocks {
        if !blk.contains("[Message]") {
            continue;
        }
        let Some(caps) = sres.delegated_msg_re.captures(blk) else {
            continue;
        };
        let sender = py_strip(caps.get(1).map(|m| m.as_str()).unwrap_or(""));
        if sender.is_empty()
            || sender.contains('/')
            || NON_TASK_SENDERS.contains(&sender.to_lowercase().as_str())
        {
            continue;
        }
        if !self_cid.is_empty() && match_subagent_cid(sender, self_cid) {
            continue;
        }
        if own_subagent_cids
            .iter()
            .any(|sc| match_subagent_cid(sender, sc))
        {
            continue;
        }
        let raw_body = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        let stripped_close = sres.sys_msg_close_re.replace(raw_body, "");
        let body_t = py_strip(&stripped_close);
        if body_t.is_empty() {
            continue;
        }
        let body_l = body_t.to_lowercase();
        if NON_TASK_MSG_PREFIXES
            .iter()
            .any(|p| body_l.starts_with(&p.to_lowercase()))
        {
            continue;
        }
        let no_meta = sres.meta_re.replace_all(body_t, "");
        let mut body = py_strip(&no_meta).to_string();
        if body.is_empty() {
            continue;
        }
        if u8len(&body) > DELEGATED_PROMPT_MAX_BYTES {
            body = truncate_delegated_brief(&body);
        }
        let red = redact(&body)?;
        let cleaned = strip_system_container_tags(&red);
        let final_body = py_strip(&cleaned).to_string();
        if !final_body.is_empty() {
            out.push((sender.to_string(), final_body));
        }
    }
    Ok(out)
}

fn extract_swarm_add_names(args: &Map<String, Value>) -> Vec<String> {
    let raw_name = first_truthy(args, &["name", "Name"])
        .map(py_str)
        .unwrap_or_default();
    let name = py_strip(&raw_name);
    if name.is_empty() {
        return Vec::new();
    }
    let mut names = vec![name.to_string()];
    let mut count: usize = 0;
    if let Some(Value::Array(tasks)) = args.get("tasks") {
        if !tasks.is_empty() {
            count = tasks.len().min(32);
        }
    } else if let Some(n_val) = strict_int(args.get("n")) {
        if n_val > 1 {
            count = (n_val as usize).min(32);
        }
    }
    for i in 1..=count {
        names.push(format!("{}-{}", name, i));
    }
    names
}

fn remove_subagent(subagents: &mut Vec<(String, SubagentItem)>, target_cid: &str) {
    if subagents.is_empty() || target_cid.is_empty() {
        return;
    }
    subagents.retain(|(k, v)| k != target_cid && !match_subagent_cid(&v.cid, target_cid));
}

fn complete_subagents_from_text(subagents: &mut Vec<(String, SubagentItem)>, raw_txt: &str) {
    if subagents.is_empty() || !raw_txt.contains("sender=") {
        return;
    }
    let re = &stream_res().sender_cid_re;
    let mut pos = 0usize;
    while pos <= raw_txt.len() {
        let Ok(Some(caps)) = re.captures_from_pos(raw_txt, pos) else {
            break;
        };
        let Some(m0) = caps.get(0) else {
            break;
        };
        if let Some(m1) = caps.get(1) {
            remove_subagent(subagents, m1.as_str());
        }
        pos = m0.end().max(pos + 1);
    }
}

fn flush_streak(streak: &mut Option<ToolStreak>, entries: &mut Vec<String>) {
    if let Some(st) = streak.take() {
        if st.total > 0 {
            entries.push(format_tool_streak(&st));
        }
    }
}

fn record_read_meta(res: &mut Segment, targets: Vec<ReadTarget>) {
    for (fp, rng, tag) in targets {
        res.reads.push(fp.clone());
        let nk = norm_path_key(&fp);
        if let Some((_, entry)) = res.read_meta.iter_mut().find(|(k, _)| *k == nk) {
            if let Some(r) = rng {
                entry.ranges.push(r);
            }
            if !tag.is_empty() && !entry.tags.contains(&tag) {
                entry.tags.push(tag);
            }
        } else {
            let mut ranges = Vec::new();
            if let Some(r) = rng {
                ranges.push(r);
            }
            let mut tags = Vec::new();
            if !tag.is_empty() {
                tags.push(tag);
            }
            res.read_meta.push((
                nk,
                ReadMetaEntry {
                    raw: fp,
                    ranges,
                    tags,
                },
            ));
        }
    }
}

fn handle_tool_result(
    meta: ToolCallMeta,
    rec: &Map<String, Value>,
    step_i: i64,
    inc_failures: bool,
    res: &mut Segment,
    failures_by_key: &mut Vec<(String, FailureItem)>,
    subagents_by_key: &mut Vec<(String, SubagentItem)>,
    known_subagents: &mut Vec<(String, SubagentItem)>,
    turn_completed: &mut bool,
) {
    *turn_completed = false;
    let kind = meta.kind;
    let tn = meta.name.as_str();
    let rec_status = match rec.get("status") {
        Some(v) if py_truthy(v) => py_strip(&py_str(v)).to_uppercase(),
        _ => String::new(),
    };
    let raw_err = rec.get("error");
    let txt = extract_text(rec.get("content"));
    let stripped_txt = strip_host_meta_prefix(&txt);

    if py_is_no_error(raw_err)
        && (IN_PROGRESS_STATUSES.contains(&rec_status.as_str())
            || stripped_txt.starts_with(BG_TASK_PREFIX))
    {
        return;
    }

    let ok = is_confirmed_result(rec, kind == "cmd", meta.is_batch_check);
    if ok {
        match kind {
            "mod" => {
                for fp in &meta.paths {
                    res.mods.push(fp.clone());
                }
                if step_i > res.last_mod_step {
                    res.last_mod_step = step_i;
                }
                if inc_failures {
                    for fp in &meta.paths {
                        let nk = norm_path_key(fp);
                        remove_ordered(failures_by_key, &format!("mod-file:{}", nk));
                        remove_ordered(failures_by_key, &format!("read-file:{}", nk));
                    }
                }
            }
            "read" => {
                let sres = stream_res();
                let mut resolved_targets: Vec<ReadTarget> =
                    Vec::with_capacity(meta.read_targets.len());
                let txt_240 = py_prefix_chars(&txt, 240);
                for (fp, mut rng, mut tag) in meta.read_targets {
                    let (base_tag, has_b, b_suffix) = match tag.split_once("@b") {
                        Some((l, r)) => (l.to_string(), true, r.to_string()),
                        None => (tag.clone(), false, String::new()),
                    };
                    if rng.is_none() && base_tag.starts_with('L') && base_tag.ends_with('+') {
                        if let Some(caps) = sres.showing_lines_re.captures(txt_240) {
                            if let (Some(m1), Some(m2)) = (caps.get(1), caps.get(2)) {
                                if let (Ok(sv), Ok(ev)) =
                                    (m1.as_str().parse::<i64>(), m2.as_str().parse::<i64>())
                                {
                                    if sv >= 1 && ev >= 1 {
                                        rng = Some((sv.min(ev), sv.max(ev)));
                                        tag = if has_b {
                                            format!("b{}", b_suffix)
                                        } else {
                                            String::new()
                                        };
                                    }
                                }
                            }
                        }
                    }
                    resolved_targets.push((fp, rng, tag));
                }
                if inc_failures {
                    for (fp, _, _) in &resolved_targets {
                        remove_ordered(failures_by_key, &format!("read-file:{}", norm_path_key(fp)));
                    }
                }
                record_read_meta(res, resolved_targets);
            }
            "cmd" => {
                if inc_failures && !meta.cmd_key.is_empty() {
                    remove_ordered(failures_by_key, &format!("cmd:{}", meta.cmd_key));
                }
                if inc_failures && meta.is_verify {
                    let disp = if meta.cmd_disp.is_empty() {
                        meta.cmd_key.clone()
                    } else {
                        meta.cmd_disp.clone()
                    };
                    res.last_pass = Some(PassInfo {
                        step: step_i,
                        cmd: disp,
                        cmd_key: meta.cmd_key,
                    });
                }
            }
            "subagent" => {
                let sres = stream_res();
                let cid_found = if let Some(caps) = sres.subagent_cid_re.captures(&txt) {
                    caps.get(1).map(|m| m.as_str().to_string()).unwrap_or_default()
                } else if let Some(m) = sres.uuid_re.find(&txt) {
                    m.as_str().to_string()
                } else {
                    String::new()
                };
                let role = if meta.role.is_empty() {
                    "subagent".to_string()
                } else {
                    meta.role
                };
                let skey = if !cid_found.is_empty() {
                    cid_found.clone()
                } else {
                    format!("{}:{}", role, meta.step)
                };
                let entry_sa = SubagentItem {
                    step: meta.step,
                    role,
                    cid: cid_found.clone(),
                    task: meta.task,
                };
                upsert_ordered(subagents_by_key, skey, entry_sa.clone());
                if !cid_found.is_empty() {
                    upsert_ordered(known_subagents, cid_found, entry_sa);
                }
            }
            "delegated_child" => {
                let sres = stream_res();
                for cn in &meta.child_names {
                    if !cn.is_empty() && !known_subagents.iter().any(|(k, _)| k == cn) {
                        known_subagents.push((
                            cn.clone(),
                            SubagentItem {
                                step: meta.step,
                                role: "subagent".to_string(),
                                cid: cn.clone(),
                                task: String::new(),
                            },
                        ));
                    }
                }
                for caps in sres.delegate_child_id_re.captures_iter(&txt) {
                    if let Some(m) = caps.get(1) {
                        let cid_v = m.as_str();
                        if !cid_v.is_empty() && !known_subagents.iter().any(|(k, _)| k == cid_v) {
                            known_subagents.push((
                                cid_v.to_string(),
                                SubagentItem {
                                    step: meta.step,
                                    role: "subagent".to_string(),
                                    cid: cid_v.to_string(),
                                    task: String::new(),
                                },
                            ));
                        }
                    }
                }
                for m in sres.uuid_re.find_iter(&txt) {
                    let cid_v = m.as_str();
                    if !cid_v.is_empty() && !known_subagents.iter().any(|(k, _)| k == cid_v) {
                        known_subagents.push((
                            cid_v.to_string(),
                            SubagentItem {
                                step: meta.step,
                                role: "subagent".to_string(),
                                cid: cid_v.to_string(),
                                task: String::new(),
                            },
                        ));
                    }
                }
            }
            "manage_subagent" => {
                let act = meta.action.as_str();
                if matches!(act, "kill_all" | "stop_all" | "cancel_all" | "terminate_all")
                    || meta.kill_all
                {
                    subagents_by_key.clear();
                } else if matches!(
                    act,
                    "kill" | "stop" | "cancel" | "terminate" | "close" | "dismiss"
                ) {
                    for tcid in &meta.cids {
                        remove_subagent(subagents_by_key, tcid);
                    }
                }
            }
            "send_message" => {
                if !meta.recipient.is_empty() {
                    let matched = known_subagents
                        .iter()
                        .find(|(k, _)| match_subagent_cid(k, &meta.recipient))
                        .cloned();
                    if let Some((mk, mut re_sa)) = matched {
                        if !subagents_by_key.iter().any(|(k, _)| k == &mk) {
                            re_sa.step = meta.step;
                            upsert_ordered(subagents_by_key, mk, re_sa);
                        }
                    } else if !res.has_user_input {
                        *turn_completed = true;
                    }
                }
            }
            "finish" => {
                if !res.has_user_input {
                    *turn_completed = true;
                }
            }
            _ => {}
        }
    } else if inc_failures {
        let err_obj_txt = extract_error_obj_text(raw_err, 0);
        let fallback_status = match rec.get("status") {
            Some(v) if py_truthy(v) => py_str(v),
            _ => "ERROR".to_string(),
        };
        let combined_err = if !stripped_txt.is_empty() {
            stripped_txt
        } else if !err_obj_txt.is_empty() {
            err_obj_txt
        } else {
            fallback_status
        };
        let (exit_code, snippet) = extract_error_snippet(&combined_err);
        let safe_tn_c = clean_inline(tn, 64);
        let safe_tn = if safe_tn_c.is_empty() {
            "tool".to_string()
        } else {
            safe_tn_c
        };
        let ec_tag = match exit_code {
            Some(ec) => format!(" | exit={}", ec),
            None => String::new(),
        };
        if kind == "cmd" {
            let cmd_key = if meta.cmd_key.is_empty() {
                safe_tn.clone()
            } else {
                meta.cmd_key
            };
            let cmd_disp_raw = if meta.cmd_disp.is_empty() {
                cmd_key.clone()
            } else {
                meta.cmd_disp
            };
            let cmd_disp_c = clean_inline(&cmd_disp_raw, 100);
            let cmd_disp = if cmd_disp_c.is_empty() {
                safe_tn.clone()
            } else {
                cmd_disp_c
            };
            if res
                .last_pass
                .as_ref()
                .map(|lp| lp.cmd_key == cmd_key)
                .unwrap_or(false)
            {
                res.last_pass = None;
            }
            let summary = if snippet.is_empty() {
                format!("- [cmd-fail | step {}{}] `{}`", step_i, ec_tag, cmd_disp)
            } else {
                format!(
                    "- [cmd-fail | step {}{}] `{}` \u{2014} {}",
                    step_i, ec_tag, cmd_disp, snippet
                )
            };
            upsert_ordered(
                failures_by_key,
                format!("cmd:{}", cmd_key),
                FailureItem {
                    step: step_i,
                    kind: "cmd".to_string(),
                    tool: safe_tn,
                    raw_path: String::new(),
                    ec_tag,
                    snippet,
                    superseded: false,
                    summary,
                },
            );
        } else if kind == "mod" || kind == "read" {
            let first_fp = if let Some(p) = meta.paths.first() {
                p.clone()
            } else if let Some((p, _, _)) = meta.read_targets.first() {
                p.clone()
            } else {
                String::new()
            };
            let prefix = if kind == "mod" { "mod-file" } else { "read-file" };
            let fkey = if !first_fp.is_empty() {
                format!("{}:{}", prefix, norm_path_key(&first_fp))
            } else {
                format!("tool:{}:{}", safe_tn, step_i)
            };
            let summary = if snippet.is_empty() {
                format!("- [tool-fail | step {}{}] {}", step_i, ec_tag, safe_tn)
            } else {
                format!(
                    "- [tool-fail | step {}{}] {} \u{2014} {}",
                    step_i, ec_tag, safe_tn, snippet
                )
            };
            upsert_ordered(
                failures_by_key,
                fkey,
                FailureItem {
                    step: step_i,
                    kind: "tool".to_string(),
                    tool: safe_tn,
                    raw_path: first_fp,
                    ec_tag,
                    snippet,
                    superseded: false,
                    summary,
                },
            );
        } else {
            let summary = if snippet.is_empty() {
                format!("- [tool-fail | step {}{}] {}", step_i, ec_tag, safe_tn)
            } else {
                format!(
                    "- [tool-fail | step {}{}] {} \u{2014} {}",
                    step_i, ec_tag, safe_tn, snippet
                )
            };
            upsert_ordered(
                failures_by_key,
                format!("tool:{}:{}", safe_tn, step_i),
                FailureItem {
                    step: step_i,
                    kind: "tool".to_string(),
                    tool: safe_tn,
                    raw_path: String::new(),
                    ec_tag,
                    snippet,
                    superseded: false,
                    summary,
                },
            );
        }
    }
}

pub fn stream_full(
    full_path: &Path,
    target_cp: Option<i64>,
    target_uid: &str,
    max_collect: i64,
    check_post: bool,
    deadline: Instant,
    fallback_cwd: &str,
    delta: DeltaResumeOpts<'_>,
) -> Result<Segment, Abort> {
    let mut res = Segment::empty();
    let mut by_id: HashMap<String, ToolCallMeta> = HashMap::new();
    let mut batch: VecDeque<ToolCallMeta> = VecDeque::new();
    let inc_cmd = std::env::var("AGY_REHYDRATE_INCLUDE_CMD")
        .map(|v| py_strip(&v) == "1")
        .unwrap_or(false);
    let inc_failures = env_flag("AGY_REHYDRATE_INCLUDE_FAILURES", true);
    let mut bytes_chk: usize = 0;
    let mut streak: Option<ToolStreak> = None;
    let mut failures_by_key: Vec<(String, FailureItem)> = Vec::new();
    let mut subagents_by_key: Vec<(String, SubagentItem)> = Vec::new();
    let mut known_subagents: Vec<(String, SubagentItem)> = Vec::new();
    let mut delegated_prompts: Vec<String> = Vec::new();
    let mut delegated_entry_indices: HashSet<usize> = HashSet::new();
    let mut turn_completed = false;

    let cp_check_re = target_cp.map(|cp| Regex::new(&format!(r"checkpoint={}\b", cp)).unwrap());
    let sres = stream_res();

    let mut f = open_rb_nofollow(full_path).map_err(|_| Abort)?;
    let st = file_identity(&f).map_err(|_| Abort)?;
    res.full_ino = st.ino;
    res.full_dev = st.dev;

    let mut actual_start: u64 = 0;
    if delta.start_offset > 0
        && st.size >= delta.start_offset
        && delta.start_ino == Some(st.ino)
        && delta.start_dev == Some(st.dev)
        && !delta.start_digest.is_empty()
        && (delta.prior_cp_step.is_none()
            || target_cp.is_none()
            || delta.prior_cp_step.unwrap() < target_cp.unwrap())
        && anchor_digest(&mut f, delta.start_offset) == delta.start_digest
    {
        actual_start = delta.start_offset;
        res.scan_mode = "delta";
        res.has_user_input = delta.prior_has_user_input;
        for sc in delta.prior_known_subagent_cids {
            let trimmed = py_strip(sc);
            if !trimmed.is_empty() && !known_subagents.iter().any(|(k, _)| k == trimmed) {
                known_subagents.push((
                    trimmed.to_string(),
                    SubagentItem {
                        step: -1,
                        role: "subagent".to_string(),
                        cid: trimmed.to_string(),
                        task: String::new(),
                    },
                ));
            }
        }
    }
    f.seek(SeekFrom::Start(actual_start)).map_err(|_| Abort)?;

    let mut reader = BufReader::new(f);
    let mut cur_off = actual_start;
    let mut line = Vec::new();
    let mut idx: u64 = 0;

    loop {
        if (idx & 63) == 0 || bytes_chk >= DEADLINE_CHECK_BYTES {
            bytes_chk = 0;
            if Instant::now() > deadline {
                flush_streak(&mut streak, &mut res.entries);
                res.timed_out = true;
                if res.has_user_input && !delegated_entry_indices.is_empty() {
                    let old_entries = std::mem::take(&mut res.entries);
                    res.entries = old_entries
                        .into_iter()
                        .enumerate()
                        .filter_map(|(i, e)| {
                            if delegated_entry_indices.contains(&i) {
                                None
                            } else {
                                Some(e)
                            }
                        })
                        .collect();
                } else if !res.has_user_input && !delegated_prompts.is_empty() {
                    res.prompts = delegated_prompts;
                    res.is_delegated = true;
                }
                let k_skip = known_subagents.len().saturating_sub(64);
                res.known_subagent_cids = known_subagents
                    .into_iter()
                    .skip(k_skip)
                    .map(|(k, _)| k)
                    .collect();
                let f_skip = failures_by_key.len().saturating_sub(5);
                res.failures = failures_by_key.into_iter().skip(f_skip).map(|(_, v)| v).collect();
                let s_skip = subagents_by_key.len().saturating_sub(4);
                res.subagents = subagents_by_key.into_iter().skip(s_skip).map(|(_, v)| v).collect();
                return Ok(res);
            }
        }
        match read_bounded_line(&mut reader, &mut line, MAX_LINE_BYTES, deadline)? {
            BoundedLineRead::Eof | BoundedLineRead::Incomplete { .. } => break,
            BoundedLineRead::TimedOut { .. } => {
                flush_streak(&mut streak, &mut res.entries);
                res.timed_out = true;
                if res.has_user_input && !delegated_entry_indices.is_empty() {
                    let old_entries = std::mem::take(&mut res.entries);
                    res.entries = old_entries
                        .into_iter()
                        .enumerate()
                        .filter_map(|(i, e)| {
                            if delegated_entry_indices.contains(&i) {
                                None
                            } else {
                                Some(e)
                            }
                        })
                        .collect();
                } else if !res.has_user_input && !delegated_prompts.is_empty() {
                    res.prompts = delegated_prompts;
                    res.is_delegated = true;
                }
                let k_skip = known_subagents.len().saturating_sub(64);
                res.known_subagent_cids = known_subagents
                    .into_iter()
                    .skip(k_skip)
                    .map(|(k, _)| k)
                    .collect();
                let f_skip = failures_by_key.len().saturating_sub(5);
                res.failures = failures_by_key.into_iter().skip(f_skip).map(|(_, v)| v).collect();
                let s_skip = subagents_by_key.len().saturating_sub(4);
                res.subagents = subagents_by_key.into_iter().skip(s_skip).map(|(_, v)| v).collect();
                return Ok(res);
            }
            BoundedLineRead::Line {
                bytes_read,
                truncated,
            } => {
                idx += 1;
                cur_off = cur_off.saturating_add(bytes_read);
                res.scanned_bytes = res.scanned_bytes.saturating_add(bytes_read);
                bytes_chk = bytes_chk
                    .saturating_add(bytes_read.min(DEADLINE_CHECK_BYTES as u64) as usize);
                if truncated {
                    continue;
                }
            }
        }

        if py_bytes_is_blank(&line) {
            continue;
        }

        if res.found_target && check_post {
            if bytes_contains(&line, b"[POST-COMPACT REHYDRATION v")
                && bytes_contains(&line, b"SYSTEM_MESSAGE")
            {
                let line_str = String::from_utf8_lossy(&line);
                if let Ok(Value::Object(rec)) = parse_json_py(&line_str) {
                    if matches!(rec.get("type"), Some(Value::String(t)) if t == "SYSTEM_MESSAGE") {
                        if let Some(ref re) = cp_check_re {
                            if re.is_match(&extract_text(rec.get("content"))) {
                                res.already_done = true;
                                return Ok(res);
                            }
                        }
                    }
                }
            }
            continue;
        }

        let si_hint = find_step_index_hint(&line);
        if let Some(h) = si_hint {
            if h > res.max_step {
                res.max_step = h;
            }
        }

        let is_first = res.first_rec.is_none();
        let should_parse = is_first
            || bytes_contains(&line, b"\"USER_INPUT\"")
            || bytes_contains(&line, b"\"PLANNER_RESPONSE\"")
            || bytes_contains(&line, b"\"CHECKPOINT\"")
            || (bytes_contains(&line, b"\"SYSTEM_MESSAGE\"")
                && bytes_contains(&line, b"[Message]"))
            || (!subagents_by_key.is_empty()
                && bytes_contains(&line, b"\"SYSTEM_MESSAGE\"")
                && (bytes_contains(&line, b"sender=") || bytes_contains(&line, b"sender\\u003d")))
            || !by_id.is_empty()
            || !batch.is_empty()
            || (!check_post && si_hint.map(|h| h > max_collect).unwrap_or(false));
        if !should_parse {
            continue;
        }

        let line_str = String::from_utf8_lossy(&line);
        let Ok(Value::Object(rec)) = parse_json_py(&line_str) else {
            continue;
        };
        let Some(si) = strict_int(rec.get("step_index")) else {
            continue;
        };
        if si > res.max_step {
            res.max_step = si;
        }
        if is_first {
            res.first_rec = Some(rec.clone());
            res.first_step = Some(si);
        }
        if !check_post && si > max_collect {
            break;
        }

        let rtype = match rec.get("type") {
            Some(Value::String(s)) => Some(s.as_str()),
            _ => None,
        };

        if rtype == Some("CHECKPOINT") {
            if target_cp == Some(si) && cp_uid(si, rec.get("created_at")) == target_uid {
                flush_streak(&mut streak, &mut res.entries);
                res.found_target = true;
                res.target_end_offset = cur_off;
                let (nhr, nhs, nsb) = detect_native_summary(&extract_cp_text(&rec));
                res.native_has_reqs = nhr;
                res.native_has_subagents = nhs;
                res.native_summary_bytes = nsb;
                by_id.clear();
                batch.clear();
            } else if target_cp.map(|tcp| si < tcp).unwrap_or(si <= max_collect) {
                flush_streak(&mut streak, &mut res.entries);
                res.prior_mods.append(&mut res.mods);
                res.prior_reads.append(&mut res.reads);
                res.read_meta.clear();
                failures_by_key.clear();
                res.last_pass = None;
                res.last_mod_step = -1;
                subagents_by_key.clear();
                turn_completed = false;
                res.had_prior_cp = true;
                by_id.clear();
                batch.clear();
            }
            continue;
        }

        if si > max_collect {
            continue;
        }

        if rtype == Some("SYSTEM_MESSAGE") {
            let raw_s_txt = extract_text(rec.get("content"));
            complete_subagents_from_text(&mut subagents_by_key, &raw_s_txt);
            if !res.has_user_input {
                let own_set: HashSet<String> =
                    known_subagents.iter().map(|(k, _)| k.clone()).collect();
                let delegs = extract_delegated_task_messages(&raw_s_txt, &own_set, delta.self_cid)?;
                for (_, d_prompt) in delegs {
                    flush_streak(&mut streak, &mut res.entries);
                    by_id.clear();
                    batch.clear();
                    if turn_completed {
                        failures_by_key.clear();
                        res.last_pass = None;
                        subagents_by_key.clear();
                    } else if inc_failures {
                        failures_by_key.retain(|(_, v)| !(v.kind == "planner" && v.superseded));
                    }
                    turn_completed = false;
                    delegated_prompts.push(d_prompt.clone());
                    delegated_entry_indices.insert(res.entries.len());
                    res.entries
                        .push(format!("[Delegated Task | step {}]\n{}", si, d_prompt));
                }
            }
            continue;
        }

        if rtype == Some("USER_INPUT") {
            res.has_user_input = true;
            flush_streak(&mut streak, &mut res.entries);
            by_id.clear();
            batch.clear();
            let raw_u_txt = extract_text(rec.get("content"));
            complete_subagents_from_text(&mut subagents_by_key, &raw_u_txt);
            if turn_completed {
                failures_by_key.clear();
                res.last_pass = None;
                subagents_by_key.clear();
            } else if inc_failures {
                failures_by_key.retain(|(_, v)| !(v.kind == "planner" && v.superseded));
            }
            turn_completed = false;
            let mut txt = sres.meta_re.replace_all(&raw_u_txt, "").into_owned();
            if let Some(caps) = sres.req_re.captures(&txt) {
                if let Some(m1) = caps.get(1) {
                    txt = m1.as_str().to_string();
                }
            }
            let red = redact(py_strip(&txt))?;
            let cleaned = strip_system_container_tags(&red);
            let prompt = py_strip(&cleaned);
            if !prompt.is_empty() {
                res.prompts.push(prompt.to_string());
                res.entries.push(format!("[User | step {}]\n{}", si, prompt));
            }
        } else if rtype == Some("PLANNER_RESPONSE") {
            batch.clear();
            let p_status = match rec.get("status") {
                Some(v) if py_truthy(v) => py_strip(&py_str(v)).to_uppercase(),
                _ => String::new(),
            };
            let err_field_txt = extract_error_obj_text(rec.get("error"), 0);
            if matches!(p_status.as_str(), "ERROR" | "CANCELED" | "FAILED")
                || !err_field_txt.is_empty()
            {
                turn_completed = false;
                if inc_failures {
                    let err_label = if matches!(p_status.as_str(), "ERROR" | "CANCELED" | "FAILED")
                    {
                        p_status.as_str()
                    } else {
                        "ERROR"
                    };
                    let err_raw = first_truthy(&rec, &["error", "errorMessage", "error_message"]);
                    let err_str = if let Some(ev) = err_raw {
                        extract_error_obj_text(Some(ev), 0)
                    } else {
                        let c_txt = extract_text(rec.get("content"));
                        if !c_txt.is_empty() {
                            c_txt
                        } else {
                            err_label.to_string()
                        }
                    };
                    let err_input = if err_str.is_empty() {
                        err_label
                    } else {
                        err_str.as_str()
                    };
                    let (_, snippet) = extract_error_snippet(err_input);
                    let summary = if !snippet.is_empty() && snippet != err_label {
                        format!(
                            "- [interrupted | step {}] Planner {}: {}",
                            si, err_label, snippet
                        )
                    } else {
                        format!("- [interrupted | step {}] Planner {}", si, err_label)
                    };
                    upsert_ordered(
                        &mut failures_by_key,
                        format!("planner:{}", err_label),
                        FailureItem {
                            step: si,
                            kind: "planner".to_string(),
                            tool: String::new(),
                            raw_path: String::new(),
                            ec_tag: String::new(),
                            snippet,
                            superseded: false,
                            summary,
                        },
                    );
                }
                continue;
            }

            let body_red = redact(py_strip(&extract_text(rec.get("content"))))?;
            let body_cleaned = strip_system_container_tags(&body_red);
            let mut body = py_strip(&body_cleaned).to_string();
            let tcs = extract_tool_calls(&rec);
            if !body.is_empty() && tcs.is_empty() && (p_status.is_empty() || p_status == "DONE") {
                turn_completed = true;
            } else if !tcs.is_empty() || (!p_status.is_empty() && p_status != "DONE") {
                turn_completed = false;
            }
            if inc_failures && (!body.is_empty() || !tcs.is_empty()) {
                failures_by_key.retain(|(_, v)| v.kind != "planner");
            }

            for tc in &tcs {
                let tn = resolve_tool_name(tc)?
                    .map(py_str)
                    .map(|s| py_strip(&s).to_string())
                    .unwrap_or_default();
                let args = tool_args(tc)?;
                let meta_name = if tn.is_empty() {
                    "tool".to_string()
                } else {
                    tn.clone()
                };
                let mut meta = ToolCallMeta::new(meta_name, si);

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
                    meta.kind = "mod";
                    meta.paths = fps;
                } else if READ_TOOLS.contains(&tn.as_str()) {
                    let r_targets = extract_read_targets(&tn, &args, fallback_cwd);
                    meta.paths = r_targets.iter().map(|t| t.0.clone()).collect();
                    meta.read_targets = r_targets;
                    meta.kind = "read";
                } else if SHELL_TOOLS.contains(&tn.as_str()) {
                    let raw_cmd = first_truthy(&args, &["CommandLine", "command", "cmd"])
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    let trimmed_cmd = py_strip(raw_cmd);
                    if !trimmed_cmd.is_empty() {
                        let red_cmd = redact_sensitive_paths_in_text(&redact(trimmed_cmd)?, None);
                        let collapsed = sres.ws_collapse_re.replace_all(&red_cmd, " ");
                        meta.kind = "cmd";
                        meta.cmd_key = normalize_cmd_key(&red_cmd);
                        meta.cmd_disp = clean_inline(&collapsed, 100);
                        meta.is_verify = sres.verify_cmd_re.is_match(&red_cmd);
                    }
                } else if BATCH_CHECK_TOOLS.contains(&tn.as_str()) {
                    if let Some(Value::Array(raw_cmds)) = args.get("commands") {
                        let mut cmd_parts: Vec<String> = Vec::new();
                        for c in raw_cmds {
                            let Value::Object(cm) = c else {
                                continue;
                            };
                            let s = first_truthy(cm, &["command", "name"])
                                .map(py_str)
                                .unwrap_or_default();
                            let st_s = py_strip(&s);
                            if !st_s.is_empty() {
                                cmd_parts.push(st_s.to_string());
                            }
                        }
                        if !cmd_parts.is_empty() {
                            let joined_raw = cmd_parts
                                .iter()
                                .take(3)
                                .cloned()
                                .collect::<Vec<_>>()
                                .join("; ");
                            let joined =
                                redact_sensitive_paths_in_text(&redact(&joined_raw)?, None);
                            let collapsed = sres.ws_collapse_re.replace_all(&joined, " ");
                            meta.kind = "cmd";
                            meta.is_batch_check = true;
                            meta.cmd_key = normalize_cmd_key(&joined);
                            meta.cmd_disp = clean_inline(&collapsed, 100);
                            meta.is_verify =
                                cmd_parts.iter().any(|p| sres.verify_cmd_re.is_match(p));
                        }
                    }
                } else if SUBAGENT_TOOLS.contains(&tn.as_str()) {
                    let role_raw =
                        first_truthy(&args, &["Role", "role", "Name", "name", "subagent_type"])
                            .map(py_str)
                            .unwrap_or_else(|| "subagent".to_string());
                    let role_c = clean_inline(&redact(py_strip(&role_raw))?, 64);
                    let role = if role_c.is_empty() {
                        "subagent".to_string()
                    } else {
                        role_c
                    };
                    let task_raw = first_truthy(&args, &["Task", "task", "description"])
                        .map(py_str)
                        .unwrap_or_default();
                    let first_ln = py_splitlines(py_strip(&task_raw))
                        .into_iter()
                        .next()
                        .unwrap_or("");
                    let task_hint = if !first_ln.is_empty() {
                        clean_inline(&redact(py_strip(first_ln))?, 64)
                    } else {
                        String::new()
                    };
                    meta.kind = "subagent";
                    meta.role = role;
                    meta.task = task_hint;
                } else if SWARM_TOOLS.contains(&tn.to_lowercase().as_str()) {
                    let s_act_raw = first_truthy(&args, &["action", "Action"])
                        .map(py_str)
                        .unwrap_or_default();
                    if py_strip(&s_act_raw).to_lowercase() == "add" {
                        meta.kind = "delegated_child";
                        meta.child_names = extract_swarm_add_names(&args);
                    }
                } else if sres.delegate_task_tool_re.is_match(&tn) {
                    meta.kind = "delegated_child";
                } else if FINISH_TOOLS.contains(&tn.as_str()) {
                    meta.kind = "finish";
                } else if MANAGE_SUBAGENT_TOOLS.contains(&tn.as_str()) {
                    let act_raw = first_truthy(&args, &["Action", "action"])
                        .map(py_str)
                        .unwrap_or_default();
                    let act = py_strip(&act_raw).to_lowercase();
                    let mut cids: Vec<String> = Vec::new();
                    for ck in [
                        "ConversationId",
                        "conversation_id",
                        "AgentId",
                        "agent_id",
                        "SubagentId",
                        "subagent_id",
                        "Target",
                        "target",
                        "id",
                        "Id",
                    ] {
                        if let Some(Value::String(cv)) = args.get(ck) {
                            let st_c = py_strip(cv);
                            if !st_c.is_empty() {
                                cids.push(st_c.to_string());
                            }
                        }
                    }
                    for lk in [
                        "ConversationIds",
                        "conversation_ids",
                        "AgentIds",
                        "agent_ids",
                        "ids",
                    ] {
                        if let Some(Value::Array(lv)) = args.get(lk) {
                            for item in lv {
                                if let Value::String(x) = item {
                                    let st_x = py_strip(x);
                                    if !st_x.is_empty() {
                                        cids.push(st_x.to_string());
                                    }
                                }
                            }
                        }
                    }
                    meta.kind = "manage_subagent";
                    meta.action = act;
                    meta.kill_all = matches!(args.get("kill_all"), Some(Value::Bool(true)))
                        || matches!(args.get("KillAll"), Some(Value::Bool(true)));
                    meta.cids = cids;
                } else if MESSAGE_TOOLS.contains(&tn.as_str()) {
                    let recip_raw = first_truthy(&args, &["Recipient", "recipient"])
                        .map(py_str)
                        .unwrap_or_default();
                    let recip = py_strip(&recip_raw);
                    if !recip.is_empty() {
                        meta.kind = "send_message";
                        meta.recipient = recip.to_string();
                    }
                }

                let cid_val = first_truthy(tc, &["id", "call_id", "tool_call_id", "toolCallId"]);
                if let Some(Value::String(cid)) = cid_val {
                    if !cid.is_empty() {
                        by_id.insert(cid.clone(), meta);
                    } else {
                        batch.push_back(meta);
                    }
                } else {
                    batch.push_back(meta);
                }
            }

            if !body.is_empty() {
                flush_streak(&mut streak, &mut res.entries);
                let closer = open_fence(&body);
                if !closer.is_empty() {
                    body = format!("{}\n{}", body, closer);
                }
                let tool_note = if !tcs.is_empty() {
                    summarize_tools_compact(&tcs, inc_cmd)?
                } else {
                    String::new()
                };
                let combined = if !tool_note.is_empty() {
                    format!("{}\n{}", body, tool_note)
                } else {
                    body
                };
                res.entries
                    .push(format!("[Assistant | step {}]\n{}", si, combined));
            } else if !tcs.is_empty() {
                let st_s = streak.get_or_insert_with(|| ToolStreak {
                    start: si,
                    end: si,
                    total: 0,
                    counts: HashMap::new(),
                    cmds: Vec::new(),
                });
                st_s.end = si;
                for tc in &tcs {
                    let tn = resolve_tool_name_str(tc)?;
                    st_s.total += 1;
                    *st_s.counts.entry(tn.clone()).or_insert(0) += 1;
                    if inc_cmd && SHELL_TOOLS.contains(&tn.as_str()) {
                        let args = tool_args(tc)?;
                        let summary_raw = first_truthy(&args, &["toolSummary", "Description"])
                            .map(py_str)
                            .unwrap_or_else(|| tn.clone());
                        let s = strip_protocol_tags(&redact(py_strip(&summary_raw))?);
                        let cmd = match args.get("CommandLine") {
                            Some(Value::String(c)) => strip_protocol_tags(&redact(c)?),
                            _ => String::new(),
                        };
                        if !cmd.is_empty() {
                            st_s.cmds.push(format!("{} | cmd: {}", s, cmd));
                        }
                    }
                }
            }
        } else if !matches!(rtype, Some("CHECKPOINT") | Some("SYSTEM_MESSAGE")) {
            let mut cid_opt: Option<String> = match first_truthy(
                &rec,
                &["tool_call_id", "call_id", "toolCallId", "callId"],
            ) {
                Some(Value::String(s)) => Some(s.clone()),
                _ => None,
            };
            if cid_opt.is_none() {
                let any_truthy_cid =
                    first_truthy(&rec, &["tool_call_id", "call_id", "toolCallId", "callId"])
                        .is_some();
                if !any_truthy_cid {
                    if let Some(Value::String(id_str)) = rec.get("id") {
                        if by_id.contains_key(id_str) {
                            cid_opt = Some(id_str.clone());
                        }
                    }
                }
            }
            if let Some(ref cid) = cid_opt {
                if let Some(meta) = by_id.remove(cid) {
                    handle_tool_result(
                        meta,
                        &rec,
                        si,
                        inc_failures,
                        &mut res,
                        &mut failures_by_key,
                        &mut subagents_by_key,
                        &mut known_subagents,
                        &mut turn_completed,
                    );
                    continue;
                }
            }
            if let Some(meta) = batch.pop_front() {
                handle_tool_result(
                    meta,
                    &rec,
                    si,
                    inc_failures,
                    &mut res,
                    &mut failures_by_key,
                    &mut subagents_by_key,
                    &mut known_subagents,
                    &mut turn_completed,
                );
            }
        }
    }

    if res.found_target && res.target_end_offset > 0 {
        let mut f_back = reader.into_inner();
        res.target_end_digest = anchor_digest(&mut f_back, res.target_end_offset);
    }
    flush_streak(&mut streak, &mut res.entries);
    if res.has_user_input && !delegated_entry_indices.is_empty() {
        let old_entries = std::mem::take(&mut res.entries);
        res.entries = old_entries
            .into_iter()
            .enumerate()
            .filter_map(|(i, e)| {
                if delegated_entry_indices.contains(&i) {
                    None
                } else {
                    Some(e)
                }
            })
            .collect();
    } else if !res.has_user_input && !delegated_prompts.is_empty() {
        res.prompts = delegated_prompts;
        res.is_delegated = true;
    }
    let k_skip = known_subagents.len().saturating_sub(64);
    res.known_subagent_cids = known_subagents
        .into_iter()
        .skip(k_skip)
        .map(|(k, _)| k)
        .collect();
    let f_skip = failures_by_key.len().saturating_sub(5);
    res.failures = failures_by_key.into_iter().skip(f_skip).map(|(_, v)| v).collect();
    let s_skip = subagents_by_key.len().saturating_sub(4);
    res.subagents = subagents_by_key.into_iter().skip(s_skip).map(|(_, v)| v).collect();
    Ok(res)
}

#[allow(dead_code)]
pub fn path_is_within_any(raw: &str, roots: &[PathBuf]) -> bool {
    let _ = (raw, roots);
    false
}
