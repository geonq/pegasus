/**
 * `pegasus://chat?workspace=<id>&session=<id>`: what a Pegasus notification (ntfy's Click) opens.
 * Plain string parsing, as in pairing.ts. Null for any other link.
 */
export function parseChatLink(
  text: string | null | undefined,
): { readonly workspaceId: string; readonly sessionId: string } | null {
  const match = /^pegasus:\/\/chat\/?\?(.*)$/u.exec((text ?? "").trim());
  if (!match) return null;
  const params = new Map<string, string>();
  for (const part of (match[1] ?? "").split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    try {
      params.set(part.slice(0, eq), decodeURIComponent(part.slice(eq + 1).replace(/\+/gu, " ")));
    } catch {
      return null;
    }
  }
  const workspaceId = params.get("workspace") ?? "";
  const sessionId = params.get("session") ?? "";
  return workspaceId && sessionId ? { workspaceId, sessionId } : null;
}
