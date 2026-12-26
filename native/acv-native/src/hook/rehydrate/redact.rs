use fancy_regex::{Captures, Regex as FancyRegex, RegexBuilder as FancyRegexBuilder};
use regex::Regex;
use std::path::PathBuf;
use std::sync::OnceLock;

use crate::hook::rehydrate::files::{is_sensitive_path_str, BLOCKED_EXTS, BLOCKED_NAMES};
use crate::hook::Abort;
use crate::py::strs::{py_prefix_chars, py_purepath_suffix, py_strip, u8slice};

const BACKTRACK_LIMIT: usize = 50_000_000;

const SENSITIVE_EXTRA_EXTS: &[&str] = &[
    ".json", ".yaml", ".yml", ".ini", ".conf", ".cfg", ".txt", ".sh", ".pub",
];

struct RedactMatchers {
    simple: Vec<(Regex, &'static str)>,
    quoted_kv: FancyRegex,
    unquoted_kv: FancyRegex,
    code_decl: Regex,
    code_prop: Regex,
    ident_full: Regex,
    injection_tag_re: Regex,
    system_container_tag_re: Regex,
    ctrl_char_re: Regex,
    multi_space_re: Regex,
    angle_bracket_re: Regex,
    all_bracket_re: Regex,
    sensitive_token_re: Regex,
    line_col_suffix_re: Regex,
}

static MATCHERS: OnceLock<RedactMatchers> = OnceLock::new();

fn matchers() -> &'static RedactMatchers {
    MATCHERS.get_or_init(|| {
        let simple = vec![
            (
                Regex::new(r"(?i)\bBearer\s+[A-Za-z0-9\-._~+/]+=*").unwrap(),
                "Bearer [REDACTED]",
            ),
            (
                Regex::new(r"\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b").unwrap(),
                "[REDACTED_KEY]",
            ),
            (
                Regex::new(r"\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{16,}\b").unwrap(),
                "[REDACTED_TOKEN]",
            ),
            (
                Regex::new(r"\bAKIA[0-9A-Z]{16}\b").unwrap(),
                "[REDACTED_AWS_KEY]",
            ),
            (
                Regex::new(r"\bAIza[0-9A-Za-z\-_]{20,}\b").unwrap(),
                "[REDACTED_GCP_KEY]",
            ),
            (
                Regex::new(r"\bxox[baprs]-[0-9A-Za-z\-]{10,}\b").unwrap(),
                "[REDACTED_SLACK_TOKEN]",
            ),
            (
                Regex::new(r"\beyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\b")
                    .unwrap(),
                "[REDACTED_JWT]",
            ),
        ];

        let quoted_kv = FancyRegexBuilder::new(
            r#"(?i)(["']?\b(?:[A-Za-z0-9_.-]*?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|password|passwd)|token|secret)\b["']?\s*(?<![=!<>])[:=](?!=)\s*)(["'])(?!\[REDACTED)([^"'\r\n]{6,})\2"#,
        )
        .backtrack_limit(BACKTRACK_LIMIT)
        .build()
        .unwrap();

        let unquoted_kv = FancyRegexBuilder::new(
            r#"(?im)(\b(?:[A-Za-z0-9_.-]*?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|password|passwd)|[A-Za-z0-9_.-]+[_.-](?:key|token|secret))\s*(?<![=!<>])[:=](?!=)\s*|^(?:export\s+)?(?:token|secret)\s*(?<![=!<>])[:=](?!=)\s*)(?!\[REDACTED)([^\s"',;}{()\[\]\r\n]{6,})"#,
        )
        .backtrack_limit(BACKTRACK_LIMIT)
        .build()
        .unwrap();

        let code_decl =
            Regex::new(r"^\s*(?:const|let|var|val|final|def|fn|func|return)\b").unwrap();
        let code_prop = Regex::new(
            r"^(?:self|this|req|request|ctx|config|cfg|settings|options|opts|args|params|body|user|account|env|process\.env|os\.environ)\.[A-Za-z_$][A-Za-z0-9_$.]*$",
        )
        .unwrap();
        let ident_full = Regex::new(r"^[A-Za-z_$][A-Za-z0-9_$]*$").unwrap();
        let injection_tag_re = Regex::new(
            r"(?i)</?(?:system(?:message)?|user_request|additional_metadata|context_summary)\b[^>]*>|\[(?:LATEST ACTIVE USER TURN|LATEST ACTIVE DELEGATED TASK|POST-COMPACT REHYDRATION|POST-COMPACT REREAD GUARD|EMPTY-RESPONSE RECOVERY GUARD)[^\]]*\]",
        )
        .unwrap();
        let system_container_tag_re = Regex::new(r"(?i)</?system(?:message)?\b[^>]*>").unwrap();
        let ctrl_char_re = Regex::new(r"[\x00-\x1f\x7f]").unwrap();
        let multi_space_re = Regex::new(r" {2,}").unwrap();
        let angle_bracket_re = Regex::new(r"[<>]").unwrap();
        let all_bracket_re = Regex::new(r"[<>\[\]]").unwrap();
        let sensitive_token_re =
            Regex::new(r#"(?:[A-Za-z]:[\\/]|[~./\\])?[^\s'"`,;()\[\]{}<>|]+"#).unwrap();
        let line_col_suffix_re = Regex::new(r":\d+(?::\d+)?$").unwrap();

        RedactMatchers {
            simple,
            quoted_kv,
            unquoted_kv,
            code_decl,
            code_prop,
            ident_full,
            injection_tag_re,
            system_container_tag_re,
            ctrl_char_re,
            multi_space_re,
            angle_bracket_re,
            all_bracket_re,
            sensitive_token_re,
            line_col_suffix_re,
        }
    })
}

fn is_skip_unquoted_val(val_lower: &str) -> bool {
    matches!(
        val_lower,
        "true"
            | "false"
            | "null"
            | "none"
            | "undefined"
            | "string"
            | "number"
            | "boolean"
            | "required"
            | "optional"
    )
}

fn replace_fancy_all<F>(re: &FancyRegex, input: &str, mut replacer: F) -> Result<String, Abort>
where
    F: FnMut(&Captures<'_>, &str) -> String,
{
    let mut out = String::with_capacity(input.len());
    let mut last = 0usize;
    let mut search_from = 0usize;

    while search_from <= input.len() {
        let cap_opt = re.captures_from_pos(input, search_from).map_err(|_| Abort)?;
        let Some(caps) = cap_opt else {
            break;
        };
        let Some(m) = caps.get(0) else {
            break;
        };
        out.push_str(&input[last..m.start()]);
        out.push_str(&replacer(&caps, input));
        last = m.end();
        if m.start() == m.end() {
            if let Some(ch) = input[m.end()..].chars().next() {
                search_from = m.end() + ch.len_utf8();
            } else {
                break;
            }
        } else {
            search_from = m.end();
        }
    }
    out.push_str(&input[last..]);
    Ok(out)
}

pub fn redact(text: &str) -> Result<String, Abort> {
    let m = matchers();
    let mut out = text.to_string();
    for (pat, repl) in &m.simple {
        out = pat.replace_all(&out, *repl).into_owned();
    }
    out = replace_fancy_all(&m.quoted_kv, &out, |caps, _| {
        let g1 = caps.get(1).map(|x| x.as_str()).unwrap_or("");
        let g2 = caps.get(2).map(|x| x.as_str()).unwrap_or("");
        format!("{}{}[REDACTED]{}", g1, g2, g2)
    })?;

    out = replace_fancy_all(&m.unquoted_kv, &out, |caps, full| {
        let full_m = caps.get(0).unwrap();
        let prefix = caps.get(1).map(|x| x.as_str()).unwrap_or("");
        let val = caps.get(2).map(|x| x.as_str()).unwrap_or("");

        let after_slice = &full[full_m.end()..];
        let rest_8 = py_prefix_chars(after_slice, 8);
        let rest = rest_8.trim_start_matches(|c| c == ' ' || c == '\t');

        if rest.starts_with('(')
            || rest.starts_with('[')
            || is_skip_unquoted_val(&val.to_lowercase())
            || val.starts_with('$')
            || m.code_prop.is_match(val)
        {
            return full_m.as_str().to_string();
        }

        let before_start = full[..full_m.start()]
            .rfind('\n')
            .map(|p| p + 1)
            .unwrap_or(0);
        let before = &full[before_start..full_m.start()];

        if m.code_decl.is_match(before) {
            return full_m.as_str().to_string();
        }
        if before.contains('(')
            && !before.contains(')')
            && m.ident_full.is_match(val)
            && (rest.starts_with(')') || rest.starts_with(','))
        {
            return full_m.as_str().to_string();
        }
        format!("{}[REDACTED]", prefix)
    })?;

    Ok(out)
}

pub fn strip_protocol_tags(s: &str) -> String {
    let m = matchers();
    let mut out = s.to_string();
    for _ in 0..8 {
        let nxt = m.injection_tag_re.replace_all(&out, " ");
        if nxt.as_ref() == out.as_str() {
            return out;
        }
        out = nxt.into_owned();
    }
    if m.injection_tag_re.is_match(&out) {
        out = m.all_bracket_re.replace_all(&out, " ").into_owned();
    }
    out
}

pub fn strip_system_container_tags(s: &str) -> String {
    let m = matchers();
    let mut out = s.to_string();
    for _ in 0..8 {
        let nxt = m.system_container_tag_re.replace_all(&out, " ");
        if nxt.as_ref() == out.as_str() {
            return out;
        }
        out = nxt.into_owned();
    }
    if m.system_container_tag_re.is_match(&out) {
        out = m.angle_bracket_re.replace_all(&out, " ").into_owned();
    }
    out
}

pub fn collapse_multi_spaces(s: &str) -> String {
    matchers().multi_space_re.replace_all(s, " ").into_owned()
}

pub fn clean_inline(s: &str, limit: usize) -> String {
    let m = matchers();
    let step1 = strip_protocol_tags(s);
    let step2 = m.ctrl_char_re.replace_all(&step1, " ");
    let replaced = step2.replace('`', "'");
    let collapsed = m.multi_space_re.replace_all(&replaced, " ");
    let trimmed = py_strip(&collapsed);
    u8slice(trimmed, limit).to_string()
}

fn is_sensitive_check_ext(sfx_low: &str) -> bool {
    BLOCKED_EXTS.contains(&sfx_low) || SENSITIVE_EXTRA_EXTS.contains(&sfx_low)
}

fn is_sensitive_token(candidate: &str, roots: Option<&[PathBuf]>) -> bool {
    let m = matchers();
    let no_line = m.line_col_suffix_re.replace(candidate, "");
    let core = no_line.trim_end_matches(|c| matches!(c, '.' | ':' | ';'));
    if core.is_empty() {
        return false;
    }
    let low = core.to_lowercase();
    let leaf = core
        .rsplit(|c| c == '/' || c == '\\')
        .next()
        .unwrap_or(core);
    let sfx_low = py_purepath_suffix(leaf).to_lowercase();
    let looks_like_path = core.contains('/')
        || core.contains('\\')
        || (core.starts_with('.') && core.chars().count() >= 4)
        || BLOCKED_NAMES.contains(&low.as_str())
        || low.contains(".env.")
        || (core.contains('.') && is_sensitive_check_ext(&sfx_low));
    looks_like_path && is_sensitive_path_str(core, roots)
}

pub fn redact_sensitive_paths_in_text(text: &str, roots: Option<&[PathBuf]>) -> String {
    let m = matchers();
    m.sensitive_token_re
        .replace_all(text, |caps: &regex::Captures<'_>| {
            let tok = caps.get(0).map(|x| x.as_str()).unwrap_or("");
            if tok.starts_with("[REDACTED") {
                return tok.to_string();
            }
            if let Some((left, right)) = tok.split_once('=') {
                if !left.is_empty()
                    && !left.contains('/')
                    && !left.contains('\\')
                    && !right.is_empty()
                    && !right.starts_with("[REDACTED")
                    && is_sensitive_token(right, roots)
                {
                    return format!("{}=[redacted-sensitive-path]", left);
                }
            }
            if is_sensitive_token(tok, roots) {
                return "[redacted-sensitive-path]".to_string();
            }
            tok.to_string()
        })
        .into_owned()
}
