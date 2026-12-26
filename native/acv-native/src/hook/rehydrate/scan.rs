use blake2::digest::{Update, VariableOutput};
use blake2::Blake2sVar;
use regex::Regex;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::OnceLock;
use std::time::Instant;

use crate::fsguard::{file_identity, is_reg_nosym, open_rb_nofollow};
use crate::hook::rehydrate::redact::{redact, strip_system_container_tags};
use crate::hook::rehydrate::stream::{extract_delegated_task_messages, extract_text};
use crate::hook::Abort;
use crate::py::json::{parse_json_py, py_truthy, strict_int};
use crate::py::strs::{py_bytes_splitlines, py_strip, u8len};

pub const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;
pub const DEADLINE_CHECK_BYTES: usize = 64 * 1024;

struct ScanRegexes {
    native_subagents_re: Regex,
    meta_re: Regex,
    req_re: Regex,
}

static SCAN_RES: OnceLock<ScanRegexes> = OnceLock::new();

fn scan_res() -> &'static ScanRegexes {
    SCAN_RES.get_or_init(|| ScanRegexes {
        native_subagents_re: Regex::new(r"(?m)^#\s+Subagents\b").unwrap(),
        meta_re: Regex::new(r"(?s)<ADDITIONAL_METADATA>.*?</ADDITIONAL_METADATA>").unwrap(),
        req_re: Regex::new(r"(?s)<USER_REQUEST>(.*?)</USER_REQUEST>").unwrap(),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BoundedLineRead {
    Eof,
    Incomplete { bytes_read: u64 },
    Line { bytes_read: u64, truncated: bool },
    TimedOut { bytes_read: u64 },
}

pub fn read_bounded_line<R: BufRead>(
    reader: &mut R,
    out: &mut Vec<u8>,
    max_line_bytes: usize,
    deadline: Instant,
) -> Result<BoundedLineRead, Abort> {
    out.clear();
    let mut bytes_read: u64 = 0;
    let mut since_check: usize = 0;
    let mut truncated = false;
    let mut found_nl = false;

    loop {
        if since_check >= DEADLINE_CHECK_BYTES {
            since_check = 0;
            if Instant::now() > deadline {
                return Ok(BoundedLineRead::TimedOut { bytes_read });
            }
        }
        let avail = reader.fill_buf().map_err(|_| Abort)?;
        if avail.is_empty() {
            break;
        }
        let take = match avail.iter().position(|&b| b == b'\n') {
            Some(pos) => {
                found_nl = true;
                pos + 1
            }
            None => avail.len(),
        };
        if !truncated {
            if out.len().saturating_add(take) <= max_line_bytes {
                out.extend_from_slice(&avail[..take]);
            } else {
                truncated = true;
                out.clear();
                if out.capacity() > DEADLINE_CHECK_BYTES {
                    out.shrink_to(DEADLINE_CHECK_BYTES);
                }
            }
        }
        reader.consume(take);
        bytes_read = bytes_read.saturating_add(take as u64);
        since_check = since_check.saturating_add(take);
        if found_nl {
            return Ok(BoundedLineRead::Line {
                bytes_read,
                truncated,
            });
        }
    }

    if bytes_read == 0 {
        Ok(BoundedLineRead::Eof)
    } else {
        Ok(BoundedLineRead::Incomplete { bytes_read })
    }
}

fn blake2s_hex(data: &[u8], digest_size: usize) -> String {
    let mut hasher = Blake2sVar::new(digest_size).expect("valid blake2s digest_size");
    hasher.update(data);
    let mut out = vec![0u8; digest_size];
    hasher.finalize_variable(&mut out).expect("finalize blake2s");
    let mut hex = String::with_capacity(digest_size * 2);
    for b in out {
        hex.push_str(&format!("{:02x}", b));
    }
    hex
}

pub fn cp_uid(step: i64, created_at: Option<&Value>) -> String {
    let cat = match created_at {
        Some(Value::String(s)) => s.as_str(),
        _ => "",
    };
    let input = format!("{}|{}", step, cat);
    blake2s_hex(input.as_bytes(), 6)
}

pub fn find_step_index_hint(line: &[u8]) -> Option<i64> {
    const NEEDLE: &[u8] = b"\"step_index\"";
    let mut pos = 0usize;
    while pos + NEEDLE.len() <= line.len() {
        let rel = line[pos..]
            .windows(NEEDLE.len())
            .position(|w| w == NEEDLE)?;
        let idx = pos + rel;
        if idx > 0 && line[idx - 1] == b'\\' {
            pos = idx + 1;
            continue;
        }
        let mut cur = idx + NEEDLE.len();
        while cur < line.len() && is_py_bytes_ws(line[cur]) {
            cur += 1;
        }
        if cur >= line.len() || line[cur] != b':' {
            pos = idx + 1;
            continue;
        }
        cur += 1;
        while cur < line.len() && is_py_bytes_ws(line[cur]) {
            cur += 1;
        }
        if cur >= line.len() {
            return None;
        }
        let num_start = cur;
        if line[cur] == b'-' {
            cur += 1;
        }
        let digit_start = cur;
        while cur < line.len() && line[cur].is_ascii_digit() {
            cur += 1;
        }
        if cur > digit_start {
            let num_str = std::str::from_utf8(&line[num_start..cur]).ok()?;
            return num_str.parse::<i64>().ok();
        }
        pos = idx + 1;
    }
    None
}

#[inline]
fn is_py_bytes_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r' | 0x0b | 0x0c)
}

#[inline]
pub fn bytes_contains(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() {
        return true;
    }
    if needle.len() > haystack.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

pub fn anchor_digest(f: &mut File, offset: u64) -> String {
    if offset == 0 {
        return String::new();
    }
    if offset <= 65_536 {
        if f.seek(SeekFrom::Start(0)).is_err() {
            return String::new();
        }
        let mut buf = vec![0u8; offset as usize];
        let Ok(n) = read_up_to(f, &mut buf) else {
            return String::new();
        };
        if n as u64 == offset && buf.last() == Some(&b'\n') {
            return blake2s_hex(&buf, 16);
        }
        return String::new();
    }
    if f.seek(SeekFrom::Start(0)).is_err() {
        return String::new();
    }
    let mut head = vec![0u8; 32_768];
    let Ok(nh) = read_up_to(f, &mut head) else {
        return String::new();
    };
    if nh != 32_768 {
        return String::new();
    }
    if f.seek(SeekFrom::Start(offset - 32_768)).is_err() {
        return String::new();
    }
    let mut tail = vec![0u8; 32_768];
    let Ok(nt) = read_up_to(f, &mut tail) else {
        return String::new();
    };
    if nt != 32_768 || tail.last() != Some(&b'\n') {
        return String::new();
    }
    let off_str = offset.to_string();
    let mut combined = Vec::with_capacity(32_768 * 2 + 2 + off_str.len());
    combined.extend_from_slice(&head);
    combined.push(b'|');
    combined.extend_from_slice(off_str.as_bytes());
    combined.push(b'|');
    combined.extend_from_slice(&tail);
    blake2s_hex(&combined, 16)
}

fn read_up_to(f: &mut File, buf: &mut [u8]) -> std::io::Result<usize> {
    let mut total = 0usize;
    while total < buf.len() {
        let n = f.read(&mut buf[total..])?;
        if n == 0 {
            break;
        }
        total += n;
    }
    Ok(total)
}

pub fn parse_tok(tok: Option<&Value>) -> Result<Option<(i64, String)>, Abort> {
    let Some(Value::String(s)) = tok else {
        return Ok(None);
    };
    let Some((a, b)) = s.split_once(':') else {
        return Ok(None);
    };
    let stripped = a.trim_start_matches('-');
    if !stripped.is_empty() && stripped.chars().all(|c| c.is_ascii_digit()) {
        match a.parse::<i64>() {
            Ok(v) => return Ok(Some((v, b.to_string()))),
            Err(_) => return Err(Abort),
        }
    }
    if !stripped.is_empty() && stripped.chars().all(|c| c.is_numeric()) {
        return Err(Abort);
    }
    Ok(None)
}

pub fn extract_cp_text(rec: &Map<String, Value>) -> String {
    for key in ["content", "summary", "checkpointSummary", "checkpoint_summary"] {
        let val = rec.get(key);
        let txt = extract_text(val);
        if !txt.is_empty() {
            return txt;
        }
        if let Some(Value::Object(map)) = val {
            for sk in ["summary", "message", "text"] {
                if let Some(Value::String(sv)) = map.get(sk) {
                    if !py_strip(sv).is_empty() {
                        return sv.clone();
                    }
                }
            }
        }
    }
    String::new()
}

pub fn detect_native_summary(cp_text: &str) -> (bool, bool, usize) {
    if cp_text.is_empty() {
        return (false, false, 0);
    }
    let nbytes = u8len(cp_text);
    let has_user_reqs = cp_text.contains("# User Requests")
        && (cp_text.contains("<CONTEXT_SUMMARY>") || cp_text.contains("## "));
    let has_subagents = scan_res().native_subagents_re.is_match(cp_text);
    (has_user_reqs, has_subagents, nbytes)
}

pub fn best_state_cp_tok(state: &Map<String, Value>) -> Result<Option<(i64, String)>, Abort> {
    let mut best: Option<(i64, String)> = None;
    for key in ["latest_cp_token", "pending_cp_token", "done_cp_token"] {
        if let Some(parsed) = parse_tok(state.get(key))? {
            if best.as_ref().map(|b| parsed.0 > b.0).unwrap_or(true) {
                best = Some(parsed);
            }
        }
    }
    Ok(best)
}

#[derive(Debug, Clone)]
pub struct ScanResult {
    pub timed_out: bool,
    pub latest_cp: Option<i64>,
    pub latest_uid: String,
    pub latest_cp_t_offset: u64,
    pub native_has_reqs: bool,
    pub native_has_subagents: bool,
    pub native_summary_bytes: usize,
    pub max_step: i64,
    pub offset: u64,
    pub ino: u64,
    pub dev: u64,
    pub mtime_ns: i64,
    pub digest: String,
}

fn first_truthy_state<'a>(state: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    for k in keys {
        if let Some(v) = state.get(*k) {
            if py_truthy(v) {
                return Some(v);
            }
        }
    }
    None
}

