'use strict';
(function (rootScope) {
  const DEFAULT_SUCCESS_TTL_MS = 3000;

  const LEDGER_EXPORT_ERROR_CODES = Object.freeze([
    'export_unavailable',
    'save_dialog_unavailable',
    'invalid_save_path',
    'archive_read_failed',
    'storage_write_failed',
    'blob_download_failed',
    'unknown'
  ]);

  const LEDGER_EXPORT_ERROR_CODE_SET = new Set(LEDGER_EXPORT_ERROR_CODES);

  const LEDGER_EXPORT_RETRYABLE_BY_CODE = Object.freeze({
    export_unavailable: false,
    save_dialog_unavailable: false,
    invalid_save_path: false,
    archive_read_failed: true,
    storage_write_failed: true,
    blob_download_failed: true,
    unknown: true
  });

  const ERROR_CODE_I18N_KEY = Object.freeze({
    export_unavailable: 'ledgerExport.errUnavailable',
    save_dialog_unavailable: 'ledgerExport.errSaveDialogUnavailable',
    invalid_save_path: 'ledgerExport.errInvalidSavePath',
    archive_read_failed: 'ledgerExport.errArchiveReadFailed',
    storage_write_failed: 'ledgerExport.errStorageWriteFailed',
    blob_download_failed: 'ledgerExport.errBlobDownloadFailed',
    unknown: 'ledgerExport.errUnknown'
  });

  const FALLBACK_MESSAGES_EN = Object.freeze({
    'ledgerExport.retry': 'Retry',
    'ledgerExport.dismiss': 'Dismiss',
    'ledgerExport.errUnavailable': 'Export is unavailable in this environment',
    'ledgerExport.errSaveDialogUnavailable': 'Unable to open the save dialog',
    'ledgerExport.errInvalidSavePath': 'The selected save path is invalid',
    'ledgerExport.errArchiveReadFailed': 'Could not read local usage records. Try again.',
    'ledgerExport.errStorageWriteFailed':
      'Could not write the export file. Check disk space or permissions.',
    'ledgerExport.errBlobDownloadFailed': 'Browser file download failed. Try again.',
    'ledgerExport.errUnknown': 'An unexpected error occurred during export. Try again.'
  });

  const FS_ERROR_CODE_SET = new Set([
    'EACCES',
    'EPERM',
    'ENOSPC',
    'EROFS',
    'ENOENT',
    'EISDIR',
    'ENOTDIR',
    'EBUSY',
    'EMFILE',
    'ENFILE',
    'EIO',
    'EXDEV',
    'ENAMETOOLONG',
    'EDQUOT',
    'EFBIG',
    'EEXIST'
  ]);

  const FS_SYSCALL_SET = new Set([
    'open',
    'write',
    'rename',
    'mkdir',
    'unlink',
    'fsync',
    'copyfile',
    'chmod',
    'truncate'
  ]);

  function classifyLedgerExportError(errOrRes) {
    if (errOrRes && typeof errOrRes === 'object') {
      const explicitCode = typeof errOrRes.errorCode === 'string' ? errOrRes.errorCode.trim() : '';
      if (LEDGER_EXPORT_ERROR_CODE_SET.has(explicitCode)) {
        const retryable =
          typeof errOrRes.retryable === 'boolean'
            ? errOrRes.retryable
            : Boolean(LEDGER_EXPORT_RETRYABLE_BY_CODE[explicitCode]);
        return { errorCode: explicitCode, retryable };
      }
      const sysCode = typeof errOrRes.code === 'string' ? errOrRes.code.trim().toUpperCase() : '';
      const syscall =
        typeof errOrRes.syscall === 'string' ? errOrRes.syscall.trim().toLowerCase() : '';
      if (FS_ERROR_CODE_SET.has(sysCode) || FS_SYSCALL_SET.has(syscall)) {
        return { errorCode: 'storage_write_failed', retryable: true };
      }
      if (sysCode.startsWith('SQLITE_')) {
        return { errorCode: 'archive_read_failed', retryable: true };
      }
    }

    const rawToken =
      typeof errOrRes === 'string'
        ? errOrRes.trim()
        : String(errOrRes?.error || errOrRes?.message || '').trim();
    const lower = rawToken.toLowerCase();

    if (LEDGER_EXPORT_ERROR_CODE_SET.has(lower)) {
      return {
        errorCode: lower,
        retryable: Boolean(LEDGER_EXPORT_RETRYABLE_BY_CODE[lower])
      };
    }
    if (lower === 'export_api_unavailable' || lower === 'export_unavailable') {
      return { errorCode: 'export_unavailable', retryable: false };
    }
    if (lower === 'save_dialog_required' || lower === 'save_dialog_unavailable') {
      return { errorCode: 'save_dialog_unavailable', retryable: false };
    }
    if (lower === 'invalid_save_path') {
      return { errorCode: 'invalid_save_path', retryable: false };
    }
    if (lower === 'blob_download_failed') {
      return { errorCode: 'blob_download_failed', retryable: true };
    }
    if (
      lower === 'sqlite_cold_archive_read_failed' ||
      lower === 'sqlite_hot_stream_failed' ||
      lower.includes('sqlite') ||
      lower.includes('archive_read_failed')
    ) {
      return { errorCode: 'archive_read_failed', retryable: true };
    }
    if (
      /\b(eacces|eperm|enospc|erofs|enoent|eisdir|enotdir|ebusy|emfile|enfile|eio|exdev|enametoolong|edquot|efbig)\b/i.test(
        rawToken
      ) ||
      lower.includes('permission denied') ||
      lower.includes('no space left') ||
      lower.includes('read-only file system')
    ) {
      return { errorCode: 'storage_write_failed', retryable: true };
    }
    return { errorCode: 'unknown', retryable: true };
  }

  function resolveExportErrorMessage(errOrRes, translate) {
    const { errorCode, retryable } = classifyLedgerExportError(errOrRes);
    const key = ERROR_CODE_I18N_KEY[errorCode] || ERROR_CODE_I18N_KEY.unknown;
    let reason = '';
    if (typeof translate === 'function') {
      const translated = translate(key);
      if (translated && translated !== key) {
        reason = String(translated);
      } else {
        const generic = translate(ERROR_CODE_I18N_KEY.unknown);
        if (generic && generic !== ERROR_CODE_I18N_KEY.unknown) {
          reason = String(generic);
        }
      }
    }
    if (!reason) {
      reason = FALLBACK_MESSAGES_EN[key] || FALLBACK_MESSAGES_EN['ledgerExport.errUnknown'];
    }
    return { errorCode, retryable, reason };
  }

  function createLedgerExportController(options = {}) {
    const successAutoDismissMs = Number.isFinite(Number(options.successAutoDismissMs))
      ? Math.max(0, Number(options.successAutoDismissMs))
      : DEFAULT_SUCCESS_TTL_MS;
    const translate = typeof options.translate === 'function' ? options.translate : null;
    const formatOkMessage =
      typeof options.formatOkMessage === 'function' ? options.formatOkMessage : (_res, _req) => '';
    const formatFailMessage =
      typeof options.formatFailMessage === 'function'
        ? options.formatFailMessage
        : (reason) => String(reason || '');
    const getEmptyMessage =
      typeof options.getEmptyMessage === 'function' ? options.getEmptyMessage : () => '';
    const onStateChange =
      typeof options.onStateChange === 'function' ? options.onStateChange : () => {};
    const setTimer = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
    const clearTimer =
      typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;

    const state = {
      busy: false,
      notice: null,
      lastRequest: null,
      disposed: false
    };
    let lastRunner = typeof options.runExport === 'function' ? options.runExport : null;
    let successTimer = null;

    function clearSuccessTimer() {
      if (successTimer != null) {
        clearTimer(successTimer);
        successTimer = null;
      }
    }

    function snapshot() {
      return {
        busy: state.busy,
        notice: state.notice ? { ...state.notice } : null,
        lastRequest: state.lastRequest ? { ...state.lastRequest } : null,
        disposed: state.disposed
      };
    }

    function emit() {
      if (!state.disposed) {
        onStateChange(snapshot());
      }
    }

    function dismiss() {
      clearSuccessTimer();
      if (!state.notice) return;
      state.notice = null;
      emit();
    }

    function showSuccess(message) {
      if (state.disposed) return;
      clearSuccessTimer();
      const text = String(message || '');
      if (!text) {
        state.notice = null;
        emit();
        return;
      }
      state.notice = {
        kind: 'ok',
        message: text,
        errorCode: null,
        retryable: false,
        persistent: false
      };
      emit();
      successTimer = setTimer(() => {
        successTimer = null;
        if (state.disposed) return;
        if (state.notice && state.notice.kind === 'ok') {
          state.notice = null;
          emit();
        }
      }, successAutoDismissMs);
    }

    function showError(message, meta = {}) {
      if (state.disposed) return;
      clearSuccessTimer();
      const text = String(message || '');
      if (!text) {
        state.notice = null;
        emit();
        return;
      }
      state.notice = {
        kind: 'err',
        message: text,
        errorCode: meta.errorCode || null,
        retryable: Boolean(meta.retryable),
        persistent: true
      };
      emit();
    }

    async function run(request = {}, runner = null) {
      if (state.busy || state.disposed) {
        return { ok: false, ignored: true, busy: state.busy };
      }
      const effectiveRunner = typeof runner === 'function' ? runner : lastRunner;
      if (typeof runner === 'function') {
        lastRunner = runner;
      }
      state.lastRequest =
        request && typeof request === 'object' ? { ...request } : { format: 'csv' };
      state.busy = true;
      emit();

      let settledRes = null;
      try {
        if (typeof effectiveRunner !== 'function') {
          settledRes = {
            ok: false,
            canceled: false,
            empty: false,
            errorCode: 'export_unavailable',
            retryable: false
          };
        } else {
          settledRes = await effectiveRunner(state.lastRequest);
        }
        if (state.disposed) return settledRes;
        if (settledRes?.canceled) {
          return settledRes;
        }
        if (settledRes?.empty || (settledRes?.ok !== false && Number(settledRes?.count) === 0)) {
          showError(getEmptyMessage(settledRes, state.lastRequest), {
            errorCode: null,
            retryable: false
          });
          return settledRes;
        }
        if (!settledRes || settledRes.ok === false) {
          const { errorCode, retryable, reason } = resolveExportErrorMessage(settledRes, translate);
          showError(formatFailMessage(reason, { errorCode, retryable }), { errorCode, retryable });
          return {
            ...(settledRes && typeof settledRes === 'object' ? settledRes : {}),
            ok: false,
            errorCode,
            retryable
          };
        }
        showSuccess(formatOkMessage(settledRes, state.lastRequest));
        return settledRes;
      } catch (err) {
        try {
          console.error?.(
            '[ledger-export] export failed:',
            err?.code || err?.message || String(err)
          );
        } catch {}
        if (!state.disposed) {
          const { errorCode, retryable, reason } = resolveExportErrorMessage(err, translate);
          showError(formatFailMessage(reason, { errorCode, retryable }), { errorCode, retryable });
          return { ok: false, canceled: false, empty: false, errorCode, retryable };
        }
        return { ok: false, canceled: false, empty: false, errorCode: 'unknown', retryable: true };
      } finally {
        state.busy = false;
        emit();
      }
    }

    async function retry() {
      if (state.busy || state.disposed || !state.lastRequest) {
        return { ok: false, ignored: true, busy: state.busy };
      }
      return run(state.lastRequest, lastRunner);
    }

    function dispose() {
      state.disposed = true;
      clearSuccessTimer();
      state.busy = false;
      state.notice = null;
    }

    return {
      getState: snapshot,
      isBusy: () => state.busy,
      run,
      retry,
      dismiss,
      showSuccess,
      showError,
      dispose
    };
  }

  const exported = {
    DEFAULT_SUCCESS_TTL_MS,
    LEDGER_EXPORT_ERROR_CODES,
    LEDGER_EXPORT_RETRYABLE_BY_CODE,
    ERROR_CODE_I18N_KEY,
    classifyLedgerExportError,
    resolveExportErrorMessage,
    createLedgerExportController
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
  if (rootScope && typeof rootScope === 'object') {
    rootScope.AGLedgerExportController = exported;
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
