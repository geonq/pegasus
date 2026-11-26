import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { BrowserWindow } from "electron";
import type { SessionDriverEvent } from "@pi-gui/session-driver";
import type {
  PhoneNotificationSettings,
  PhoneNotificationSettingsView,
  PhoneNotificationTestResult,
} from "../../contracts/phone-notifications";
import type { DesktopAppState } from "../../contracts/desktop-state";
import { isSessionActivelyViewed } from "../conversation/session-visibility";
import { writeFileAtomicQueued } from "../persistence/atomic-file-write";
import {
  chatLink,
  decidePhoneNotifications,
  type PhoneNotification,
} from "./phone-notification-rules";

export const DEFAULT_NTFY_SERVER = "https://ntfy.sh";
const SEND_TIMEOUT_MS = 8_000;
const MAX_SENT_KEYS = 500;

export function newNtfyTopic(): string {
  return `pegasus-${randomBytes(18).toString("base64url")}`;
}

/** A server the owner typed: http(s) only, no path, no credentials in the URL. */
export function normalizeNtfyServer(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("The ntfy server must be a web address like https://ntfy.sh.");
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    throw new Error("The ntfy server must be a web address like https://ntfy.sh.");
  }
  return url.origin;
}

function validTopic(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/u.test(value);
}

export function subscribeUrl(settings: PhoneNotificationSettings): string {
  return `${settings.server}/${settings.topic}`;
}

/** HTTP headers carry latin-1 only, so ntfy gets RFC 2047 words for anything else. */
function headerText(value: string): string {
  // eslint-disable-next-line no-control-regex -- the check is for exactly this range
  return /^[\x20-\x7e]*$/u.test(value)
    ? value
    : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

export async function sendNtfy(
  settings: PhoneNotificationSettings,
  notification: Pick<PhoneNotification, "title" | "body" | "tags" | "priority" | "click">,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const response = await fetchImpl(`${settings.server}/${settings.topic}`, {
    method: "POST",
    headers: {
      Title: headerText(notification.title),
      Tags: notification.tags.join(","),
      Priority: notification.priority,
      Click: notification.click,
    },
    body: notification.body,
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`ntfy answered HTTP ${response.status}`);
}

type NotifierStore = {
  subscribeToSessionEvents(
    listener: (event: SessionDriverEvent, state: DesktopAppState) => void | Promise<void>,
  ): () => void;
};

/**
 * Sends a main chat's "needs you" and "finished" moments to the owner's iPhone through ntfy.
 * Never throws into the store and never waits for the network: a failure is logged once.
 */
export class PhoneNotifier {
  private settings: PhoneNotificationSettings = {
    enabled: false,
    server: DEFAULT_NTFY_SERVER,
    topic: newNtfyTopic(),
  };
  private loaded: Promise<void>;
  private readonly sent = new Set<string>();
  private failureLogged = false;

  constructor(
    private readonly settingsPath: string,
    private readonly getWindow: () => BrowserWindow | null,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.loaded = this.load();
  }

  start(store: NotifierStore): () => void {
    return store.subscribeToSessionEvents((event, state) => {
      try {
        this.handle(event, state);
      } catch (error) {
        this.logFailure(error);
      }
    });
  }

  private async load(): Promise<void> {
    try {
      const raw = JSON.parse(
        await readFile(this.settingsPath, "utf8"),
      ) as Partial<PhoneNotificationSettings>;
      this.settings = {
        enabled: raw.enabled === true,
        server: normalizeNtfyServer(raw.server ?? DEFAULT_NTFY_SERVER),
        topic: validTopic(raw.topic) ? raw.topic : this.settings.topic,
      };
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        console.error("[phone-notifications] settings unreadable, using defaults");
      }
    }
  }

  async get(): Promise<PhoneNotificationSettingsView> {
    await this.loaded;
    return { ...this.settings, subscribeUrl: subscribeUrl(this.settings) };
  }

  async update(
    patch: Partial<PhoneNotificationSettings> & { readonly newTopic?: boolean },
  ): Promise<PhoneNotificationSettingsView> {
    await this.loaded;
    const next: PhoneNotificationSettings = {
      enabled: patch.enabled ?? this.settings.enabled,
      server: patch.server === undefined ? this.settings.server : normalizeNtfyServer(patch.server),
      topic: patch.newTopic
        ? newNtfyTopic()
        : patch.topic === undefined
          ? this.settings.topic
          : validTopic(patch.topic)
            ? patch.topic
            : (() => {
                throw new Error("The topic needs 8 to 64 letters, digits, - or _.");
              })(),
    };
    await writeFileAtomicQueued(this.settingsPath, `${JSON.stringify(next, null, 2)}\n`, (v) => v);
    this.settings = next;
    this.failureLogged = false;
    return { ...next, subscribeUrl: subscribeUrl(next) };
  }

  async sendTest(): Promise<PhoneNotificationTestResult> {
    await this.loaded;
    try {
      await sendNtfy(
        this.settings,
        {
          title: "Pegasus",
          body: "Test: notifications work",
          tags: ["bell"],
          priority: "default",
          click: chatLink({ workspaceId: "test", sessionId: "test" }),
        },
        this.fetchImpl,
      );
      return { ok: true, message: "Sent. It should reach your iPhone in a few seconds." };
    } catch (error) {
      return { ok: false, message: `Could not send: ${reasonOf(error)}` };
    }
  }

  private handle(event: SessionDriverEvent, state: DesktopAppState): void {
    if (!this.settings.enabled) return;
    const window = this.getWindow();
    const notifications = decidePhoneNotifications(event, state, {
      isViewed: (ref) => isSessionActivelyViewed(state, ref, window),
    });
    for (const notification of notifications) {
      if (this.sent.has(notification.dedupeKey)) continue;
      this.sent.add(notification.dedupeKey);
      while (this.sent.size > MAX_SENT_KEYS) {
        const oldest = this.sent.values().next().value;
        if (oldest === undefined) break;
        this.sent.delete(oldest);
      }
      void sendNtfy(this.settings, notification, this.fetchImpl).catch((error: unknown) =>
        this.logFailure(error),
      );
    }
  }

  private logFailure(error: unknown): void {
    if (this.failureLogged) return;
    this.failureLogged = true;
    // The message never holds the topic: it is the only secret.
    console.error(`[phone-notifications] could not send: ${reasonOf(error)}`);
  }
}

function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.includes("aborted") || text.includes("timeout") ? "the server did not answer" : text;
}
