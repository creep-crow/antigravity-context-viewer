'use strict';

process.noAsar = true;
process.env.AG_METER_TEST_MODE = '1';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');
const taskQuota = require(path.join(ROOT_DIR, 'lib', 'meter-task-quota'));

function buildSnap({
  accountScopeKey,
  fetchedAtMs,
  frac5h = 0.9,
  frac7d = 0.95,
  reset5hMs = null,
  reset7dMs = null,
  pools = null
}) {
  const r5 = reset5hMs ?? fetchedAtMs + 4 * 3600 * 1000;
  const r7 = reset7dMs ?? fetchedAtMs + 6 * 86400 * 1000;
  return {
    ok: true,
    accountScopeKey,
    identityVerified: Boolean(accountScopeKey),
    fetchedAtMs,
    lastSuccessAtMs: fetchedAtMs,
    dataFreshness: 'host_default',
    snapshot: {
      fetchedAtMs,
      pools: pools || [
        {
          poolKey: 'shared_gemini_main',
          title: 'Gemini',
          sourceType: 'quota_summary_and_configs',
          buckets: [
            {
              bucketId: 'gemini_5h',
              windowKey: '5h',
              remainingFraction: frac5h,
              resetAtMs: r5,
              resetTimeIso: new Date(r5).toISOString()
            },
            {
              bucketId: 'gemini_7d',
              windowKey: 'weekly',
              remainingFraction: frac7d,
              resetAtMs: r7,
              resetTimeIso: new Date(r7).toISOString()
            }
          ]
        }
      ]
    }
  };
}

function makeTurn({
  taskId,
  accountScopeKey = 'acct_main',
  poolKey = 'shared_gemini_main',
  turnTokens = 100000,
  startedAtMs,
  endedAtMs,
  calibrationStore = null,
  nowMs = null
}) {
  const turn = taskQuota.createEstimatedTurnQuotaObservation({
    taskId,
    sessionId: 'sess-boundary',
    accountScopeKey,
    poolKey: poolKey || 'shared_gemini_main',
    turnTokens,
    startedAtMs: startedAtMs ?? nowMs,
    endedAtMs: endedAtMs ?? nowMs,
    calibrationStore,
    nowMs: nowMs ?? endedAtMs ?? startedAtMs ?? Date.now()
  });
  // Allow explicitly testing null/empty poolKey or missing timestamps without altering createEstimatedTurnQuotaObservation
  turn.poolKey = poolKey;
  if (startedAtMs === null) turn.startedAtMs = null;
  if (endedAtMs === null) turn.endedAtMs = null;
  return turn;
}

