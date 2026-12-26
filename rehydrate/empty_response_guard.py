#!/usr/bin/env python3
# SPDX-License-Identifier: MIT

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import time

HOSTS = ("antigravity-cli", "antigravity", "antigravity-ide")
TAIL_BYTES = 262144
MAX_TRACKED_SESSIONS = 128
MAX_TURN_COUNTS = 32
RESERVED_NAMES = frozenset(
    {"CON", "PRN", "AUX", "NUL"}
    | {f"COM{i}" for i in range(1, 10)}
    | {f"LPT{i}" for i in range(1, 10)}
)
STATE_FILENAME = "empty_response_guard_state.json"
REHYDRATE_STATE_FILENAME = "rehydrate_state.json"
RECOVERY_GUARD_TAG = "[EMPTY-RESPONSE RECOVERY GUARD]"
RECOVERY_GUARD_TAGS = (
    RECOVERY_GUARD_TAG,
    "[EMPTY-RESPONSE RECOVERY GUARD | TRANSIENT ERROR]",
)
TERMINAL_HANDOFF_TOOLS = frozenset({
    "send_message",
    "finish",
    "invoke_subagent",
    "schedule",
    "delegate_task",
    "swarm",
})
SUBAGENT_HANDOFF_TOOLS = frozenset({"send_message", "finish"})
ASYNC_DELEGATION_TOOL_RE = re.compile(
    r"(?:^|_)(?:delegate_task|invoke_subagent|schedule|swarm)$",
    re.IGNORECASE,
)
DELEGATE_TASK_TOOL_RE = re.compile(r"(?:^|_)delegate_task$", re.IGNORECASE)
BG_TASK_RESULT_PATTERNS = (
    "tool is running as a background task",
    "running as a background task",
    "background task with task id",
    "running in the background",
)
NON_TASK_SENDERS = frozenset({"system", "host", "timer", "cron", "scheduler", "hook"})
NON_TASK_MSG_PREFIXES = (
    "[POST-COMPACT REHYDRATION",
    "[EMPTY-RESPONSE RECOVERY GUARD]",
    "[POST-COMPACT REREAD GUARD]",
    "[swarm] new board message",
    "[board] the latest message",
    'Task id "',
    "This is a periodic system reminder",
)
SYSTEM_MSG_BLOCK_RE = re.compile(r"<SYSTEM_MESSAGE>\s*(.*?)\s*</SYSTEM_MESSAGE>", re.DOTALL | re.IGNORECASE)
DELEGATED_MSG_RE = re.compile(r"\[Message\][^\r\n]*?\bsender=([^\s\r\n=]+)[^\r\n]*?\bcontent=(.*)", re.DOTALL)
SYS_MSG_CLOSE_RE = re.compile(r"\s*</SYSTEM_MESSAGE>\s*$", re.IGNORECASE)
SUBAGENT_CID_RE = re.compile(r"""(?i)(?:conversation[_-]?id|agent[_-]?id|task[_-]?id|child[_-]?thread[_-]?id)["']?\s*[:=]\s*["']?([A-Za-z0-9._-]{8,64})["']?""")
UUID_RE = re.compile(r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b")
UUID_FULL_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
UUID_PREFIX_RE = re.compile(r"^[0-9a-fA-F][0-9a-fA-F-]{7,35}$")
ERROR_TERM_REASONS = frozenset({
    "NO_TOOL_CALL", "ERROR", "MODEL_ERROR", "STREAM_ERROR",
    "INTERNAL_ERROR", "NETWORK_ERROR", "TIMEOUT", "UNAVAILABLE",
})
_B = r"(?<![A-Za-z0-9])"
_E = r"(?![A-Za-z0-9])"
_HTTP_B = r"(?<![A-Za-z0-9./-])"
_HTTP_E = r"(?![A-Za-z0-9/-])(?!\.\d)"
_NON_UNIT_NUM_LOOKAHEAD = r"(?!\s*(?:ms|s|sec|secs|seconds|milliseconds|min|mins|minutes|b|kb|mb|gb|bytes|tokens|chars|lines)(?![A-Za-z0-9]))"
NON_RETRYABLE_ERROR_RE = re.compile(
    rf"(?i)(?:{_B}quotas?{_E}|insufficient[\s_-]?quota|resource[\s_-]?exhausted|rate[\s_-]?limit|too[\s_-]?many[\s_-]?requests"
    rf"|{_HTTP_B}(?:400|401|402|403|404|413|415|422|429){_HTTP_E}{_NON_UNIT_NUM_LOOKAHEAD}"
    rf"|{_B}(?:unauthorized|unauthenticated|forbidden|billing|payment|deprecated|unsupported|schema|validation){_E}|permission[\s_-]?denied"
    r"|account[\s_-]?suspended|spending[\s_-]?limit"
    rf"|{_B}(?:safety|blocked|policy|recitation|blocklist|spii){_E}|content[\s_-]?filter"
    r"|prohibited[\s_-]?content|malformed[\s_-]?function[\s_-]?call|image[\s_-]?safety"
    rf"|{_B}cancell?ed{_E}|{_B}(?<!connection )(?<!connection_)(?<!connection-)aborted{_E}"
    r"|user[\s_-]?(?:abort|interrupt|stop)|(?:abort(?:ed)?|interrupt(?:ed)?|stop(?:ped)?)[\s_-]+by[\s_-]+user"
    r"|context[\s_-]?length|max[\s_-]?tokens|token[\s_-]?limit|(?:prompt|input|request|payload)[\s_-]?too[\s_-]?(?:long|large)"
    r"|request[\s_-]?entity[\s_-]?too[\s_-]?large|unsupported[\s_-]?(?:media|mime)"
    r"|invalid[\s_-]?(?:api[\s_-]?key|request|argument|image|media|mime)|failed[\s_-]?precondition|bad[\s_-]?request"
    rf"|model[\s_-]?not[\s_-]?found|{_B}(?:not[\s_-]?found|already[\s_-]?exists|out[\s_-]?of[\s_-]?range|unimplemented|data[\s_-]?loss){_E})"
)
TRANSIENT_ERROR_RE = re.compile(
    rf"(?i)(?:{_B}(?:timeout|econnreset|econnrefused|econnaborted|etimedout|ehostunreach|epipe"
    rf"|overloaded|retryable|transient|unavailable){_E}"
    r"|timed[\s_-]?out|deadline[\s_-]?exceeded|unexpected[\s_-]?eof"
    r"|stream[\s_-]?(?:error|closed|reset|eof|timeout|disconnect(?:ed)?|broken|ended[\s_-]?prematurely|terminated)"
    r"|stream_interrupted"
    r"|socket[\s_-]?(?:hang[\s_-]?up|timeout|closed|error|reset)"
    r"|network[\s_-]?(?:error|timeout|unreachable|changed|lost|reset)"
    r"|upstream[\s_-]?(?:timeout|unavailable|overloaded|reset|closed|disconnect(?:ed)?)"
    r"|connection[\s_-]?(?:reset|closed|aborted|dropped|lost)|broken[\s_-]?pipe|reset[\s_-]?by[\s_-]?peer"
    rf"|{_HTTP_B}(?:500|502|503|504){_HTTP_E}{_NON_UNIT_NUM_LOOKAHEAD}"
    r"|bad[\s_-]?gateway|service[\s_-]?unavailable|gateway[\s_-]?timeout|temporarily[\s_-]?unavailable|internal[\s_-]?error)"
)
MIDSTREAM_DISCONNECT_RE = re.compile(
    rf"(?i)(?:{_B}(?:econnreset|econnaborted|epipe){_E}"
    r"|unexpected[\s_-]?eof"
    r"|stream[\s_-]?(?:error|closed|reset|eof|timeout|disconnect(?:ed)?|broken|ended[\s_-]?prematurely)"
    r"|stream_interrupted"
    r"|socket[\s_-]?(?:hang[\s_-]?up|timeout|closed|error|reset)"
    r"|connection[\s_-]?(?:reset|closed|aborted|dropped|lost)|broken[\s_-]?pipe|reset[\s_-]?by[\s_-]?peer)"
)
RECOVERY_REASON = (
    "[EMPTY-RESPONSE RECOVERY GUARD] The previous turn ended with an empty visible response "
    "(no text and no tool calls). Please output your concrete response or continue the remaining "
    "task now without repeating earlier messages."
)
TRANSIENT_ERROR_RECOVERY_REASON = (
    "[EMPTY-RESPONSE RECOVERY GUARD | TRANSIENT ERROR] The previous generation was interrupted "
    "by a transient error before producing a complete response. Please continue cleanly from "
    "where you left off without repeating completed tool calls."
)


def _strict_int(v: object) -> bool:
    return isinstance(v, int) and not isinstance(v, bool)


def _env_int(name: str, default: int, lo: int, hi: int) -> int:
    try:
        raw = os.environ.get(name)
        if raw is None or not str(raw).strip():
            return default
        return max(lo, min(hi, int(str(raw).strip())))
    except (ValueError, TypeError):
        return default


def _env_flag(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return default
    val = str(raw).strip().lower()
    if val in ("0", "false", "no", "off"):
        return False
    if val in ("1", "true", "yes", "on"):
        return True
    return default


def _is_disabled_by_env() -> bool:
    raw = str(os.environ.get("AGY_EMPTY_GUARD_DISABLED") or "").strip().lower()
    return raw in ("1", "true", "yes", "on")


def _safe_cid(cid: object) -> bool:
    return (
        isinstance(cid, str)
        and bool(cid)
        and "\x00" not in cid
        and cid == cid.strip()
        and "/" not in cid
        and "\\" not in cid
        and cid not in (".", "..")
        and cid.split(".", 1)[0].rstrip(" .").upper() not in RESERVED_NAMES
    )


def _safe_abs_path(raw: object) -> bool:
    if not isinstance(raw, str) or not raw or "\x00" in raw or raw.startswith(("//", "\\\\")):
        return False
    if os.name == "nt":
        drv, tail = os.path.splitdrive(raw)
        if not (len(drv) == 2 and drv[0].isalpha() and drv[1] == ":" and tail.startswith(("/", "\\"))):
            return False
    elif not raw.startswith("/"):
        return False
    for idx, part in enumerate(p for p in re.split(r"[\\/]+", raw) if p):
        if idx == 0 and os.name == "nt" and len(part) == 2 and part[1] == ":":
            continue
        if part == ".." or part.split(".", 1)[0].rstrip(" .").upper() in RESERVED_NAMES:
            return False
    return True


def _is_link(p: Path) -> bool:
    try:
        if p.is_symlink():
            return True
        return getattr(p.lstat(), "st_reparse_tag", 0) in (0xA000000C, 0xA0000003)
    except OSError:
        return False


def _is_reg_nosym(path: Path) -> bool:
    try:
        if _is_link(path) or _is_link(path.parent):
            return False
        return stat.S_ISREG(path.lstat().st_mode)
    except OSError:
        return False


def _open_rb(path: Path):
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0))
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError("not regular")
        return os.fdopen(fd, "rb")
    except Exception:
        os.close(fd)
        raise


