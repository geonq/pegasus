import { useEffect, useState } from "react";
import type { PiDesktopApi } from "../../../contracts/ipc";
import { RefreshIcon, SparkIcon } from "../../ui/icons";

/**
 * Same boundary as extension views (extension-view-owner.ts): scripts run, but nothing loads from
 * the network, the page cannot navigate, open frames or submit forms. The frame's sandbox (scripts
 * only, no same-origin) gives it an opaque origin, so it cannot reach this window or `piApp`.
 */
const ATLAS_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src data:",
  "connect-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

/** The built page with the CSP as the first thing in its head and Pegasus's light or dark mode. */
export function atlasFrameDocument(html: string, mode: "light" | "dark"): string {
  const csp = `<meta http-equiv="Content-Security-Policy" content="${ATLAS_CSP}">`;
  const withCsp = /<head[^>]*>/i.test(html)
    ? html.replace(/<head[^>]*>/i, (head) => `${head}${csp}`)
    : `${csp}${html}`;
  return withCsp.replace(/<html\b/i, `<html data-theme="${mode}"`);
}

type AtlasState =
  | { readonly kind: "building" }
  | { readonly kind: "ready"; readonly html: string }
  | { readonly kind: "failed"; readonly message: string };

function errorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/u, "");
}

/** The selected project's Atlas map, built by the host when the tab opens and on Rebuild. */
export function AtlasPanel({
  api,
  workspaceId,
  workspaceName,
  mode,
  onDescribe,
}: {
  readonly api: PiDesktopApi | undefined;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly mode: "light" | "dark";
  readonly onDescribe: () => void;
}) {
  const [state, setState] = useState<AtlasState>({ kind: "building" });
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!api) {
      setState({
        kind: "failed",
        message: "Pegasus is not connected, so the map cannot be built.",
      });
      return undefined;
    }
    let current = true;
    setState({ kind: "building" });
    api.mapWorkspace(workspaceId).then(
      (html) => {
        if (current) setState({ kind: "ready", html });
      },
      (error: unknown) => {
        if (current) setState({ kind: "failed", message: errorMessage(error) });
      },
    );
    return () => {
      current = false;
    };
  }, [api, workspaceId, nonce]);

  return (
    <section
      aria-label="Atlas"
      className="extension-view-panel atlas-panel"
      data-state={state.kind}
      data-testid="atlas-panel"
    >
      <header className="extension-view-panel__header">
        <span className="atlas-panel__title" title={workspaceName}>
          {workspaceName}
        </span>
        <span className="atlas-panel__actions">
          <button className="button" type="button" onClick={onDescribe}>
            <SparkIcon />
            Describe with AI
          </button>
          <button
            className="button"
            disabled={state.kind === "building"}
            type="button"
            onClick={() => setNonce((value) => value + 1)}
          >
            <RefreshIcon />
            Rebuild
          </button>
        </span>
      </header>
      <div className="extension-view-panel__body">
        {state.kind === "building" ? (
          <div className="extension-view-panel__status" role="status">
            Building the map…
          </div>
        ) : state.kind === "failed" ? (
          <div className="extension-view-panel__status" role="alert">
            <h3>Couldn’t build the map</h3>
            <p>{state.message}</p>
            <p>Rebuild tries again.</p>
          </div>
        ) : (
          <iframe
            className="extension-view-panel__frame"
            data-testid="atlas-frame"
            referrerPolicy="no-referrer"
            sandbox="allow-scripts"
            srcDoc={atlasFrameDocument(state.html, mode)}
            title={`Atlas map of ${workspaceName}`}
          />
        )}
      </div>
    </section>
  );
}