test('Reconciler 2A: missing/empty turn.poolKey stays estimated while valid main-pool turn gets full 10pp and known fallback sub-pools still merge', () => {
  const t0 = Date.UTC(2026, 11, 25, 10, 0, 0);
  const prevSnap = buildSnap({
    accountScopeKey: 'acct_a',
    fetchedAtMs: t0,
    frac5h: 0.9,
    frac7d: 0.95
  });
  const nextSnap = buildSnap({
    accountScopeKey: 'acct_a',
    fetchedAtMs: t0 + 60000,
    frac5h: 0.8,
    frac7d: 0.94
  });

  const turnNullPool = makeTurn({
    taskId: 't-null-pool',
    accountScopeKey: 'acct_a',
    poolKey: null,
    turnTokens: 200000,
    startedAtMs: t0 + 5000,
    endedAtMs: t0 + 10000
  });
  const turnEmptyPool = makeTurn({
    taskId: 't-empty-pool',
    accountScopeKey: 'acct_a',
    poolKey: '   ',
    turnTokens: 200000,
    startedAtMs: t0 + 15000,
    endedAtMs: t0 + 20000
  });
  const turnValidMain = makeTurn({
    taskId: 't-valid-main',
    accountScopeKey: 'acct_a',
    poolKey: 'shared_gemini_main',
    turnTokens: 200000,
    startedAtMs: t0 + 25000,
    endedAtMs: t0 + 35000
  });

  const calStore = new Map();
  const rec = taskQuota.reconcileEstimatedTurnsWithRealSnapshot({
    prevRealSnap: prevSnap,
    nextRealSnap: nextSnap,
    estimatedTurns: [turnNullPool, turnEmptyPool, turnValidMain],
    calibrationStore: calStore,
    nowMs: t0 + 60000
  });

  assert.equal(rec.ok, true);
  assert.equal(rec.turns[0].windows['5h'].status, 'estimated');
  assert.equal(rec.turns[0].windows['5h'].pendingRealReconcile, true);
  assert.equal(rec.turns[0].windows['5h'].settled, false);
  assert.equal(rec.turns[0].isEstimated, true);
  assert.equal(rec.turns[1].windows['5h'].status, 'estimated');
  assert.equal(rec.turns[1].isEstimated, true);
  assert.equal(rec.turns[2].windows['5h'].status, 'reconciled_real');
  assert.equal(rec.turns[2].windows['5h'].deltaPp, 10);
  assert.equal(rec.turns[2].isEstimated, false);

  const rep5h = rec.windowReports['shared_gemini_main:5h'];
  assert.equal(rep5h.reconciledCount, 1);
  assert.equal(rep5h.sumTokens, 200000);
  assert.equal(rep5h.excludedMissingPoolCount, 2);

  const cal5h = rec.calibrationUpdates.find((u) => u.windowKey === '5h');
  assert.ok(cal5h);
  assert.equal(cal5h.tokensPerPp, 20000);
  const adj5h = rec.dailyAdjustments.filter((a) => a.windowKey === '5h');
  assert.equal(adj5h.length, 1);
  assert.equal(adj5h[0].reconciledCount, 1);
  assert.equal(adj5h[0].realDeltaPp, 10);

  // Known fallback sub-pools (helium, argon, carbon) still merge into shared_gemini_main
  const turnHelium = makeTurn({
    taskId: 't-helium',
    accountScopeKey: 'acct_a',
    poolKey: 'shared_gemini_helium',
    turnTokens: 100000,
    startedAtMs: t0 + 5000,
    endedAtMs: t0 + 10000
  });
  const turnArgon = makeTurn({
    taskId: 't-argon',
    accountScopeKey: 'acct_a',
    poolKey: 'shared_gemini_argon',
    turnTokens: 100000,
    startedAtMs: t0 + 15000,
    endedAtMs: t0 + 20000
  });
  const turnCarbon = makeTurn({
    taskId: 't-carbon',
    accountScopeKey: 'acct_a',
    poolKey: 'shared_gemini_carbon',
    turnTokens: 200000,
    startedAtMs: t0 + 25000,
    endedAtMs: t0 + 30000
  });
  const fallbackRec = taskQuota.reconcileEstimatedTurnsWithRealSnapshot({
    prevRealSnap: prevSnap,
    nextRealSnap: nextSnap,
    estimatedTurns: [turnHelium, turnArgon, turnCarbon],
    calibrationStore: new Map(),
    nowMs: t0 + 60000
  });
  assert.equal(fallbackRec.ok, true);
  assert.deepEqual(
    fallbackRec.turns.map((t) => t.windows['5h'].deltaPp),
    [2.5, 2.5, 5]
  );
  assert.deepEqual(
    fallbackRec.turns.map((t) => t.effectivePoolKey),
    ['shared_gemini_main', 'shared_gemini_main', 'shared_gemini_main']
  );
});

