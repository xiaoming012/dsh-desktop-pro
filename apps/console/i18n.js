// Console language: Chinese only. This console ships to Chinese intranets, so
// there is no switch and the browser's own language is not consulted — a laptop
// set to English must still show Chinese. The English dictionary stays for now;
// `t` still maps through it, so re-enabling a second language is a small change.
import { EN } from './i18n-en.js'

/** @type {string} */
export const lang = 'zh'
document.documentElement.lang = 'zh-CN'

/** A Chinese source string in the current language. */
export function t(text) {
  return lang === 'en' ? EN[text] ?? text : text
}

/** A template with {name} placeholders, translated first, then filled in. */
export function tf(template, values) {
  return t(template).replace(/\{(\w+)\}/g, (match, key) => (values[key] === undefined ? match : String(values[key])))
}
