# Phone routes (`/v1/phone/*`)

Views for the iPhone app, read-only except `POST /v1/phone/upload`, served by `remote.rs` and computed in `phone.rs`. They relay the
same desktop reads as `/v1/invoke` (`getState`, `getSelectedTranscript`, `getReviewFile`) and cut them
down in the host, so the phone downloads less and does no filtering or patch parsing in JS. The
existing routes stay unchanged; the desktop and the Mac client keep using them.

Gate: exactly like `/v1/invoke`. Allowed Host header, an Origin only when it is allowed (the phone sends
none), `Authorization: Bearer <token>`, no query string. Replies are
`{"version":1,"result":...}` or `{"version":1,"error":{"code","message"}}`, Brotli with
`Accept-Encoding: br` above 2 KB. TS types: `apps/mobile/src/api/phone.ts`.

## `GET /v1/ws`: the phone's one connection

Same gate as `/v1/invoke` (allowed Host, `Authorization: Bearer`, no query), then a WebSocket
upgrade (version 13, no extensions). Host to phone: `{"type":"ready","version":1,"resumed":b}`,
`{"type":"event","id":"<run>-<n>","event":{..}}` (the same frames, ids and resume log as
`/v1/events`), `{"type":"reply","id":n,"result":..}` or `{"type":"reply","id":n,"error":{status,code,message}}`,
`{"type":"pong","t":..}`. Phone to host: `{"id":n,"method":..,"args":[..],"key"?:..}` (`key` has
`Idempotency-Key` semantics) and `{"type":"ping","t":..}`. A reconnect sends `Last-Event-ID`.
The host closes a socket that sent nothing for 35 s; a new socket of the same client replaces the
old one. Codec: `remote/ws.rs` (RFC 6455 by hand; tokio-tungstenite would add a dependency tree for
the three frame types used). The phone stopped using `/v1/events` and `/v1/invoke`; the Mac client
and the desktop still use them.

## Resuming `/v1/events` and sending once