test('Reconciler 2B: out-of-window turns stay estimated in normal and crossedReset paths, and post-nextTs turns reconcile on later snapshot', () => {
  const t0 = Date.UTC(2026, 11, 25, 11, 0, 0);
  const prevTs = t0;
  const nextTs = t0 + 60000;
  const prevSnap = buildSnap({
    accountScopeKey: 'acct_w',
    fetchedAtMs: prevTs,
    frac5h: 0.9,
    frac7d: 0.95
  });
  const nextSnap = buildSnap({
    accountScopeKey: 'acct_w',
    fetchedAtMs: nextTs,
    frac5h: 0.8,
    frac7d: 0.94
  });

  const turnBeforePrev = makeTurn({
    taskId: 't-before',
    accountScopeKey: 'acct_w',
    turnTokens: 100000,
    startedAtMs: prevTs - 15000,
    endedAtMs: prevTs - 5000
  });
  const turnStraddlePrev = makeTurn({
    taskId: 't-straddle-prev',
    accountScopeKey: 'acct_w',
    turnTokens: 100000,
    startedAtMs: prevTs - 5000,
    endedAtMs: prevTs + 5000
  });
  const turnInWindow = makeTurn({
    taskId: 't-in-window',
    accountScopeKey: 'acct_w',
    turnTokens: 100000,
    startedAtMs: prevTs + 10000,
    endedAtMs: prevTs + 25000
  });
  const turnStraddleNext = makeTurn({
    taskId: 't-straddle-next',
    accountScopeKey: 'acct_w',
    turnTokens: 100000,
    startedAtMs: nextTs - 5000,
    endedAtMs: nextTs + 5000
  });
  const turnAfterNext = makeTurn({
    taskId: 't-after',
    accountScopeKey: 'acct_w',
    turnTokens: 100000,
    startedAtMs: nextTs + 5000,
    endedAtMs: nextTs + 15000
  });
  const turnMissingTs = makeTurn({
    taskId: 't-no-ts',
    accountScopeKey: 'acct_w',
    turnTokens: 100000,
    startedAtMs: null,
    endedAtMs: null,
    nowMs: prevTs + 10000
  });

  const calStore = new Map();
  const rec = taskQuota.reconcileEstimatedTurnsWithRealSnapshot({
    prevRealSnap: prevSnap,
    nextRealSnap: nextSnap,
    estimatedTurns: [
      turnBeforePrev,
      turnStraddlePrev,
      turnInWindow,
      turnStraddleNext,
      turnAfterNext,
      turnMissingTs
    ],
    calibrationStore: calStore,
    nowMs: nextTs
  });

  assert.equal(rec.ok, true);
  assert.equal(rec.turns[0].windows['5h'].status, 'estimated');
  assert.equal(rec.turns[1].windows['5h'].status, 'estimated');
  assert.equal(rec.turns[2].windows['5h'].status, 'reconciled_real');
  assert.equal(rec.turns[2].windows['5h'].deltaPp, 10);
  assert.equal(rec.turns[3].windows['5h'].status, 'estimated');
  assert.equal(rec.turns[3].windows['5h'].pendingRealReconcile, true);
  assert.equal(rec.turns[3].windows['5h'].settled, false);
  assert.equal(rec.turns[4].windows['5h'].status, 'estimated');
  assert.equal(rec.turns[4].windows['5h'].pendingRealReconcile, true);
  assert.equal(rec.turns[4].windows['5h'].settled, false);
  assert.equal(rec.turns[5].windows['5h'].status, 'estimated');

  const rep5h = rec.windowReports['shared_gemini_main:5h'];
  assert.equal(rep5h.reconciledCount, 1);
  assert.equal(rep5h.sumTokens, 100000);
  assert.equal(rep5h.excludedBeforePrevCount, 2);
  assert.equal(rep5h.excludedAfterNextCount, 2);
  assert.equal(rep5h.excludedInvalidTimestampCount, 1);
  assert.equal(rep5h.excludedOutOfWindowCount, 5);

  // All turns out of window -> zero reconciled, zero calibration updates, zero daily adjustments
  const allOutCal = new Map();
  const allOutRec = taskQuota.reconcileEstimatedTurnsWithRealSnapshot({
    prevRealSnap: prevSnap,
    nextRealSnap: nextSnap,
    estimatedTurns: [turnBeforePrev, turnAfterNext],
    calibrationStore: allOutCal,
    nowMs: nextTs
  });
  assert.equal(allOutRec.ok, true);
  assert.equal(allOutRec.calibrationUpdates.length, 0);
  assert.equal(allOutRec.dailyAdjustments.length, 0);
  assert.equal(allOutCal.size, 0);
  assert.equal(allOutRec.windowReports['shared_gemini_main:5h'].reconciledCount, 0);
  assert.equal(allOutRec.windowReports['shared_gemini_main:5h'].excludedOutOfWindowCount, 2);

  // crossedReset path: enforce upper nextTs bound and keep post-nextTs turn pending for later snapshot
  const resetAt = t0 + 10 * 60000;
  const resetPrevSnap = buildSnap({
    accountScopeKey: 'acct_r',
    fetchedAtMs: t0,
    frac5h: 0.2,
    frac7d: 0.8,
    reset5hMs: resetAt
  });
  const resetNextSnap = buildSnap({
    accountScopeKey: 'acct_r',
    fetchedAtMs: t0 + 20 * 60000,
    frac5h: 0.9,
    frac7d: 0.78,
    reset5hMs: resetAt + 5 * 3600000
  });
  const rBeforePrev = makeTurn({
    taskId: 'r-before-prev',
    accountScopeKey: 'acct_r',
    turnTokens: 100000,
    startedAtMs: t0 - 2 * 60000,
    endedAtMs: t0 - 60000
  });
  const rPreReset = makeTurn({
    taskId: 'r-pre-reset',
    accountScopeKey: 'acct_r',
    turnTokens: 100000,
    startedAtMs: t0 + 2 * 60000,
    endedAtMs: t0 + 3 * 60000
  });
  const rPostResetInWin = makeTurn({
    taskId: 'r-post-in-win',
    accountScopeKey: 'acct_r',
    turnTokens: 200000,
    startedAtMs: t0 + 12 * 60000,
    endedAtMs: t0 + 15 * 60000
  });
  const rAfterNext = makeTurn({
    taskId: 'r-after-next',
    accountScopeKey: 'acct_r',
    turnTokens: 200000,
    startedAtMs: t0 + 22 * 60000,
    endedAtMs: t0 + 23 * 60000
  });

  const resetCal = new Map();
  const resetRec = taskQuota.reconcileEstimatedTurnsWithRealSnapshot({
    prevRealSnap: resetPrevSnap,
    nextRealSnap: resetNextSnap,
    estimatedTurns: [rBeforePrev, rPreReset, rPostResetInWin, rAfterNext],
    calibrationStore: resetCal,
    nowMs: t0 + 20 * 60000
  });

  assert.equal(resetRec.ok, true);
  assert.equal(resetRec.turns[0].windows['5h'].status, 'estimated');
  assert.equal(resetRec.turns[0].windows['5h'].settled, false);
  assert.equal(resetRec.turns[1].windows['5h'].status, 'estimated');
  assert.equal(resetRec.turns[1].windows['5h'].reconcileBlockedReason, 'reset_boundary_crossed');
  assert.equal(resetRec.turns[1].windows['5h'].settled, true);
  assert.equal(resetRec.turns[2].windows['5h'].status, 'reconciled_real');
  assert.equal(resetRec.turns[2].windows['5h'].deltaPp, 10);
  assert.equal(resetRec.turns[3].windows['5h'].status, 'estimated');
  assert.equal(resetRec.turns[3].windows['5h'].pendingRealReconcile, true);
  assert.equal(resetRec.turns[3].windows['5h'].settled, false);
  assert.equal(resetRec.turns[3].windows['5h'].reconcileBlockedReason, null);

  const resetRep5h = resetRec.windowReports['shared_gemini_main:5h'];
  assert.equal(resetRep5h.crossedReset, true);
  assert.equal(resetRep5h.postResetReconciledCount, 1);
  assert.equal(resetRep5h.excludedBeforePrevCount, 1);
  assert.equal(resetRep5h.excludedAfterNextCount, 1);
  assert.equal(resetRep5h.excludedOutOfWindowCount, 2);

  // Subsequent snapshot must still reconcile the deferred post-nextTs turn
  const laterSnap = buildSnap({
    accountScopeKey: 'acct_r',
    fetchedAtMs: t0 + 30 * 60000,
    frac5h: 0.85,
    frac7d: 0.77,
    reset5hMs: resetAt + 5 * 3600000
  });
  const laterRec = taskQuota.reconcileEstimatedTurnsWithRealSnapshot({
    prevRealSnap: resetNextSnap,
    nextRealSnap: laterSnap,
    estimatedTurns: [resetRec.turns[3]],
    calibrationStore: resetCal,
    nowMs: t0 + 30 * 60000
  });
  assert.equal(laterRec.ok, true);
  assert.equal(laterRec.turns[0].windows['5h'].status, 'reconciled_real');
  assert.equal(laterRec.turns[0].windows['5h'].deltaPp, 5);
});

