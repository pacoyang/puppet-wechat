/**
 * What the web session's own requests say about its health, read from
 * outside the page.
 *
 * The web app long-polls `synccheck` (answered within ~25s) and fetches new
 * messages with `webwxsync` when synccheck reports a change. It carries on
 * after a failing webwxsync and only marks a failed send in its own chat
 * window, so nothing tells Node. Bridge feeds the answers of those requests
 * in here as the browser reports them; nothing is added to or changed in the
 * page for this.
 */

export interface SyncCheckAnswer {
  retcode  : string,
  selector : string,
  time     : number,
}

export interface ApiAnswer {
  api      : string,
  // failed answers in a row for this kind of call (webwxsync, or any send)
  failures : number,
  // when the first of those failed answers came, null after a success
  failingSince : null | number,
  // BaseResponse.Ret, or what went wrong with the request itself
  ret      : string,
  time     : number,
}

export interface SessionHealth {
  now           : number,
  // when the monitor was last reset: the login it is watching
  since         : number,
  syncCheck     : null | SyncCheckAnswer,
  lastSync      : null | ApiAnswer,
  lastSend      : null | ApiAnswer,
  // last time webwxsync brought a message from someone else
  lastReceived  : null | number,
  // when the first message since the last webwxsync answer was sent
  sentWithoutSync : null | number,
}

// webwxsync and the calls that send a message, by the last part of their path
const API_REGEX       = /\/(webwxsync|webwxsendmsg|webwxsendappmsg|webwxsendmsgimg|webwxsendvideomsg|webwxsendemoticon)(\?|$)/
const SYNCCHECK_REGEX = /\/synccheck(\?|$)/
// window.synccheck={retcode:"0",selector:"2"}
const SYNCCHECK_BODY_REGEX = /retcode\s*:\s*"?(\d+)"?\s*,\s*selector\s*:\s*"?(\d+)"?/
// a notice that a chat was opened on the phone, not a message
const MSGTYPE_STATUSNOTIFY = 51

export type WatchedCall = 'synccheck' | string

/**
 * The call a request URL makes, when it is one we watch.
 */
export function watchedCall (url: string): undefined | WatchedCall {
  if (SYNCCHECK_REGEX.test(url)) {
    return 'synccheck'
  }
  const match = API_REGEX.exec(url)
  return match ? match[1] : undefined
}

export function parseSyncCheck (body: string): undefined | { retcode: string, selector: string } {
  const match = SYNCCHECK_BODY_REGEX.exec(body)
  return match ? { retcode: match[1], selector: match[2] } : undefined
}

// A session the server stopped serving keeps answering synccheck as usual,
// while webwxsync and every send answer an error (seen: BaseResponse.Ret 3,
// with the session's Sid still recognised: a wrong Sid answers 1101). The
// web app retries webwxsync a few times a second and never leaves, and a
// reload brings back the same refused session. Errors that last this long,
// with nothing succeeding in between, mean the session is gone.
export const REFUSED_AFTER         = 3 * 60 * 1000
export const REFUSED_SYNC_FAILURES = 10
export const REFUSED_SEND_FAILURES = 5
// 1205 is the server asking us to send less; the web app logs out on it by
// itself.
const NOT_REFUSAL = ['1205']
// The server's answer about the one chat a message was sent to, such as a
// group the bot was removed from (2026-12-16, 1201). The session is served.
const ABOUT_THE_CHAT = ['1201']

/**
 * Whether an API failure looks like the server refusing the session (numeric
 * BaseResponse.Ret other than 1205 rate limiting), rather than a transient
 * network error.
 */
export function isRefusalCandidate (answer: null | ApiAnswer): boolean {
  if (!answer || !answer.failingSince || answer.failures <= 0) {
    return false
  }
  return /^-?\d+$/.test(answer.ret) && !NOT_REFUSAL.includes(answer.ret)
}

/**
 * Why the session counts as refused by the server, or undefined while it
 * does not. Only answers from the server count: a request that failed on the
 * way (`request failed: ...`) says nothing about the session.
 */
