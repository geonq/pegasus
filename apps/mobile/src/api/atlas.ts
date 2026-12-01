import type { Pairing } from "./types";

export interface AtlasMap {
  readonly html: string;
  readonly files: number;
  readonly reused: number;
}

/** What the phone shows for a failed map request: the host's own message, else a plain one. */
export function atlasErrorMessage(status: number, body: string, hostName: string): string {
  try {
    const message = (JSON.parse(body) as { error?: { message?: unknown } }).error?.message;
    if (typeof message === "string" && message) return message;
  } catch {
    // not JSON: fall through to the status text
  }
  return status === 401
    ? `${hostName} refused this phone. Pair it again.`
    : `${hostName} could not build the map (HTTP ${status}).`;
}

/**
 * The project map for one project, built on the PC (POST /v1/phone/atlas, apps' remote-phone.md).
 * A small file of its own so the main client stays untouched; same pairing url and bearer token.
 */
export async function fetchAtlas(
  pairing: Pairing,
  workspaceId: string,
  signal?: AbortSignal,
): Promise<AtlasMap> {
  let response: Response;
  try {
    response = await fetch(`${pairing.url}/v1/phone/atlas`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pairing.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ workspaceId }),
      signal,
    });
  } catch (reason) {
    if (signal?.aborted) throw reason;
    throw new Error(`Cannot reach ${pairing.hostName}. Is Tailscale on, on both devices?`);
  }
  const body = await response.text();
  if (!response.ok) throw new Error(atlasErrorMessage(response.status, body, pairing.hostName));
  const result = (JSON.parse(body) as { result?: Partial<AtlasMap> }).result;
  if (!result || typeof result.html !== "string") {
    throw new Error(`${pairing.hostName} sent a map the phone could not read.`);
  }
  return { html: result.html, files: result.files ?? 0, reused: result.reused ?? 0 };
}
