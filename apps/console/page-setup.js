// The very first administrator: shown instead of the login form while the
// organisation has none. Fields are validated here for feedback and again on
// the server for truth.
import { api } from './api.js'
import { t } from './i18n.js'
import { button, field, h } from './ui.js'

/** The rules, mirrored from `passwordProblem` in the server for live feedback. */
export function passwordStrength(value) {
  if (value.length < 8) return 'weak'
  const classes = [/[a-z]/.test(value), /[A-Z]/.test(value), /[0-9]/.test(value)].filter(Boolean).length
  if (classes < 2) return 'weak'
  if (classes < 3) return 'mid'
  return /[^A-Za-z0-9]/.test(value) ? 'strong-plus' : 'strong'
}

/**
 * Whether the server will accept this password. Mirrors `passwordProblem` in
 * `apps/server/src/crypto.ts` — keep the two in step. The meter above is
 * feedback; only this decides whether the button is enabled.
 */
export function passwordAcceptable(value) {
  return value.length >= 8 && /[a-z]/.test(value) && /[A-Z]/.test(value) && /[0-9]/.test(value)
}

/** A meter whose width and tone follow the strength. Returns it so callers can update it. */
export function strengthMeter() {
  const fill = h('span')
  const label = h('span', { class: 'strength-label' })
  const meter = h('div', { class: 'strength', 'aria-live': 'polite' }, h('div', { class: 'strength-track' }, fill), label)
  return {
    element: meter,
    update(value) {
      const level = value === '' ? null : passwordStrength(value)
      meter.className = 'strength' + (level === null ? '' : ' ' + level)
      fill.style.width = level === null ? '0%' : { weak: '33%', mid: '66%', strong: '100%', 'strong-plus': '100%' }[level]
      label.textContent = level === null ? '' : { weak: t('弱'), mid: t('中'), strong: t('强'), 'strong-plus': t('强') }[level]
    },
  }
}

export function render(root) {
  const name = h('input', { id: 'setup-name', autocomplete: 'name', required: true })
  const email = h('input', { id: 'setup-email', type: 'email', autocomplete: 'email', required: true, placeholder: 'name@example.com' })
  const password = h('input', { id: 'setup-password', type: 'password', autocomplete: 'new-password', required: true })
  const confirm = h('input', { id: 'setup-confirm', type: 'password', autocomplete: 'new-password', required: true })
  const error = h('div', { class: 'error', role: 'alert' })
  const meter = strengthMeter()
  const submit = button(t('创建管理员并登录'), { kind: 'primary wide', type: 'submit' })

  const revalidate = () => {
    meter.update(password.value)
    const mismatch = confirm.value !== '' && confirm.value !== password.value
    const weak = password.value !== '' && !passwordAcceptable(password.value)
    const complete = name.value.trim() !== '' && email.value.trim() !== '' && password.value !== '' && confirm.value !== ''
    submit.disabled = weak || mismatch || !complete
    error.textContent = mismatch ? t('两次输入的密码不一致') : ''
  }
  password.addEventListener('input', revalidate)
  confirm.addEventListener('input', revalidate)
  name.addEventListener('input', revalidate)
  email.addEventListener('input', revalidate)

  // `field` renders its fourth argument as red error text, so the meter is
  // appended to the field rather than passed as one.
  const passwordField = field(t('设置密码'), password, t('至少 8 位，包含大小写字母和数字'))
  passwordField.append(meter.element)

  const form = h('form', {
    onsubmit: async (event) => {
      event.preventDefault()
      error.textContent = ''
      submit.disabled = true
      try {
        await api('POST', '/admin/api/setup', { name: name.value.trim(), email: email.value.trim(), password: password.value })
        location.hash = '#/overview'
        location.reload()
      } catch (failure) {
        error.textContent = failure.message
        submit.disabled = false
      }
    },
  },
  h('div', { class: 'login-top' }, h('img', { class: 'brand-mark', src: '/console/logo.svg', alt: '' })),
  h('h1', {}, t('欢迎使用 DSH Desktop Pro')),
  h('p', {}, t('首次使用请先创建管理员账号。')),
  field(t('管理员姓名'), name),
  field(t('管理员邮箱'), email, t('之后用这个邮箱登录控制台')),
  passwordField,
  field(t('确认密码'), confirm),
  error,
  submit)

  root.replaceChildren(h('main', { class: 'login' }, h('div', { class: 'login-card' }, form)))
  name.focus()
}