def _resolve_transcript(payload: dict) -> Path | None:
    raw_tp = payload.get("transcriptPath")
    raw_art = payload.get("artifactDirectoryPath")
    raw_cid = payload.get("conversationId")
    for val, fn in ((raw_tp, _safe_abs_path), (raw_art, _safe_abs_path), (raw_cid, _safe_cid)):
        if isinstance(val, str) and val.strip() and not fn(val):
            return None
    if isinstance(raw_tp, str) and raw_tp.strip():
        p = Path(raw_tp)
        if p.exists() or _is_link(p):
            return p if _is_reg_nosym(p) else None
    if isinstance(raw_art, str) and raw_art.strip():
        p = Path(raw_art) / ".system_generated" / "logs" / "transcript.jsonl"
        if p.exists() or _is_link(p):
            return p if _is_reg_nosym(p) else None
    if isinstance(raw_cid, str) and raw_cid.strip():
        for host in HOSTS:
            p = Path.home() / ".gemini" / host / "brain" / raw_cid / ".system_generated" / "logs" / "transcript.jsonl"
            if p.exists() or _is_link(p):
                return p if _is_reg_nosym(p) else None
    return None


def _resolve_session_key(payload: dict, t_path: Path) -> str:
    for key in ("conversationId", "conversation_id", "cascadeId", "cascade_id", "sessionId", "session_id"):
        val = payload.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()[:128]
    if t_path.parent.name == "logs" and t_path.parent.parent.name == ".system_generated":
        inferred = t_path.parent.parent.parent.name.strip()
        if inferred:
            return inferred[:128]
    return "default"


