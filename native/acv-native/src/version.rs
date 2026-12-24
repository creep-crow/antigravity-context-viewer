use serde_json::{json, Map, Value};

use crate::emit::to_compact_json;

pub const ENGINE_NAME: &str = "acv-native";
pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const PRODUCT_VERSION: &str = env!("ACV_PRODUCT_VERSION");
pub const PROTOCOL: u32 = 1;
pub const TARGET_TRIPLE: &str = env!("ACV_TARGET");
pub const BUILD_GIT_SHA: &str = env!("ACV_GIT_SHA");
pub const BUILD_PROFILE: &str = env!("ACV_PROFILE");

pub const PINNED_REHYDRATE: &str =
    "b2a9ea889a0d4f7497a97330e51def49447c5620fbbc2fb9af16ec14ad10137c";
pub const PINNED_NUDGE: &str = "c8cbed4d7372724d3705973536f3647a35c6d8b9b16d69a2010fdabb505eec3d";
pub const PINNED_ATTACH: &str = "5c941c42546126d4105beb0a5ef93e98efe0bd0af81ba7df39de5326ec72a6b4";

pub fn version_json_value() -> Value {
    let mut pins = Map::new();
    pins.insert(
        "rehydrate_after_compact.py".to_string(),
        Value::String(PINNED_REHYDRATE.to_string()),
    );
    pins.insert(
        "silent_turn_nudge.py".to_string(),
        Value::String(PINNED_NUDGE.to_string()),
    );
    pins.insert(
        "attachment_scan.py".to_string(),
        Value::String(PINNED_ATTACH.to_string()),
    );

    let mut build = Map::new();
    build.insert(
        "gitSha".to_string(),
        Value::String(BUILD_GIT_SHA.to_string()),
    );
    build.insert(
        "profile".to_string(),
        Value::String(BUILD_PROFILE.to_string()),
    );

    let mut root = Map::new();
    root.insert("name".to_string(), Value::String(ENGINE_NAME.to_string()));
    root.insert(
        "engineVersion".to_string(),
        Value::String(ENGINE_VERSION.to_string()),
    );
    root.insert(
        "productVersion".to_string(),
        Value::String(PRODUCT_VERSION.to_string()),
    );
    root.insert("protocol".to_string(), json!(PROTOCOL));
    root.insert(
        "target".to_string(),
        Value::String(TARGET_TRIPLE.to_string()),
    );
    root.insert(
        "capabilities".to_string(),
        json!([
            "hook.rehydrate.v1",
            "hook.silent-nudge.v1",
            "attachment-scan.v1",
            "session-digest.v1"
        ]),
    );
    root.insert("parityPins".to_string(), Value::Object(pins));
    root.insert("build".to_string(), Value::Object(build));
    Value::Object(root)
}

pub fn run_version(as_json: bool) {
    use std::io::{self, Write};
    let mut out = io::stdout().lock();
    if as_json {
        let line = to_compact_json(&version_json_value());
        let _ = out.write_all(line.as_bytes());
        let _ = out.write_all(b"\n");
    } else {
        let _ = writeln!(
            out,
            "{} {} (product {}, {})",
            ENGINE_NAME, ENGINE_VERSION, PRODUCT_VERSION, TARGET_TRIPLE
        );
    }
    let _ = out.flush();
}
