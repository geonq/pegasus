/** Settings › Phone › Notifications: iPhone alerts through the ntfy app. */
export interface PhoneNotificationSettings {
  readonly enabled: boolean;
  /** The ntfy server, `https://ntfy.sh` unless the owner runs their own. */
  readonly server: string;
  /** The ntfy topic: a random secret, since anyone who knows it can read the alerts. */
  readonly topic: string;
}

export interface PhoneNotificationSettingsView extends PhoneNotificationSettings {
  /** `server/topic`, the link to open or paste in the ntfy app to subscribe. */
  readonly subscribeUrl: string;
}

export interface PhoneNotificationTestResult {
  readonly ok: boolean;
  /** One plain sentence for the owner. */
  readonly message: string;
}
