/**
 *   Wechaty - https://github.com/chatie/wechaty
 *
 *   @copyright 2016-2018 Huan LI <zixia@zixia.net>
 *
 *   Licensed under the Apache License, Version 2.0 (the "License");
 *   you may not use this file except in compliance with the License.
 *   You may obtain a copy of the License at
 *
 *       http://www.apache.org/licenses/LICENSE-2.0
 *
 *   Unless required by applicable law or agreed to in writing, software
 *   distributed under the License is distributed on an "AS IS" BASIS,
 *   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 *   See the License for the specific language governing permissions and
 *   limitations under the License.
 *
 */
// tslint:disable:arrow-parens

import { EventEmitter } from 'events'
import fs               from 'fs'
import path             from 'path'
import {
  Browser,
  ChromeArgOptions,
  Dialog,
  HTTPRequest,
  HTTPResponse,
  launch,
  LaunchOptions,
  Page,
  Protocol,
}                       from 'puppeteer'
import puppeteerExtra   from 'puppeteer-extra'
import stealthPlugin    from 'puppeteer-extra-plugin-stealth'
import { StateSwitch }  from 'state-switch'
import { parseString }  from 'xml2js'

import {
  parseSyncCheck,
  SessionMonitor,
  watchedCall,
}                       from './session-monitor'

import {
  MemoryCard,
}                       from 'memory-card'

/* tslint:disable:no-var-requires */
// const retryPromise  = require('retry-promise').default

import {
  log,
  MEMORY_SLOT,
  retry,
}                       from './config'

import {
  WebContactRawPayload,
  WebMessageMediaPayload,
  WebMessageRawPayload,
  WebRoomRawPayload,
}                        from './web-schemas'

import {
  unescapeHtml,
}                       from './pure-function-helpers/mod'

export interface InjectResult {
  code:    number,
  message: string,
}

export interface BridgeOptions {
  endpoint?       : string,
  head?           : boolean,
  launchOptions?  : LaunchOptions,
  memory          : MemoryCard,
  stealthless?    : boolean,
  extspam?        : string
}

export class Bridge extends EventEmitter {

  private browser : undefined | Browser
  private page    : undefined | Page
  private state   : StateSwitch

  public readonly monitor = new SessionMonitor()

  constructor (
    public options: BridgeOptions,
  ) {
    super()
    log.verbose('PuppetWeChatBridge', 'constructor()')

    this.state = new StateSwitch('PuppetWeChatBridge', log)
  }

  public async start (): Promise<void> {
    log.verbose('PuppetWeChatBridge', 'start()')

    this.state.on('pending')
    try {
      this.browser = await this.initBrowser()
      log.verbose('PuppetWeChatBridge', 'start() initBrowser() done')

      this.on('load', this.onLoad.bind(this))

      const ready = new Promise(resolve => this.once('ready', resolve))
      this.page = await this.initPage(this.browser)
      await ready

      this.state.on(true)
      log.verbose('PuppetWeChatBridge', 'start() initPage() done')
    } catch (e) {
      log.error('PuppetWeChatBridge', 'start() exception: %s', e)
      this.state.off(true)

      try {
        if (this.page) {
          await this.page.close()
        }
        if (this.browser) {
          await this.browser.close()
        }
      } catch (e2) {
        log.error('PuppetWeChatBridge', 'start() exception %s, close page/browser exception %s', e, e2)
      }

      this.emit('error', e)
      throw e
    }
  }

  public async initBrowser (): Promise<Browser> {
    log.verbose('PuppetWeChatBridge', 'initBrowser()')
    const launchOptions     = { ...this.options.launchOptions } as LaunchOptions & ChromeArgOptions
    const headless          = !(this.options.head)
    const launchOptionsArgs = launchOptions.args || []
    if (this.options.endpoint) {
      launchOptions.executablePath = this.options.endpoint
    }

    const options = {
      ...launchOptions,
      args: [
        '--audio-output-channels=0',
        '--disable-default-apps',
        '--disable-translate',
        '--disable-gpu',
        '--disable-setuid-sandbox',
        '--disable-sync',
        '--hide-scrollbars',
        '--mute-audio',
        '--no-sandbox',
        ...launchOptionsArgs,
      ],
      headless,
    }

    log.verbose('PuppetWeChatBridge', 'initBrowser() with options=%s', JSON.stringify(options))

    let browser

    if (!this.options.stealthless) {
      /**
        * Puppeteer 4.0
        *   https://github.com/berstend/puppeteer-extra/issues/211#issuecomment-636283110
        */
      const plugin = stealthPlugin()
      plugin.onBrowser = () => {}
      puppeteerExtra.use(plugin)
      browser = await puppeteerExtra.launch(options)
    } else {
      browser = await launch(options)
    }

    const version = await browser.version()
    log.verbose('PuppetWeChatBridge', 'initBrowser() version: %s', version)

    return browser
  }

  public async onDialog (dialog: Dialog) {
    log.warn('PuppetWeChatBridge', 'onDialog() page.on(dialog) type:%s message:%s',
      dialog.type, dialog.message())
    try {
      // XXX: Which ONE is better?
      await dialog.accept()
      // await dialog.dismiss()
    } catch (e) {
      log.error('PuppetWeChatBridge', 'onDialog() dialog.dismiss() reject: %s', e)
    }
    this.emit('error', new Error(`${dialog.type}(${dialog.message()})`))
  }

  public async onLoad (page: Page): Promise<void> {
    log.verbose('PuppetWeChatBridge', 'onLoad() page.url=%s', page.url())

    if (this.state.off()) {
      log.verbose('PuppetWeChatBridge', 'onLoad() OFF state detected. NOP')
      return // reject(new Error('onLoad() OFF state detected'))
    }

    try {
      const emitExist = await page.evaluate(() => {
        return typeof window.wechatyPuppetBridgeEmit === 'function'
      })
      if (!emitExist) {
        /**
         * expose window.wechatyPuppetBridgeEmit at here.
         * enable wechaty-bro.js to emit message to bridge
         */
        await page.exposeFunction('wechatyPuppetBridgeEmit', this.emit.bind(this))
      }

      await this.readyAngular(page)
      await this.inject(page)
      await this.clickSwitchAccount(page)

      this.emit('ready')

    } catch (e) {
      log.error('PuppetWeChatBridge', 'onLoad() exception: %s', e)
      await page.close()
      this.emit('error', e)
    }
  }

