use regex::Regex;
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use crate::fsguard::{
    is_link, is_reg_nosym, open_rb_nofollow, paths_equal, realpath, relative_parts_within,
};
use crate::hook::rehydrate::files::{
    is_plan_doc, is_sensitive_rel_parts, BINARY_EXTS, BLOCKED_DIRS,
};
use crate::hook::rehydrate::redact::redact;
use crate::hook::rehydrate::stream::{norm_path_key, Segment};
use crate::py::int::env_flag;
use crate::py::strs::{py_purepath_stem, py_purepath_suffix, py_splitlines, py_strip, u8slice};

pub const GIT_SAFE_PREFIX: &[&str] = &[
    "--no-optional-locks",
    "--literal-pathspecs",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
    "-c",
    "diff.external=",
    "-c",
    "core.hooksPath=",
];

static BRANCH_CLEAN_RE: OnceLock<Regex> = OnceLock::new();

fn branch_clean_re() -> &'static Regex {
    BRANCH_CLEAN_RE.get_or_init(|| Regex::new(r"[\r\n`]+").unwrap())
}

#[derive(Debug, Clone)]
pub struct GitContext {
    pub branch: String,
    pub head: String,
    pub dirty_map: HashMap<String, String>,
    pub dirty_order: Vec<(String, String)>,
    pub dirty_total: usize,
    pub diff_stats: HashMap<String, String>,
    pub ws_root: PathBuf,
}

fn is_path_within_or_eq(cand: &Path, root: &Path) -> bool {
    paths_equal(cand, root) || relative_parts_within(cand, root).is_some()
}

pub fn find_git_top(root: &Path) -> Option<PathBuf> {
    let mut cur = root.to_path_buf();
    for _ in 0..16 {
        let marker = cur.join(".git");
        let meta = match fs::symlink_metadata(&marker) {
            Ok(m) => Some(m),
            Err(_) => None,
        };
        if let Some(m) = meta {
            if !is_link(&marker) {
                if m.file_type().is_file() {
                    if !is_reg_nosym(&marker) {
                        return None;
                    }
                    let Ok(mut mf) = open_rb_nofollow(&marker) else {
                        return None;
                    };
                    let mut raw = Vec::new();
                    if mf.by_ref().take(4096).read_to_end(&mut raw).is_err() {
                        return None;
                    }
                    if raw.contains(&0u8) {
                        return None;
                    }
                    let decoded = String::from_utf8_lossy(&raw);
                    let trimmed_bom = decoded.trim_start_matches('\u{feff}');
                    let first_line = py_splitlines(trimmed_bom)
                        .into_iter()
                        .next()
                        .map(py_strip)
                        .unwrap_or("");
                    if first_line.len() >= 7
                        && first_line[..7].eq_ignore_ascii_case("gitdir:")
                    {
                        let target = py_strip(&first_line[7..])
                            .trim_matches('"')
                            .trim_matches('\'');
                        if target.is_empty()
                            || target.contains('\0')
                            || target.starts_with("\\\\")
                            || target.starts_with("//")
                        {
                            return None;
                        }
                    } else {
                        return None;
                    }
                }
                return realpath(&cur).ok();
            }
        }
        let Some(parent) = cur.parent() else {
            break;
        };
        if parent == cur {
            break;
        }
        cur = parent.to_path_buf();
    }
    None
}

fn find_git_in_dir(dir: &Path) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let pathext = std::env::var("PATHEXT")
            .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
        let mut exts: Vec<String> = Vec::new();
        for ext in pathext.split(';') {
            let e = py_strip(ext);
            if !e.is_empty() {
                exts.push(e.to_lowercase());
            }
        }
        if !exts.iter().any(|e| e == ".exe") {
            exts.insert(0, ".exe".to_string());
        }
        for ext in &exts {
            let cand = dir.join(format!("git{}", ext));
            if cand.is_file() {
                return Some(cand);
            }
        }
        let plain = dir.join("git");
        if plain.is_file() {
            return Some(plain);
        }
        None
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let cand = dir.join("git");
        if let Ok(meta) = fs::metadata(&cand) {
            if meta.is_file() && (meta.permissions().mode() & 0o111) != 0 {
                return Some(cand);
            }
        }
        None
    }
}

