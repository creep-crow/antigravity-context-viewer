'use strict';

const CORE_SHARED_RUNTIME_FILES = Object.freeze([
  'runtime-manifest.js',
  'asar-engine.js',
  'modules-config.js',
  'meter-core.js',
  'meter-metrics-spec.js',
  'meter-collector.js',
  'meter-storage.js',
  'meter-proxy.js',
  'cloudcode-proxy.js',
  'custom-generation.js',
  'model-pricing.js',
  'provider-catalog.js',
  'custom-models.js',
  'model-icons.js',
  'role-picker.js',
  'swarm-native-bridge.js',
  'meter-cli-launcher.js',
  'meter-cli-monitor.js',
  'meter-cli-ui.js',
  'meter-context-unlock.js',
  'meter-accounts.js',
  'meter-webhook.js',
  'meter-mcp.js',
  'meter-task-quota.js',
  'meter-quota-ledger.js',
  'meter-quota-autostart.js',
  'meter-github-http.js',
  'meter-star-badge.js',
  'meter-community-submit.js',
  'meter-session-export.js',
  'meter-redaction.js',
  'meter-ledger-export.js',
  'meter-ledger-filter.js',
  'meter-annotations.js',
  'meter-otlp-exporter.js',
  'meter-file-reveal.js',
  'meter-workspace-fs.js',
  'meter-media-preview.js',
  'macos-binary-utils.js',
  'wsl-bridge-utils.js',
  'local-api.js',
  'attachment_scan.py'
]);

const CORE_DESKTOP_INSTALL_FILES = Object.freeze([
  'launch-proxy-probe.js',
  'modular-installer.js',
  'host-recovery.js',
  'host-guard.js',
  'autostart.js',
  'install.js',
  'restore.js',
  'live-i18n.js',
  'meter-main.js',
  'request-replay.js',
  'meter-renderer.js',
  'meter-cli-adapter.js',
  'meter-cli-companion.js',
  'meter-enhance.js',
  'meter-rehydrate.js',
  'native-bin.js',
  'meter-autoguard.js',
  'meter-config-sync.js',
  'meter-next-prompt.js',
  'meter-step-translator.js',
  'meter-session-batch.js',
  'meter-session-bookmarks.js',
  'meter-sidebar-decorations.js',
  'meter-session-storage-stats.js',
  'meter-session-search-index.js'
]);

const PACKAGE_MANIFEST_FILES = Object.freeze(['package.json']);

const LIVE_AND_SIDECAR_FILES = Object.freeze([
  'plugin.json',
  'mcp_config.json',
  'cli.js',
  'native-plugin-installer.js',
  'launcher-config.js',
  'live-host.js',
  'sidecars/panel/sidecar.json',
  'sidecars/panel/main.mjs',
  'sidecars/panel/mcp-entry.mjs',
  'sidecars/panel/single-flight-cache.mjs',
  'sidecars/panel/sidecar-ui.html',
  'sidecars/panel/sidecar-ui.js',
  'sidecars/panel/sidecar-ui.css',
  'sidecars/panel/sidecar-i18n.json',
  'rehydrate/rehydrate_after_compact.py',
  'rehydrate/empty_response_guard.py',
  'rehydrate/silent_turn_nudge.py',
  'autoguard/auto_guard_hook.js',
  'i18n/zh-CN.json',
  'i18n/i18n-runtime.js'
]);

const SHARED_DOCS_AND_UNLOCK_FILES = Object.freeze([
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
  'README.md',
  'README.zh-CN.md',
  'README.en.md',
  'assets/logo.png',
  'rehydrate/README.md',
  'unlock/README.md',
  'unlock/language-server/README.md',
  'unlock/language-server/patch-language_server.py',
  'unlock/agy-cli/README.md',
  'unlock/agy-cli/README-Windows.md',
  'unlock/agy-cli/FINDINGS.md',
  'unlock/agy-cli/agy-patch.py',
  'unlock/agy-cli/apply.sh',
  'unlock/agy-cli/verify_tui.py'
]);

const NATIVE_PLUGIN_SCRIPT_FILES = Object.freeze([
  'install-plugin.bat',
  'install-plugin.sh',
  'uninstall-plugin.bat',
  'uninstall-plugin.sh'
]);

const RELEASE_ONLY_DOC_FILES = Object.freeze([
  'README.ja.md',
  'README.ko.md',
  'README.es.md',
  'AGENTS.md',
  'CONTRIBUTING.md'
]);

const RESTORE_ONLY_FILES = Object.freeze(['meter-manifest.json']);

const VSCODE_RUNTIME_EXTRA_FILES = Object.freeze(['ide-bridge.js']);

function composeManifest(...groups) {
  return Object.freeze(Array.from(new Set(groups.flat())));
}

const INSTALL_ADDITIONS = composeManifest(CORE_SHARED_RUNTIME_FILES, CORE_DESKTOP_INSTALL_FILES);

const RESTORE_ADDITIONS = composeManifest(INSTALL_ADDITIONS, RESTORE_ONLY_FILES);

const LIVE_RUNTIME_FILES = composeManifest(
  PACKAGE_MANIFEST_FILES,
  LIVE_AND_SIDECAR_FILES,
  INSTALL_ADDITIONS
);

const NATIVE_PLUGIN_FILES = composeManifest(
  PACKAGE_MANIFEST_FILES,
  LIVE_AND_SIDECAR_FILES,
  INSTALL_ADDITIONS,
  SHARED_DOCS_AND_UNLOCK_FILES,
  NATIVE_PLUGIN_SCRIPT_FILES
);

const COMMON_FILES = composeManifest(
  PACKAGE_MANIFEST_FILES,
  LIVE_AND_SIDECAR_FILES,
  INSTALL_ADDITIONS,
  SHARED_DOCS_AND_UNLOCK_FILES,
  RELEASE_ONLY_DOC_FILES
);

const VSCODE_RUNTIME_FILES = composeManifest(
  VSCODE_RUNTIME_EXTRA_FILES,
  CORE_SHARED_RUNTIME_FILES,
  PACKAGE_MANIFEST_FILES
);

module.exports = {
  CORE_SHARED_RUNTIME_FILES,
  CORE_DESKTOP_INSTALL_FILES,
  PACKAGE_MANIFEST_FILES,
  LIVE_AND_SIDECAR_FILES,
  SHARED_DOCS_AND_UNLOCK_FILES,
  NATIVE_PLUGIN_SCRIPT_FILES,
  RELEASE_ONLY_DOC_FILES,
  RESTORE_ONLY_FILES,
  VSCODE_RUNTIME_EXTRA_FILES,
  composeManifest,
  INSTALL_ADDITIONS,
  RESTORE_ADDITIONS,
  LIVE_RUNTIME_FILES,
  NATIVE_PLUGIN_FILES,
  COMMON_FILES,
  VSCODE_RUNTIME_FILES
};
