import browser from 'webextension-polyfill'
import { applyI18n } from '../i18n'
import { setConsentStatus, setEnabled } from '../storage'

applyI18n(document)

const consentRefused = document.getElementById('consent-refused')!
consentRefused.addEventListener('click', () => {
  // Conditionally uninstall if not Safari
  if (import.meta.env.VITE_TARGET_BROWSER !== 'safari') {
    browser.management.uninstallSelf()
  }
  window.close()
})

const consentGiven = document.getElementById('consent-given')!
consentGiven.addEventListener('click', async () => {
  await setConsentStatus({ consent: true, required: true })
  await setEnabled(true)
  window.close()
})