Every event frame carries `id: <host run>-<n>`. A reconnect sends the last one as `Last-Event-ID`;
when the host still logs every frame after it (the newest state plus up to 48 frames / 8 MB, kept
60 s after the client's last stream closed), `ready` says `{"version":1,"resumed":true}` and only the
missed frames follow. Otherwise `resumed` is false and the stream starts with the whole state and
transcript, as before. A new `remote.serve` (Pegasus restarted) drops the logs.

`POST /v1/invoke` takes an optional `Idempotency-Key` (8 to 128 of `A-Za-z0-9._~-`). The first call
with a key reaches the desktop; a repeat within 10 min gets that call's answer without a second call
(the phone sends one key per message, so a double tap or a resent POST cannot send it twice). A failed
call is forgotten, so a retry with its key runs again. The same key with another method or args is
`422 idempotency_key_reused`; a malformed key is `400 invalid_idempotency_key`.

## `GET /v1/phone/chats`

No body. Answers the chat list: `{ etag, revision, projects: [{id,name}], pinnedSessionOrder,
chats: [ChatSummary] }`, newest `lastActivity` first. Same rules as `apps/mobile/src/api/chats.ts`:
archived chats are left out, a settled subagent chat is only counted (`childCount` on its parent),
worktrees fold into their project (`projectId`), `section` is `needs-you | working | recent`,
`needsYou` = a pending dialog or an unseen failure, `unread` = settled with unseen news, `preview`
is at most 160 chars.

`ETag` is a hash of the list only (a revision bump that changes nothing visible keeps it). Send it back
as `If-None-Match: "<etag>"`: an unchanged list answers `304` with an empty body.

## `POST /v1/phone/transcript`

Body `{ workspaceId, sessionId, limit?: 1..200 (default 50), before?: entryId }`. Answers
`{ workspaceId, sessionId, total, start, hasMore, entries }`: the `limit` entries just before `before`
(or the newest ones), oldest first, at most ~512 KB per page (always at least one entry). Entries are
the desktop's transcript items with their stable `id`, so SSE `sessionTranscriptDelta` patches
(append/update/remove by id) merge into the paged list without a download. A tool or activity `detail`
over 8192 chars is cut and gets `detailTruncated: true`; message text is never cut.

Errors: `409 not_selected` when the PC's open chat is another one (call `selectSession` first),
`410 unknown_entry` when `before` was removed (load the newest page again), `400 invalid_request` for
unknown fields.

## `POST /v1/phone/diff`

Body `{ reviewId, fileId, maxBytes?: 4096..1048576 (default 262144) }`. Answers `getReviewFile`'s
result with `patch` replaced by `diff: { files: [{ oldPath, newPath, binary, hunks: [{ oldStart,
oldLines, newStart, newLines, header, lines }] }], truncated, omittedLines }`. `lines` keep their
` `/`+`/`-`/`\` prefix; one line is cut at 4000 chars. Past `maxBytes` of hunk text (structure
included) nothing more is added and `truncated` is true. A review issue (`stale`, `unavailable`,
`failed`) passes through unchanged.

## Measured (tests/host.rs `phone_routes_shrink_the_wire_and_keep_auth`, debug build, Brotli on)

Synthetic desktop: 12 projects x 40 chats, a 2000-entry transcript, a 200-hunk patch.

| Call                         | Wire      | JSON        | Time    |
| ---------------------------- | --------- | ----------- | ------- |
| invoke getState              | 84,042 B  | 619,988 B   | 107 ms  |
| phone/chats                  | 30,764 B  | 195,800 B   | 93 ms   |
| phone/chats, unchanged (304) | 0 B       | 0 B         | 53 ms   |
| invoke getSelectedTranscript | 998,164 B | 4,241,571 B | 1180 ms |
| phone/transcript, newest 50  | 15,657 B  | 64,794 B    | 72 ms   |
| invoke getReviewFile         | 49,833 B  | 216,316 B   | 47 ms   |
| phone/diff (default cap)     | 50,483 B  | 230,721 B   | 78 ms   |
| phone/diff maxBytes 4096     | 1,160 B   | 4,048 B     | 5 ms    |

## `POST /v1/phone/atlas`

Body `{ workspaceId }` (the project's workspace id from `phone/chats` `projects`). The host scans that
project's folder and builds the Atlas map (a deterministic file inventory with symbols, imports,
services and health flags; no AI), then answers `{ html, files, reused, scanMs }`: `html` is the whole
offline page (also written to `<project>/.atlas/index.html`, which gitignores itself). A repeat reuses
the last `.atlas/scan.json` for every file whose path, size and mtime are unchanged. Files named like
secrets (`.env*`, `credentials.json`, keys) are listed but never opened; secret-looking strings and
emails in snippets are masked. An optional `.atlas/story.json` (written by an agent when the user asks)
adds plain-English descriptions.

Errors: `404 unknown_workspace` when the PC has no such project open, `500 atlas_failed` with the
reason, `400 invalid_request` for unknown fields. Same gate as the other phone routes. The page is
large (about 14 MB for a 1,900-file repo before Brotli), so send `Accept-Encoding: br`; replies over
24 MB are refused with `413 response_too_large`.

Measured on D:\Pi\pi-gui (1,877 files, release build): first scan 8.6 s, unchanged re-scan 0.7 s.

## `POST /v1/phone/upload`

Same gate, and only for a paired phone (`phone-` client id, else `403 phone_only`). The body is the raw file (`Content-Length` required, at most 100 MB, else `413
file_too_large` before a byte is read); headers `X-Pegasus-Workspace`, `X-Pegasus-Session` and
`X-Pegasus-Name`, each percent-encoded UTF-8. The host stores it at
`<.state>/phone-uploads/<sha256(workspace\nsession)[..32]>/<unique>/<name>` (name: last path segment,
no `<>:"|?*` or control characters, no leading/trailing dots, Windows device names prefixed with `_`,
at most 120 characters) and answers `{"fsPath","name","sizeBytes"}`. A short, long or stalled body
leaves nothing behind. The phone then sends a `kind: "file"` attachment with that `fsPath` through
`sendText`; the desktop (remote-attachments.ts) accepts it only from a phone and only when its real
path is a regular file inside the selected chat's folder.
