/** The last ten digits of a US number, however it was typed ("(555) 555-0123", "+15555550123"). */
export function phoneDigits(value: string | null | undefined): string {
  return (value ?? "").replace(/\D/g, "").slice(-10)
}

/**
 * Settings > Backup for emergencies: does saving place a confirmation call? Only for a new backup or a new number
 * (the server calls exactly then). A changed name or wait on the same number is a plain save, agreed or not; a
 * backup still waiting to agree gets "Call {name} again" for that.
 */
export function backupSaveCalls(saved: { phone: string } | null, typed: string): boolean {
  if (!saved) return true
  const digits = phoneDigits(typed)
  return digits !== "" && digits !== phoneDigits(saved.phone)
}

export function backupSaveLabel(saved: { phone: string } | null, typed: string): string {
  return backupSaveCalls(saved, typed) ? "Save and call them" : "Save"
}