test('Reconciler 2C & 2D: unattributed and half-attributed snapshots fail closed and cross-account turns are excluded', () => {
  const t0 = Date.UTC(2026, 11, 25, 12, 0, 0);
  const turnA = makeTurn({
    taskId: 't-acct-a',
    accountScopeKey: 'acct_a',
    turnTokens: 100000,
    startedAtMs: t0 + 5000,
    endedAtMs: t0 + 10000
  });
  const turnB = makeTurn({
    taskId: 't-acct-b',
    accountScopeKey: 'acct_b',
    turnTokens: 100000,
    startedAtMs: t0 + 15000,
    endedAtMs: t0 + 20000
  });
  const turnNoAcct = makeTurn({
    taskId: 't-no-acct',
    accountScopeKey: null,
    turnTokens: 100000,
    startedAtMs: t0 + 25000,
    endedAtMs: t0 + 30000
  });

  // 2C-1: Both snapshots unattributed
  const prevUnattr = buildSnap({ accountScopeKey: null, fetchedAtMs: t0, frac5h: 0.9 });
  const nextUnattr = buildSnap({ accountScopeKey: '', fetchedAtMs: t0 + 60000, frac5h: 0.8 });
  const calBothUnattr = new Map();
  const resBothUnattr = taskQuota.reconcileEstimatedTurnsWithRealSnapshot({
    prevRealSnap: prevUnattr,
    nextRealSnap: nextUnattr,
    estimatedTurns: [turnA, turnB],
    calibrationStore: calBothUnattr,
    nowMs: t0 + 60000
  });
  assert.equal(resBothUnattr.ok, false);
  assert.equal(resBothUnattr.reason, 'unattributed_snapshot');
  assert.equal(resBothUnattr.calibrationUpdates.length, 0);
  assert.equal(resBothUnattr.dailyAdjustments.length, 0);
  assert.equal(calBothUnattr.size, 0);
  assert.equal(resBothUnattr.turns[0].windows['5h'].status, 'estimated');
  assert.equal(resBothUnattr.turns[1].windows['5h'].status, 'estimated');

  // 2C-2: Single next snapshot unattributed (prevRealSnap omitted)
  const resSingleUnattr = taskQuota.reconcileEstimatedTurnsWithRealSnapshot({
    prevRealSnap: null,
    nextRealSnap: nextUnattr,
    estimatedTurns: [turnA],
    calibrationStore: calBothUnattr,
    nowMs: t0 + 60000
  });
  assert.equal(resSingleUnattr.ok, false);
  assert.equal(resSingleUnattr.reason, 'unattributed_snapshot');
  assert.equal(resSingleUnattr.calibrationUpdates.length, 0);
  assert.equal(resSingleUnattr.turns[0].windows['5h'].status, 'estimated');

  // 2D-1: Half-attributed (prev has scope, next missing)
  const prevAttrA = buildSnap({ accountScopeKey: 'acct_a', fetchedAtMs: t0, frac5h: 0.9 });
  const calHalf1 = new Map();
  const resHalf1 = taskQuota.reconcileEstimatedTurnsWithRealSnapshot({
    prevRealSnap: prevAttrA,
    nextRealSnap: nextUnattr,
    estimatedTurns: [turnA],
    calibrationStore: calHalf1,
    nowMs: t0 + 60000
  });
  assert.equal(resHalf1.ok, false);
  assert.equal(resHalf1.reason, 'account_scope_mismatch');
  assert.equal(resHalf1.calibrationUpdates.length, 0);
  assert.equal(resHalf1.dailyAdjustments.length, 0);
  assert.equal(calHalf1.size, 0);
  assert.equal(resHalf1.turns[0].windows['5h'].status, 'estimated');

  // 2D-2: Half-attributed (prev missing, next has scope)
  const nextAttrA = buildSnap({ accountScopeKey: 'acct_a', fetchedAtMs: t0 + 60000, frac5h: 0.8 });
  const calHalf2 = new Map();
  const resHalf2 = taskQuota.reconcileEstimatedTurnsWithRealSnapshot({
    prevRealSnap: prevUnattr,
    nextRealSnap: nextAttrA,
    estimatedTurns: [turnA],
    calibrationStore: calHalf2,
    nowMs: t0 + 60000
  });
  assert.equal(resHalf2.ok, false);
  assert.equal(resHalf2.reason, 'account_scope_mismatch');
  assert.equal(resHalf2.calibrationUpdates.length, 0);
  assert.equal(resHalf2.dailyAdjustments.length, 0);
  assert.equal(calHalf2.size, 0);
  assert.equal(resHalf2.turns[0].windows['5h'].status, 'estimated');

  // Valid same-account snapshots exclude other-account and unattributed turns and record counts
  const calValid = new Map();
  const resValid = taskQuota.reconcileEstimatedTurnsWithRealSnapshot({
    prevRealSnap: prevAttrA,
    nextRealSnap: nextAttrA,
    estimatedTurns: [turnA, turnB, turnNoAcct],
    calibrationStore: calValid,
    nowMs: t0 + 60000
  });
  assert.equal(resValid.ok, true);
  assert.equal(resValid.turns[0].windows['5h'].status, 'reconciled_real');
  assert.equal(resValid.turns[0].windows['5h'].deltaPp, 10);
  assert.equal(resValid.turns[1].windows['5h'].status, 'estimated');
  assert.equal(resValid.turns[2].windows['5h'].status, 'estimated');
  assert.equal(resValid.windowReports['shared_gemini_main:5h'].reconciledCount, 1);
  assert.equal(resValid.windowReports['shared_gemini_main:5h'].excludedAccountScopeCount, 2);
});
