/** Why the microphone couldn't be used, in words for the user. */
export function microphoneProblem(error: unknown): string {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError")
    return "The microphone is blocked. Allow it for this site in your browser, then try again.";
  if (name === "NotFoundError") return "No microphone found. Connect one, then try again.";
  if (name === "NotSupportedError") return "This browser can't use the microphone here.";
  return "Couldn't start the microphone. Check that no other app is using it, then try again.";
}
