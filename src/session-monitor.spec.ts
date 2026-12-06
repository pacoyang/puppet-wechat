#!/usr/bin/env ts-node

import test  from 'blue-tape'

import {
  ApiAnswer,
  REFUSED_AFTER,
  REFUSED_SEND_FAILURES,
  REFUSED_SYNC_FAILURES,
  SessionHealth,
  SessionMonitor,
  isRefusalCandidate,
  refusedSession,
}                   from './session-monitor'

function health (lastSync: null | ApiAnswer, lastSend: null | ApiAnswer = null, now = Date.now()): SessionHealth {
  return {
    lastReceived    : null,
    lastSend,
    lastSync,
    now,
    sentWithoutSync : null,
    since           : now - 3600 * 1000,
    syncCheck       : null,
  }
}

function answer (api: string, ret: string, failures: number, failingFor: number, now = Date.now()): ApiAnswer {
  return { api, failingSince: failures ? now - failingFor : null, failures, ret, time: now }
}

test('SessionMonitor remembers when a failing streak started', async t => {
  const monitor = new SessionMonitor()
  const first   = monitor.onApiAnswer('webwxsync', '3', Date.now())
  t.equal(first.failures, 1, 'first failure counted')
  t.ok(first.failingSince, 'streak start set')

  const second = monitor.onApiAnswer('webwxsync', '3', Date.now())
  t.equal(second.failures, 2, 'second failure counted')
  t.equal(second.failingSince, first.failingSince, 'streak start kept')

  const ok = monitor.onApiAnswer('webwxsync', '0', Date.now())
  t.equal(ok.failingSince, null, 'a success ends the streak')
  const again = monitor.onApiAnswer('webwxsync', '3', Date.now())
  t.ok(again.failingSince && again.failingSince >= ok.time, 'a new streak starts after the success')
})

test('refusedSession() on the 2026-12-06 pattern: webwxsync Ret 3 for minutes', async t => {
  const reason = refusedSession(health(answer('webwxsync', '3', 40000, 4 * 3600 * 1000)))
  t.ok(reason, 'refused')
  t.ok(reason && /webwxsync answered Ret 3/.test(reason), 'reason names the call and Ret: ' + reason)
})

test('refusedSession() waits for both enough failures and enough time', async t => {
  t.notOk(refusedSession(health(answer('webwxsync', '3', REFUSED_SYNC_FAILURES - 1, REFUSED_AFTER * 2))), 'too few failures')
  t.notOk(refusedSession(health(answer('webwxsync', '3', 500, REFUSED_AFTER - 1000))), 'not long enough')
  t.ok(refusedSession(health(answer('webwxsync', '3', REFUSED_SYNC_FAILURES, REFUSED_AFTER))), 'both reached')
})

test('refusedSession() ignores what does not come from the server, and rate limiting', async t => {
  t.notOk(refusedSession(health(answer('webwxsync', 'request failed: net::ERR_ABORTED', 500, REFUSED_AFTER * 2))), 'network failure')
  t.notOk(refusedSession(health(answer('webwxsync', '1205', 500, REFUSED_AFTER * 2))), '1205 is rate limiting')
  t.notOk(refusedSession(health(answer('webwxsync', '0', 0, 0))), 'working session')
  t.notOk(refusedSession(health(null)), 'nothing seen yet')
})

test('refusedSession() on sends alone', async t => {
  const sync = answer('webwxsync', '0', 0, 0)
  t.notOk(refusedSession(health(sync, answer('webwxsendmsg', '3', REFUSED_SEND_FAILURES - 1, REFUSED_AFTER * 2))), 'too few sends')
  t.ok(refusedSession(health(sync, answer('webwxsendmsg', '3', REFUSED_SEND_FAILURES, REFUSED_AFTER))), 'sends refused for long enough')
})

test('isRefusalCandidate() distinguishes server refusals from rate limiting and network errors', async t => {
  t.ok(isRefusalCandidate(answer('webwxsync', '3', 3, 60 * 1000)), 'Ret 3 is a refusal candidate')
  t.ok(isRefusalCandidate(answer('webwxsendappmsg', '-1', 3, 60 * 1000)), 'Ret -1 is a refusal candidate')
  t.notOk(isRefusalCandidate(answer('webwxsendmsg', '1205', 3, 60 * 1000)), '1205 is rate limiting')
  t.notOk(isRefusalCandidate(answer('webwxsync', 'request failed: net::ERR_ABORTED', 3, 60 * 1000)), 'network error is not a refusal')
  t.notOk(isRefusalCandidate(answer('webwxsync', '0', 0, 0)), 'success is not a refusal')
  t.notOk(isRefusalCandidate(null), 'null is not a refusal')
})