pub fn value_eq_u64(v: Option<&Value>, target: u64) -> bool {
    match v {
        Some(Value::Number(n)) => n
            .as_u64()
            .map(|u| u == target)
            .or_else(|| n.as_i64().map(|i| i >= 0 && i as u64 == target))
            .unwrap_or(false),
        _ => false,
    }
}

pub fn scan_transcript(
    t_path: &Path,
    state: &Map<String, Value>,
    deadline: Instant,
) -> Result<ScanResult, Abort> {
    let mut f = open_rb_nofollow(t_path).map_err(|_| Abort)?;
    let st = file_identity(&f).map_err(|_| Abort)?;

    let c_off = strict_int(state.get("checked_offset"));
    let c_dig_val = first_truthy_state(state, &["checked_digest", "checked_anchor"]);
    let c_dig_str = match c_dig_val {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        _ => None,
    };

    let prev_tok = best_state_cp_tok(state)?;

    let state_max_step = strict_int(state.get("max_step"));
    let can_resume = c_off.map(|o| o > 0 && st.size >= o as u64).unwrap_or(false)
        && value_eq_u64(state.get("checked_ino"), st.ino)
        && value_eq_u64(state.get("checked_dev"), st.dev)
        && c_dig_str.is_some()
        && (prev_tok.is_some() || state_max_step.is_some());

    let mut start: u64 = 0;
    if can_resume {
        let off_u64 = c_off.unwrap() as u64;
        if let Some(ref dig) = c_dig_str {
            if anchor_digest(&mut f, off_u64) == *dig {
                start = off_u64;
            }
        }
    }

    let (mut latest_cp, mut latest_uid) = if start > 0 {
        match prev_tok {
            Some((cp, uid)) => (Some(cp), uid),
            None => (None, String::new()),
        }
    } else {
        (None, String::new())
    };
    let mut latest_cp_t_offset = if start > 0 {
        strict_int(state.get("latest_cp_t_offset"))
            .filter(|&v| v > 0)
            .map(|v| v as u64)
            .unwrap_or(0)
    } else {
        0
    };
    let mut native_has_reqs = start > 0
        && state
            .get("latest_cp_native_has_reqs")
            .map(py_truthy)
            .unwrap_or(false);
    let mut native_has_subagents = start > 0
        && state
            .get("latest_cp_native_has_subagents")
            .map(py_truthy)
            .unwrap_or(false);
    let mut native_summary_bytes = if start > 0 {
        strict_int(state.get("latest_cp_native_summary_bytes"))
            .filter(|&v| v > 0)
            .map(|v| v as usize)
            .unwrap_or(0)
    } else {
        0
    };
    let mut max_step = if start > 0 {
        state_max_step.unwrap_or(-1)
    } else {
        -1
    };

    f.seek(SeekFrom::Start(start)).map_err(|_| Abort)?;
    let mut reader = BufReader::new(f);
    let mut off = start;
    let mut lines: u64 = 0;
    let mut bytes_chk: usize = 0;
    let mut line = Vec::new();

    loop {
        if (lines & 63) == 0 || bytes_chk >= DEADLINE_CHECK_BYTES {
            bytes_chk = 0;
            if Instant::now() > deadline {
                let mut f_back = reader.into_inner();
                let dig = if start > 0 && off == start {
                    c_dig_str.clone().unwrap_or_default()
                } else {
                    anchor_digest(&mut f_back, off)
                };
                return Ok(ScanResult {
                    timed_out: true,
                    latest_cp,
                    latest_uid,
                    latest_cp_t_offset,
                    native_has_reqs,
                    native_has_subagents,
                    native_summary_bytes,
                    max_step,
                    offset: off,
                    ino: st.ino,
                    dev: st.dev,
                    mtime_ns: st.mtime_ns,
                    digest: dig,
                });
            }
        }
        match read_bounded_line(&mut reader, &mut line, MAX_LINE_BYTES, deadline)? {
            BoundedLineRead::Eof | BoundedLineRead::Incomplete { .. } => break,
            BoundedLineRead::TimedOut { .. } => {
                let mut f_back = reader.into_inner();
                let dig = if start > 0 && off == start {
                    c_dig_str.clone().unwrap_or_default()
                } else {
                    anchor_digest(&mut f_back, off)
                };
                return Ok(ScanResult {
                    timed_out: true,
                    latest_cp,
                    latest_uid,
                    latest_cp_t_offset,
                    native_has_reqs,
                    native_has_subagents,
                    native_summary_bytes,
                    max_step,
                    offset: off,
                    ino: st.ino,
                    dev: st.dev,
                    mtime_ns: st.mtime_ns,
                    digest: dig,
                });
            }
            BoundedLineRead::Line {
                bytes_read,
                truncated,
            } => {
                lines += 1;
                off = off.saturating_add(bytes_read);
                bytes_chk = bytes_chk
                    .saturating_add(bytes_read.min(DEADLINE_CHECK_BYTES as u64) as usize);
                if truncated {
                    continue;
                }
            }
        }

        if let Some(si_hint) = find_step_index_hint(&line) {
            if si_hint > max_step {
                max_step = si_hint;
            }
        }
        if bytes_contains(&line, b"\"CHECKPOINT\"") {
            let line_str = String::from_utf8_lossy(&line);
            if let Ok(Value::Object(rec)) = parse_json_py(&line_str) {
                if let Some(si) = strict_int(rec.get("step_index")) {
                    if si > max_step {
                        max_step = si;
                    }
                    if matches!(rec.get("type"), Some(Value::String(t)) if t == "CHECKPOINT") {
                        latest_cp = Some(si);
                        latest_uid = cp_uid(si, rec.get("created_at"));
                        latest_cp_t_offset = off;
                        let (nhr, nhs, nsb) = detect_native_summary(&extract_cp_text(&rec));
                        native_has_reqs = nhr;
                        native_has_subagents = nhs;
                        native_summary_bytes = nsb;
                    }
                }
            }
        }
    }

    let mut f_back = reader.into_inner();
    let dig = if start > 0 && off == start {
        c_dig_str.unwrap_or_default()
    } else {
        anchor_digest(&mut f_back, off)
    };
    Ok(ScanResult {
        timed_out: false,
        latest_cp,
        latest_uid,
        latest_cp_t_offset,
        native_has_reqs,
        native_has_subagents,
        native_summary_bytes,
        max_step,
        offset: off,
        ino: st.ino,
        dev: st.dev,
        mtime_ns: st.mtime_ns,
        digest: dig,
    })
}

