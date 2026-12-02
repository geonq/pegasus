import {
  createContext,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { AppState, Linking, Platform, Settings } from "react-native";
import { parsePairingLink } from "../api/pairing";
import { transcriptFor } from "../api/transcript-cache";
import type { SelectedTranscript } from "../api/types";
import { forgetPairing, loadPairing, savePairing } from "../storage/pairing-store";
import { forgetSnapshot, readSnapshotText, writeSnapshotText } from "../storage/snapshot-store";
import { createStore, type PegasusStore, type PegasusView } from "./store";

export type { ChatTarget } from "./store";

const StoreContext = createContext<PegasusStore | null>(null);

/** The store's actions (pair, send, archive…); stable, so using them never re-renders. */
export function usePegasusStore(): PegasusStore {
  const store = useContext(StoreContext);
  if (!store) throw new Error("usePegasus must be inside PegasusProvider");
  return store;
}

/** One value from the phone's copy of the PC; the component re-renders only when it changes. */
export function usePegasus<T>(select: (view: PegasusView) => T): T {
  const store = usePegasusStore();
  return useSyncExternalStore(store.subscribe, () => select(store.get()));
}

/** What the chat screen draws: the live transcript when it is this chat's, else the cached copy. */
export function useShownTranscript(
  workspaceId: string,
  sessionId: string,
): { readonly transcript: SelectedTranscript | null; readonly stale: boolean } {
  const live = usePegasus((v) => v.transcript);
  const cached = usePegasus((v) => v.cached({ workspaceId, sessionId }) ?? null);
  return transcriptFor(live, { get: () => cached ?? undefined }, workspaceId, sessionId);
}

/** The launch link and `-PegasusPairingLink` have been tried this launch (see the link effect). */
let launchLinkUsed = false;

export function PegasusProvider({ children }: { readonly children: ReactNode }) {
  const [store] = useState(() =>
    createStore({
      readSnapshot: readSnapshotText,
      writeSnapshot: writeSnapshotText,
      forgetSnapshot,
      savePairing,
      forgetPairing,
    }),
  );
  const pairing = useSyncExternalStore(store.subscribe, () => store.get().pairing);

  useEffect(() => {
    loadPairing()
      .then(store.setPairing)
      .catch(() => store.setPairing(null));
    // Back from the background: iOS froze the socket; prove it with a ping or open a new one now.
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active") store.wake();
    });
    return () => {
      sub.remove();
      store.setPairing(null);
    };
  }, [store]);

  // pegasus://pair… links (the iPhone Camera app opens them from the PC's QR code) pair an unpaired
  // phone directly. A paired phone ignores them: unpair first, so a stray link cannot repoint it.
  useEffect(() => {
    if (pairing === undefined) return;
    // Launched already paired: the launch link is spent, so Unpair later does not reuse it.
    if (pairing !== null) {
      launchLinkUsed = true;
      return;
    }
    const handle = (url: string | null | undefined) => {
      if (!url?.startsWith("pegasus://pair")) return;
      const fail = (reason: unknown) =>
        store.setLinkError(reason instanceof Error ? reason.message : String(reason));
      try {
        store.pair(parsePairingLink(url)).catch(fail);
      } catch (reason) {
        fail(reason);
      }
    };
    // The launch link and `-PegasusPairingLink <link>` (iOS puts launch arguments in user defaults:
    // how a headless simulator test pairs), once per launch so Unpair does not pair straight back.
    if (!launchLinkUsed) {
      launchLinkUsed = true;
      Linking.getInitialURL()
        .then(handle)
        .catch(() => undefined);
      if (Platform.OS === "ios") {
        const fromLaunch: unknown = Settings.get("PegasusPairingLink");
        if (typeof fromLaunch === "string") handle(fromLaunch);
      }
    }
    const subscription = Linking.addEventListener("url", (event) => handle(event.url));
    return () => subscription.remove();
  }, [pairing, store]);

  return <StoreContext.Provider value={store}>{children}</StoreContext.Provider>;
}
