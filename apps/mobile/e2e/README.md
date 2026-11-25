# Phone end-to-end flows (Maestro)

Day-to-day use of the app against the dev-only demo PC (`src/demo/install.ts`), driven with real
taps, typing and swipes. Run on the Mac with a simulator that has the demo bundle installed
(`EXPO_PUBLIC_PEGASUS_DEMO=1`, see the shot script in the worker notes):

```sh
maestro test --udid <simulator> e2e/            # every flow
maestro test --udid <simulator> e2e/home.yaml   # one flow
```

Each flow launches the app paired to the demo PC (`-PegasusPairingLink`), so no PC is needed.
`offline.yaml` passes `-PegasusDemoOffline 12,30`: the demo PC drops 12 s after launch and comes
back at 30 s. Flows use what VoiceOver reads (accessibility labels), never coordinates, except the
pull-to-refresh and back swipes, which are gestures with no label.