  /**
   * Feed the session monitor with the answers of the web app's own
   * synccheck, webwxsync and send requests, as the browser reports them.
   * This only listens: the page is not touched, and nothing here may throw
   * into puppeteer's event handling.
   */
  private watchSession (page: Page): void {
    const started = new WeakMap<HTTPRequest, number>()

    page.on('request', request => {
      try {
        if (watchedCall(request.url())) {
          started.set(request, Date.now())
        }
      } catch (e) {
        log.verbose('PuppetWeChatBridge', 'watchSession() request: %s', e && e.message)
      }
    })

    page.on('response', response => {
      this.onWatchedResponse(response, started).catch(e => {
        log.verbose('PuppetWeChatBridge', 'watchSession() response: %s', e && e.message)
      })
    })

    page.on('requestfailed', request => {
      try {
        const call = watchedCall(request.url())
        // a synccheck that fails is simply asked again; its silence is
        // what the stall check looks at
        if (!call || call === 'synccheck') {
          return
        }
        const failure = request.failure()
        const answer  = this.monitor.onApiAnswer(
          call,
          'request failed: ' + ((failure && failure.errorText) || 'unknown'),
          started.get(request) || Date.now(),
        )
        this.emit('apiret', answer)
      } catch (e) {
        log.verbose('PuppetWeChatBridge', 'watchSession() requestfailed: %s', e && e.message)
      }
    })

    // a new document only: the web app also changes its URL inside one
    // document, which leaves its requests alone
    page.on('domcontentloaded', () => this.monitor.navigated())
  }

  private async onWatchedResponse (
    response : HTTPResponse,
    started  : WeakMap<HTTPRequest, number>,
  ): Promise<void> {
    const request = response.request()
    const call    = watchedCall(request.url())
    if (!call) {
      return
    }

    let body: string
    try {
      body = await response.text()
    } catch (e) {
      // the page went elsewhere before the body could be read: no information
      return
    }

    if (call === 'synccheck') {
      const parsed = response.status() === 200 && parseSyncCheck(body)
      if (!parsed) {
        return
      }
      const answer = this.monitor.onSyncCheck(parsed)
      if (answer.retcode !== '0') {
        this.emit('synccheck', answer)
      }
      return
    }

    let ret      : string
    let messages : undefined | any[]
    if (response.status() !== 200) {
      ret = 'http ' + response.status()
    } else {
      try {
        const json = JSON.parse(body)
        ret        = String(json.BaseResponse.Ret)
        messages   = json.AddMsgList
      } catch (e) {
        ret = 'unreadable answer'
      }
    }
    const answer = this.monitor.onApiAnswer(call, ret, started.get(request) || Date.now(), messages)
    if (ret !== '0') {
      this.emit('apiret', answer)
    }
  }

  public async initPage (browser: Browser): Promise<Page> {
    log.verbose('PuppetWeChatBridge', 'initPage()')

    // set this in time because the following callbacks
    // might be called before initPage() return.
    const page = this.page =  await browser.newPage()

    /**
     * Can we support UOS with puppeteer? #127
     *  https://github.com/wechaty/wechaty-puppet-wechat/issues/127
     */
    await this.uosPatch(page)

    page.on('error',  e => this.emit('error', e))
    page.on('dialog', this.onDialog.bind(this))
    this.watchSession(page)

    const cookieList = (
      await this.options.memory.get(MEMORY_SLOT)
    ) as Protocol.Network.Cookie[]

    const url = this.entryUrl(cookieList)
    log.verbose('PuppetWeChatBridge', 'initPage() before page.goto(url)')

    // set timeout 60000 ms，30000ms always timeout
    page.setDefaultTimeout(60000)

    // Does this related to(?) the CI Error: exception: Navigation Timeout Exceeded: 30000ms exceeded
    await page.goto(url)
    log.verbose('PuppetWeChatBridge', 'initPage() after page.goto(url)')

    // await this.uosPatch(page)
    void this.uosPatch

    if (cookieList && cookieList.length) {
      await page.setCookie(...cookieList)
      log.silly('PuppetWeChatBridge', 'initPage() page.setCookie() %s cookies set back', cookieList.length)
    }

    page.on('load', () => this.emit('load', page))
    await page.reload() // reload page to make effect of the new cookie.

    return page
  }

