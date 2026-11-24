# Phone chat flows (Maestro)

Real taps and typing against the demo PC (bundle built with `EXPO_PUBLIC_PEGASUS_DEMO=1`, see
`src/demo/install.ts`). Run on the Mac, one simulator of your own:

```sh
maestro --device <udid> test apps/mobile/e2e/chat
```

Each flow pairs through the `-PegasusPairingLink` launch argument and opens the chat with
`-PegasusDemoScreen`. `real-pc-photo.yaml` instead needs a real pairing link in `PAIR_LINK`
(Pegasus › Settings › Phone) and a photo added with `xcrun simctl addmedia`.

Status 2026-11-25: written, not run yet. The Mac refused shell sessions ("exec request failed on
channel 0": its user process limit was full), so no flow has passed on a simulator.