#[derive(Debug, Clone)]
pub struct TailCheckpoint {
    pub cp: Option<i64>,
    pub uid: String,
    pub cp_end_offset: u64,
    pub max_step: i64,
    pub ino: u64,
    pub dev: u64,
    pub mtime_ns: i64,
    pub cp_end_digest: String,
}

impl TailCheckpoint {
    pub fn empty() -> Self {
        Self {
            cp: None,
            uid: String::new(),
            cp_end_offset: 0,
            max_step: -1,
            ino: 0,
            dev: 0,
            mtime_ns: 0,
            cp_end_digest: String::new(),
        }
    }
}

pub fn peek_tail_checkpoint(t_path: &Path) -> TailCheckpoint {
    if !is_reg_nosym(t_path) {
        return TailCheckpoint::empty();
    }
    let Ok(mut f) = open_rb_nofollow(t_path) else {
        return TailCheckpoint::empty();
    };
    let Ok(st) = file_identity(&f) else {
        return TailCheckpoint::empty();
    };
    let size = st.size;
    let tail_sz = size.min(65_536);
    if tail_sz == 0 {
        return TailCheckpoint::empty();
    }
    let base_off = size - tail_sz;
    if base_off > 0 && f.seek(SeekFrom::Start(base_off)).is_err() {
        return TailCheckpoint::empty();
    }
    let mut raw = vec![0u8; tail_sz as usize];
    let Ok(n) = read_up_to(&mut f, &mut raw) else {
        return TailCheckpoint::empty();
    };
    raw.truncate(n);
    let mut cur_off = base_off;
    let mut slice: &[u8] = &raw;
    if base_off > 0 {
        let Some(nl) = slice.iter().position(|&b| b == b'\n') else {
            return TailCheckpoint::empty();
        };
        cur_off += (nl as u64) + 1;
        slice = &slice[nl + 1..];
    }

    let mut cp_si: Option<i64> = None;
    let mut cp_uid_v = String::new();
    let mut cp_end_off: u64 = 0;
    let mut max_step: i64 = -1;

    let mut pos = 0usize;
    while pos < slice.len() {
        let Some(rel_nl) = slice[pos..].iter().position(|&b| b == b'\n') else {
            break;
        };
        let line = &slice[pos..pos + rel_nl + 1];
        pos += rel_nl + 1;
        cur_off += line.len() as u64;
        if let Some(h) = find_step_index_hint(line) {
            if h > max_step {
                max_step = h;
            }
        }
        if !bytes_contains(line, b"\"CHECKPOINT\"") {
            continue;
        }
        let line_str = String::from_utf8_lossy(line);
        if let Ok(Value::Object(rec)) = parse_json_py(&line_str) {
            if matches!(rec.get("type"), Some(Value::String(t)) if t == "CHECKPOINT") {
                if let Some(si) = strict_int(rec.get("step_index")) {
                    if si > max_step {
                        max_step = si;
                    }
                    cp_si = Some(si);
                    cp_uid_v = cp_uid(si, rec.get("created_at"));
                    cp_end_off = cur_off;
                }
            }
        }
    }

    let cp_end_digest = if cp_end_off > 0 {
        anchor_digest(&mut f, cp_end_off)
    } else {
        String::new()
    };

    TailCheckpoint {
        cp: cp_si,
        uid: cp_uid_v,
        cp_end_offset: cp_end_off,
        max_step,
        ino: st.ino,
        dev: st.dev,
        mtime_ns: st.mtime_ns,
        cp_end_digest,
    }
}