  private async uosPatch (page: Page) {
    /**
     * Can we support UOS with puppeteer? #127
     *  https://github.com/wechaty/wechaty-puppet-wechat/issues/127
     *
     * Credit: @luvletter2333 https://github.com/luvletter2333
     */
    const UOS_PATCH_CLIENT_VERSION = '2.0.0'
    const UOS_PATCH_EXTSPAM = this.options.extspam ?? 'Gp8ICJkIEpkICggwMDAwMDAwMRAGGoAI1GiJSIpeO1RZTq9QBKsRbPJdi84ropi16EYI10WB6g74sGmRwSNXjPQnYUKYotKkvLGpshucCaeWZMOylnc6o2AgDX9grhQQx7fm2DJRTyuNhUlwmEoWhjoG3F0ySAWUsEbH3bJMsEBwoB//0qmFJob74ffdaslqL+IrSy7LJ76/G5TkvNC+J0VQkpH1u3iJJs0uUYyLDzdBIQ6Ogd8LDQ3VKnJLm4g/uDLe+G7zzzkOPzCjXL+70naaQ9medzqmh+/SmaQ6uFWLDQLcRln++wBwoEibNpG4uOJvqXy+ql50DjlNchSuqLmeadFoo9/mDT0q3G7o/80P15ostktjb7h9bfNc+nZVSnUEJXbCjTeqS5UYuxn+HTS5nZsPVxJA2O5GdKCYK4x8lTTKShRstqPfbQpplfllx2fwXcSljuYi3YipPyS3GCAqf5A7aYYwJ7AvGqUiR2SsVQ9Nbp8MGHET1GxhifC692APj6SJxZD3i1drSYZPMMsS9rKAJTGz2FEupohtpf2tgXm6c16nDk/cw+C7K7me5j5PLHv55DFCS84b06AytZPdkFZLj7FHOkcFGJXitHkX5cgww7vuf6F3p0yM/W73SoXTx6GX4G6Hg2rYx3O/9VU2Uq8lvURB4qIbD9XQpzmyiFMaytMnqxcZJcoXCtfkTJ6pI7a92JpRUvdSitg967VUDUAQnCXCM/m0snRkR9LtoXAO1FUGpwlp1EfIdCZFPKNnXMeqev0j9W9ZrkEs9ZWcUEexSj5z+dKYQBhIICviYUQHVqBTZSNy22PlUIeDeIs11j7q4t8rD8LPvzAKWVqXE+5lS1JPZkjg4y5hfX1Dod3t96clFfwsvDP6xBSe1NBcoKbkyGxYK0UvPGtKQEE0Se2zAymYDv41klYE9s+rxp8e94/H8XhrL9oGm8KWb2RmYnAE7ry9gd6e8ZuBRIsISlJAE/e8y8xFmP031S6Lnaet6YXPsFpuFsdQs535IjcFd75hh6DNMBYhSfjv456cvhsb99+fRw/KVZLC3yzNSCbLSyo9d9BI45Plma6V8akURQA/qsaAzU0VyTIqZJkPDTzhuCl92vD2AD/QOhx6iwRSVPAxcRFZcWjgc2wCKh+uCYkTVbNQpB9B90YlNmI3fWTuUOUjwOzQRxJZj11NsimjOJ50qQwTTFj6qQvQ1a/I+MkTx5UO+yNHl718JWcR3AXGmv/aa9rD1eNP8ioTGlOZwPgmr2sor2iBpKTOrB83QgZXP+xRYkb4zVC+LoAXEoIa1+zArywlgREer7DLePukkU6wHTkuSaF+ge5Of1bXuU4i938WJHj0t3D8uQxkJvoFi/EYN/7u2P1zGRLV4dHVUsZMGCCtnO6BBigFMAA='

    const uosHeaders = {
      'client-version' : UOS_PATCH_CLIENT_VERSION,
      extspam : UOS_PATCH_EXTSPAM,
    }
    // add RequestInterception
    await page.setRequestInterception(true)
    page.on('request', async req => {
      const url = new URL(req.url())
      if (url.pathname === '/' && url.search.indexOf('target=t') === -1) {
        if (url.search === '' || url.search === '?') {
          url.search = '?'
        } else {
          url.search += '&'
        }
        url.search += 'target=t'
        await req.continue({ url })
        return
      }
      if (url.pathname === '/cgi-bin/mmwebwx-bin/webwxnewloginpage') {
        const override = {
          headers: {
            ...req.headers(),
            ...uosHeaders,
          },
        }
        await req.continue(override)
        return
      }
      await req.continue()
    })
  }

  public async readyAngular (page: Page): Promise<void> {
    log.verbose('PuppetWeChatBridge', 'readyAngular()')

    try {
      await page.waitForFunction("typeof window.angular !== 'undefined'")
    } catch (e) {
      log.verbose('PuppetWeChatBridge', 'readyAngular() exception: %s', e)

      const blockedMessage = await this.testBlockedMessage()
      if (blockedMessage) {  // Wechat Account Blocked
        // TODO: advertise for puppet-padchat
        log.info('PuppetWeChatBridge', `

        Please see: Account Login Issue <https://github.com/wechaty/wechaty/issues/872>

        `)
        throw new Error(blockedMessage)
      } else {
        throw e
      }
    }
  }

  public async inject (page: Page): Promise<void> {
    log.verbose('PuppetWeChatBridge', 'inject()')

    const WECHATY_BRO_JS_FILE = path.join(
      __dirname,
      'wechaty-bro.js',
    )

    try {
      const sourceCode = fs.readFileSync(WECHATY_BRO_JS_FILE)
        .toString()

      let retObj = await page.evaluate(sourceCode) as InjectResult

      if (retObj && /^(2|3)/.test(retObj.code.toString())) {
        // HTTP Code 2XX & 3XX
        log.silly('PuppetWeChatBridge', 'inject() eval(Wechaty) return code[%d] message[%s]',
          retObj.code, retObj.message)
      } else {  // HTTP Code 4XX & 5XX
        throw new Error('execute injectio error: ' + retObj.code + ', ' + retObj.message)
      }

      retObj = await this.proxyWechaty('init')
      if (retObj && /^(2|3)/.test(retObj.code.toString())) {
        // HTTP Code 2XX & 3XX
        log.silly('PuppetWeChatBridge', 'inject() Wechaty.init() return code[%d] message[%s]',
          retObj.code, retObj.message)
      } else {  // HTTP Code 4XX & 5XX
        throw new Error('execute proxyWechaty(init) error: ' + retObj.code + ', ' + retObj.message)
      }

      const SUCCESS_CIPHER = 'ding() OK!'
      const future = new Promise(resolve => this.once('dong', resolve))
      this.ding(SUCCESS_CIPHER)
      const r = await future
      if (r !== SUCCESS_CIPHER) {
        throw new Error('fail to get right return from call ding()')
      }
      log.silly('PuppetWeChatBridge', 'inject() ding success')

    } catch (e) {
      log.verbose('PuppetWeChatBridge', 'inject() exception: %s. stack: %s', e.message, e.stack)
      throw e
    }
  }

  public async logout (): Promise<any> {
    log.verbose('PuppetWeChatBridge', 'logout()')
    try {
      return await this.proxyWechaty('logout')
    } catch (e) {
      log.error('PuppetWeChatBridge', 'logout() exception: %s', e.message)
      throw e
    }
  }

