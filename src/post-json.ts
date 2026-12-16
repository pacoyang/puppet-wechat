import request from 'request'

/**
 * What went wrong with a request, in words. Node's AggregateError (every
 * address of a host failed) has an empty message and only a code.
 */
export function describeRequestError (e: any): string {
  const code    = e && e.code ? String(e.code) : ''
  const message = e && e.message ? String(e.message) : ''
  if (message && code && !message.includes(code)) {
    return `${message} (${code})`
  }
  return message || code || (e && e.name) || String(e)
}

/**
 * POST and give the JSON object of the answer. Every way this can go wrong
 * rejects: nothing may throw inside request's callback, where no caller can
 * catch it and it ends the process (2026-12-16: an upload was answered with
 * an empty body after four minutes, and JSON.parse threw there).
 *
 * `timeoutMs` is for the whole request, however slowly it moves.
 */
export function postJson (
  options   : request.OptionsWithUrl,
  timeoutMs : number,
): Promise<any> {
  return new Promise((resolve, reject) => {
    let req: undefined | request.Request
    const timer = setTimeout(() => {
      reject(new Error(`no answer within ${Math.round(timeoutMs / 1000)}s`))
      if (req) {
        req.abort()
      }
    }, timeoutMs)

    try {
      req = request.post(options, (err, res, body) => {
        clearTimeout(timer)
        if (err) {
          reject(new Error(describeRequestError(err)))
          return
        }
        let obj = body
        if (typeof body === 'string') {
          try {
            obj = JSON.parse(body)
          } catch (e) {
            obj = undefined
          }
        }
        if (!obj || typeof obj !== 'object') {
          const length = typeof body === 'string' ? body.length : 0
          reject(new Error(`the answer is not JSON (HTTP ${res && res.statusCode}, ${length} characters)`))
          return
        }
        resolve(obj)
      })
    } catch (e) {
      clearTimeout(timer)
      reject(e)
    }
  })
}