pub fn resolve_safe_git_exe(blocked_roots: &[PathBuf]) -> Option<PathBuf> {
    let raw_path = std::env::var("PATH").ok()?;
    if py_strip(&raw_path).is_empty() {
        return None;
    }
    let sep = if cfg!(windows) { ';' } else { ':' };
    let mut blocked_real: Vec<PathBuf> = Vec::with_capacity(blocked_roots.len());
    for r in blocked_roots {
        if let Ok(rr) = realpath(r) {
            blocked_real.push(rr);
        } else {
            blocked_real.push(r.clone());
        }
    }

    let mut found: Option<PathBuf> = None;
    for entry in raw_path.split(sep) {
        let e = py_strip(entry).trim_matches('"');
        if e.is_empty()
            || e == "."
            || e == "./"
            || e == ".\\"
            || e.starts_with("\\\\")
            || e.starts_with("//")
        {
            continue;
        }
        let dir = Path::new(e);
        if let Some(exe) = find_git_in_dir(dir) {
            found = Some(exe);
            break;
        }
    }

    let exe = found?;
    let exe_str = exe.to_string_lossy();
    if exe_str.starts_with("\\\\") || exe_str.starts_with("//") {
        return None;
    }
    let Ok(p_real) = realpath(&exe) else {
        return None;
    };
    for r_real in &blocked_real {
        if is_path_within_or_eq(&p_real, r_real) || is_path_within_or_eq(&exe, r_real) {
            return None;
        }
    }
    Some(exe)
}

fn safe_git_cwd(safe_cwd: Option<&Path>, blocked_roots: &[PathBuf]) -> Option<PathBuf> {
    let mut cands: Vec<PathBuf> = Vec::new();
    if let Some(sc) = safe_cwd {
        cands.push(sc.to_path_buf());
    }
    cands.push(std::env::temp_dir());
    let mut blocked_real: Vec<PathBuf> = Vec::with_capacity(blocked_roots.len());
    for r in blocked_roots {
        if let Ok(rr) = realpath(r) {
            blocked_real.push(rr);
        } else {
            blocked_real.push(r.clone());
        }
    }
    for cand in cands {
        if !cand.is_dir() || is_link(&cand) {
            continue;
        }
        let Ok(c_real) = realpath(&cand) else {
            continue;
        };
        if blocked_real.iter().any(|r| is_path_within_or_eq(&c_real, r)) {
            continue;
        }
        return Some(c_real);
    }
    None
}

fn run_git_cmd(
    args: &[String],
    timeout: Duration,
    git_exe: &Path,
    safe_cwd: &Path,
) -> (bool, Vec<u8>) {
    if timeout <= Duration::from_millis(20) {
        return (false, Vec::new());
    }
    let mut cmd = Command::new(git_exe);
    cmd.args(GIT_SAFE_PREFIX)
        .args(args)
        .current_dir(safe_cwd)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let Ok(mut child) = cmd.spawn() else {
        return (false, Vec::new());
    };
    let stdout_pipe = child.stdout.take();
    let reader_handle = std::thread::spawn(move || {
        let mut out = Vec::new();
        if let Some(mut pipe) = stdout_pipe {
            let _ = pipe.read_to_end(&mut out);
        }
        out
    });

    let start = Instant::now();
    let status_opt = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Some(st),
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };

    let out = reader_handle.join().unwrap_or_default();
    match status_opt {
        Some(st) => (st.success(), out),
        None => (false, Vec::new()),
    }
}

pub fn has_symlink_ancestor(path: &Path, stop_at: &Path) -> bool {
    let mut cur = path.to_path_buf();
    for _ in 0..32 {
        if is_link(&cur) {
            return true;
        }
        if paths_equal(&cur, stop_at) {
            break;
        }
        let Some(parent) = cur.parent() else {
            break;
        };
        if parent == cur {
            break;
        }
        cur = parent.to_path_buf();
    }
    false
}