  public async stop (): Promise<void> {
    log.verbose('PuppetWeChatBridge', 'stop()')

    if (!this.page) {
      throw new Error('no page')
    }
    if (!this.browser) {
      throw new Error('no browser')
    }

    this.state.off('pending')

    try {
      await this.page.close()
      log.silly('PuppetWeChatBridge', 'stop() page.close()-ed')
    } catch (e) {
      log.warn('PuppetWeChatBridge', 'stop() page.close() exception: %s', e)
    }

    try {
      await this.browser.close()
      log.silly('PuppetWeChatBridge', 'stop() browser.close()-ed')
    } catch (e) {
      log.warn('PuppetWeChatBridge', 'stop() browser.close() exception: %s', e)
    }

    this.state.off(true)
  }

  public async getUserName (): Promise<string> {
    log.verbose('PuppetWeChatBridge', 'getUserName()')

    try {
      const userName = await this.proxyWechaty('getUserName')
      return userName
    } catch (e) {
      log.error('PuppetWeChatBridge', 'getUserName() exception: %s', e.message)
      throw e
    }
  }

  public async contactAlias (contactId: string, alias: null | string): Promise<boolean> {
    try {
      return await this.proxyWechaty('contactRemark', contactId, alias)
    } catch (e) {
      log.verbose('PuppetWeChatBridge', 'contactRemark() exception: %s', e.message)
      // Issue #509 return false instead of throw when contact is not a friend.
      // throw e
      log.warn('PuppetWeChatBridge', 'contactRemark() does not work on contact is not a friend')
      return false
    }
  }

  public async contactList (): Promise<string[]> {
    try {
      return await this.proxyWechaty('contactList')
    } catch (e) {
      log.error('PuppetWeChatBridge', 'contactList() exception: %s', e.message)
      throw e
    }
  }

  public async roomList (): Promise<string[]> {
    try {
      return await this.proxyWechaty('roomList')
    } catch (e) {
      log.error('PuppetWeChatBridge', 'roomList() exception: %s', e.message)
      throw e
    }
  }

  public async roomDelMember (
    roomId:     string,
    contactId:  string,
  ): Promise<number> {
    if (!roomId || !contactId) {
      throw new Error('no roomId or contactId')
    }
    try {
      return await this.proxyWechaty('roomDelMember', roomId, contactId)
    } catch (e) {
      log.error('PuppetWeChatBridge', 'roomDelMember(%s, %s) exception: %s', roomId, contactId, e.message)
      throw e
    }
  }

  public async roomAddMember (
    roomId:     string,
    contactId:  string,
  ): Promise<number> {
    log.verbose('PuppetWeChatBridge', 'roomAddMember(%s, %s)', roomId, contactId)

    if (!roomId || !contactId) {
      throw new Error('no roomId or contactId')
    }
    try {
      return await this.proxyWechaty('roomAddMember', roomId, contactId)
    } catch (e) {
      log.error('PuppetWeChatBridge', 'roomAddMember(%s, %s) exception: %s', roomId, contactId, e.message)
      throw e
    }
  }

  public async roomModTopic (
    roomId: string,
    topic:  string,
  ): Promise<string> {
    if (!roomId) {
      throw new Error('no roomId')
    }
    try {
      await this.proxyWechaty('roomModTopic', roomId, topic)
      return topic
    } catch (e) {
      log.error('PuppetWeChatBridge', 'roomModTopic(%s, %s) exception: %s', roomId, topic, e.message)
      throw e
    }
  }

  public async roomCreate (contactIdList: string[], topic?: string): Promise<string> {
    if (!contactIdList || !Array.isArray(contactIdList)) {
      throw new Error('no valid contactIdList')
    }

    try {
      const roomId = await this.proxyWechaty('roomCreate', contactIdList, topic)
      if (typeof roomId === 'object') {
        // It is a Error Object send back by callback in browser(WechatyBro)
        throw roomId
      }
      return roomId
    } catch (e) {
      log.error('PuppetWeChatBridge', 'roomCreate(%s) exception: %s', contactIdList, e.message)
      throw e
    }
  }

  public async verifyUserRequest (
    contactId:  string,
    hello:      string,
  ): Promise<boolean> {
    log.verbose('PuppetWeChatBridge', 'verifyUserRequest(%s, %s)', contactId, hello)

    if (!contactId) {
      throw new Error('no valid contactId')
    }
    try {
      return await this.proxyWechaty('verifyUserRequest', contactId, hello)
    } catch (e) {
      log.error('PuppetWeChatBridge', 'verifyUserRequest(%s, %s) exception: %s', contactId, hello, e.message)
      throw e
    }
  }

  public async verifyUserOk (
    contactId:  string,
    ticket:     string,
  ): Promise<boolean> {
    log.verbose('PuppetWeChatBridge', 'verifyUserOk(%s, %s)', contactId, ticket)

    if (!contactId || !ticket) {
      throw new Error('no valid contactId or ticket')
    }
    try {
      return await this.proxyWechaty('verifyUserOk', contactId, ticket)
    } catch (e) {
      log.error('PuppetWeChatBridge', 'verifyUserOk(%s, %s) exception: %s', contactId, ticket, e.message)
      throw e
    }
  }

  public async send (
    toUserName: string,
    text:       string,
  ): Promise<void> {
    log.verbose('PuppetWeChatBridge', 'send(%s, %s)', toUserName, text)

    if (!toUserName) {
      throw new Error('UserName not found')
    }
    if (!text) {
      throw new Error('cannot say nothing')
    }

    try {
      // true once WeChat accepted the message, else why it was not sent
      const ret = await this.proxyWechaty('send', toUserName, text)
      if (ret !== true) {
        throw new Error('send failed: ' + (ret || 'page error') + this.lastSendFailure())
      }
    } catch (e) {
      log.error('PuppetWeChatBridge', 'send() exception: %s', e.message)
      throw e
    }
  }

  public async getMsgImg (id: string): Promise<string> {
    log.verbose('PuppetWeChatBridge', 'getMsgImg(%s)', id)

    try {
      return await this.proxyWechaty('getMsgImg', id)
    } catch (e) {
      log.silly('PuppetWeChatBridge', 'proxyWechaty(getMsgImg, %d) exception: %s', id, e.message)
      throw e
    }
  }

  public async getMsgEmoticon (id: string): Promise<string> {
    log.verbose('PuppetWeChatBridge', 'getMsgEmoticon(%s)', id)

    try {
      return await this.proxyWechaty('getMsgEmoticon', id)
    } catch (e) {
      log.silly('PuppetWeChatBridge', 'proxyWechaty(getMsgEmoticon, %d) exception: %s', id, e.message)
      throw e
    }
  }