def _extract_visible_text(content: object) -> str:
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, dict):
        if content.get("thought") is True or content.get("type") in ("thinking", "thought", "reasoning"):
            return ""
        for k in ("text", "message"):
            v = content.get(k)
            if isinstance(v, str) and v.strip():
                return v.strip()
            if isinstance(v, dict):
                sub = _extract_visible_text(v)
                if sub:
                    return sub
        return ""
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str):
                if item.strip():
                    parts.append(item.strip())
            elif isinstance(item, dict):
                if item.get("thought") is True or item.get("type") in (
                    "thinking", "thought", "reasoning", "tool_use", "tool_call", "function_call"
                ):
                    continue
                txt = item.get("text")
                if isinstance(txt, str) and txt.strip():
                    parts.append(txt.strip())
        return "\n".join(parts).strip()
    return ""


def _record_visible_text(rec: dict) -> str:
    return _extract_visible_text(rec.get("content")) or _extract_visible_text(rec.get("text"))


def _is_synthetic_recovery_prompt(rec: dict) -> bool:
    for field in ("content", "text", "reason", "message"):
        txt = _extract_visible_text(rec.get(field))
        if txt and any(tag in txt for tag in RECOVERY_GUARD_TAGS):
            return True
    return False


def _collect_error_fragments(val: object, out: list[str], depth: int = 0) -> None:
    if depth > 6 or len(out) >= 24 or val in (None, False, ""):
        return
    if isinstance(val, str):
        s = val.strip()
        if s and s not in out:
            out.append(s)
    elif _strict_int(val):
        s = str(val)
        if s not in out:
            out.append(s)
    elif isinstance(val, dict):
        for sk in (
            "message", "code", "status", "detail", "reason", "error", "details",
            "httpStatus", "http_status", "statusCode", "status_code",
            "errorCode", "error_code", "grpcCode", "grpc_code", "type", "cause", "metadata",
        ):
            if sk in val:
                _collect_error_fragments(val.get(sk), out, depth + 1)
    elif isinstance(val, list):
        for item in val[:8]:
            _collect_error_fragments(item, out, depth + 1)


def _extract_error_text(rec: dict, payload: dict) -> str:
    parts: list[str] = []
    for src in (rec, payload):
        for key in ("error", "errorMessage", "error_message", "errorDetail", "detail", "status_detail", "reason"):
            if key in src:
                _collect_error_fragments(src.get(key), parts, 0)
    return " | ".join(parts)