fn is_safe_git_candidate(candidate: &Path, ws_root: &Path) -> Option<Vec<String>> {
    let rel_parts = relative_parts_within(candidate, ws_root)?;
    if rel_parts.iter().any(|p| p == "..") {
        return None;
    }
    if has_symlink_ancestor(candidate, ws_root) {
        return None;
    }
    let leaf = rel_parts.last()?;
    let stem = py_purepath_stem(leaf);
    let suffix = py_purepath_suffix(leaf);
    if is_sensitive_rel_parts(&rel_parts[..rel_parts.len() - 1], leaf, stem, suffix) {
        return None;
    }
    if candidate.exists() {
        let rp = realpath(candidate).ok()?;
        let real_rel = relative_parts_within(&rp, ws_root)?;
        let r_leaf = rp.file_name().and_then(|s| s.to_str()).unwrap_or("");
        let r_stem = py_purepath_stem(r_leaf);
        let r_sfx = py_purepath_suffix(r_leaf);
        if is_sensitive_rel_parts(&real_rel[..real_rel.len() - 1], r_leaf, r_stem, r_sfx) {
            return None;
        }
    }
    Some(rel_parts)
}

fn collect_safe_untracked_files(
    dir_path: &Path,
    ws_root: &Path,
    max_files: usize,
) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();
    queue.push_back((dir_path.to_path_buf(), 0));
    let mut visited: usize = 0;

    while let Some((cur, depth)) = queue.pop_front() {
        if found.len() >= max_files || visited >= 48 {
            break;
        }
        if depth > 4 || is_link(&cur) {
            continue;
        }
        let Ok(rd) = fs::read_dir(&cur) else {
            continue;
        };
        let mut entries: Vec<PathBuf> = rd.filter_map(|e| e.ok().map(|x| x.path())).collect();
        entries.sort_by(|a, b| {
            let na = a.file_name().and_then(|s| s.to_str()).unwrap_or("");
            let nb = b.file_name().and_then(|s| s.to_str()).unwrap_or("");
            na.cmp(nb)
        });
        entries.truncate(16);
        for child in entries {
            visited += 1;
            if visited > 48 || found.len() >= max_files {
                break;
            }
            if is_link(&child) {
                continue;
            }
            if child.is_dir() {
                let name_low = child
                    .file_name()
                    .and_then(|s| s.to_str())
                    .map(|s| s.to_lowercase())
                    .unwrap_or_default();
                if BLOCKED_DIRS.contains(&name_low.as_str()) {
                    continue;
                }
                if depth < 4 {
                    queue.push_back((child, depth + 1));
                }
            } else if child.is_file() {
                if let Some(rel) = is_safe_git_candidate(&child, ws_root) {
                    found.push(rel.join("/"));
                }
            }
        }
    }
    found
}

fn parse_numstat_z(
    raw_bytes: &[u8],
    top_path: &Path,
    ws_root: &Path,
    diff_stats: &mut HashMap<String, String>,
) {
    let tokens: Vec<&[u8]> = raw_bytes.split(|&b| b == 0).collect();
    let mut i = 0usize;
    while i < tokens.len() && diff_stats.len() < 24 {
        let tok = tokens[i];
        i += 1;
        if tok.is_empty() {
            continue;
        }
        let line = String::from_utf8_lossy(tok);
        let mut split = line.splitn(3, '\t');
        let (Some(ins_raw), Some(dels_raw), Some(rel_raw)) =
            (split.next(), split.next(), split.next())
        else {
            continue;
        };
        let ins = py_strip(ins_raw);
        let dels = py_strip(dels_raw);
        let mut rel_from_top = rel_raw.to_string();
        if rel_from_top.is_empty() {
            if i + 1 < tokens.len() {
                rel_from_top = String::from_utf8_lossy(tokens[i + 1]).into_owned();
                i += 2;
            } else {
                break;
            }
        }
        if rel_from_top.is_empty()
            || rel_from_top.starts_with('/')
            || rel_from_top.starts_with('\\')
        {
            continue;
        }
        let candidate = top_path.join(&rel_from_top);
        let Some(rel_ws) = is_safe_git_candidate(&candidate, ws_root) else {
            continue;
        };
        let rel_posix = rel_ws.join("/");
        if !ins.is_empty()
            && ins.chars().all(|c| c.is_ascii_digit())
            && !dels.is_empty()
            && dels.chars().all(|c| c.is_ascii_digit())
        {
            diff_stats.insert(rel_posix, format!("+{}/-{}", ins, dels));
        } else if ins == "-" && dels == "-" {
            diff_stats.insert(rel_posix, "bin".to_string());
        }
    }
}

