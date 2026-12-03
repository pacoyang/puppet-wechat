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
    const failures = ret === '0' ? 0 : ((previous && previous.failures) || 0) + 1
    const answer   = { api, failures, ret, time: Date.now() }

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
