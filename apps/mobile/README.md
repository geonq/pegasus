# Pegasus for iPhone

Follow and steer your Pegasus chats from your phone. The app pairs with your PC from the QR code in
Pegasus › Settings › Phone and talks to the Pegasus host on the PC over Tailscale.

Built the way T3 Code builds theirs: Expo 58, React Native 0.88.1, native stack, Reanimated, Legend
List, with T3's enriched-markdown and react-native-screens forks vendored in `deps/` (MIT, see
`LICENSE-T3`). Every color comes from `src/theme.ts`.

## Build (on the Mac)

The app is not part of the desktop pnpm workspace; it installs on its own:

```sh
pnpm install --ignore-workspace        # hoisted node_modules (.npmrc), as Metro needs
npx tsc --noEmit                       # typecheck
pnpm test                              # node --test over src/**/*.test.ts
export PEGASUS_UPDATE_URL=http://<PC tailscale ip>:47831/v1/updates/manifest
npx expo prebuild --clean --platform ios   # needs CocoaPods (brew install cocoapods)
```

The update address is baked into the native project. A build without `PEGASUS_UPDATE_URL` works but
never updates over the air.

Simulator (Release embeds the JS bundle, so no dev server is needed). Sign to run locally: an
unsigned build cannot use the Keychain.

```sh
cd ios && xcodebuild -workspace Pegasus.xcworkspace -scheme Pegasus -configuration Release \
  -sdk iphonesimulator -destination "generic/platform=iOS Simulator" -derivedDataPath build \
  CODE_SIGN_IDENTITY="-" CODE_SIGNING_ALLOWED=YES
```

Your iPhone: `pnpm ios:device` with the phone connected and your Apple Development team selected.

## Updates over the air (from the PC)

JS changes reach the phone without the Mac: the Pegasus host on the PC serves
`GET /v1/updates/manifest` and `/v1/updates/assets/<sha256>.<ext>` (expo-updates protocol v1, no
token, only on 127.0.0.1 and the Tailscale IP) from `D:\Pi\pi-ecosystem\.state\mobile-updates`.

```powershell
node apps/mobile/scripts/publish-update.mjs [--json]              # export, sign, switch latest, keep 5
node apps/mobile/scripts/publish-update.mjs --rollback <id> [--json]  # republish an older update's code
```

- Signing: the app embeds `updates/certificate.pem` and accepts only manifests signed by
  `.state\mobile-updates\keys\private-key.pem` (never in the repo). A new key pair means a new
  native install.
- `runtimeVersion` is a fixed name in `app.config.ts` (now `native-4`), and an update only reaches
  builds with the same name. Raise it with every native change (new module, version bump, config) and
  install that build once from the Mac; until then the old build stays on the last update published
  for its own name.
- The app checks on launch and on returning to the foreground; a downloaded update starts on the next
  launch, or at once from the "Update ready" prompt.

## How it connects

- Pairing: QR code or `pegasus://pair?v=1&url=http://<PC tailscale ip>:47219&token=…&name=…`
  (the Camera app opens these links). The key is kept in the Keychain, this device only.
- API: one WebSocket, `GET /v1/ws` (crates/pegasus-host/src/remote-phone.md), carrying the event
  stream and every call (`src/api/link.ts`); the state lives in `src/state/store.ts` and screens read
  it through `usePegasus(selector)`. The Mac client keeps `POST /v1/invoke` and `GET /v1/events`.
- Files: **+ › Attach file** in a chat uploads each picked file (at most 8 per message, 100 MB each)
  to `POST /v1/phone/upload` (`src/features/chat/file-upload.ts`); the message then names the path the
  PC stored it at. New chats take photos only. The file picker (`expo-document-picker`) is a native
  module, first in `native-4` builds.
- Connection harness: `node --experimental-transform-types scripts/link-harness.ts both` runs the
  real host behind a fault proxy (drop, offline 5/30/120 s, half-open, host restart, drop during a
  send) against the old SSE client and the new link.
- Wire types: `src/api/types.ts`; `apps/desktop/electron/remote/mobile-wire-types.check.ts` fails the
  desktop typecheck if the desktop's types stop fitting them.
- End to end: `apps/desktop/tests/production/phone-remote.spec.ts` (set `PEGASUS_PHONE_E2E_MAC`).