pub fn active_rel_paths_for_git(
    segments: &[Segment],
    ws_root: &Path,
) -> (Vec<String>, Vec<String>) {
    let mut cut_idx = 0usize;
    for (s_idx, seg) in segments.iter().enumerate() {
        if seg.had_prior_cp {
            cut_idx = s_idx;
        }
    }
    let active_segments = &segments[cut_idx..];
    let ws_key = norm_path_key(&ws_root.to_string_lossy());
    let ws_prefix = format!("{}/", ws_key.trim_end_matches('/'));

    let extract_rel_order = |is_mods: bool| -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();
        for seg in active_segments.iter().rev() {
            let list = if is_mods { &seg.mods } else { &seg.reads };
            for raw in list.iter().rev() {
                if raw.is_empty() {
                    continue;
                }
                let nk = norm_path_key(raw);
                if let Some(rel_k) = nk.strip_prefix(&ws_prefix) {
                    if !rel_k.is_empty() && seen.insert(rel_k.to_string()) {
                        out.push(rel_k.to_string());
                    }
                }
            }
        }
        out
    };

    (extract_rel_order(true), extract_rel_order(false))
}

fn safe_diff_rel(rel_p: &str) -> bool {
    !rel_p.is_empty()
        && !rel_p.contains('\0')
        && !rel_p.starts_with('/')
        && !rel_p.starts_with('\\')
        && !rel_p.split(|c| c == '/' || c == '\\').any(|p| p == "..")
}