def _record_digest_anchor(rec: dict, prefix: str) -> str:
    norm_text = " ".join(_record_visible_text(rec).split())[:512]
    payload = [
        str(rec.get("type") or "").strip().upper(),
        str(rec.get("role") or "").strip().lower(),
        str(rec.get("created_at") or rec.get("completed_at") or rec.get("timestamp") or "").strip(),
        norm_text,
    ]
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8", errors="replace")
    return f"{prefix}:{hashlib.blake2s(raw, digest_size=16).hexdigest()}"


def _iter_tool_call_items(rec: dict):
    for key in ("tool_calls", "toolCalls", "function_calls", "functionCalls"):
        val = rec.get(key)
        if isinstance(val, list):
            for item in val:
                if isinstance(item, dict):
                    yield item
    content = rec.get("content")
    if isinstance(content, list):
        for item in content:
            if isinstance(item, dict) and item.get("type") in ("tool_use", "tool_call", "function_call"):
                yield item


def _tool_call_names(rec: dict) -> set[str]:
    names: set[str] = set()
    for item in _iter_tool_call_items(rec):
        nm = item.get("name") or (item.get("function") or {}).get("name")
        if isinstance(nm, str) and nm.strip():
            names.add(nm.strip())
    return names


def _has_tool_calls(rec: dict) -> bool:
    for _ in _iter_tool_call_items(rec):
        return True
    return False


def _is_handoff_or_async_tool(name: str) -> bool:
    return name in TERMINAL_HANDOFF_TOOLS or bool(ASYNC_DELEGATION_TOOL_RE.search(name))


def _parse_tool_call_args(item: dict) -> dict:
    raw_args = (
        item.get("arguments")
        or item.get("args")
        or item.get("input")
        or item.get("parameters")
        or (item.get("function") or {}).get("arguments")
    )
    if isinstance(raw_args, str):
        try:
            raw_args = json.loads(raw_args)
        except Exception:
            return {}
    return raw_args if isinstance(raw_args, dict) else {}


def _has_async_background_command(rec: dict) -> bool:
    for item in _iter_tool_call_items(rec):
        nm = str(item.get("name") or (item.get("function") or {}).get("name") or "").strip()
        if nm != "run_command":
            continue
        args = _parse_tool_call_args(item)
        if args.get("IsDaemon") is True:
            return True
    return False


def _has_background_task_result(rec: dict) -> bool:
    for field in ("content", "output", "result", "text"):
        txt = _extract_visible_text(rec.get(field))
        if not txt:
            continue
        low = txt.lower()
        if any(pat in low for pat in BG_TASK_RESULT_PATTERNS):
            return True
    return False


def _read_tail_records(t_path: Path) -> list[dict]:
    with _open_rb(t_path) as f:
        st = os.fstat(f.fileno())
        size = st.st_size
        if size <= 0:
            return []
        truncated = size > TAIL_BYTES
        if truncated:
            f.seek(size - TAIL_BYTES)
        raw = f.read(TAIL_BYTES if truncated else size)
    if truncated:
        nl = raw.find(b"\n")
        if nl == -1:
            return []
        raw = raw[nl + 1:]
    records: list[dict] = []
    for line in raw.splitlines():
        if not line.strip():
            continue
        try:
            obj = json.loads(line.decode("utf-8", errors="replace"))
        except Exception:
            continue
        if isinstance(obj, dict):
            records.append(obj)
    return records