pub fn read_tail_latest_user_prompt(
    t_path: &Path,
    self_cid: &str,
    own_subagent_cids: &HashSet<String>,
    session_has_user_input: bool,
) -> (String, bool) {
    if !is_reg_nosym(t_path) {
        return (String::new(), false);
    }
    let Ok(mut f) = open_rb_nofollow(t_path) else {
        return (String::new(), false);
    };
    let Ok(st) = file_identity(&f) else {
        return (String::new(), false);
    };
    let size = st.size;
    let tail_sz = size.min(65_536);
    if tail_sz == 0 {
        return (String::new(), false);
    }
    if size > tail_sz && f.seek(SeekFrom::Start(size - tail_sz)).is_err() {
        return (String::new(), false);
    }
    let mut raw = vec![0u8; tail_sz as usize];
    let Ok(n) = read_up_to(&mut f, &mut raw) else {
        return (String::new(), false);
    };
    raw.truncate(n);
    let mut slice: &[u8] = &raw;
    if size > tail_sz {
        if let Some(nl) = slice.iter().position(|&b| b == b'\n') {
            slice = &slice[nl + 1..];
        } else {
            return (String::new(), false);
        }
    }
    let sres = scan_res();
    let mut delegated_fallback = String::new();
    for line in py_bytes_splitlines(slice).into_iter().rev() {
        let has_u = bytes_contains(line, b"\"USER_INPUT\"");
        let has_s = !session_has_user_input
            && delegated_fallback.is_empty()
            && bytes_contains(line, b"\"SYSTEM_MESSAGE\"")
            && bytes_contains(line, b"[Message]");
        if !(has_u || has_s) {
            continue;
        }
        let line_str = String::from_utf8_lossy(line);
        let Ok(Value::Object(rec)) = parse_json_py(&line_str) else {
            continue;
        };
        let rtype = match rec.get("type") {
            Some(Value::String(t)) => t.as_str(),
            _ => continue,
        };
        if rtype == "USER_INPUT" {
            let raw_txt = extract_text(rec.get("content"));
            let mut txt = sres.meta_re.replace_all(&raw_txt, "").into_owned();
            if let Some(caps) = sres.req_re.captures(&txt) {
                if let Some(m1) = caps.get(1) {
                    txt = m1.as_str().to_string();
                }
            }
            if let Ok(red) = redact(py_strip(&txt)) {
                let cleaned = strip_system_container_tags(&red);
                let trimmed = py_strip(&cleaned);
                if !trimmed.is_empty() {
                    return (trimmed.to_string(), false);
                }
            }
        } else if rtype == "SYSTEM_MESSAGE"
            && !session_has_user_input
            && delegated_fallback.is_empty()
        {
            if let Ok(delegs) = extract_delegated_task_messages(
                &extract_text(rec.get("content")),
                own_subagent_cids,
                self_cid,
            ) {
                if let Some((_, last_body)) = delegs.into_iter().last() {
                    delegated_fallback = last_body;
                }
            }
        }
    }
    if !delegated_fallback.is_empty() {
        (delegated_fallback, true)
    } else {
        (String::new(), false)
    }
}