pub fn collect_git_context(
    roots: &[PathBuf],
    deadline: Instant,
    active_mods: Option<&[String]>,
    active_reads: Option<&[String]>,
    safe_cwd: Option<&Path>,
) -> (Option<GitContext>, i64) {
    let t0 = Instant::now();
    if !env_flag("AGY_REHYDRATE_GIT_CONTEXT", true) || roots.is_empty() {
        return (None, 0);
    }
    let ws_root = &roots[0];
    let Some(top_path) = find_git_top(ws_root) else {
        return (None, 0);
    };
    let mut blocked_roots: Vec<PathBuf> = roots.to_vec();
    blocked_roots.push(top_path.clone());
    let Some(git_exe) = resolve_safe_git_exe(&blocked_roots) else {
        return (None, t0.elapsed().as_millis() as i64);
    };
    let Some(cwd_path) = safe_git_cwd(safe_cwd, &blocked_roots) else {
        return (None, t0.elapsed().as_millis() as i64);
    };

    let git_deadline = deadline.min(t0 + Duration::from_millis(500));
    let st_timeout = Duration::from_millis(450).min(git_deadline.saturating_duration_since(Instant::now()));

    let mut status_cmd: Vec<String> = vec![
        "-C".to_string(),
        top_path.to_string_lossy().into_owned(),
        "status".to_string(),
        "--porcelain=v2".to_string(),
        "--branch".to_string(),
        "-z".to_string(),
        "--untracked-files=normal".to_string(),
    ];
    if !paths_equal(ws_root, &top_path) {
        if let Some(sub_parts) = relative_parts_within(ws_root, &top_path) {
            let sub_rel = sub_parts.join("/");
            if !sub_rel.is_empty()
                && sub_rel != "."
                && !sub_rel.starts_with('/')
                && !sub_rel.starts_with('\\')
                && !sub_parts.iter().any(|p| p == "..")
            {
                status_cmd.push("--".to_string());
                status_cmd.push(sub_rel);
            }
        }
    }

    let (ok_st, out_st) = run_git_cmd(&status_cmd, st_timeout, &git_exe, &cwd_path);
    if !ok_st {
        return (None, t0.elapsed().as_millis() as i64);
    }

    let tokens: Vec<&[u8]> = out_st.split(|&b| b == 0).collect();
    let mut branch = "HEAD".to_string();
    let mut short_head = String::new();
    let mut dirty_map: HashMap<String, String> = HashMap::new();
    let mut dirty_records: Vec<(String, String, String, String, PathBuf)> = Vec::new();

    let mut idx = 0usize;
    while idx < tokens.len() {
        let raw_tok = tokens[idx];
        idx += 1;
        if raw_tok.is_empty() {
            continue;
        }
        let tok = String::from_utf8_lossy(raw_tok);
        if tok.starts_with("# ") {
            if let Some(rest) = tok.strip_prefix("# branch.oid ") {
                let oid = py_strip(rest);
                if oid == "(initial)" {
                    short_head = "unborn".to_string();
                } else if !oid.is_empty() {
                    let red_oid = redact(oid).unwrap_or_else(|_| oid.to_string());
                    short_head = red_oid.chars().take(8).collect();
                }
            } else if let Some(rest) = tok.strip_prefix("# branch.head ") {
                let br = py_strip(rest);
                if br == "(detached)" {
                    branch = "HEAD (detached)".to_string();
                } else {
                    let cleaned_br = branch_clean_re().replace_all(br, "");
                    let red_br = redact(&cleaned_br).unwrap_or_else(|_| cleaned_br.into_owned());
                    let sliced = u8slice(&red_br, 64);
                    branch = if sliced.is_empty() {
                        "HEAD".to_string()
                    } else {
                        sliced.to_string()
                    };
                }
            }
            continue;
        }

        if let Some(rel_from_top) = tok.strip_prefix("? ") {
            if rel_from_top.contains('\0')
                || rel_from_top.is_empty()
                || rel_from_top.starts_with('/')
                || rel_from_top.starts_with('\\')
            {
                continue;
            }
            let candidate = top_path.join(rel_from_top);
            if rel_from_top.ends_with('/') {
                let is_ws_itself = paths_equal(&candidate, ws_root);
                let rel_ws_opt = if is_ws_itself {
                    Some(Vec::new())
                } else {
                    relative_parts_within(&candidate, ws_root)
                };
                let Some(rel_ws) = rel_ws_opt else {
                    continue;
                };
                if rel_ws.iter().any(|p| p == "..")
                    || rel_ws
                        .iter()
                        .any(|p| BLOCKED_DIRS.contains(&p.to_lowercase().as_str()))
                {
                    continue;
                }
                if has_symlink_ancestor(&candidate, ws_root) {
                    continue;
                }
                if candidate.is_dir() {
                    let exp_cap = if is_ws_itself { 16 } else { 4 };
                    for c_posix in collect_safe_untracked_files(&candidate, ws_root, exp_cap) {
                        if !dirty_map.contains_key(&c_posix) {
                            dirty_map.insert(c_posix.clone(), "untracked".to_string());
                            let cand_p = ws_root.join(&c_posix);
                            dirty_records.push((
                                c_posix,
                                "untracked".to_string(),
                                String::new(),
                                String::new(),
                                cand_p,
                            ));
                        }
                    }
                }
                continue;
            }
            let Some(rel_ws) = is_safe_git_candidate(&candidate, ws_root) else {
                continue;
            };
            let rel_posix = rel_ws.join("/");
            if !dirty_map.contains_key(&rel_posix) {
                dirty_map.insert(rel_posix.clone(), "untracked".to_string());
                dirty_records.push((
                    rel_posix,
                    "untracked".to_string(),
                    String::new(),
                    String::new(),
                    candidate,
                ));
            }
            continue;
        }

        let xy: String;
        let rel_from_top: String;
        let mut orig_from_top = String::new();
        if tok.starts_with("1 ") {
            let parts: Vec<&str> = tok.splitn(9, ' ').collect();
            if parts.len() < 9 {
                continue;
            }
            xy = parts[1].to_string();
            rel_from_top = parts[8].to_string();
        } else if tok.starts_with("2 ") {
            let parts: Vec<&str> = tok.splitn(10, ' ').collect();
            if idx < tokens.len() {
                orig_from_top = String::from_utf8_lossy(tokens[idx]).into_owned();
                idx += 1;
            }
            if parts.len() < 10 {
                continue;
            }
            xy = parts[1].to_string();
            rel_from_top = parts[9].to_string();
        } else if tok.starts_with("u ") {
            let parts: Vec<&str> = tok.splitn(11, ' ').collect();
            if parts.len() < 11 {
                continue;
            }
            xy = parts[1].to_string();
            rel_from_top = parts[10].to_string();
        } else {
            continue;
        }

        if rel_from_top.contains('\0')
            || rel_from_top.is_empty()
            || rel_from_top.starts_with('/')
            || rel_from_top.starts_with('\\')
        {
            continue;
        }
        let candidate = top_path.join(&rel_from_top);
        let Some(rel_ws) = is_safe_git_candidate(&candidate, ws_root) else {
            continue;
        };
        let rel_posix = rel_ws.join("/");
        let kind = if xy.contains('D') && !candidate.exists() {
            "deleted"
        } else {
            "dirty-mod"
        };
        if !dirty_map.contains_key(&rel_posix) {
            dirty_map.insert(rel_posix.clone(), kind.to_string());
            dirty_records.push((
                rel_posix,
                kind.to_string(),
                rel_from_top,
                orig_from_top,
                candidate,
            ));
        }
    }

    let has_mods = active_mods.map(|s| !s.is_empty()).unwrap_or(false);
    let has_reads = active_reads.map(|s| !s.is_empty()).unwrap_or(false);
    if has_mods || has_reads {
        let mut mod_rank: HashMap<&str, usize> = HashMap::new();
        if let Some(am) = active_mods {
            for (i, p) in am.iter().enumerate() {
                mod_rank.insert(p.as_str(), i);
            }
        }
        let mut read_rank: HashMap<&str, usize> = HashMap::new();
        if let Some(ar) = active_reads {
            for (i, p) in ar.iter().enumerate() {
                read_rank.insert(p.as_str(), i);
            }
        }
        let mut indexed: Vec<(usize, (String, String, String, String, PathBuf))> =
            dirty_records.into_iter().enumerate().collect();
        indexed.sort_by_key(|(orig_i, rec_t)| {
            #[cfg(windows)]
            let rk = rec_t.0.to_lowercase();
            #[cfg(not(windows))]
            let rk = rec_t.0.clone();
            if let Some(&r) = mod_rank.get(rk.as_str()) {
                (0usize, r)
            } else if let Some(&r) = read_rank.get(rk.as_str()) {
                (1usize, r)
            } else {
                (2usize, *orig_i)
            }
        });
        dirty_records = indexed.into_iter().map(|(_, r)| r).collect();
    }

    let dirty_order_all: Vec<(String, String)> = dirty_records
        .iter()
        .map(|r| (r.0.clone(), r.1.clone()))
        .collect();
    let dirty_total = dirty_order_all.len();

    let mut diff_paths: Vec<String> = Vec::new();
    let mut diff_paths_seen: HashSet<String> = HashSet::new();
    let mut diff_paths_chars: usize = 0;
    let mut diff_entries: usize = 0;

    for (rel_posix, kind, rel_from_top, orig_from_top, candidate) in &dirty_records {
        if diff_entries >= 8 {
            break;
        }
        if (kind != "dirty-mod" && kind != "deleted") || !safe_diff_rel(rel_from_top) {
            continue;
        }
        let leaf = rel_posix.rsplit('/').next().unwrap_or(rel_posix);
        let sfx_low = py_purepath_suffix(leaf).to_lowercase();
        let cand_fname = candidate
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(leaf);
        let cand_sfx = py_purepath_suffix(cand_fname).to_lowercase();
        if BINARY_EXTS.contains(&sfx_low.as_str()) || is_plan_doc(cand_fname, &cand_sfx) {
            continue;
        }
        if kind != "deleted" {
            let Ok(meta) = fs::metadata(candidate) else {
                continue;
            };
            if meta.len() > 2 * 1024 * 1024 {
                continue;
            }
        }
        let mut pair: Vec<&str> = vec![rel_from_top.as_str()];
        if !orig_from_top.is_empty()
            && safe_diff_rel(orig_from_top)
            && orig_from_top != rel_from_top
        {
            pair.push(orig_from_top.as_str());
        }
        let new_items: Vec<&str> = pair
            .into_iter()
            .filter(|p| !diff_paths_seen.contains(*p))
            .collect();
        let added_chars: usize = new_items.iter().map(|p| p.chars().count() + 1).sum();
        if diff_paths_chars + added_chars > 3500 {
            continue;
        }
        for p in new_items {
            diff_paths_seen.insert(p.to_string());
            diff_paths.push(p.to_string());
        }
        diff_paths_chars += added_chars;
        diff_entries += 1;
    }

    let mut diff_stats: HashMap<String, String> = HashMap::new();
    let has_tracked_dirty = dirty_order_all
        .iter()
        .any(|(_, k)| k == "dirty-mod" || k == "deleted");
    let remaining = git_deadline.saturating_duration_since(Instant::now());
    if has_tracked_dirty && !diff_paths.is_empty() && remaining >= Duration::from_millis(120) {
        let diff_timeout = Duration::from_millis(250).min(remaining);
        let top_s = top_path.to_string_lossy().into_owned();
        if short_head != "unborn" {
            let mut cmd = vec![
                "-C".to_string(),
                top_s,
                "diff".to_string(),
                "HEAD".to_string(),
                "--numstat".to_string(),
                "-z".to_string(),
                "--no-color".to_string(),
                "--".to_string(),
            ];
            cmd.extend(diff_paths.iter().cloned());
            let (ok_d, out_d) = run_git_cmd(&cmd, diff_timeout, &git_exe, &cwd_path);
            if ok_d {
                parse_numstat_z(&out_d, &top_path, ws_root, &mut diff_stats);
            }
        } else {
            let mut cmd_c = vec![
                "-C".to_string(),
                top_s.clone(),
                "diff".to_string(),
                "--cached".to_string(),
                "--numstat".to_string(),
                "-z".to_string(),
                "--no-color".to_string(),
                "--".to_string(),
            ];
            cmd_c.extend(diff_paths.iter().cloned());
            let (ok_c, out_c) = run_git_cmd(&cmd_c, diff_timeout, &git_exe, &cwd_path);
            if ok_c {
                parse_numstat_z(&out_c, &top_path, ws_root, &mut diff_stats);
            }
            let rem2 = git_deadline.saturating_duration_since(Instant::now());
            if rem2 >= Duration::from_millis(120) {
                let mut cmd_w = vec![
                    "-C".to_string(),
                    top_s,
                    "diff".to_string(),
                    "--numstat".to_string(),
                    "-z".to_string(),
                    "--no-color".to_string(),
                    "--".to_string(),
                ];
                cmd_w.extend(diff_paths.iter().cloned());
                let (ok_w, out_w) =
                    run_git_cmd(&cmd_w, Duration::from_millis(250).min(rem2), &git_exe, &cwd_path);
                if ok_w {
                    parse_numstat_z(&out_w, &top_path, ws_root, &mut diff_stats);
                }
            }
        }
    }

    let elapsed_ms = t0.elapsed().as_millis() as i64;
    let dirty_order: Vec<(String, String)> = dirty_order_all.into_iter().take(24).collect();
    let head = if short_head.is_empty() {
        "unborn".to_string()
    } else {
        short_head
    };
    (
        Some(GitContext {
            branch,
            head,
            dirty_map,
            dirty_order,
            dirty_total,
            diff_stats,
            ws_root: ws_root.clone(),
        }),
        elapsed_ms,
    )
}
