use regex::Regex;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Instant;

use crate::fsguard::{
    file_identity, is_link, is_reg_nosym, open_rb_nofollow, paths_equal, realpath,
    relative_parts_within, safe_abs_path,
};
use crate::hook::rehydrate::git::GitContext;
use crate::hook::rehydrate::redact::{clean_inline, redact, strip_system_container_tags};
use crate::hook::rehydrate::stream::{format_read_annotation, Segment};
use crate::hook::Abort;
use crate::py::strs::{py_purepath_stem, py_purepath_suffix, py_splitlines, py_strip, u8slice};

pub const BLOCKED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "__pycache__",
    ".ssh",
    ".aws",
    ".gnupg",
    ".kube",
    ".docker",
    ".azure",
    ".pki",
    ".vault",
    ".system_generated",
    "tmp",
    "temp",
];

pub const SENSITIVE_ROOTS: &[&str] = &[
    ".git",
    ".ssh",
    ".aws",
    ".gnupg",
    ".kube",
    ".docker",
    ".azure",
    ".pki",
    ".vault",
    ".system_generated",
];

pub const BLOCKED_NAMES: &[&str] = &[
    ".env",
    ".envrc",
    ".npmrc",
    ".pypirc",
    ".netrc",
    ".git-credentials",
    ".pgpass",
    ".my.cnf",
    ".htpasswd",
    "kubeconfig",
    "token.json",
    "credentials.json",
    "application_default_credentials.json",
    "gcloud_credentials.json",
    "master.key",
    ".vault-token",
    ".bash_history",
    ".zsh_history",
    ".python_history",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    "id_ecdsa_sk",
    "id_ed25519_sk",
];

pub const BLOCKED_EXTS: &[&str] = &[
    ".env",
    ".pem",
    ".key",
    ".p12",
    ".pfx",
    ".ppk",
    ".p8",
    ".gpg",
    ".age",
    ".asc",
    ".jks",
    ".keystore",
    ".kdbx",
    ".crt",
    ".cer",
    ".der",
    ".csr",
    ".ovpn",
    ".tfvars",
    ".tfstate",
];

pub const BINARY_EXTS: &[&str] = &[
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".bmp",
    ".ico",
    ".tiff",
    ".tif",
    ".avif",
    ".mp3",
    ".wav",
    ".flac",
    ".ogg",
    ".aac",
    ".m4a",
    ".mp4",
    ".mov",
    ".avi",
    ".mkv",
    ".webm",
    ".woff",
    ".woff2",
    ".ttf",
    ".otf",
    ".eot",
    ".zip",
    ".tar",
    ".gz",
    ".tgz",
    ".bz2",
    ".xz",
    ".7z",
    ".rar",
    ".asar",
    ".exe",
    ".dll",
    ".so",
    ".dylib",
    ".bin",
    ".dat",
    ".wasm",
    ".class",
    ".jar",
    ".war",
    ".pyc",
    ".pyo",
    ".o",
    ".a",
    ".lib",
    ".obj",
    ".msi",
    ".dmg",
    ".pkg",
    ".deb",
    ".rpm",
    ".apk",
    ".ipa",
    ".iso",
    ".pdf",
    ".doc",
    ".docx",
    ".xls",
    ".xlsx",
    ".ppt",
    ".pptx",
    ".sqlite",
    ".sqlite3",
    ".db",
    ".db-wal",
    ".db-shm",
    ".mdb",
    ".duckdb",
    ".parquet",
    ".pt",
    ".pth",
    ".onnx",
    ".safetensors",
    ".gguf",
    ".ckpt",
    ".pb",
    ".tflite",
    ".h5",
    ".hdf5",
    ".pkl",
    ".pickle",
    ".npy",
    ".npz",
];

const SSH_PREFIXES: &[&str] = &[
    "id_rsa.",
    "id_dsa.",
    "id_ecdsa.",
    "id_ed25519.",
    "id_ecdsa_sk.",
    "id_ed25519_sk.",
];

const SENSITIVE_STEM_PARTS: &[&str] = &[
    "secret",
    "credential",
    "service-account",
    "service_account",
    "firebase-adminsdk",
];