  public async getMsgVideo (id: string): Promise<string> {
    log.verbose('PuppetWeChatBridge', 'getMsgVideo(%s)', id)

    try {
      return await this.proxyWechaty('getMsgVideo', id)
    } catch (e) {
      log.silly('PuppetWeChatBridge', 'proxyWechaty(getMsgVideo, %d) exception: %s', id, e.message)
      throw e
    }
  }

  public async getMsgVoice (id: string): Promise<string> {
    log.verbose('PuppetWeChatBridge', 'getMsgVoice(%s)', id)

    try {
      return await this.proxyWechaty('getMsgVoice', id)
    } catch (e) {
      log.silly('PuppetWeChatBridge', 'proxyWechaty(getMsgVoice, %d) exception: %s', id, e.message)
      throw e
    }
  }

  public async getMsgPublicLinkImg (id: string): Promise<string> {
    log.verbose('PuppetWeChatBridge', 'getMsgPublicLinkImg(%s)', id)

    try {
      return await this.proxyWechaty('getMsgPublicLinkImg', id)
    } catch (e) {
      log.silly('PuppetWeChatBridge', 'proxyWechaty(getMsgPublicLinkImg, %d) exception: %s', id, e.message)
      throw e
    }
  }

  public async getMessage (id: string): Promise<WebMessageRawPayload> {
    try {
      return await retry(async (retryException, attempt) => {
        log.silly('PuppetWeChatBridge', 'getMessage(%s) retry attempt %d',
          id,
          attempt,
        )
        try {
          const rawPayload = await this.proxyWechaty('getMessage', id)

          if (rawPayload && Object.keys(rawPayload).length > 0) {
            return rawPayload
          }
          throw new Error('got empty return value at attempt: ' + attempt)
        } catch (e) {
          log.verbose('PuppetWeChatBridge', 'getMessage() proxyWechaty(getMessage, %s) exception: %s', id, e.message)
          retryException(e)
        }
      })

    } catch (e) {
      log.error('PuppetWeChatBridge', 'promiseRetry() getContact() finally FAIL: %s', e.message)
      throw e
    }
  }

  public async getContact (id: string): Promise<WebContactRawPayload | WebRoomRawPayload> {
    try {
      return await retry(async (retryException, attempt) => {
        log.silly('PuppetWeChatBridge', 'getContact(%s) retry attempt %d',
          id,
          attempt,
        )
        try {
          const rawPayload = await this.proxyWechaty('getContact', id)

          if (rawPayload && Object.keys(rawPayload).length > 0) {
            return rawPayload
          }
          throw new Error('got empty return value at attempt: ' + attempt)
        } catch (e) {
          log.verbose('PuppetWeChatBridge', 'getContact() proxyWechaty(getContact, %s) exception: %s', id, e.message)
          retryException(e)
        }
      })

    } catch (e) {
      log.error('PuppetWeChatBridge', 'promiseRetry() getContact() finally FAIL: %s', e.message)
      throw e
    }
  }

  public async getBaseRequest (): Promise<string> {
    log.verbose('PuppetWeChatBridge', 'getBaseRequest()')

    try {
      return await this.proxyWechaty('getBaseRequest')
    } catch (e) {
      log.silly('PuppetWeChatBridge', 'proxyWechaty(getBaseRequest) exception: %s', e.message)
      throw e
    }
  }

  public async getPassticket (): Promise<string> {
    log.verbose('PuppetWeChatBridge', 'getPassticket()')

    try {
      return await this.proxyWechaty('getPassticket')
    } catch (e) {
      log.silly('PuppetWeChatBridge', 'proxyWechaty(getPassticket) exception: %s', e.message)
      throw e
    }
  }

  public async getCheckUploadUrl (): Promise<string> {
    log.verbose('PuppetWeChatBridge', 'getCheckUploadUrl()')

    try {
      return await this.proxyWechaty('getCheckUploadUrl')
    } catch (e) {
      log.silly('PuppetWeChatBridge', 'proxyWechaty(getCheckUploadUrl) exception: %s', e.message)
      throw e
    }
  }

  public async getUploadMediaUrl (): Promise<string> {
    log.verbose('PuppetWeChatBridge', 'getUploadMediaUrl()')

    try {
      return await this.proxyWechaty('getUploadMediaUrl')
    } catch (e) {
      log.silly('PuppetWeChatBridge', 'proxyWechaty(getUploadMediaUrl) exception: %s', e.message)
      throw e
    }
  }

  public async sendMedia (mediaData: WebMessageMediaPayload): Promise<true | string | false> {
    log.verbose('PuppetWeChatBridge', 'sendMedia(mediaData)')

    if (!mediaData.ToUserName) {
      throw new Error('UserName not found')
    }
    if (!mediaData.MediaId) {
      throw new Error('cannot say nothing')
    }
    try {
      return await this.proxyWechaty('sendMedia', mediaData)
    } catch (e) {
      log.error('PuppetWeChatBridge', 'sendMedia() exception: %s', e.message)
      throw e
    }
  }

  public async forward (baseData: WebMessageRawPayload, patchData: WebMessageRawPayload): Promise<true | string | false> {
    log.verbose('PuppetWeChatBridge', 'forward()')

    if (!baseData.ToUserName) {
      throw new Error('UserName not found')
    }
    if (!patchData.MMActualContent && !patchData.MMSendContent && !patchData.Content) {
      throw new Error('cannot say nothing')
    }
    try {
      return await this.proxyWechaty('forward', baseData, patchData)
    } catch (e) {
      log.error('PuppetWeChatBridge', 'forward() exception: %s', e.message)
      throw e
    }
  }