def _load_state(path: Path) -> dict:
    if not _is_reg_nosym(path):
        return {}
    try:
        with _open_rb(path) as f:
            data = json.loads(f.read().decode("utf-8", errors="replace"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_state(path: Path, state: dict) -> bool:
    if _is_link(path) or _is_link(path.parent):
        return False
    tmp = path.parent / f".empty_response_guard.{os.getpid()}.{time.monotonic_ns()}.tmp"
    try:
        raw = (json.dumps(state, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600)
        with os.fdopen(fd, "wb") as wf:
            wf.write(raw)
            wf.flush()
        if _is_link(path) or _is_link(path.parent):
            try:
                tmp.unlink(missing_ok=True)
            except OSError:
                pass
            return False
        os.replace(tmp, path)
        return True
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        return False


def _is_assistant_record(rtype: str, role: str) -> bool:
    return rtype in ("PLANNER_RESPONSE", "ASSISTANT", "MODEL_RESPONSE") or role in ("assistant", "model")


def _is_user_record(rtype: str, role: str) -> bool:
    return rtype == "USER_INPUT" or role == "user"


def _is_system_record(rtype: str, role: str) -> bool:
    return rtype == "SYSTEM_MESSAGE" or role == "system"


def _cid_matches(a: str, b: str) -> bool:
    if not a or not b:
        return False
    if a == b:
        return True
    short, long = (a, b) if len(a) <= len(b) else (b, a)
    if not (8 <= len(short) <= 36):
        return False
    if not UUID_PREFIX_RE.fullmatch(short) or not UUID_FULL_RE.fullmatch(long):
        return False
    return long.lower().startswith(short.lower())


def _extract_swarm_add_names(args: dict) -> list[str]:
    name = str(args.get("name") or args.get("Name") or "").strip()
    if not name:
        return []
    names = [name]
    tasks = args.get("tasks")
    n_val = args.get("n")
    count = 0
    if isinstance(tasks, list) and tasks:
        count = min(len(tasks), 32)
    elif _strict_int(n_val) and n_val > 1:
        count = min(n_val, 32)
    for idx in range(1, count + 1):
        names.append(f"{name}-{idx}")
    return names


def _is_spawn_child_tool(name: str, args: dict) -> bool:
    low = name.lower()
    if low == "invoke_subagent" or bool(DELEGATE_TASK_TOOL_RE.search(name)):
        return True
    if low == "swarm":
        act = str(args.get("action") or args.get("Action") or "").strip().lower()
        return act == "add"
    return False


def _extract_child_ids_from_text(txt: str) -> list[str]:
    found: list[str] = []
    for m in SUBAGENT_CID_RE.finditer(txt):
        v = m.group(1)
        if v and v not in found:
            found.append(v)
    for m in UUID_RE.finditer(txt):
        v = m.group(0)
        if v and v not in found:
            found.append(v)
    return found


def _load_rehydrate_context(logs_dir: Path | None) -> tuple[bool, set[str]]:
    if logs_dir is None:
        return False, set()
    rh_path = logs_dir / REHYDRATE_STATE_FILENAME
    data = _load_state(rh_path)
    if not data:
        return False, set()
    has_user = bool(data.get("session_has_user_input"))
    raw_cids = data.get("known_subagent_cids")
    known = {x.strip() for x in raw_cids if isinstance(x, str) and x.strip()} if isinstance(raw_cids, list) else set()
    return has_user, known


def _collect_own_subagent_cids(records: list[dict], limit_idx: int) -> set[str]:
    out: set[str] = set()
    by_id: dict[str, bool] = {}
    batch: list[bool] = []
    saw_spawn_no_id = False
    for idx in range(0, min(limit_idx, len(records))):
        rec = records[idx]
        rtype = str(rec.get("type") or "").upper()
        role = str(rec.get("role") or "").lower()
        if _is_assistant_record(rtype, role):
            by_id.clear()
            batch.clear()
            saw_spawn_no_id = False
            for tc in _iter_tool_call_items(rec):
                nm = str(tc.get("name") or (tc.get("function") or {}).get("name") or "").strip()
                args = _parse_tool_call_args(tc)
                is_spawn = _is_spawn_child_tool(nm, args)
                if is_spawn and nm.lower() == "swarm":
                    for cn in _extract_swarm_add_names(args):
                        out.add(cn)
                tc_id = tc.get("id") or tc.get("call_id") or tc.get("tool_call_id") or tc.get("toolCallId")
                if isinstance(tc_id, str) and tc_id:
                    by_id[tc_id] = is_spawn
                else:
                    batch.append(is_spawn)
                    if is_spawn:
                        saw_spawn_no_id = True
        elif _is_user_record(rtype, role) or rtype == "CHECKPOINT":
            by_id.clear()
            batch.clear()
            saw_spawn_no_id = False
        elif not _is_system_record(rtype, role):
            rcid = rec.get("tool_call_id") or rec.get("call_id") or rec.get("toolCallId") or rec.get("callId")
            if not rcid and isinstance(rec.get("id"), str) and rec["id"] in by_id:
                rcid = rec["id"]
            is_spawn_res = False
            if isinstance(rcid, str) and rcid in by_id:
                is_spawn_res = by_id.pop(rcid)
            elif batch:
                is_spawn_res = batch.pop(0)
            txt = _record_visible_text(rec)
            if is_spawn_res:
                for cid in _extract_child_ids_from_text(txt):
                    out.add(cid)
            elif saw_spawn_no_id and txt:
                for m in SUBAGENT_CID_RE.finditer(txt):
                    out.add(m.group(1))
    return out


def _extract_system_msg_blocks(txt: str) -> list[str]:
    blocks = SYSTEM_MSG_BLOCK_RE.findall(txt)
    return blocks if blocks else [txt]


def _extract_msg_senders(rec: dict) -> list[str]:
    txt = _record_visible_text(rec)
    if "[Message]" not in txt:
        return []
    senders: list[str] = []
    for blk in _extract_system_msg_blocks(txt):
        if "[Message]" not in blk:
            continue
        m = DELEGATED_MSG_RE.search(blk)
        if m:
            s = m.group(1).strip()
            if s:
                senders.append(s)
    return senders


def _is_delegated_task_system_msg(rec: dict, own_sub_cids: set[str], self_cid: str) -> bool:
    txt = _record_visible_text(rec)
    if "[Message]" not in txt:
        return False
    for blk in _extract_system_msg_blocks(txt):
        if "[Message]" not in blk:
            continue
        m = DELEGATED_MSG_RE.search(blk)
        if not m:
            continue
        sender = m.group(1).strip()
        if not sender or "/" in sender or sender.lower() in NON_TASK_SENDERS:
            continue
        if self_cid and _cid_matches(sender, self_cid):
            continue
        if any(_cid_matches(sender, sc) for sc in own_sub_cids):
            continue
        body = SYS_MSG_CLOSE_RE.sub("", m.group(2)).strip()
        if not body:
            continue
        body_l = body.lower()
        if not any(body_l.startswith(p.lower()) for p in NON_TASK_MSG_PREFIXES):
            return True
    return False


def _inspect_trailing_empty_response(
    records: list[dict],
    term_reason: str,
    payload: dict,
    recover_error: bool,
    self_cid: str = "",
    rh_has_user: bool = False,
    rh_known_subs: set[str] | None = None,
) -> dict | None:
    target_idx = -1
    target_rec: dict | None = None
    for idx in range(len(records) - 1, -1, -1):
        rec = records[idx]
        rtype = str(rec.get("type") or "").upper()
        role = str(rec.get("role") or "").lower()
        if _is_system_record(rtype, role):
            if _is_synthetic_recovery_prompt(rec):
                return None
            continue
        if _is_assistant_record(rtype, role):
            target_idx = idx
            target_rec = rec
        break

    if target_rec is None:
        return None
    if _has_tool_calls(target_rec):
        return None

    status = str(target_rec.get("status") or "").strip().upper()
    trunc = target_rec.get("truncated_fields")
    has_trunc_content = isinstance(trunc, list) and "content" in trunc
    visible = _record_visible_text(target_rec)
    recovery_kind = ""

    if status == "DONE":
        if term_reason != "NO_TOOL_CALL":
            return None
        if target_rec.get("error") not in (None, False, ""):
            return None
        if has_trunc_content or visible:
            return None
        recovery_kind = "empty_done"
    elif status == "ERROR" and recover_error:
        if term_reason not in ERROR_TERM_REASONS:
            return None
        err_text = _extract_error_text(target_rec, payload)
        if not err_text:
            return None
        if NON_RETRYABLE_ERROR_RE.search(err_text):
            return None
        if not TRANSIENT_ERROR_RE.search(err_text):
            return None
        if visible and not has_trunc_content and not MIDSTREAM_DISCONNECT_RE.search(err_text):
            return None
        recovery_kind = "transient_error"
    else:
        return None

    session_has_user = rh_has_user or any(
        _is_user_record(str(r.get("type") or "").upper(), str(r.get("role") or "").lower())
        for r in records[:target_idx]
    )
    own_sub_cids = _collect_own_subagent_cids(records, target_idx) | (rh_known_subs or set())

    turn_anchor: str = "start"
    turn_start_idx = -1
    cp_fallback: str | None = None
    last_cp_idx = -1

    for idx in range(target_idx - 1, -1, -1):
        rec = records[idx]
        rtype = str(rec.get("type") or "").upper()
        role = str(rec.get("role") or "").lower()
        if _is_synthetic_recovery_prompt(rec):
            return None
        if _is_user_record(rtype, role):
            si = rec.get("step_index")
            turn_anchor = str(si) if _strict_int(si) else _record_digest_anchor(rec, "u")
            turn_start_idx = idx
            break
        if not session_has_user and _is_system_record(rtype, role) and _is_delegated_task_system_msg(rec, own_sub_cids, self_cid):
            si = rec.get("step_index")
            turn_anchor = f"msg:{si}" if _strict_int(si) else _record_digest_anchor(rec, "m")
            turn_start_idx = idx
            break
        if rtype == "CHECKPOINT":
            if cp_fallback is None:
                si = rec.get("step_index")
                cp_fallback = f"cp:{si}" if _strict_int(si) else _record_digest_anchor(rec, "cp")
                last_cp_idx = idx
            continue

    if recovery_kind == "empty_done":
        scan_from = max(turn_start_idx, last_cp_idx) + 1
        terminal_handoff = False
        active_async_wait = False
        has_non_sub_async = False
        saw_wake_after_async = False
        active_sub_cids: list[str] = []
        step_by_id: dict[str, bool] = {}
        step_batch: list[bool] = []
        step_saw_spawn_no_id = False

        for idx in range(scan_from, target_idx):
            rec = records[idx]
            rtype = str(rec.get("type") or "").upper()
            role = str(rec.get("role") or "").lower()
            if _is_assistant_record(rtype, role):
                if _record_visible_text(rec):
                    return None
                step_by_id.clear()
                step_batch.clear()
                step_saw_spawn_no_id = False
                step_is_handoff = False
                step_is_async = False
                tcs = list(_iter_tool_call_items(rec))
                for tc in tcs:
                    nm = str(tc.get("name") or (tc.get("function") or {}).get("name") or "").strip()
                    low = nm.lower()
                    args = _parse_tool_call_args(tc)
                    is_spawn = False
                    if low == "finish":
                        step_is_handoff = True
                    elif low == "send_message":
                        recip = str(args.get("Recipient") or args.get("recipient") or "").strip()
                        if recip and any(_cid_matches(recip, sc) for sc in own_sub_cids):
                            step_is_async = True
                            if recip not in active_sub_cids:
                                active_sub_cids.append(recip)
                        else:
                            step_is_handoff = True
                    elif low == "swarm":
                        act = str(args.get("action") or args.get("Action") or "").strip().lower()
                        if act == "add" or not act:
                            step_is_async = True
                            is_spawn = True
                            for cn in _extract_swarm_add_names(args):
                                if cn not in active_sub_cids:
                                    active_sub_cids.append(cn)
                    elif low == "invoke_subagent" or bool(DELEGATE_TASK_TOOL_RE.search(nm)):
                        step_is_async = True
                        is_spawn = True
                    elif low == "schedule" or (bool(ASYNC_DELEGATION_TOOL_RE.search(nm)) and low != "swarm"):
                        step_is_async = True
                        has_non_sub_async = True
                    elif low == "run_command" and args.get("IsDaemon") is True:
                        step_is_async = True
                        has_non_sub_async = True
                    tc_id = tc.get("id") or tc.get("call_id") or tc.get("tool_call_id") or tc.get("toolCallId")
                    if isinstance(tc_id, str) and tc_id:
                        step_by_id[tc_id] = is_spawn
                    else:
                        step_batch.append(is_spawn)
                        if is_spawn:
                            step_saw_spawn_no_id = True
                if step_is_handoff:
                    terminal_handoff = True
                if step_is_async:
                    active_async_wait = True
                    saw_wake_after_async = False
                elif tcs and saw_wake_after_async and not active_sub_cids and not has_non_sub_async:
                    active_async_wait = False
                    saw_wake_after_async = False
            elif _is_system_record(rtype, role):
                for sender in _extract_msg_senders(rec):
                    if "/" in sender:
                        if has_non_sub_async:
                            has_non_sub_async = False
                            if not active_sub_cids:
                                saw_wake_after_async = True
                        continue
                    matched_idx = [i for i, sc in enumerate(active_sub_cids) if _cid_matches(sender, sc)]
                    if matched_idx:
                        for i in reversed(matched_idx):
                            active_sub_cids.pop(i)
                        if not active_sub_cids and not has_non_sub_async:
                            saw_wake_after_async = True
            elif not _is_user_record(rtype, role) and rtype != "CHECKPOINT":
                if _has_background_task_result(rec):
                    active_async_wait = True
                    has_non_sub_async = True
                    saw_wake_after_async = False
                rcid = rec.get("tool_call_id") or rec.get("call_id") or rec.get("toolCallId") or rec.get("callId")
                if not rcid and isinstance(rec.get("id"), str) and rec["id"] in step_by_id:
                    rcid = rec["id"]
                is_spawn_res = False
                if isinstance(rcid, str) and rcid in step_by_id:
                    is_spawn_res = step_by_id.pop(rcid)
                elif step_batch:
                    is_spawn_res = step_batch.pop(0)
                txt = _record_visible_text(rec)
                if is_spawn_res:
                    for cid in _extract_child_ids_from_text(txt):
                        if cid not in active_sub_cids:
                            active_sub_cids.append(cid)
                        own_sub_cids.add(cid)
                elif step_saw_spawn_no_id and txt:
                    for m in SUBAGENT_CID_RE.finditer(txt):
                        cid = m.group(1)
                        if cid not in active_sub_cids:
                            active_sub_cids.append(cid)
                        own_sub_cids.add(cid)
        if terminal_handoff or active_async_wait:
            return None

    if turn_anchor == "start" and cp_fallback is not None:
        turn_anchor = cp_fallback

    latest_visible_key = ""
    for vidx in range(target_idx - 1, -1, -1):
        vrec = records[vidx]
        vrtype = str(vrec.get("type") or "").upper()
        vrole = str(vrec.get("role") or "").lower()
        vstatus = str(vrec.get("status") or "").strip().upper()
        if (
            _is_assistant_record(vrtype, vrole)
            and vstatus != "ERROR"
            and vrec.get("error") in (None, False, "")
        ):
            has_vis = bool(_record_visible_text(vrec))
            has_prior_handoff = (
                not session_has_user
                and turn_start_idx >= 0
                and vidx < turn_start_idx
                and bool(_tool_call_names(vrec) & SUBAGENT_HANDOFF_TOOLS)
            )
            if has_vis or has_prior_handoff:
                vsi = vrec.get("step_index")
                vprefix = "v" if has_vis else "h"
                vanchor = f"{vprefix}:{vsi}" if _strict_int(vsi) else _record_digest_anchor(vrec, vprefix)
                vcreated = str(vrec.get("created_at") or vrec.get("completed_at") or "").strip()
                latest_visible_key = f"{vanchor}|{vcreated}"
                break

    resp_step = (
        str(target_rec.get("step_index"))
        if _strict_int(target_rec.get("step_index"))
        else _record_digest_anchor(target_rec, "s")
    )
    resp_created = str(target_rec.get("created_at") or target_rec.get("completed_at") or "").strip()
    return {
        "step_key": f"{resp_step}|{resp_created}",
        "turn_key": f"turn:{turn_anchor}",
        "has_real_user_anchor": not str(turn_anchor).startswith(("start", "cp:")),
        "latest_visible_key": latest_visible_key,
        "kind": recovery_kind,
    }


def _sanitize_turn_counts(raw_counts: object) -> dict[str, int]:
    if not isinstance(raw_counts, dict):
        return {}
    return {
        k: v
        for k, v in raw_counts.items()
        if isinstance(k, str) and _strict_int(v) and v >= 0
    }


def _run(emit) -> None:
    if _is_disabled_by_env():
        return emit({})
    raw = sys.stdin.read().lstrip("\ufeff")
    if not raw.strip():
        return emit({})
    try:
        payload = json.loads(raw)
    except Exception:
        return emit({})
    if not isinstance(payload, dict):
        return emit({})

    hook_event = str(payload.get("hookEventName") or "").strip()
    if hook_event and hook_event != "Stop":
        return emit({})

    term_reason = str(payload.get("terminationReason") or "").strip().upper()
    recover_error = _env_flag("AGY_EMPTY_GUARD_RECOVER_ERROR", True)
    allowed_reasons = ERROR_TERM_REASONS if recover_error else frozenset({"NO_TOOL_CALL"})
    if term_reason not in allowed_reasons:
        return emit({})
    if payload.get("fullyIdle") is False or payload.get("continuationActive") is True:
        return emit({})

    t_path = _resolve_transcript(payload)
    if t_path is None:
        return emit({})

    records = _read_tail_records(t_path)
    if not records:
        return emit({})

    session_key = _resolve_session_key(payload, t_path)
    self_cid = "" if session_key == "default" else session_key
    rh_has_user, rh_known_subs = _load_rehydrate_context(t_path.parent)
    hit = _inspect_trailing_empty_response(
        records,
        term_reason,
        payload,
        recover_error,
        self_cid=self_cid,
        rh_has_user=rh_has_user,
        rh_known_subs=rh_known_subs,
    )
    if hit is None:
        return emit({})

    state_path = t_path.parent / STATE_FILENAME
    if _is_link(state_path) or _is_link(state_path.parent):
        return emit({})
    state = _load_state(state_path)

    raw_sessions = state.get("sessions")
    sessions: dict[str, dict] = (
        {k: v for k, v in raw_sessions.items() if isinstance(k, str) and isinstance(v, dict)}
        if isinstance(raw_sessions, dict)
        else {}
    )
    sess = sessions.get(session_key)
    if sess is None:
        if not sessions and (state.get("last_recovered_step") or state.get("turn_counts")):
            sess = {
                "last_recovered_step": state.get("last_recovered_step"),
                "last_recovered_turn": state.get("last_recovered_turn"),
                "last_recovered_at": state.get("last_recovered_at"),
                "last_visible_key": str(state.get("last_visible_key") or ""),
                "consecutive_recoveries": state.get("consecutive_recoveries", 1 if state.get("last_recovered_step") else 0),
                "turn_counts": _sanitize_turn_counts(state.get("turn_counts")),
            }
        else:
            sess = {}

    step_key = hit["step_key"]
    turn_key = hit["turn_key"]
    latest_visible_key = hit["latest_visible_key"]
    max_retries = _env_int("AGY_EMPTY_GUARD_MAX_RETRIES_PER_TURN", 1, 1, 2)

    if sess.get("last_recovered_step") == step_key:
        return emit({})

    prev_visible_key = str(sess.get("last_visible_key") or "")
    raw_consec = sess.get("consecutive_recoveries")
    consecutive = raw_consec if _strict_int(raw_consec) and raw_consec >= 0 else 0
    if latest_visible_key and latest_visible_key != prev_visible_key:
        consecutive = 0
    if consecutive >= 1:
        return emit({})

    turn_counts = _sanitize_turn_counts(sess.get("turn_counts"))
    used_for_turn = turn_counts.get(turn_key, 0)
    if used_for_turn >= max_retries:
        return emit({})

    turn_counts[turn_key] = used_for_turn + 1
    now_ts = int(time.time())
    next_sess = {
        "last_recovered_step": step_key,
        "last_recovered_turn": turn_key,
        "last_recovered_kind": hit["kind"],
        "last_recovered_at": now_ts,
        "last_visible_key": latest_visible_key,
        "consecutive_recoveries": consecutive + 1,
        "turn_counts": dict(list(turn_counts.items())[-MAX_TURN_COUNTS:]),
    }
    sessions.pop(session_key, None)
    sessions[session_key] = next_sess
    trimmed_sessions = dict(list(sessions.items())[-MAX_TRACKED_SESSIONS:])

    next_state = {
        "last_recovered_step": step_key,
        "last_recovered_turn": turn_key,
        "last_recovered_kind": hit["kind"],
        "last_recovered_at": now_ts,
        "last_visible_key": latest_visible_key,
        "consecutive_recoveries": consecutive + 1,
        "turn_counts": next_sess["turn_counts"],
        "sessions": trimmed_sessions,
    }
    if not _save_state(state_path, next_state):
        return emit({})

    reason = TRANSIENT_ERROR_RECOVERY_REASON if hit["kind"] == "transient_error" else RECOVERY_REASON
    emit({"decision": "continue", "reason": reason})


def main() -> None:
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace", newline="\n")
    wrote_stdout = False

    def emit(obj: dict) -> None:
        nonlocal wrote_stdout
        if wrote_stdout:
            return
        line = json.dumps(obj, ensure_ascii=False) + "\n"
        wrote_stdout = True
        sys.stdout.write(line)
        sys.stdout.flush()

    try:
        _run(emit)
    except Exception:
        if not wrote_stdout:
            emit({})


if __name__ == "__main__":
    main()
