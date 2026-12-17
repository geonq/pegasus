/**
 * Microphone access only for this app's own pages. Extension frames, remote pages and any other
 * origin are refused; non-media permissions keep Electron's default answer, so nothing else widens.
 */
export function isOwnMediaRequest(
  permission: string,
  requestingUrl: string,
  isAppUrl: (url: string) => boolean,
  mediaTypes: readonly string[] = ["audio"],
): boolean {
  return (
    permission === "media" &&
    mediaTypes.length > 0 &&
    mediaTypes.every((type) => type === "audio") &&
    isAppUrl(requestingUrl)
  );
}

type RequestHandler = (
  contents: { getURL(): string },
  permission: string,
  callback: (granted: boolean) => void,
  details: { readonly requestingUrl?: string; readonly mediaTypes?: readonly string[] },
) => void;
type CheckHandler = (
  contents: unknown,
  permission: string,
  requestingOrigin: string,
  details: { readonly requestingUrl?: string; readonly mediaType?: string },
) => boolean;

/** The part of Electron's Session this needs; a fake one stands in for it in the unit test. */
export interface PermissionSession {
  setPermissionRequestHandler(handler: RequestHandler): void;
  setPermissionCheckHandler(handler: CheckHandler): void;
}

export function allowOwnMicrophone(
  target: PermissionSession,
  isAppUrl: (url: string) => boolean,
  askOs: () => Promise<boolean> = async () => true,
): void {
  target.setPermissionRequestHandler((contents, permission, callback, details) => {
    // Electron's default grants other permissions; keep that unchanged here.
    if (permission !== "media") return callback(true);
    const url = details.requestingUrl || contents.getURL();
    if (!isOwnMediaRequest(permission, url, isAppUrl, details.mediaTypes ?? [])) {
      return callback(false);
    }
    void askOs().then(callback, () => callback(false));
  });
  target.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    if (permission !== "media") return true;
    const type = details.mediaType && details.mediaType !== "unknown" ? details.mediaType : "audio";
    return isOwnMediaRequest(permission, details.requestingUrl || requestingOrigin, isAppUrl, [
      type,
    ]);
  });
}
