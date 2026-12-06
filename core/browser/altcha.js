/**
 * ALTCHA 自算（proof-of-work）。
 *
 * codexpert 这类站用的不是 Cloudflare Turnstile，而是 ALTCHA：页面给一个 challenge，
 * 客户端在 `0..maxnumber` 里找一个 number，使 `sha256(salt + number) === challenge`。
 * 这是**纯计算**，程序完全可以自己算——算完把 payload 交回页面即可，不需要人看图。
 *
 * 只做本站自己的 challenge，不碰任何第三方；算不出来就如实交人。
 */

import { createHash } from 'node:crypto'

const sha256Hex = (text) => createHash('sha256').update(text).digest('hex')

/** 把 base64 或 JSON 文本解析成 challenge 对象；解析不了返回 null */
export function parseChallenge(raw) {
  const text = String(raw || '').trim()
  if (!text) return null
  const candidates = [text]
  try {
    const decoded = Buffer.from(text, 'base64').toString('utf8')
    if (decoded.trim().startsWith('{')) candidates.unshift(decoded)
  } catch { /* 不是 base64 就算了 */ }
  for (const candidate of candidates) {
    try {
      const obj = JSON.parse(candidate)
      if (obj && typeof obj === 'object' && obj.challenge && obj.salt) return obj
    } catch { /* 继续试下一个 */ }
  }
  return null
}

/**
 * 解一个 ALTCHA challenge。
 *
 * @returns {{number:number, payload:string, attempts:number}|null}
 */
export function solveAltcha(raw, { maxAttempts = 500000 } = {}) {
  const challenge = parseChallenge(raw)
  if (!challenge) return null
  const algorithm = String(challenge.algorithm || 'SHA-256').toUpperCase()
  if (algorithm !== 'SHA-256') return null
  const target = String(challenge.challenge).toLowerCase()
  const maxnumber = Math.min(Number(challenge.maxnumber) || maxAttempts, maxAttempts)
  const salt = String(challenge.salt)
  for (let number = 0; number <= maxnumber; number += 1) {
    if (sha256Hex(`${salt}${number}`) === target) {
      const payload = Buffer.from(JSON.stringify({
        algorithm: challenge.algorithm || 'SHA-256',
        challenge: challenge.challenge,
        number,
        salt: challenge.salt,
        signature: challenge.signature || null,
      })).toString('base64')
      return { number, payload, attempts: number + 1 }
    }
  }
  return null
}

/** 判定登录页上是哪种验证码（在页面里跑） */
export const CAPTCHA_TYPE_SCRIPT = `(() => {
  const hasTurnstile = Boolean(document.querySelector('[name="cf-turnstile-response"], iframe[src*="challenges.cloudflare.com"]'));
  const altchaEl = document.querySelector('altcha-widget, [data-challenge], [class*="altcha"]');
  const canvas = [...document.querySelectorAll('canvas, img[src*="captcha" i], img[src*="verify" i]')]
    .some((n) => { const r = n.getBoundingClientRect(); return r.width > 30 && r.height > 20; });
  const text = (document.body ? document.body.innerText : '');
  const imageHint = /点击图中|图形验证码|验证码图片|请依次点击|select all images|click on the/i.test(text);
  // 滑块/拼图：阿里 nc、geetest、各类 slide-verify 壳
  const sliderEl = document.querySelector('.nc_1_wrapper, #nc_1_wrapper, [class*="slide-verify"], [class*="slideVerify"], [class*="slider-captcha"], [id*="captcha"] .slider, .geetest_slider, [class*="verify-slide"]');
  const sliderHint = /滑块|拖动|拖动下方|拖到右边|向右滑动|slide to/i.test(text);
  const slider = Boolean(sliderEl) || (sliderHint && canvas);
  let type = 'none';
  if (hasTurnstile) type = 'turnstile';
  else if (slider) type = 'slider';
  else if (altchaEl) type = 'altcha';
  else if (canvas || imageHint) type = 'image';
  const challenge = altchaEl && altchaEl.getAttribute ? (altchaEl.getAttribute('data-challenge') || '') : '';
  return JSON.stringify({ type, hasTurnstile, hasAltcha: Boolean(altchaEl), challenge: challenge.slice(0, 800) });
})()`

/** 把解出来的 payload 交回 ALTCHA 组件（隐藏域 + 组件属性 + 事件，尽量兼容） */
export function altchaSubmitScript(payload) {
  const p = JSON.stringify(String(payload))
  return `(() => {
  const payload = ${p};
  const widget = document.querySelector('altcha-widget, [class*="altcha"]');
  let applied = false;
  if (widget) {
    try { widget.value = payload; applied = true } catch (e) {}
    try { widget.setAttribute('value', payload) } catch (e) {}
    try { widget.setAttribute('data-state', 'verified') } catch (e) {}
    try { widget.dispatchEvent(new CustomEvent('verified', { detail: { payload }, bubbles: true })) } catch (e) {}
  }
  for (const input of document.querySelectorAll('input[name*="altcha" i], textarea[name*="altcha" i]')) {
    input.value = payload;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    applied = true;
  }
  const nodes = [...document.querySelectorAll('input, textarea')].filter((n) => n.name && /altcha|payload|solution/i.test(n.name));
  for (const n of nodes) {
    n.value = payload;
    n.dispatchEvent(new Event('input', { bubbles: true }));
    n.dispatchEvent(new Event('change', { bubbles: true }));
    applied = true;
  }
  return JSON.stringify({ ok: applied });
})()`
}