  /**
   * Proxy Call to Wechaty in Bridge
   */
  public async proxyWechaty (
    wechatyFunc : string,
    ...args     : any[]
  ): Promise<any> {
    log.silly('PuppetWeChatBridge', 'proxyWechaty(%s%s)',
      wechatyFunc,
      args.length === 0
        ? ''
        : ', ' + args.join(', '),
    )

    if (!this.page) {
      throw new Error('no page')
    }

    try {
      const noWechaty = await this.page.evaluate(() => {
        return typeof WechatyBro === 'undefined'
      })
      if (noWechaty) {
        const e = new Error('there is no WechatyBro in browser(yet)')
        throw e
      }
    } catch (e) {
      log.warn('PuppetWeChatBridge', 'proxyWechaty() noWechaty exception: %s', e)
      throw e
    }

    const argsEncoded = Buffer.from(
      encodeURIComponent(
        JSON.stringify(args),
      ),
    ).toString('base64')
    // see: http://blog.sqrtthree.com/2015/08/29/utf8-to-b64/
    const argsDecoded = `JSON.parse(decodeURIComponent(window.atob('${argsEncoded}')))`

    const wechatyScript = `
      WechatyBro
        .${wechatyFunc}
        .apply(
          undefined,
          ${argsDecoded},
        )
    `.replace(/[\n\s]+/, ' ')
    // log.silly('PuppetWeChatBridge', 'proxyWechaty(%s, ...args) %s', wechatyFunc, wechatyScript)
    // console.log('proxyWechaty wechatyFunc args[0]: ')
    // console.log(args[0])

    try {
      const ret = await this.page.evaluate(wechatyScript)
      return ret
    } catch (e) {
      log.verbose('PuppetWeChatBridge', 'proxyWechaty(%s, %s) ', wechatyFunc, args.join(', '))
      log.warn('PuppetWeChatBridge', 'proxyWechaty() exception: %s', e.message)
      throw e
    }
  }

  public ding (data: any): void {
    log.verbose('PuppetWeChatBridge', 'ding(%s)', data || '')

    this.proxyWechaty('ding', data)
      .then(dongData => {
        return this.emit('dong', dongData)
      })
      .catch(e => {
        log.error('PuppetWeChatBridge', 'ding(%s) exception: %s', data, e.message)
        this.emit('error', e)
      })
  }

  public preHtmlToXml (text: string): string {
    log.verbose('PuppetWeChatBridge', 'preHtmlToXml()')

    const preRegex = /^<pre[^>]*>([^<]+)<\/pre>$/i
    const matches = text.match(preRegex)
    if (!matches) {
      return text
    }
    return unescapeHtml(matches[1])
  }

  public async innerHTML (): Promise<string> {
    const html = await this.evaluate(() => {
      return window.document.body.innerHTML
    })
    return html
  }

  /**
   * Throw if there's a blocked message
   */
  public async testBlockedMessage (text?: string): Promise<string | false> {
    if (!text) {
      text = await this.innerHTML()
    }
    if (!text) {
      throw new Error('testBlockedMessage() no text found!')
    }

    const textSnip = text.substr(0, 50).replace(/\n/, '')
    log.verbose('PuppetWeChatBridge', 'testBlockedMessage(%s)',
      textSnip)

    interface BlockedMessage {
      error?: {
        ret     : number,
        message : string,
      }
    }
    let obj: BlockedMessage

    try {
      // see unit test for detail
      const tryXmlText = this.preHtmlToXml(text)
      // obj = JSON.parse(toJson(tryXmlText))
      obj = await new Promise((resolve, reject) => {
        parseString(tryXmlText, { explicitArray: false }, (err, result) => {
          if (err) {
            return reject(err)
          }
          return resolve(result)
        })
      })
    } catch (e) {
      log.warn('PuppetWeChatBridge', 'testBlockedMessage() toJson() exception: %s', e)
      return false
    }

    if (!obj) {
      // FIXME: when will this happen?
      log.warn('PuppetWeChatBridge', 'testBlockedMessage() toJson(%s) return empty obj', textSnip)
      return false
    }
    if (!obj.error) {
      return false
    }
    const ret     = +obj.error.ret
    const message =  obj.error.message

    log.warn('PuppetWeChatBridge', 'testBlockedMessage() error.ret=%s', ret)

    if (ret === 1203) {
      // <error>
      // <ret>1203</ret>
      // <message>当前登录环境异常。为了你的帐号安全，暂时不能登录web微信。你可以通过手机客户端或者windows微信登录。</message>
      // </error>
      return message
    }
    return message // other error message

    // return new Promise<string | false>(resolve => {
    //   parseString(tryXmlText, { explicitArray: false }, (err, obj: BlockedMessage) => {
    //     if (err) {  // HTML can not be parsed to JSON
    //       return resolve(false)
    //     }
    //     if (!obj) {
    //       // FIXME: when will this happen?
    //       log.warn('PuppetWeChatBridge', 'testBlockedMessage() parseString(%s) return empty obj', textSnip)
    //       return resolve(false)
    //     }
    //     if (!obj.error) {
    //       return resolve(false)
    //     }
    //     const ret     = +obj.error.ret
    //     const message =  obj.error.message

    //     log.warn('PuppetWeChatBridge', 'testBlockedMessage() error.ret=%s', ret)

    //     if (ret === 1203) {
    //       // <error>
    //       // <ret>1203</ret>
    //       // <message>当前登录环境异常。为了你的帐号安全，暂时不能登录web微信。你可以通过手机客户端或者windows微信登录。</message>
    //       // </error>
    //       return resolve(message)
    //     }
    //     return resolve(message) // other error message
    //   })
    // })
  }

