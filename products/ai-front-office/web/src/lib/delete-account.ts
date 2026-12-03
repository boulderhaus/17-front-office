/**
 * Settings › Your data › Delete your account: the typed confirmation, checked here before anything is sent (the
 * server checks the same way), and its problem worded for the boxes on screen. Walk 12-03: a wrong word sent the
 * form, the page came back at the top with the error below the fold, and it said "the first box" when there was one.
 */
export function deleteConfirmed(typed: string): boolean {
  return typed.trim().toLowerCase() === "delete"
}

/** "Type DELETE in the first box." only when the password box is shown too. */
export function deleteConfirmProblem(passwordShown: boolean): string {
  return passwordShown ? "Type DELETE in the first box." : "Type DELETE in the box."
}
