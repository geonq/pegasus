//! `GET /v1/ws`: the phone's one connection. The same gate as `/v1/invoke` (allowed Host, bearer
//! token) runs before this; the upgrade carries both directions:
//!   host -> phone  {"type":"ready","resumed":b}, then {"type":"event","id":"<run>-<n>","event":{..}}
//!                  (the SSE frames, same ids and resume log), {"type":"reply","id":n,"result"|"error"},
//!                  {"type":"pong","t":..}
//!   phone -> host  {"id":n,"method":..,"args":[..],"key"?:..} (key = Idempotency-Key semantics),
//!                  {"type":"ping","t":..}
//! A reconnect sends the last event id as `Last-Event-ID`, exactly like `/v1/events`.
//!
//! The RFC 6455 codec is written here instead of pulling tokio-tungstenite: the server side needs
//! only unfragmented-or-continued text frames, ping/pong and close, no extensions, and every other
//! piece (backpressure caps, resume log) is the SSE stream's own.
use super::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// A phone pings every 10 s; this much silence means the link is gone (half-open, phone asleep).
const READ_IDLE: Duration = Duration::from_secs(35);
/// Calls one socket may have running at once.
const MAX_CALLS: usize = 64;

pub(super) fn accept(remote: &Arc<Remote>, host: &Arc<Host>, client_id: String, req: &mut Request<()>) -> Response<Body> {
    let h = req.headers();
    let upgrade = header(h, "upgrade").is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
    let key = header(h, "sec-websocket-key").filter(|k| k.len() == 24).map(str::to_owned);
    let (true, Some(key), Some("13")) = (req.method() == Method::GET && upgrade, key, header(h, "sec-websocket-version")) else {
        return error(400, "websocket_required", "A WebSocket upgrade (version 13) is required.", None);
    };
    let after = remote.resume_point(header(h, "last-event-id"));
    let kill = Arc::new(Notify::new());
    let Some((stream, resumed)) = remote.open_stream(host, &client_id, after, kill, true) else {
        return error(429, "too_many_event_streams", "The event-stream limit was reached.", None);
    };
    let on_upgrade = hyper::upgrade::on(req);
    let (me, host) = (remote.clone(), host.clone());
    tokio::spawn(async move {
        match on_upgrade.await {
            Ok(io) => session(me.clone(), host, stream.clone(), hyper_util::rt::TokioIo::new(io), resumed).await,
            Err(_) => stream.close(),
        }
        lock(&me.streams).retain(|x| !Arc::ptr_eq(x, &stream));
        me.touch(&stream.client_id);
    });
    let mut resp = Response::new(BoxBody::new(Full::new(Bytes::new())));
    *resp.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
    let h = resp.headers_mut();
    h.insert("upgrade", HeaderValue::from_static("websocket"));
    h.insert("connection", HeaderValue::from_static("Upgrade"));
    if let Ok(v) = HeaderValue::from_str(&accept_key(&key)) {
        h.insert("sec-websocket-accept", v);
    }
    resp
}

async fn session<IO: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + 'static>(remote: Arc<Remote>, host: Arc<Host>, s: Arc<SseStream>, io: IO, resumed: bool) {
    let (rd, mut wr) = tokio::io::split(io);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    let reader = tokio::spawn(read_loop(remote.clone(), host, s.client_id.clone(), rd, out_tx));
    let ready = format!("{{\"type\":\"ready\",\"version\":1,\"resumed\":{resumed}}}");
    let mut ok = wr.write_all(&encode(OP_TEXT, ready.as_bytes())).await.is_ok();
    while ok {
        // Replies and pongs first: a long run of events must not hold an answer back.
        if let Ok(bytes) = out_rx.try_recv() {
            ok = wr.write_all(&bytes).await.is_ok();
            continue;
        }
        let next = {
            let mut st = lock(&s.state);
            if st.closed {
                break;
            }
            take_next(&mut st)
        };
        if let Some(f) = next {
            let bytes = encode(OP_TEXT, event_message(&remote.epoch, &f).as_bytes());
            // A paused phone blocks this write; the enqueue caps then abort the stream (kill).
            ok = tokio::select! {
                r = wr.write_all(&bytes) => r.is_ok(),
                _ = s.kill.notified() => false,
            };
            lock(&s.state).in_flight = 0;
            continue;
        }
        tokio::select! {
            _ = s.wake.notified() => {}
            _ = s.kill.notified() => break,
            r = out_rx.recv() => match r {
                Some(bytes) => ok = wr.write_all(&bytes).await.is_ok(),
                // The reader ended: the phone closed, went silent or broke the protocol.
                None => break,
            },
        }
    }
    let _ = wr.write_all(&encode(OP_CLOSE, &1000u16.to_be_bytes())).await;
    let _ = wr.shutdown().await;
    reader.abort();
    s.close();
}

const OP_CONT: u8 = 0;
const OP_TEXT: u8 = 1;
const OP_BIN: u8 = 2;
const OP_CLOSE: u8 = 8;
const OP_PING: u8 = 9;
const OP_PONG: u8 = 10;