  public async clickSwitchAccount (page: Page): Promise<boolean> {
    log.verbose('PuppetWeChatBridge', 'clickSwitchAccount()')

    // https://github.com/GoogleChrome/puppeteer/issues/537#issuecomment-334918553
    // async function listXpath(thePage: Page, xpath: string): Promise<ElementHandle[]> {
    //   log.verbose('PuppetWeChatBridge', 'clickSwitchAccount() listXpath()')

    //   try {
    //     const nodeHandleList = await (thePage as any).evaluateHandle(xpathInner => {
    //       const nodeList: Node[] = []
    //       const query = document.evaluate(xpathInner, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null)
    //       for (let i = 0, length = query.snapshotLength; i < length; ++i) {
    //         nodeList.push(query.snapshotItem(i))
    //       }
    //       return nodeList
    //     }, xpath)
    //     const properties = await nodeHandleList.getProperties()

    //     const elementHandleList:  ElementHandle[] = []
    //     const releasePromises:    Promise<void>[] = []

    //     for (const property of properties.values()) {
    //       const element = property.asElement()
    //       if (element)
    //         elementHandleList.push(element)
    //       else
    //         releasePromises.push(property.dispose())
    //     }
    //     await Promise.all(releasePromises)
    //     return elementHandleList
    //   } catch (e) {
    //     log.verbose('PuppetWeChatBridge', 'clickSwitchAccount() listXpath() exception: %s', e)
    //     return []
    //   }
    // }

    // TODO: use page.$x() (with puppeteer v1.1 or above) to replace DIY version of listXpath() instead.
    // See: https://github.com/GoogleChrome/puppeteer/blob/v1.1.0/docs/api.md#pagexexpression

    const XPATH_SELECTOR
      = "//div[contains(@class,'association') and contains(@class,'show')]/a[@ng-click='qrcodeLogin()']"

    try {
      // const [button] = await listXpath(page, XPATH_SELECTOR)
      const [button] = await page.$x(XPATH_SELECTOR)
      if (button) {
        await button.click()
        log.silly('PuppetWeChatBridge', 'clickSwitchAccount() clicked!')
        return true

      } else {
        log.silly('PuppetWeChatBridge', 'clickSwitchAccount() button not found')
        return false
      }

    } catch (e) {
      log.silly('PuppetWeChatBridge', 'clickSwitchAccount() exception: %s', e)
      throw e
    }
  }

  public async hostname (): Promise<string | null> {
    log.verbose('PuppetWeChatBridge', 'hostname()')

    if (!this.page) {
      throw new Error('no page')
    }

    try {
      const hostname = await this.page.evaluate(() => window.location.hostname)
      log.silly('PuppetWeChatBridge', 'hostname() got %s', hostname)
      return hostname
    } catch (e) {
      log.error('PuppetWeChatBridge', 'hostname() exception: %s', e)
      this.emit('error', e)
      return null
    }
  }

  public async cookies (cookieList: Cookie[]): Promise<void>
  public async cookies (): Promise<Cookie[]>

  public async cookies (cookieList?: Protocol.Network.Cookie[]): Promise<void | Protocol.Network.Cookie[]> {
    if (!this.page) {
      throw new Error('no page')
    }

    if (cookieList) {
      try {
        await this.page.setCookie(...cookieList)
      } catch (e) {
        log.error('PuppetWeChatBridge', 'cookies(%s) reject: %s', cookieList, e)
        this.emit('error', e)
      }
      // RETURN
    } else {
      cookieList = await this.page.cookies()
      return cookieList
    }
  }

  /**
   * name
   */
  public entryUrl (cookieList?: Protocol.Network.Cookie[]): string {
    log.verbose('PuppetWeChatBridge', 'cookieDomain(%s)', cookieList)

    /**
     * `?target=t` is from https://github.com/wechaty/wechaty-puppet-wechat/pull/129
     */
    const DEFAULT_URL = 'https://wx.qq.com?target=t'

    if (!cookieList || cookieList.length === 0) {
      log.silly('PuppetWeChatBridge', 'cookieDomain() no cookie, return default %s', DEFAULT_URL)
      return DEFAULT_URL
    }

    const wxCookieList = cookieList.filter(c => /^webwx_auth_ticket|webwxuvid$/.test(c.name))
    if (!wxCookieList.length) {
      log.silly('PuppetWeChatBridge', 'cookieDomain() no valid cookie, return default hostname')
      return DEFAULT_URL
    }
    let domain = wxCookieList[0].domain
    if (!domain) {
      log.silly('PuppetWeChatBridge', 'cookieDomain() no valid domain in cookies, return default hostname')
      return DEFAULT_URL
    }

    domain = domain.slice(1)
    if (domain === 'wechat.com') {
      domain = 'web.wechat.com'
    }

    let url
    if (/^http/.test(domain)) {
      url = domain
    } else {
      // Protocol error (Page.navigate): Cannot navigate to invalid URL undefined
      url = `https://${domain}`
    }
    log.silly('PuppetWeChatBridge', 'cookieDomain() got %s', url)

    return url + '?target=t'
  }

  public async reload (): Promise<void> {
    log.verbose('PuppetWeChatBridge', 'reload()')

    if (!this.page) {
      throw new Error('no page')
    }

    await this.page.reload()
  }

  /**
   * Leave a session the server refuses for the login page. Reloading alone
   * brings the refused session back: the server still renders the page as
   * logged in for as long as its session cookies are there. So those go,
   * while `webwx_auth_ticket` (valid for years) and `wxuin` stay: with them
   * the login page can ask the phone to confirm instead of showing a QR code.
   * When `preferQrcode` is true, `login_frequency` and `last_wxuin` are also
   * dropped so the page lands directly on a fresh QR code while still keeping
   * `webwx_auth_ticket` and `wxuin` for later phone confirmations.
   */
  public async dropSession (preferQrcode = false): Promise<void> {
    log.verbose('PuppetWeChatBridge', 'dropSession(preferQrcode=%s)', preferQrcode)
    if (!this.page) {
      throw new Error('no page')
    }
    const page = this.page
    const url  = page.url()
    const list = await page.cookies()
    const toRemove = preferQrcode
      ? [...SESSION_COOKIES, 'login_frequency', 'last_wxuin']
      : SESSION_COOKIES
    if (!preferQrcode) {
      await this.offerConfirmOnPhone(list)
    }
    const drop = list.filter(c => toRemove.includes(c.name))
    if (drop.length) {
      await page.deleteCookie(...drop.map(c => ({ domain: c.domain, name: c.name, path: c.path, url })))
    }
    log.info('PuppetWeChatBridge', 'dropSession() removed %s, reloading', drop.map(c => c.name).join(', ') || 'no cookies')
    await page.reload()
  }

