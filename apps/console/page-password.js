// Changing your own console password, from the avatar menu.
import { api } from './api.js'
import { t } from './i18n.js'
import { button, field, h, openDialog } from './ui.js'
import { passwordAcceptable, strengthMeter } from './page-setup.js'

export function openChangePassword() {
  return openDialog({
    title: t('修改密码'),
    build: (close) => {
      const current = h('input', { type: 'password', autocomplete: 'current-password' })
      const next = h('input', { type: 'password', autocomplete: 'new-password' })
      const confirm = h('input', { type: 'password', autocomplete: 'new-password' })
      const error = h('div', { class: 'error', role: 'alert' })
      const meter = strengthMeter()
      const save = button(t('确认修改'), { kind: 'primary', onclick: () => void submit() })

      const revalidate = () => {
        meter.update(next.value)
        const weak = next.value !== '' && !passwordAcceptable(next.value)
        const mismatch = confirm.value !== '' && confirm.value !== next.value
        save.disabled = weak || mismatch || next.value === ''
        error.textContent = mismatch ? t('两次输入的密码不一致') : ''
      }
      next.addEventListener('input', revalidate)
      confirm.addEventListener('input', revalidate)
      revalidate()

      async function submit() {
        error.textContent = ''
        save.disabled = true
        try {
          await api('POST', '/admin/api/change-password', { currentPassword: current.value, newPassword: next.value })
          close(true)
          // The server already revoked this session and the reload that follows
          // discards anything shown here, so returning to the login form is the
          // only coherent next step.
          location.reload()
        } catch (failure) {
          error.textContent = failure.message
          save.disabled = false
        }
      }

      // `field` renders its fourth argument as red error text, so the meter is
      // appended to the field rather than passed as one.
      const nextField = field(t('新密码'), next, t('至少 8 位，包含大小写字母和数字'))
      nextField.append(meter.element)

      return {
        body: [
          field(t('当前密码'), current, t('首次设置密码时可以留空')),
          nextField,
          field(t('确认新密码'), confirm),
          error,
        ],
        actions: [button(t('取消'), { onclick: () => close(undefined) }), save],
      }
    },
  })
}
