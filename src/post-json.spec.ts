#!/usr/bin/env ts-node

import http from 'http'
import test from 'blue-tape'

import {
  describeRequestError,
  postJson,
}                         from './post-json'

async function withServer (
  handler : http.RequestListener,
  run     : (url: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer(handler)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as { port: number }
  try {
    await run(`http://127.0.0.1:${port}/`)
  } finally {
    server.close()
  }
}

async function failure (promise: Promise<any>): Promise<string> {
  try {
    await promise
    return 'no failure'
  } catch (e) {
    return e.message
  }
}

test('postJson() gives the object of the answer', async t => {
  await withServer((_, res) => res.end('{"MediaId":"m1"}'), async url => {
    t.equal((await postJson({ formData: { a: 'b' }, url }, 5000)).MediaId, 'm1', 'a form')
    t.equal((await postJson({ json: { a: 'b' }, url }, 5000)).MediaId, 'm1', 'a JSON body')
  })
})

test('postJson() rejects an empty or odd answer instead of throwing outside (2026-12-16)', async t => {
  await withServer((_, res) => res.end(), async url => {
    t.equal(await failure(postJson({ url }, 5000)), 'the answer is not JSON (HTTP 200, 0 characters)', 'empty')
    t.ok(/not JSON/.test(await failure(postJson({ json: {}, url }, 5000))), 'empty, asked as JSON')
  })
  await withServer((_, res) => { res.statusCode = 502; res.end('<html>') }, async url => {
    t.equal(await failure(postJson({ url }, 5000)), 'the answer is not JSON (HTTP 502, 6 characters)', 'html')
  })
  await withServer((_, res) => res.end('null'), async url => {
    t.ok(/not JSON/.test(await failure(postJson({ url }, 5000))), 'null')
  })
})

test('postJson() gives up on a server that does not finish', async t => {
  let closed = false
  await withServer((req, res) => {
    req.on('close', () => { closed = true })
    res.on('close', () => { closed = true })
    // keeps the socket busy, so an idle timeout would never fire
    const timer = setInterval(() => res.write(' '), 20)
    res.on('close', () => clearInterval(timer))
  }, async url => {
    t.equal(await failure(postJson({ url }, 300)), 'no answer within 0s', 'rejected')
    await new Promise(resolve => setTimeout(resolve, 100))
    t.ok(closed, 'and the request is aborted')
  })
})

test('postJson() names a network error', async t => {
  t.ok(/ECONNREFUSED/.test(await failure(postJson({ url: 'http://127.0.0.1:1/' }, 5000))), 'refused')
  t.ok(/invalid/i.test(await failure(postJson({ url: 'nonsense' }, 5000))), 'a bad address')
  t.equal(describeRequestError({ code: 'ETIMEDOUT', message: '' }), 'ETIMEDOUT', 'AggregateError has only a code')
})
