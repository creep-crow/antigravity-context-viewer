'use strict';
(function (rootScope) {
  const DEFAULT_MAX_NOTE_LENGTH = 4000;
  const DEFAULT_MAX_LABEL_LENGTH = 64;

  function normalizeAnnotationLabels(labels, maxLabelLength = DEFAULT_MAX_LABEL_LENGTH) {
    if (!Array.isArray(labels)) return [];
    const seen = new Set();
    const out = [];
    for (const raw of labels) {
      const clean = String(raw || '').trim().slice(0, maxLabelLength);
      if (!clean) continue;
      const lower = clean.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      out.push(clean);
    }
    return out;
  }

  function normalizeAnnotationSnapshot(summary, maxNoteLength = DEFAULT_MAX_NOTE_LENGTH) {
    const src = summary && typeof summary === 'object' ? summary : {};
    return {
      booleanValue: typeof src.booleanValue === 'boolean' ? src.booleanValue : null,
      numericValue:
        typeof src.numericValue === 'number' && Number.isFinite(src.numericValue)
          ? src.numericValue
          : null,
      labels: normalizeAnnotationLabels(src.labels),
      note: String(src.note || '').slice(0, maxNoteLength)
    };
  }

  function cloneAnnotationSnapshot(snap) {
    return {
      booleanValue: typeof snap?.booleanValue === 'boolean' ? snap.booleanValue : null,
      numericValue:
        typeof snap?.numericValue === 'number' && Number.isFinite(snap.numericValue)
          ? snap.numericValue
          : null,
      labels: Array.isArray(snap?.labels) ? snap.labels.slice() : [],
      note: String(snap?.note || '')
    };
  }

  function createEmptyAnnotationSnapshot() {
    return {
      booleanValue: null,
      numericValue: null,
      labels: [],
      note: ''
    };
  }

  function hasSnapshotContent(snap) {
    if (!snap || typeof snap !== 'object') return false;
    return Boolean(
      typeof snap.booleanValue === 'boolean' ||
        (typeof snap.numericValue === 'number' && Number.isFinite(snap.numericValue)) ||
        (Array.isArray(snap.labels) && snap.labels.length > 0) ||
        Boolean(snap.note)
    );
  }

  function hasSummaryContent(summary) {
    if (!summary || typeof summary !== 'object') return false;
    return Boolean(
      Number(summary.count || 0) > 0 ||
        typeof summary.booleanValue === 'boolean' ||
        (typeof summary.numericValue === 'number' && Number.isFinite(summary.numericValue)) ||
        (Array.isArray(summary.labels) && summary.labels.length > 0) ||
        Boolean(summary.note)
    );
  }

  function createAnnotationStateController(options = {}) {
    const maxNoteLength =
      Number.isFinite(Number(options.maxNoteLength)) && Number(options.maxNoteLength) > 0
        ? Math.floor(Number(options.maxNoteLength))
        : DEFAULT_MAX_NOTE_LENGTH;
    const maxLabelLength =
      Number.isFinite(Number(options.maxLabelLength)) && Number(options.maxLabelLength) > 0
        ? Math.floor(Number(options.maxLabelLength))
        : DEFAULT_MAX_LABEL_LENGTH;

    const callKey = String(options.callKey || '').trim();
    const cascadeId = String(options.cascadeId || '').trim();
    const stepIndex =
      options.stepIndex != null && Number.isFinite(Number(options.stepIndex))
        ? Math.floor(Number(options.stepIndex))
        : null;
    const source = String(options.source || 'ui').trim() || 'ui';
    const configKey = String(options.configKey || 'user_feedback').trim() || 'user_feedback';
    const scoreName = String(options.scoreName || 'user_feedback').trim() || 'user_feedback';

    const isActiveFn = typeof options.isActive === 'function' ? options.isActive : () => true;
    const getNoteTextFn = typeof options.getNoteText === 'function' ? options.getNoteText : null;
    const hydrateFn = typeof options.hydrate === 'function' ? options.hydrate : null;
    const saveFn = typeof options.save === 'function' ? options.save : null;
    const deleteFn = typeof options.delete === 'function' ? options.delete : null;
    const onStateChange = typeof options.onStateChange === 'function' ? options.onStateChange : () => {};
    const onHydrated = typeof options.onHydrated === 'function' ? options.onHydrated : () => {};
    const onSaveSuccess = typeof options.onSaveSuccess === 'function' ? options.onSaveSuccess : () => {};
    const onSaveError = typeof options.onSaveError === 'function' ? options.onSaveError : () => {};
    const onDeleteSuccess = typeof options.onDeleteSuccess === 'function' ? options.onDeleteSuccess : () => {};
    const onDeleteError = typeof options.onDeleteError === 'function' ? options.onDeleteError : () => {};

    const initialSnap = normalizeAnnotationSnapshot(options.initialSummary, maxNoteLength);
    const state = {
      committed: cloneAnnotationSnapshot(initialSnap),
      draft: cloneAnnotationSnapshot(initialSnap),
      dirty: {
        booleanValue: false,
        numericValue: false,
        labels: false,
        note: false
      },
      hydrated: Boolean(options.hydrated),
      busy: false,
      busyAction: null,
      fetchSeq: 0,
      commitSeq: 0,
      disposed: false
    };

    let inFlightHydratePromise = null;

    function snapshot() {
      return {
        committed: cloneAnnotationSnapshot(state.committed),
        draft: cloneAnnotationSnapshot(state.draft),
        dirty: { ...state.dirty },
        hydrated: state.hydrated,
        busy: state.busy,
        busyAction: state.busyAction,
        fetchSeq: state.fetchSeq,
        commitSeq: state.commitSeq,
        disposed: state.disposed
      };
    }

    function emit() {
      if (!state.disposed && isActiveFn()) {
        onStateChange(snapshot());
      }
    }

    function resetDirty(preserveNote = false) {
      state.dirty.booleanValue = false;
      state.dirty.numericValue = false;
      state.dirty.labels = false;
      if (!preserveNote) {
        state.dirty.note = false;
      }
    }

    function restoreDraftFromCommitted() {
      const keepUnsavedNote = Boolean(state.dirty.note);
      const preservedNote = keepUnsavedNote ? state.draft.note : state.committed.note;
      state.draft = cloneAnnotationSnapshot(state.committed);
      if (keepUnsavedNote) {
        state.draft.note = preservedNote;
      }
      resetDirty(keepUnsavedNote);
    }

    function applyFetchedSummary(fetchedSummary) {
      if (!fetchedSummary || typeof fetchedSummary !== 'object') return;
      const norm = normalizeAnnotationSnapshot(fetchedSummary, maxNoteLength);
      state.committed = cloneAnnotationSnapshot(norm);
      if (!state.dirty.booleanValue && typeof fetchedSummary.booleanValue === 'boolean') {
        state.draft.booleanValue = norm.booleanValue;
      }
      if (
        !state.dirty.numericValue &&
        typeof fetchedSummary.numericValue === 'number' &&
        Number.isFinite(fetchedSummary.numericValue)
      ) {
        state.draft.numericValue = norm.numericValue;
      }
      if (!state.dirty.labels && Array.isArray(fetchedSummary.labels)) {
        state.draft.labels = norm.labels.slice();
      }
      if (!state.dirty.note && typeof fetchedSummary.note === 'string') {
        state.draft.note = norm.note;
      }
    }

    async function hydrateInternal(opts = {}) {
      const allowWhileBusy = Boolean(opts && opts.allowWhileBusy);
      if (state.disposed || !hydrateFn) return null;
      if (!allowWhileBusy && state.busy) return null;
      if (!allowWhileBusy && inFlightHydratePromise) return inFlightHydratePromise;
      const myFetchSeq = ++state.fetchSeq;
      const startCommitSeq = state.commitSeq;
      const promise = (async () => {
        try {
          const fetched = await hydrateFn({ callKey, cascadeId, stepIndex, fetchSeq: myFetchSeq });
          if (
            state.disposed ||
            !isActiveFn() ||
            myFetchSeq !== state.fetchSeq ||
            state.commitSeq !== startCommitSeq ||
            (!allowWhileBusy && state.busy)
          ) {
            return null;
          }
          if (fetched && typeof fetched === 'object' && fetched.ok === false) {
            return null;
          }
          const rawSummary =
            fetched && typeof fetched === 'object' && Object.hasOwn(fetched, 'summary')
              ? fetched.summary
              : fetched;
          const effectiveSummary = hasSummaryContent(rawSummary) ? rawSummary : null;
          state.hydrated = true;
          if (effectiveSummary) {
            applyFetchedSummary(effectiveSummary);
          }
          onHydrated(effectiveSummary, snapshot());
          emit();
          return effectiveSummary;
        } catch {
          return null;
        } finally {
          if (inFlightHydratePromise === promise) {
            inFlightHydratePromise = null;
          }
        }
      })();
      if (!allowWhileBusy) {
        inFlightHydratePromise = promise;
      }
      return promise;
    }

    async function hydrate() {
      return hydrateInternal({ allowWhileBusy: false });
    }

    function setNoteDraft(rawText) {
      if (state.disposed || state.busy) return snapshot();
      state.dirty.note = true;
      state.draft.note = String(rawText || '').slice(0, maxNoteLength);
      return snapshot();
    }

    function buildSavePayload(mode, cleanNote) {
      const payload = {
        action: 'upsert',
        callKey,
        cascadeId,
        stepIndex,
        configKey,
        scoreName,
        source
      };
      if (mode === 'full') {
        payload.booleanValue = state.draft.booleanValue;
        payload.numericValue = state.draft.numericValue;
        payload.labels = state.draft.labels.slice();
        payload.note = cleanNote;
      } else {
        if (mode === 'boolean' || state.dirty.booleanValue) {
          payload.booleanValue = state.draft.booleanValue;
        }
        if (mode === 'numeric' || state.dirty.numericValue) {
          payload.numericValue = state.draft.numericValue;
        }
        if (mode === 'labels' || state.dirty.labels) {
          payload.labels = state.draft.labels.slice();
        }
        if (state.dirty.note) {
          payload.note = cleanNote;
        }
      }
      return payload;
    }

    async function save(editOpts = {}) {
      if (state.busy || state.disposed) {
        return { ok: false, ignored: true, busy: state.busy };
      }
      const mode = editOpts && editOpts.mode ? editOpts.mode : 'full';
      const myCommitSeq = ++state.commitSeq;
      inFlightHydratePromise = null;
      if (state.hydrated || !hydrateFn) {
        state.fetchSeq += 1;
      }
      state.busy = true;
      state.busyAction = 'save';
      emit();

      try {
        if (!state.hydrated && hydrateFn) {
          await hydrateInternal({ allowWhileBusy: true });
          if (state.disposed || !isActiveFn() || myCommitSeq !== state.commitSeq) {
            return { ok: false, ignored: true };
          }
        }

        const rawNote = getNoteTextFn ? getNoteTextFn() : state.draft.note;
        const cleanNote = String(rawNote || '').slice(0, maxNoteLength).trim();
        if (mode === 'full' || state.dirty.note) {
          state.draft.note = cleanNote;
        }

        const payload = buildSavePayload(mode, cleanNote);
        let res = null;
        if (saveFn) {
          res = await saveFn(payload);
        } else {
          const hasLocalContent = hasSnapshotContent(state.draft);
          res = {
            ok: true,
            summary: {
              count: hasLocalContent ? 1 : 0,
              booleanValue: state.draft.booleanValue,
              numericValue: state.draft.numericValue,
              labels: state.draft.labels.slice(),
              note: state.draft.note,
              updatedAtMs: hasLocalContent ? Date.now() : 0
            }
          };
        }

        if (state.disposed || !isActiveFn() || myCommitSeq !== state.commitSeq) {
          return { ok: false, ignored: true };
        }

        if (res && res.ok !== false) {
          state.hydrated = true;
          const hasDraftContent = hasSnapshotContent(state.draft);
          const rawSummary = res.summary || {
            count: hasDraftContent ? 1 : 0,
            booleanValue: state.draft.booleanValue,
            numericValue: state.draft.numericValue,
            labels: state.draft.labels.slice(),
            note: state.draft.note,
            updatedAtMs: hasDraftContent ? Date.now() : 0
          };
          const effectiveSummary = hasSummaryContent(rawSummary) ? rawSummary : null;
          const norm = effectiveSummary
            ? normalizeAnnotationSnapshot(effectiveSummary, maxNoteLength)
            : createEmptyAnnotationSnapshot();
          state.committed = cloneAnnotationSnapshot(norm);
          state.draft = cloneAnnotationSnapshot(norm);
          resetDirty(false);
          onSaveSuccess(res, effectiveSummary, snapshot());
          return { ...res, ok: true, summary: effectiveSummary };
        }

        restoreDraftFromCommitted();
        const errMsg = String(res?.error || res?.message || '').trim();
        onSaveError(errMsg, res, snapshot());
        return {
          ...(res && typeof res === 'object' ? res : {}),
          ok: false,
          error: errMsg || 'save_failed'
        };
      } catch (err) {
        if (!state.disposed && isActiveFn() && myCommitSeq === state.commitSeq) {
          restoreDraftFromCommitted();
          const errMsg = String(err?.message || err?.error || '').trim();
          onSaveError(errMsg, err, snapshot());
        }
        return { ok: false, error: String(err?.message || err?.error || 'save_failed') };
      } finally {
        state.busy = false;
        state.busyAction = null;
        emit();
      }
    }

    async function toggleBoolean(value) {
      if (state.busy || state.disposed) {
        return { ok: false, ignored: true, busy: state.busy };
      }
      const nextVal = state.draft.booleanValue === value ? null : value;
      state.draft.booleanValue = nextVal;
      state.dirty.booleanValue = true;
      emit();
      return save({ mode: 'boolean' });
    }

    async function toggleNumeric(value) {
      if (state.busy || state.disposed) {
        return { ok: false, ignored: true, busy: state.busy };
      }
      const nextVal = state.draft.numericValue === value ? null : value;
      state.draft.numericValue = nextVal;
      state.dirty.numericValue = true;
      emit();
      return save({ mode: 'numeric' });
    }

    async function toggleLabel(label) {
      if (state.busy || state.disposed) {
        return { ok: false, ignored: true, busy: state.busy };
      }
      const clean = String(label || '').trim().slice(0, maxLabelLength);
      if (!clean) return { ok: false, ignored: true };
      const idx = state.draft.labels.findIndex((x) => x.toLowerCase() === clean.toLowerCase());
      if (idx >= 0) state.draft.labels.splice(idx, 1);
      else state.draft.labels.push(clean);
      state.dirty.labels = true;
      emit();
      return save({ mode: 'labels' });
    }

    async function addCustomLabel(rawLabel) {
      if (state.busy || state.disposed) {
        return { ok: false, ignored: true, busy: state.busy };
      }
      const clean = String(rawLabel || '').trim().slice(0, maxLabelLength);
      if (!clean) return { ok: false, ignored: true };
      if (!state.draft.labels.some((x) => x.toLowerCase() === clean.toLowerCase())) {
        state.draft.labels.push(clean);
      }
      state.dirty.labels = true;
      emit();
      return save({ mode: 'labels' });
    }

    async function remove() {
      if (state.busy || state.disposed) {
        return { ok: false, ignored: true, busy: state.busy };
      }
      state.fetchSeq += 1;
      inFlightHydratePromise = null;
      const myCommitSeq = ++state.commitSeq;
      state.busy = true;
      state.busyAction = 'delete';
      emit();

      const isStepWideClear = !callKey && Boolean(cascadeId && stepIndex !== null);
      const delPayload = {
        action: 'delete',
        callKey,
        cascadeId,
        stepIndex
      };
      if (isStepWideClear) {
        delPayload.clearStep = true;
        delPayload.scope = 'step';
      }

      try {
        let res = null;
        if (deleteFn) {
          res = await deleteFn(delPayload);
        } else {
          res = { ok: true, deleted: 1 };
        }

        if (state.disposed || !isActiveFn() || myCommitSeq !== state.commitSeq) {
          return { ok: false, ignored: true };
        }

        if (res && res.ok !== false) {
          state.hydrated = true;
          state.committed = createEmptyAnnotationSnapshot();
          state.draft = createEmptyAnnotationSnapshot();
          resetDirty(false);
          onDeleteSuccess(res, snapshot());
          return { ...res, ok: true };
        }

        restoreDraftFromCommitted();
        const errMsg = String(res?.error || res?.message || '').trim();
        onDeleteError(errMsg, res, snapshot());
        return {
          ...(res && typeof res === 'object' ? res : {}),
          ok: false,
          error: errMsg || 'delete_failed'
        };
      } catch (err) {
        if (!state.disposed && isActiveFn() && myCommitSeq === state.commitSeq) {
          restoreDraftFromCommitted();
          const errMsg = String(err?.message || err?.error || '').trim();
          onDeleteError(errMsg, err, snapshot());
        }
        return { ok: false, error: String(err?.message || err?.error || 'delete_failed') };
      } finally {
        state.busy = false;
        state.busyAction = null;
        emit();
      }
    }

    function dispose() {
      state.disposed = true;
      state.busy = false;
      state.busyAction = null;
      state.fetchSeq += 1;
      state.commitSeq += 1;
      inFlightHydratePromise = null;
    }

    return {
      getState: snapshot,
      isBusy: () => state.busy,
      hydrate,
      setNoteDraft,
      toggleBoolean,
      toggleNumeric,
      toggleLabel,
      addCustomLabel,
      save,
      remove,
      dispose
    };
  }

  const exported = {
    DEFAULT_MAX_NOTE_LENGTH,
    DEFAULT_MAX_LABEL_LENGTH,
    normalizeAnnotationLabels,
    normalizeAnnotationSnapshot,
    cloneAnnotationSnapshot,
    hasSnapshotContent,
    hasSummaryContent,
    createAnnotationStateController
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
  if (rootScope && typeof rootScope === 'object') {
    rootScope.AGAnnotationStateController = exported;
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
