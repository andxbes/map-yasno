// ==UserScript==
// @name         Yasno: показати чергу
// @namespace    map-yasno
// @version      0.1.0
// @description  Після вибору адреси на графіку Yasno показує чергу (наприклад 13.1). Сайт її запитує, але в таблиці ховає за «—».
// @match        https://static.yasno.ua/*/outages*
// @run-at       document-start
// @grant        none
// ==/UserScript==

/**
 * Tampermonkey: створити скрипт і вставити цей файл, або Dashboard → Utilities → Import.
 * @grant none обов’язковий: хук має бачити XMLHttpRequest сторінки.
 */
;(function () {
  'use strict'

  const EVENT = 'yasno-group'
  const BADGE_ID = 'yasno-group-badge'
  const STYLE_ID = 'yasno-group-style'

  installPageHook()

  let badge = null
  let state = { hidden: true }

  document.addEventListener(EVENT, (event) => {
    const detail = event.detail || {}
    if (detail.pending) {
      setState({ hidden: false, value: '…', addr: readAddress(), error: false })
      return
    }
    if (!houseFilled()) {
      setState({ hidden: true })
      return
    }
    if (detail.status < 200 || detail.status >= 300) {
      setState({ hidden: false, value: 'немає', addr: readAddress(), error: true })
      return
    }
    const key = formatGroup(detail.data)
    if (!key) {
      setState({ hidden: false, value: 'немає', addr: readAddress(), error: true })
      return
    }
    setState({ hidden: false, value: key, addr: readAddress(), error: false })
  })

  document.addEventListener(
    'input',
    (event) => {
      const target = event.target
      if (!(target instanceof HTMLInputElement)) return
      if (target.placeholder !== 'Буд.') return
      if (!target.value.trim()) setState({ hidden: true })
    },
    true,
  )

  const observer = new MutationObserver(() => {
    ensureStyle()
    placeBadge()
  })

  function boot() {
    ensureStyle()
    observer.observe(document.documentElement, { childList: true, subtree: true })
    placeBadge()
  }

  if (document.documentElement) boot()
  else document.addEventListener('DOMContentLoaded', boot)

  function setState(next) {
    state = next
    paint()
  }

  function paint() {
    placeBadge()
    if (!badge) return
    badge.hidden = !!state.hidden
    badge.classList.toggle('is-error', !!state.error)
    const value = badge.querySelector('.yasno-group-value')
    const addr = badge.querySelector('.yasno-group-addr')
    if (value) value.textContent = state.value || ''
    if (addr) addr.textContent = state.addr || ''
  }

  function placeBadge() {
    const host = findHost()
    if (!host) return
    if (!badge) badge = createBadge()
    if (badge.parentElement !== host) host.appendChild(badge)
  }

  function findHost() {
    const byClass = document.querySelector('[class*="_selectByAddress_"]')
    if (byClass) return byClass
    const heading = [...document.querySelectorAll('h5')].find(
      (node) => node.textContent.trim() === 'За адресою',
    )
    return heading ? heading.parentElement : null
  }

  function createBadge() {
    const el = document.createElement('div')
    el.id = BADGE_ID
    el.hidden = true
    el.innerHTML =
      '<span class="yasno-group-label">Ваша черга</span>' +
      '<span class="yasno-group-value"></span>' +
      '<span class="yasno-group-addr"></span>'
    return el
  }

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return
    const style = document.createElement('style')
    style.id = STYLE_ID
    style.textContent = `
      #${BADGE_ID} {
        display: grid;
        grid-template-columns: 1fr auto;
        grid-template-areas: "label value" "addr addr";
        gap: 2px 12px;
        align-items: end;
        box-sizing: border-box;
        width: 100%;
        margin-top: 12px;
        padding: 10px 14px;
        border-radius: 14px;
        background: #171717;
        color: #fff;
        font-family: inherit;
      }
      #${BADGE_ID}[hidden] { display: none !important; }
      #${BADGE_ID} .yasno-group-label {
        grid-area: label;
        font-size: 12px;
        font-weight: 650;
        letter-spacing: 0.06em;
        text-transform: uppercase;
        opacity: 0.7;
      }
      #${BADGE_ID} .yasno-group-value {
        grid-area: value;
        font-size: 32px;
        font-weight: 800;
        line-height: 1;
        letter-spacing: -0.03em;
        color: #ffe14a;
      }
      #${BADGE_ID} .yasno-group-addr {
        grid-area: addr;
        font-size: 12px;
        line-height: 1.3;
        opacity: 0.8;
      }
      #${BADGE_ID}.is-error .yasno-group-value {
        color: #fff;
        font-size: 18px;
        font-weight: 700;
      }
    `
    ;(document.head || document.documentElement).appendChild(style)
  }

  function readAddress() {
    const city = inputValue('Місто')
    const street = inputValue('Вулиця')
    const house = inputValue('Буд.')
    const line = [street, house].filter(Boolean).join(', ')
    return city ? `${line}${line ? ' · ' : ''}${city}` : line
  }

  function inputValue(placeholder) {
    const input = document.querySelector(`input[placeholder="${placeholder}"]`)
    return input && input.value ? input.value.trim() : ''
  }

  function houseFilled() {
    return inputValue('Буд.').length > 0
  }

  function formatGroup(data) {
    if (data == null) return null
    if (typeof data === 'number' || typeof data === 'string') {
      const text = String(data).trim()
      return text || null
    }
    if (typeof data !== 'object') return null
    const group = data.group
    if (group == null || group === '') return null
    const subgroup = Number(data.subgroup) || 0
    return subgroup ? `${group}.${subgroup}` : String(group)
  }

  function installPageHook() {
    const script = document.createElement('script')
    script.textContent = `(() => {
      if (window.__yasnoGroupHook) return
      window.__yasnoGroupHook = true
      const emit = (detail) => document.dispatchEvent(new CustomEvent(${JSON.stringify(EVENT)}, { detail }))
      const isGroup = (url) => String(url || '').includes('/addresses/v2/group')
      const origOpen = XMLHttpRequest.prototype.open
      const origSend = XMLHttpRequest.prototype.send
      XMLHttpRequest.prototype.open = function (method, url) {
        this.__yasnoUrl = String(url || '')
        return origOpen.apply(this, arguments)
      }
      XMLHttpRequest.prototype.send = function () {
        const url = this.__yasnoUrl || ''
        if (isGroup(url)) emit({ url, pending: true })
        this.addEventListener('load', function () {
          const finalUrl = this.responseURL || this.__yasnoUrl || ''
          if (!isGroup(finalUrl)) return
          let data = null
          try {
            const raw = this.responseText != null && this.responseText !== '' ? this.responseText : this.response
            data = typeof raw === 'string' ? JSON.parse(raw) : raw
          } catch (err) {
            data = null
          }
          emit({ url: finalUrl, status: this.status, data })
        })
        return origSend.apply(this, arguments)
      }
      const origFetch = window.fetch
      if (typeof origFetch === 'function') {
        window.fetch = function (input, init) {
          const url = typeof input === 'string' ? input : (input && input.url) || ''
          if (isGroup(url)) emit({ url, pending: true })
          return origFetch.apply(this, arguments).then((res) => {
            if (!isGroup(url) && !isGroup(res.url)) return res
            res.clone().json().then(
              (data) => emit({ url: res.url || url, status: res.status, data }),
              () => emit({ url: res.url || url, status: res.status, data: null }),
            )
            return res
          })
        }
      }
    })()`
    ;(document.documentElement || document.head).appendChild(script)
    script.remove()
  }
})()
