// What the popup says under "Connected: ✖", so a user whose data does not
// arrive learns which address the extension tries and what went wrong.
// `success` is the stored sync flag (undefined until the first send finished).
// `status` is the HTTP status of the last failed send, 0 when the server
// could not be reached at all.
// `consentPending` is true on Firefox until the user has accepted the privacy
// notice: nothing is recorded or sent before that, so a ✖ is not a fault.
export function connectionHint(
  baseUrl: string | undefined,
  success: boolean | undefined,
  status: number | undefined,
  consentPending = false,
): string | undefined {
  if (success === true) return undefined
  if (consentPending)
    return (
      'Nothing is recorded yet: the extension is waiting for your consent. ' +
      'Use "Consent to Privacy Notice" above.'
    )
  // Don't guess an address before one is stored: testing builds use another port.
  const server = baseUrl ? `ActivityWatch at ${baseUrl}` : 'ActivityWatch'
  if (success === undefined)
    return `No answer yet from ${server}. Is ActivityWatch running on this computer?`
  if (status === undefined || status === 0)
    return `Can't reach ${server}. Is ActivityWatch running on this computer?`
  if (status === 403)
    return (
      `${server} refused this extension (HTTP 403). ` +
      'The server only allows the store version by default; ' +
      "for another build, add the extension's origin to cors_regex " +
      "in the server's config.toml."
    )
  if (status === 401)
    return `${server} wants an API key (HTTP 401). Set it in the settings (⚙).`
  return `${server} answered HTTP ${status}.`
}