async fn read_loop<R: tokio::io::AsyncRead + Unpin + Send>(remote: Arc<Remote>, host: Arc<Host>, client_id: String, mut rd: R, out: mpsc::UnboundedSender<Vec<u8>>) {
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let mut message: Vec<u8> = Vec::new();
    loop {
        let Ok(Ok((fin, op, payload))) = tokio::time::timeout(READ_IDLE, read_frame(&mut rd)).await else { return };
        match op {
            OP_PING => {
                let _ = out.send(encode(OP_PONG, &payload));
                continue;
            }
            OP_PONG => continue,
            OP_CLOSE => return,
            OP_TEXT | OP_BIN if message.is_empty() => message = payload,
            OP_CONT if !message.is_empty() => {
                if message.len() + payload.len() > MAX_BODY_BYTES {
                    return;
                }
                message.extend_from_slice(&payload);
            }
            _ => return,
        }
        if !fin {
            continue;
        }
        let text = std::mem::take(&mut message);
        handle_message(&remote, &host, &client_id, &text, &out, &calls);
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Call {
    #[serde(rename = "type")]
    ty: Option<String>,
    id: Option<u64>,
    t: Option<serde_json::Value>,
    method: Option<String>,
    args: Option<serde_json::Value>,
    key: Option<String>,
}

fn handle_message(remote: &Arc<Remote>, host: &Arc<Host>, client_id: &str, text: &[u8], out: &mpsc::UnboundedSender<Vec<u8>>, calls: &Arc<std::sync::atomic::AtomicUsize>) {
    let send = |v: serde_json::Value| {
        let _ = out.send(encode(OP_TEXT, v.to_string().as_bytes()));
    };
    let Ok(call) = serde_json::from_slice::<Call>(text) else {
        return send(serde_json::json!({ "type": "error", "error": { "code": "invalid_request", "message": "The message is not a valid call." } }));
    };
    if call.ty.as_deref() == Some("ping") {
        return send(serde_json::json!({ "type": "pong", "t": call.t }));
    }
    let fail = |id: Option<u64>, status: u16, code: &str, message: &str| {
        send(serde_json::json!({ "type": "reply", "id": id, "error": { "status": status, "code": code, "message": message } }))
    };
    let (Some(id), Some(method), Some(args), None) = (call.id, call.method, call.args.filter(|a| a.is_array()), call.ty) else {
        return fail(call.id, 400, "invalid_request", "The remote method request is invalid.");
    };
    if call.key.as_deref().is_some_and(|k| !valid_idempotency_key(k)) {
        return fail(Some(id), 400, "invalid_idempotency_key", "Idempotency-Key must be 8 to 128 URL-safe characters.");
    }
    if calls.fetch_add(1, Ordering::SeqCst) >= MAX_CALLS {
        calls.fetch_sub(1, Ordering::SeqCst);
        return fail(Some(id), 429, "too_many_calls", "Too many calls are running on this connection.");
    }
    let (remote, host, cid, out, calls) = (remote.clone(), host.clone(), client_id.to_string(), out.clone(), calls.clone());
    tokio::spawn(async move {
        let reply = match call.key {
            Some(key) => remote.relay_once(&host, &cid, key, &method, args).await,
            None => remote.relay(&host, &cid, &method, args).await,
        };
        calls.fetch_sub(1, Ordering::SeqCst);
        let msg = match reply {
            Ok(value) => {
                let raw = value.as_ref().map_or("null", |v| v.get());
                let mut m = String::with_capacity(raw.len() + 48);
                m.push_str("{\"type\":\"reply\",\"id\":");
                m.push_str(&id.to_string());
                m.push_str(",\"result\":");
                m.push_str(raw);
                m.push('}');
                if m.len() > MAX_RESPONSE_BYTES {
                    serde_json::json!({ "type": "reply", "id": id, "error": { "status": 413, "code": "response_too_large", "message": "The remote response exceeds its size limit." } }).to_string()
                } else {
                    m
                }
            }
            Err((status, code, message)) => serde_json::json!({ "type": "reply", "id": id, "error": { "status": status, "code": code, "message": message } }).to_string(),
        };
        let _ = out.send(encode(OP_TEXT, msg.as_bytes()));
    });
}

/// `{"type":"event","id":"<run>-<n>","event":<the SSE frame's JSON>}` without re-encoding it.
fn event_message(epoch: &str, f: &SseFrame) -> String {
    let json = f.text.split_once("\ndata: ").map_or("null", |(_, rest)| rest.trim_end_matches('\n'));
    let mut m = String::with_capacity(json.len() + epoch.len() + 48);
    m.push_str("{\"type\":\"event\",\"id\":\"");
    m.push_str(epoch);
    m.push('-');
    m.push_str(&f.id.to_string());
    m.push_str("\",\"event\":");
    m.push_str(json);
    m.push('}');
    m
}

/// One frame from the phone: (fin, opcode, unmasked payload). Client frames must be masked.
async fn read_frame<R: tokio::io::AsyncRead + Unpin>(rd: &mut R) -> std::io::Result<(bool, u8, Vec<u8>)> {
    let bad = |m: &str| std::io::Error::new(std::io::ErrorKind::InvalidData, m.to_string());
    let mut head = [0u8; 2];
    rd.read_exact(&mut head).await?;
    let (fin, op, masked) = (head[0] & 0x80 != 0, head[0] & 0x0f, head[1] & 0x80 != 0);
    if head[0] & 0x70 != 0 || !masked {
        return Err(bad("reserved bits or an unmasked client frame"));
    }
    let len = match head[1] & 0x7f {
        126 => rd.read_u16().await? as u64,
        127 => rd.read_u64().await?,
        n => n as u64,
    };
    if op >= 8 && (len > 125 || !fin) {
        return Err(bad("invalid control frame"));
    }
    if len > MAX_BODY_BYTES as u64 {
        return Err(bad("frame too large"));
    }
    let mut mask = [0u8; 4];
    rd.read_exact(&mut mask).await?;
    let mut payload = vec![0u8; len as usize];
    rd.read_exact(&mut payload).await?;
    for (i, b) in payload.iter_mut().enumerate() {
        *b ^= mask[i & 3];
    }
    Ok((fin, op, payload))
}

/// One unmasked server frame.
fn encode(op: u8, payload: &[u8]) -> Vec<u8> {
    let n = payload.len();
    let mut out = Vec::with_capacity(n + 10);
    out.push(0x80 | op);
    if n < 126 {
        out.push(n as u8);
    } else if n <= 0xffff {
        out.push(126);
        out.extend_from_slice(&(n as u16).to_be_bytes());
    } else {
        out.push(127);
        out.extend_from_slice(&(n as u64).to_be_bytes());
    }
    out.extend_from_slice(payload);
    out
}

/// Sec-WebSocket-Accept: base64(sha1(key + the RFC 6455 GUID)).
fn accept_key(key: &str) -> String {
    let digest = sha1(format!("{key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11").as_bytes());
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for c in digest.chunks(3) {
        let b = [c[0], *c.get(1).unwrap_or(&0), *c.get(2).unwrap_or(&0)];
        let n = (b[0] as u32) << 16 | (b[1] as u32) << 8 | b[2] as u32;
        for i in 0..4 {
            out.push(if i <= c.len() { T[(n >> (18 - 6 * i) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&((data.len() as u64) * 8).to_be_bytes());
    for block in msg.chunks(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([block[4 * i], block[4 * i + 1], block[4 * i + 2], block[4 * i + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | (!b & d), 0x5A827999),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6),
            };
            let t = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(*wi);
            (e, d, c, b, a) = (d, c, b.rotate_left(30), a, t);
        }
        for (x, v) in h.iter_mut().zip([a, b, c, d, e]) {
            *x = x.wrapping_add(v);
        }
    }
    let mut out = [0u8; 20];
    for (i, v) in h.iter().enumerate() {
        out[4 * i..4 * i + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accept_key_matches_rfc_6455_example() {
        assert_eq!(accept_key("dGhlIHNhbXBsZSBub25jZQ=="), "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    }

    #[test]
    fn sha1_known_vectors() {
        let hex = |d: [u8; 20]| d.iter().map(|b| format!("{b:02x}")).collect::<String>();
        assert_eq!(hex(sha1(b"")), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        assert_eq!(hex(sha1(&[b'a'; 1000])), "291e9a6c66994949b57ba5e650361e98fc36b1ba");
    }

    #[tokio::test]
    async fn frames_round_trip_with_a_client_mask() {
        for len in [0usize, 125, 126, 65535, 65536] {
            let payload: Vec<u8> = (0..len).map(|i| i as u8).collect();
            let mut framed = encode(OP_TEXT, &payload);
            // Turn it into a client frame: set the mask bit and insert a mask after the length.
            framed[1] |= 0x80;
            let at = match len { 0..=125 => 2, 126..=65535 => 4, _ => 10 };
            let mask = [1u8, 2, 3, 4];
            let mut client = framed[..at].to_vec();
            client.extend_from_slice(&mask);
            client.extend(framed[at..].iter().enumerate().map(|(i, b)| b ^ mask[i & 3]));
            let (fin, op, got) = read_frame(&mut &client[..]).await.unwrap();
            assert!(fin && op == OP_TEXT && got == payload, "len {len}");
        }
        // An unmasked client frame is refused.
        assert!(read_frame(&mut &encode(OP_TEXT, b"x")[..]).await.is_err());
    }

    #[test]
    fn event_message_reuses_the_frame_json() {
        let f = frame_of(&serde_json::value::RawValue::from_string(r#"{"type":"stateChanged","state":{"revision":2,"workspaces":[]}}"#.into()).unwrap()).unwrap();
        let m = event_message("ep", &SseFrame { id: 7, ..f });
        let v: serde_json::Value = serde_json::from_str(&m).unwrap();
        assert_eq!(v["id"], "ep-7");
        assert_eq!(v["event"]["state"]["revision"], 2);
    }
}