  /**
   * Make the login page offer confirming the login on the phone. False when
   * the cookies needed for it are missing (no `webwx_auth_ticket` or
   * `wxuin`): then only a QR code can log in.
   */
  public async offerConfirmOnPhone (list?: Cookie[]): Promise<boolean> {
    if (!this.page) {
      throw new Error('no page')
    }
    const page = this.page
    list = list || await page.cookies()
    const uin    = list.find(c => c.name === 'wxuin' && !!c.value)
    const ticket = list.find(c => c.name === 'webwx_auth_ticket' && !!c.value)
    if (!uin || !ticket) {
      return false
    }
    const host    = new URL(page.url()).hostname
    // the web app sets these for two days
    const expires = Math.floor(Date.now() / 1000) + 2 * 24 * 3600
    await page.setCookie(
      { domain: host, expires, name: 'login_frequency', path: '/', value: '2' },
      { domain: host, expires, name: 'last_wxuin', path: '/', value: uin.value },
    )
    return true
  }

  /**
   * What the web app's login page is doing, or null when it is not showing
   * (logged in, or still loading).
   */
  public async loginPageState (): Promise<null | LoginPageState> {
    if (!this.page) {
      throw new Error('no page')
    }
    return this.page.evaluate(() => {
      const w = window as any
      if (w.MMCgi && w.MMCgi.isLogin) {
        return null
      }
      const scope = w.angular && w.angular.element('[ng-controller="loginController"]').scope()
      if (!scope) {
        return null
      }
      return {
        canConfirmOnPhone : !!scope.isAssociationLogin,
        code              : scope.code === undefined ? null : scope.code,
        hasQrcode         : !!scope.qrcodeUrl,
        // scope.qrcodeUrl is the image URL (/qrcode/<uuid>); convert it to the
        // scannable QR payload (/l/<uuid>), matching Event.onScan.
        qrcodeUrl         : scope.qrcodeUrl ? String(scope.qrcodeUrl).replace(/\/qrcode\//, '/l/') : null,
        waitingForPhone   : !!scope.isWaitingAsConfirm,
      }
    })
  }

  /**
   * Ask the phone to confirm the login, as the login page's "Log in" button
   * does. The web app then waits for the confirmation and logs in by itself;
   * when the server refuses to ask the phone, it shows a QR code instead.
   */
  public async pushLoginConfirm (): Promise<void> {
    if (!this.page) {
      throw new Error('no page')
    }
    await this.page.evaluate(() => {
      const w     = window as any
      const scope = w.angular && w.angular.element('[ng-controller="loginController"]').scope()
      if (!scope) {
        throw new Error('Login page is not loaded yet')
      }
      // a confirmation asked before is still being waited for
      if (w.checkLoginPromise) {
        w.checkLoginPromise.abort()
        w.checkLoginPromise = null
      }
      scope.$apply(() => scope.associationLogin())
    })
  }

  /**
   * Stop waiting for the phone and show a fresh QR code. If the page is
   * already on the QR code view (which may have expired), reload straight
   * into a new QR code instead.
   */
  public async showLoginQrcode (): Promise<void> {
    if (!this.page) {
      throw new Error('no page')
    }
    const switched = await this.page.evaluate(() => {
      const w     = window as any
      const scope = w.angular && w.angular.element('[ng-controller="loginController"]').scope()
      if (!scope) {
        return false
      }
      if (w.checkLoginPromise) {
        w.checkLoginPromise.abort()
        w.checkLoginPromise = null
      }
      if (scope.isAssociationLogin || scope.isWaitingAsConfirm) {
        scope.$apply(() => scope.qrcodeLogin())
        return true
      }
      return false
    })
    if (!switched) {
      await this.dropSession(true)
    }
  }

  /**
   * For the error of a send that just failed: what WeChat answered, when a
   * failed answer came in during the last few seconds.
   */
  public lastSendFailure (): string {
    const last = this.monitor.health().lastSend
    return last && last.ret !== '0' && Date.now() - last.time < 5000
      ? ` (${last.api} answered ${last.ret})`
      : ''
  }

  /**
   * The page itself, for tools that need to look at it (screenshots,
   * remote control). Undefined before start() and after stop().
   */
  public currentPage (): undefined | Page {
    return this.page
  }

  /**
   * State of the web app as the page sees it. Unlike evaluate(), errors are
   * thrown: a closed page or a crashed browser must not look like a page that
   * is merely still loading.
   */
  public async health (): Promise<null | BrowserHealth> {
    if (!this.page) {
      throw new Error('no page')
    }
    if (this.page.isClosed()) {
      throw new Error('page closed')
    }
    return this.page.evaluate(() => {
      // eslint-disable-next-line no-undef
      if (typeof WechatyBro === 'undefined' || typeof WechatyBro.health !== 'function') {
        return null
      }
      // eslint-disable-next-line no-undef
      return WechatyBro.health()
    })
  }

  public async roomTopicList (): Promise<Array<{ id: string, topic: string, memberCount: number }>> {
    try {
      return await this.proxyWechaty('roomTopicList')
    } catch (e) {
      log.error('PuppetWeChatBridge', 'roomTopicList() exception: %s', e.message)
      throw e
    }
  }

  public async evaluate (fn: () => any, ...args: any[]): Promise<any> {
    log.silly('PuppetWeChatBridge', 'evaluate()')

    if (!this.page) {
      throw new Error('no page')
    }

    try {
      return await this.page.evaluate(fn, ...args)
    } catch (e) {
      log.error('PuppetWeChatBridge', 'evaluate() exception: %s', e)
      this.emit('error', e)
      return null
    }
  }

}

export interface BrowserHealth {
  loginState : boolean,
  loginCode  : null | number | string,
  now        : number,
  roomCount  : null | number,
  userName   : null | string,
}

export interface LoginPageState {
  // the page offers asking the phone to confirm, instead of a QR code
  canConfirmOnPhone : boolean,
  // the web app's login code: 0 QR code shown, 201 scanned, 200 logged in, 408 waiting
  code              : null | number | string,
  hasQrcode         : boolean,
  qrcodeUrl         : null | string,
  waitingForPhone   : boolean,
}

// what makes the server render the page as logged in
const SESSION_COOKIES = ['wxsid', 'webwx_data_ticket', 'wxpluginkey']

export type Cookie = Protocol.Network.Cookie
export default Bridge