export function refusedSession (health: SessionHealth): undefined | string {
  const checks: Array<[null | ApiAnswer, number]> = [
    [health.lastSync, REFUSED_SYNC_FAILURES],
    [health.lastSend, REFUSED_SEND_FAILURES],
  ]
  for (const [answer, minFailures] of checks) {
    if (!answer || !isRefusalCandidate(answer) || answer.failures < minFailures) {
      continue
    }
    const failingSince = answer.failingSince as number
    // up to the last refusal, not up to now: a few failed sends on a quiet
    // night are followed by no success for hours, and prove nothing
    const refusedFor = answer.time - failingSince
    const minutes    = refusedFor / 60000
    if (refusedFor >= REFUSED_AFTER) {
      return `${answer.api} answered Ret ${answer.ret} ${answer.failures} times in a row for ${Math.round(minutes)} minutes`
    }
  }
  return undefined
}

export class SessionMonitor {

  private since            = Date.now()
  private selfId?          : string
  private syncCheck        : null | SyncCheckAnswer = null
  private lastSync         : null | ApiAnswer = null
  private lastSend         : null | ApiAnswer = null
  private lastReceived     : null | number = null
  private sentWithoutSync  : null | number = null

  /**
   * A new login: what the session before it left behind says nothing about
   * this one.
   */
  public reset (selfId?: string): void {
    this.since           = Date.now()
    this.selfId          = selfId
    this.syncCheck       = null
    this.lastSync        = null
    this.lastSend        = null
    this.lastReceived    = null
    this.sentWithoutSync = null
  }

  /**
   * The page went to another document: requests in flight are gone, so a
   * send still waiting for its sync would wait for ever.
   */
  public navigated (): void {
    this.sentWithoutSync = null
  }

  public onSyncCheck (answer: { retcode: string, selector: string }): SyncCheckAnswer {
    this.syncCheck = { ...answer, time: Date.now() }
    return this.syncCheck
  }

  /**
   * An answer of webwxsync or of a send. `started` is when its request left.
   * `messages` are webwxsync's new messages.
   */
  public onApiAnswer (
    api      : string,
    ret      : string,
    started  : number,
    messages : Array<{ FromUserName?: string, MsgType?: number }> = [],
  ): ApiAnswer {
    const isSync   = api === 'webwxsync'
    const previous = isSync ? this.lastSync : this.lastSend
    const now      = Date.now()
    // a refusal that is about the chat shows a session that is served, so it
    // ends a streak of failures as a success does
    const served   = ret === '0' || (!isSync && ABOUT_THE_CHAT.includes(ret))
    const failures = served ? 0 : ((previous && previous.failures) || 0) + 1
    const failingSince = served
      ? null
      : (previous && previous.failures && previous.failingSince) || now
    const answer   = { api, failingSince, failures, ret, time: now }

    if (isSync) {
      this.lastSync = answer
    } else {
      this.lastSend = answer
    }
    if (ret !== '0') {
      return answer
    }

    if (!isSync) {
      // Each send makes the server report a change, which the page fetches
      // with webwxsync within a second. That sync can be answered before the
      // send's own answer arrives: one answered since the request left
      // already covers it. Otherwise wait for one, from the first send on.
      const sync    = this.lastSync
      const covered = !!sync && sync.ret === '0' && sync.time > started
      if (!covered && !this.sentWithoutSync) {
        this.sentWithoutSync = answer.time
      }
      return answer
    }

    this.sentWithoutSync = null
    const fromOthers = messages.some(m =>
      m.MsgType !== MSGTYPE_STATUSNOTIFY && !!m.FromUserName && m.FromUserName !== this.selfId,
    )
    if (fromOthers) {
      this.lastReceived = answer.time
    }
    return answer
  }

  public health (): SessionHealth {
    return {
      lastReceived    : this.lastReceived,
      lastSend        : this.lastSend,
      lastSync        : this.lastSync,
      now             : Date.now(),
      sentWithoutSync : this.sentWithoutSync,
      since           : this.since,
      syncCheck       : this.syncCheck,
    }
  }

}

export default SessionMonitor