const PLAN_FALLBACK_HEADINGS: &[&str] = &[
    "next steps",
    "next step",
    "blockers",
    "blocker",
    "risks",
    "risk",
    "todo",
    "todos",
    "open items",
    "remaining",
    "remaining tasks",
    "action items",
    "下一步",
    "待办",
    "阻塞",
    "风险",
];

const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const POINTER_PROBE_BYTES: usize = 4096;
const POINTER_SPEC_CAP_BYTES: usize = 65536;

pub type FileSlot = (String, String);
pub type WsFileSlot = (String, String, String);

struct PlanRegexes {
    norm_heading_re: Regex,
    numbered_item_re: Regex,
}

static PLAN_RES: OnceLock<PlanRegexes> = OnceLock::new();

fn plan_res() -> &'static PlanRegexes {
    PLAN_RES.get_or_init(|| PlanRegexes {
        norm_heading_re: Regex::new(r"[^a-z0-9\u{4e00}-\u{9fff} ]+").unwrap(),
        numbered_item_re: Regex::new(r"^\d+\.\s+").unwrap(),
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RestoreFilesMode {
    Off,
    Pointers,
    Full,
}

pub fn restore_files_mode() -> RestoreFilesMode {
    let raw = std::env::var("AGY_REHYDRATE_RESTORE_FILES")
        .unwrap_or_else(|_| "pointers".to_string());
    let norm = py_strip(&raw).to_lowercase();
    match norm.as_str() {
        "0" | "off" | "none" | "false" => RestoreFilesMode::Off,
        "1" | "full" | "body" | "inline" | "true" => RestoreFilesMode::Full,
        _ => RestoreFilesMode::Pointers,
    }
}

pub fn is_sensitive_rel_parts(rel_parts: &[String], name: &str, stem: &str, suffix: &str) -> bool {
    let dp: Vec<String> = rel_parts.iter().map(|p| p.to_lowercase()).collect();
    if dp.iter().any(|p| BLOCKED_DIRS.contains(&p.as_str())) {
        return true;
    }
    if dp.windows(2).any(|w| w[0] == ".config" && w[1] == "gcloud") {
        return true;
    }
    let nm = name.to_lowercase();
    let st = stem.to_lowercase();
    let sfx = suffix.to_lowercase();
    BLOCKED_NAMES.contains(&nm.as_str())
        || nm.starts_with(".env.")
        || nm.contains(".env.")
        || nm.contains(".tfstate")
        || SSH_PREFIXES.iter().any(|p| nm.starts_with(p))
        || SENSITIVE_STEM_PARTS.iter().any(|s| st.contains(s))
        || BLOCKED_EXTS.contains(&sfx.as_str())
}

pub fn is_sensitive_path_str(raw: &str, roots: Option<&[PathBuf]>) -> bool {
    if raw.is_empty() || raw.contains('\0') {
        return true;
    }
    if let Some(rs) = roots {
        if !rs.is_empty() && safe_abs_path(raw) {
            if let Ok(rp) = realpath(Path::new(raw)) {
                for r in rs {
                    if let Some(rel) = relative_parts_within(&rp, r) {
                        let fname = rp.file_name().and_then(|s| s.to_str()).unwrap_or("");
                        let stem = py_purepath_stem(fname);
                        let sfx = py_purepath_suffix(fname);
                        return is_sensitive_rel_parts(
                            &rel[..rel.len().saturating_sub(1)],
                            fname,
                            stem,
                            sfx,
                        );
                    }
                }
            }
        }
    }
    let mut parts: Vec<&str> = py_strip(raw)
        .split(|c| c == '/' || c == '\\')
        .filter(|p| !p.is_empty())
        .collect();
    if parts.is_empty() {
        return true;
    }
    #[cfg(windows)]
    {
        if parts[0].len() == 2 && parts[0].as_bytes()[1] == b':' {
            parts.remove(0);
        }
    }
    if parts.is_empty() {
        return true;
    }
    let leaf = parts[parts.len() - 1];
    let dp: Vec<String> = parts[..parts.len() - 1]
        .iter()
        .map(|p| p.to_lowercase())
        .collect();
    if dp.iter().any(|p| SENSITIVE_ROOTS.contains(&p.as_str()))
        || dp.windows(2).any(|w| w[0] == ".config" && w[1] == "gcloud")
    {
        return true;
    }
    is_sensitive_rel_parts(
        &[],
        leaf,
        py_purepath_stem(leaf),
        py_purepath_suffix(leaf),
    )
}

pub fn display_path_or_redacted(raw_path: &str, roots: Option<&[PathBuf]>) -> String {
    if is_sensitive_path_str(raw_path, roots) {
        return "[redacted-sensitive-path]".to_string();
    }
    if let Some(rs) = roots {
        if !rs.is_empty() && safe_abs_path(raw_path) {
            if let Ok(rp) = realpath(Path::new(raw_path)) {
                for r in rs {
                    if let Some(rel) = relative_parts_within(&rp, r) {
                        return rel.join("/");
                    }
                }
            }
        }
    }
    let norm = raw_path.replace('\\', "/");
    u8slice(&norm, 96).to_string()
}

pub fn is_plan_doc(fname: &str, suffix_low: &str) -> bool {
    let nm = fname.to_lowercase();
    matches!(
        nm.as_str(),
        "plan.md" | "active-plan.md" | "implementation_plan.md"
    ) || (suffix_low == ".md" && nm.contains("plan"))
}

fn first_heading(txt: &str) -> String {
    for line in py_splitlines(txt) {
        let st = py_strip(line);
        if st.starts_with('#') {
            let stripped = py_strip(st.trim_start_matches('#'));
            let h = clean_inline(stripped, 96);
            if !h.is_empty() {
                return h;
            }
        }
    }
    String::new()
}

pub fn summarize_plan_pointer(disp: &str, txt: &str) -> String {
    let safe_disp = clean_inline(disp, 240);
    let h1 = first_heading(txt);
    let mut done_cnt: usize = 0;
    let mut open_total: usize = 0;
    let mut open_items: Vec<String> = Vec::new();
    let mut cur_h2 = String::new();
    let mut active_h2 = String::new();
    let mut fallback_items: Vec<String> = Vec::new();
    let mut in_fallback_sec = false;
    let mut fence_ch: Option<char> = None;
    let mut fence_n: usize = 0;
    let pres = plan_res();

    for line in py_splitlines(txt) {
        let st = py_strip(line);
        if fence_ch.is_none() {
            if st.starts_with("```") {
                let n = st.bytes().take_while(|&b| b == b'`').count();
                if !st[n..].contains('`') {
                    fence_ch = Some('`');
                    fence_n = n;
                    continue;
                }
            }
            if st.starts_with("~~~") {
                let n = st.bytes().take_while(|&b| b == b'~').count();
                fence_ch = Some('~');
                fence_n = n;
                continue;
            }
        } else if let Some(fc) = fence_ch {
            let n = st.chars().take_while(|&c| c == fc).count();
            if n >= fence_n && py_strip(&st[n * fc.len_utf8()..]).is_empty() {
                fence_ch = None;
                fence_n = 0;
            }
            continue;
        }

        if st.starts_with('#') {
            let hashes = st.bytes().take_while(|&b| b == b'#').count();
            if hashes <= 6
                && (st.len() == hashes
                    || st.as_bytes()[hashes] == b' '
                    || st.as_bytes()[hashes] == b'\t')
            {
                let heading_text = py_strip(&st[hashes..]);
                if hashes == 2 {
                    cur_h2 = clean_inline(heading_text, 80);
                    let lowered = heading_text.to_lowercase();
                    let norm_cow = pres.norm_heading_re.replace_all(&lowered, "");
                    let norm_h = py_strip(&norm_cow);
                    in_fallback_sec = PLAN_FALLBACK_HEADINGS.iter().any(|&k| {
                        norm_h == k
                            || (norm_h.starts_with(k)
                                && norm_h.as_bytes().get(k.len()) == Some(&b' '))
                    });
                } else if hashes == 1 {
                    in_fallback_sec = false;
                } else if hashes == 3 && cur_h2.is_empty() {
                    cur_h2 = clean_inline(heading_text, 80);
                }
                continue;
            }
        }

        if st.starts_with("- [x]")
            || st.starts_with("- [X]")
            || st.starts_with("* [x]")
            || st.starts_with("* [X]")
        {
            done_cnt += 1;
        } else if st.starts_with("- [ ]")
            || st.starts_with("* [ ]")
            || st.starts_with("- [/]")
            || st.starts_with("* [/]")
        {
            open_total += 1;
            if active_h2.is_empty() && !cur_h2.is_empty() {
                active_h2 = cur_h2.clone();
            }
            if open_items.len() < 8 {
                let cleaned_item = clean_inline(st, 118);
                if !cleaned_item.is_empty() {
                    open_items.push(cleaned_item);
                }
            }
        } else if in_fallback_sec
            && fallback_items.len() < 8
            && (st.starts_with("- ")
                || st.starts_with("* ")
                || pres.numbered_item_re.is_match(st))
        {
            let cleaned_fb = clean_inline(st, 118);
            if !cleaned_fb.is_empty() {
                fallback_items.push(cleaned_fb);
            }
        }
    }

    let total_boxes = done_cnt + open_total;
    let prog = if total_boxes > 0 {
        format!(" (progress: {}/{} done)", done_cnt, total_boxes)
    } else {
        String::new()
    };
    let head = if h1.is_empty() {
        format!("- `{}`{}", safe_disp, prog)
    } else {
        format!("- `{}` \u{2014} {}{}", safe_disp, h1, prog)
    };
    let mut lines: Vec<String> = vec![head];
    if !active_h2.is_empty() && !open_items.is_empty() {
        lines.push(format!("  Active section: {}", active_h2));
    }
    let items_to_show = if !open_items.is_empty() {
        &open_items
    } else {
        &fallback_items
    };
    for item in items_to_show {
        lines.push(format!("  {}", item));
    }
    if open_total > open_items.len() {
        lines.push(format!(
            "  ... (+{} more open items)",
            open_total - open_items.len()
        ));
    }
    lines.join("\n")
}

fn decode_utf8_incremental_strict(bytes: &[u8], is_final: bool) -> Option<String> {
    match std::str::from_utf8(bytes) {
        Ok(s) => Some(s.to_string()),
        Err(e) => {
            if !is_final && e.error_len().is_none() {
                std::str::from_utf8(&bytes[..e.valid_up_to()])
                    .ok()
                    .map(|s| s.to_string())
            } else {
                None
            }
        }
    }
}

pub fn path_as_posix(p: &Path) -> String {
    let raw = p.to_string_lossy();
    #[cfg(windows)]
    {
        raw.replace('\\', "/")
    }
    #[cfg(not(windows))]
    {
        raw.into_owned()
    }
}

pub fn resolve_workspace_roots(
    payload: &Map<String, Value>,
    deadline: Instant,
) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut raw_roots: Vec<String> = Vec::new();
    match payload.get("workspacePaths") {
        Some(Value::Array(arr)) => {
            for x in arr {
                if let Value::String(s) = x {
                    raw_roots.push(s.clone());
                }
            }
        }
        Some(Value::String(s)) => {
            raw_roots.push(s.clone());
        }
        _ => {}
    }

    if let Ok(allow) = std::env::var("AGY_REHYDRATE_ALLOW_DIRS") {
        let sep = if cfg!(windows) { ';' } else { ':' };
        for x in allow.split(sep) {
            if !py_strip(x).is_empty() {
                raw_roots.push(x.to_string());
            }
        }
    }

    let mut roots: Vec<PathBuf> = Vec::new();
    for raw in &raw_roots {
        if Instant::now() > deadline {
            break;
        }
        let p = Path::new(raw);
        if safe_abs_path(raw) && !is_link(p) && p.is_dir() {
            if let Ok(rp) = realpath(p) {
                let name_low = rp
                    .file_name()
                    .and_then(|s| s.to_str())
                    .map(|s| s.to_lowercase())
                    .unwrap_or_default();
                if !SENSITIVE_ROOTS.contains(&name_low.as_str())
                    && !roots.iter().any(|r| paths_equal(r, &rp))
                {
                    roots.push(rp);
                }
            }
        }
    }

    let mut art_roots: Vec<PathBuf> = Vec::new();
    if let Some(Value::String(raw_art)) = payload.get("artifactDirectoryPath") {
        if !py_strip(raw_art).is_empty()
            && safe_abs_path(raw_art)
            && !is_link(Path::new(raw_art))
            && Path::new(raw_art).is_dir()
        {
            if let Ok(arp) = realpath(Path::new(raw_art)) {
                let name_low = arp
                    .file_name()
                    .and_then(|s| s.to_str())
                    .map(|s| s.to_lowercase())
                    .unwrap_or_default();
                if !SENSITIVE_ROOTS.contains(&name_low.as_str()) {
                    art_roots.push(arp);
                }
            }
        }
    }

    (roots, art_roots)
}

pub fn eligible_files(
    segments: &[Segment],
    payload: &Map<String, Value>,
    do_redact: bool,
    mode: RestoreFilesMode,
    deadline: Instant,
    git_ctx: Option<&GitContext>,
) -> Result<(Vec<FileSlot>, Vec<WsFileSlot>, Vec<WsFileSlot>), Abort> {
    let (roots, art_roots) = resolve_workspace_roots(payload, deadline);
    let mut seen: Vec<PathBuf> = Vec::new();
    let mut specs: Vec<FileSlot> = Vec::new();
    let mut mods: Vec<WsFileSlot> = Vec::new();
    let mut reads: Vec<WsFileSlot> = Vec::new();
    let plan_limit: usize = 2;
    let spec_limit: usize = if mode == RestoreFilesMode::Pointers { 6 } else { 3 };
    let ws_limit: usize = if mode == RestoreFilesMode::Pointers { 8 } else { 3 };

    let mut cut_idx = 0usize;
    for (s_idx, seg) in segments.iter().enumerate() {
        if seg.had_prior_cp {
            cut_idx = s_idx;
        }
    }
    let active_segments = &segments[cut_idx..];

    let mut read_meta_by_real: Vec<(PathBuf, Vec<(i64, i64)>, Vec<String>)> = Vec::new();
    for seg in active_segments {
        for (_, entry) in &seg.read_meta {
            let raw_p = &entry.raw;
            if !safe_abs_path(raw_p) || !is_reg_nosym(Path::new(raw_p)) {
                continue;
            }
            let Ok(rp) = realpath(Path::new(raw_p)) else {
                continue;
            };
            if let Some((_, ranges, tags)) =
                read_meta_by_real.iter_mut().find(|(p, _, _)| paths_equal(p, &rp))
            {
                ranges.extend_from_slice(&entry.ranges);
                for t in &entry.tags {
                    if !tags.contains(t) {
                        tags.push(t.clone());
                    }
                }
            } else {
                read_meta_by_real.push((rp, entry.ranges.clone(), entry.tags.clone()));
            }
        }
    }

    let mut try_add = |raw: &str,
                       specs_ref: &mut Vec<FileSlot>,
                       bucket: &mut Vec<WsFileSlot>,
                       is_reads_bucket: bool,
                       limit: usize,
                       allow_art: bool,
                       tag: &str,
                       annotation: &str|
     -> Result<(), Abort> {
        if (roots.is_empty() && !(allow_art && !art_roots.is_empty()))
            || !safe_abs_path(raw)
            || !is_reg_nosym(Path::new(raw))
            || Instant::now() > deadline
        {
            return Ok(());
        }
        let Ok(rp) = realpath(Path::new(raw)) else {
            return Ok(());
        };
        let mut ws_rel: Option<Vec<String>> = None;
        for r in &roots {
            if let Some(parts) = relative_parts_within(&rp, r) {
                ws_rel = Some(parts);
                break;
            }
        }
        let mut art_rel: Option<Vec<String>> = None;
        if ws_rel.is_none() && allow_art {
            for r in &art_roots {
                if let Some(parts) = relative_parts_within(&rp, r) {
                    art_rel = Some(parts);
                    break;
                }
            }
        }
        let is_from_art = ws_rel.is_none() && art_rel.is_some();
        let Some(parts) = ws_rel.or(art_rel) else {
            return Ok(());
        };
        if seen.iter().any(|s| paths_equal(s, &rp)) {
            return Ok(());
        }

        let fname = rp.file_name().and_then(|s| s.to_str()).unwrap_or("");
        let suffix = py_purepath_suffix(fname).to_lowercase();
        let stem = py_purepath_stem(fname);
        if is_sensitive_rel_parts(
            &parts[..parts.len().saturating_sub(1)],
            fname,
            stem,
            &suffix,
        ) || BINARY_EXTS.contains(&suffix.as_str())
        {
            return Ok(());
        }

        let is_plan = is_plan_doc(fname, &suffix);
        let upper_name = fname.to_uppercase();
        let is_spec = upper_name == "SKILL.MD"
            || (suffix == ".md" && (upper_name.contains("SPEC") || upper_name.contains("PLAN")));
        if is_from_art && !(is_plan || is_spec) {
            return Ok(());
        }
        let is_spec_or_plan = is_spec || is_plan;
        if is_spec_or_plan {
            if specs_ref.len() >= spec_limit {
                return Ok(());
            }
        } else if bucket.len() >= limit {
            return Ok(());
        }

        let disp = if is_from_art {
            path_as_posix(&rp)
        } else {
            parts.join("/")
        };

        if mode == RestoreFilesMode::Pointers && !is_spec_or_plan {
            let Ok(mut f) = open_rb_nofollow(&rp) else {
                return Ok(());
            };
            let Ok(id) = file_identity(&f) else {
                return Ok(());
            };
            if id.size > MAX_FILE_BYTES {
                return Ok(());
            }
            let mut head = Vec::new();
            if f.by_ref()
                .take(POINTER_PROBE_BYTES as u64)
                .read_to_end(&mut head)
                .is_err()
            {
                return Ok(());
            }
            if head.contains(&0u8) {
                return Ok(());
            }
            if decode_utf8_incremental_strict(&head, id.size <= POINTER_PROBE_BYTES as u64)
                .is_none()
            {
                return Ok(());
            }
            seen.push(rp.clone());
            let mut extra = annotation.to_string();
            if extra.is_empty() && is_reads_bucket {
                if let Some((_, ranges, tags)) =
                    read_meta_by_real.iter().find(|(p, _, _)| paths_equal(p, &rp))
                {
                    extra = format_read_annotation(ranges, tags);
                }
            }
            let final_tag = if !tag.is_empty() {
                tag.to_string()
            } else {
                extra
            };
            bucket.push((disp, String::new(), final_tag));
            return Ok(());
        }

        let read_cap: usize = if mode == RestoreFilesMode::Pointers {
            POINTER_SPEC_CAP_BYTES
        } else {
            MAX_FILE_BYTES as usize
        };
        let Ok(mut f) = open_rb_nofollow(&rp) else {
            return Ok(());
        };
        let Ok(id) = file_identity(&f) else {
            return Ok(());
        };
        if id.size > MAX_FILE_BYTES {
            return Ok(());
        }
        let mut buf = Vec::new();
        if f.by_ref()
            .take((read_cap as u64) + 1)
            .read_to_end(&mut buf)
            .is_err()
        {
            return Ok(());
        }
        if (mode != RestoreFilesMode::Pointers && (buf.len() as u64) > MAX_FILE_BYTES)
            || buf.contains(&0u8)
        {
            return Ok(());
        }
        let slice_len = buf.len().min(read_cap);
        let decoded_opt = if mode == RestoreFilesMode::Pointers {
            decode_utf8_incremental_strict(&buf[..slice_len], buf.len() <= read_cap)
        } else {
            std::str::from_utf8(&buf[..slice_len])
                .ok()
                .map(|s| s.to_string())
        };
        let Some(txt) = decoded_opt else {
            return Ok(());
        };
        let clean_txt = strip_system_container_tags(&if do_redact { redact(&txt)? } else { txt });
        seen.push(rp);
        if mode == RestoreFilesMode::Pointers {
            let summary = if is_plan {
                summarize_plan_pointer(&disp, &clean_txt)
            } else {
                let h1 = first_heading(&clean_txt);
                let safe_disp = clean_inline(&disp, 240);
                if h1.is_empty() {
                    format!("- `{}`", safe_disp)
                } else {
                    format!("- `{}` \u{2014} {}", safe_disp, h1)
                }
            };
            specs_ref.push((disp, summary));
        } else if is_spec_or_plan {
            specs_ref.push((disp, clean_txt));
        } else {
            bucket.push((disp, clean_txt, tag.to_string()));
        }
        Ok(())
    };

    if mode == RestoreFilesMode::Pointers {
        let mut probes: Vec<PathBuf> = Vec::new();
        for wr in &roots {
            probes.push(wr.join(".agents").join("active-plan.md"));
            probes.push(wr.join("PLAN.md"));
        }
        for ar in &art_roots {
            probes.push(ar.join("PLAN.md"));
            probes.push(ar.join("implementation_plan.md"));
        }
        let mut dummy_bucket: Vec<WsFileSlot> = Vec::new();
        for probe in &probes {
            if specs.len() >= plan_limit {
                break;
            }
            if is_reg_nosym(probe) {
                if let Some(raw_s) = probe.to_str() {
                    try_add(raw_s, &mut specs, &mut dummy_bucket, false, plan_limit, true, "", "")?;
                }
            }
        }
    }

    let all_mods: Vec<&str> = active_segments
        .iter()
        .flat_map(|s| s.mods.iter().map(|x| x.as_str()))
        .collect();

    if let (Some(gctx), RestoreFilesMode::Pointers) = (git_ctx, mode) {
        let mut seen_deleted: HashSet<String> = HashSet::new();
        for (rel_posix, gkind) in &gctx.dirty_order {
            let stat_s = match gctx.diff_stats.get(rel_posix) {
                Some(st) => format!(" ({})", st),
                None => String::new(),
            };
            if gkind == "deleted" {
                let leaf = rel_posix.rsplit('/').next().unwrap_or(rel_posix);
                let sfx = py_purepath_suffix(leaf).to_lowercase();
                if mods.len() < ws_limit
                    && !seen_deleted.contains(rel_posix)
                    && !BINARY_EXTS.contains(&sfx.as_str())
                {
                    seen_deleted.insert(rel_posix.clone());
                    mods.push((
                        rel_posix.clone(),
                        String::new(),
                        format!("deleted|{}", stat_s),
                    ));
                }
                continue;
            }
            let cand = gctx.ws_root.join(rel_posix);
            if let Some(cand_s) = cand.to_str() {
                let t = format!("{}|{}", gkind, stat_s);
                try_add(cand_s, &mut specs, &mut mods, false, ws_limit, false, &t, "")?;
            }
        }
        for raw in all_mods.into_iter().rev() {
            if safe_abs_path(raw) && is_reg_nosym(Path::new(raw)) {
                if let Ok(rp) = realpath(Path::new(raw)) {
                    let is_committed = relative_parts_within(&rp, &gctx.ws_root)
                        .map(|parts| !gctx.dirty_map.contains_key(&parts.join("/")))
                        .unwrap_or(false);
                    let tag = if is_committed {
                        "committed-mod|"
                    } else {
                        "modified|"
                    };
                    try_add(raw, &mut specs, &mut mods, false, ws_limit, true, tag, "")?;
                }
            }
        }
    } else {
        let allow_art = mode == RestoreFilesMode::Pointers;
        for raw in all_mods.into_iter().rev() {
            try_add(raw, &mut specs, &mut mods, false, ws_limit, allow_art, "modified|", "")?;
        }
    }

    let allow_art_reads = mode == RestoreFilesMode::Pointers;
    let all_reads: Vec<&str> = active_segments
        .iter()
        .flat_map(|s| s.reads.iter().map(|x| x.as_str()))
        .collect();
    for raw in all_reads.into_iter().rev() {
        try_add(raw, &mut specs, &mut reads, true, ws_limit, allow_art_reads, "", "")?;
    }

    Ok((specs, mods, reads))
}
