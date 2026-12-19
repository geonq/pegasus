//! Parity of the Rust anthropic provider against recorded pi-ai 1.5.2 behaviour.
//! tests/fixtures/anthropic/*.json hold, per scenario, the scripted server responses (input) and what the TS
//! provider sent and emitted (expected). A local mock HTTP server replays the responses; every request body,
//! the security-relevant headers, the event sequence and the stored credentials must equal the TS record.
//! Regenerate with `node tests/fixtures/anthropic/make-fixtures.mjs`. All tokens in the fixtures are fake.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use pegasus_agent::providers::anthropic::{Auth, Context, StreamOptions, http_client, stream};
use pegasus_agent::providers::auth::{AnthropicAuth, AuthStore, OAuthEndpoint};
use pegasus_agent::session::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const REPLACEMENTS: [(&str, &str); 6] = [
    ("sk-ant-api03-FAKE-KEY", "<api-key>"),
    ("sk-ant-oat01-FAKE-NEW", "<oauth-new>"),
    ("sk-ant-oat01-FAKE-OLD", "<oauth-old>"),
    ("FAKE-REFRESH-NEW", "<refresh-new>"),
    ("FAKE-REFRESH-OLD", "<refresh-old>"),
    ("FAKE-HEADER-TOKEN", "<header-token>"),
];
const KEEP: [&str; 9] = ["x-api-key", "authorization", "anthropic-beta", "anthropic-version", "accept", "anthropic-dangerous-direct-browser-access", "content-type", "x-app", "x-extra"];

fn redact(text: &str) -> String {
    REPLACEMENTS.iter().fold(text.to_owned(), |t, (real, placeholder)| t.replace(real, placeholder))
}

fn unredact(text: &str) -> String {
    REPLACEMENTS.iter().fold(text.to_owned(), |t, (real, placeholder)| t.replace(placeholder, real))
}

struct Scripted {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    chunk: usize,
}

#[derive(Debug)]
struct Recorded {
    kind: &'static str,
    path: String,
    headers: Vec<(String, String)>,
    body: String,
}

type Queue = Arc<Mutex<VecDeque<Scripted>>>;
type Log = Arc<Mutex<Vec<Recorded>>>;

async fn serve(queue: Queue, log: Log, refresh: Option<Value>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else { return };
            let (queue, log, refresh) = (queue.clone(), log.clone(), refresh.clone());
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 8192];
                let (head_end, content_length) = loop {
                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&buf[..p]).to_lowercase();
                        let len = head.lines().find_map(|l| l.strip_prefix("content-length:")).and_then(|v| v.trim().parse().ok()).unwrap_or(0usize);
                        break (p + 4, len);
                    }
                };
                while buf.len() < head_end + content_length {
                    let n = sock.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                }
                let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
                let mut lines = head.lines();
                let request_line = lines.next().unwrap_or("");
                let path = request_line.split(' ').nth(1).unwrap_or("").to_owned();
                let headers: Vec<(String, String)> = lines.filter_map(|l| l.split_once(':').map(|(k, v)| (k.trim().to_lowercase(), v.trim().to_owned()))).collect();
                let body = String::from_utf8_lossy(&buf[head_end..head_end + content_length]).to_string();
                let is_refresh = path.starts_with("/v1/oauth/token");
                log.lock().unwrap().push(Recorded { kind: if is_refresh { "refresh" } else { "messages" }, path: path.clone(), headers, body });
                let scripted = if is_refresh {
                    let r = refresh.clone().expect("refresh scripted");
                    let status = r.get("status").and_then(Value::as_f64).map_or(200, |n| n as u16);
                    let payload = r.get("body").map_or_else(|| r.to_js_string(), Value::to_js_string);
                    Scripted { status, headers: vec![("content-type".into(), "application/json".into())], body: payload.into_bytes(), chunk: 0 }
                } else {
                    match queue.lock().unwrap().pop_front() {
                        Some(s) => s,
                        None => Scripted { status: 599, headers: vec![], body: b"queue empty".to_vec(), chunk: 0 },
                    }
                };
                let mut out = format!("HTTP/1.1 {} X\r\nconnection: close\r\ntransfer-encoding: chunked\r\n", scripted.status);
                for (k, v) in &scripted.headers {
                    out.push_str(&format!("{k}: {v}\r\n"));
                }
                out.push_str("\r\n");
                let _ = sock.write_all(out.as_bytes()).await;
                let size = if scripted.chunk == 0 { scripted.body.len().max(1) } else { scripted.chunk };
                for piece in scripted.body.chunks(size) {
                    let _ = sock.write_all(format!("{:x}\r\n", piece.len()).as_bytes()).await;
                    let _ = sock.write_all(piece).await;
                    let _ = sock.write_all(b"\r\n").await;
                    let _ = sock.flush().await;
                    if scripted.chunk != 0 {
                        tokio::time::sleep(std::time::Duration::from_millis(3)).await;
                    }
                }
                let _ = sock.write_all(b"0\r\n\r\n").await;
                let _ = sock.shutdown().await;
            });
        }
    });
    format!("http://{addr}")
}

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/anthropic")
}

fn strip_volatile(mut event: Value) -> Value {
    for key in ["message", "error"] {
        if let Some(m) = event.get_mut(key) {
            m.remove("durationMs");
            m.set("timestamp", Value::Number(0.0));
        }
    }
    event
}

fn headers_of(recorded: &Recorded) -> Value {
    let mut pairs = Vec::new();
    for k in KEEP {
        if let Some((_, v)) = recorded.headers.iter().find(|(name, _)| name == k) {
            pairs.push((k.to_owned(), Value::String(redact(v))));
        }
    }
    if let Some((_, ua)) = recorded.headers.iter().find(|(name, v)| name == "user-agent" && v.starts_with("claude-cli/")) {
        pairs.push(("user-agent".to_owned(), Value::String(ua.clone())));
    }
    Value::Object(pairs)
}

struct Outcome {
    requests: Vec<Value>,
    events: Vec<Value>,
    auth_after: Value,
}

fn scripted_from(input: &Value) -> Queue {
    let mut q = VecDeque::new();
    for r in input.get("responses").and_then(Value::as_array).unwrap() {
        let headers = match r.get("headers") {
            Some(Value::Object(f)) => f.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap_or("").to_owned())).collect(),
            _ => vec![],
        };
        q.push_back(Scripted {
            status: r.get("status").and_then(Value::as_f64).unwrap() as u16,
            headers,
            body: r.get("body").and_then(Value::as_str).unwrap_or("").as_bytes().to_vec(),
            chunk: r.get("chunkSize").and_then(Value::as_f64).map_or(0, |n| n as usize),
        });
    }
    Arc::new(Mutex::new(q))
}

fn auth_summary(store: &AuthStore) -> Value {
    let text = std::fs::read_to_string(store.path()).unwrap();
    let data = Value::parse(&text).unwrap();
    let cred = data.get("anthropic").unwrap();
    let str_of = |k: &str| Value::String(redact(cred.get(k).and_then(Value::as_str).unwrap_or("")));
    match cred.get("type").and_then(Value::as_str) {
        Some("oauth") => Value::Object(vec![("type".into(), Value::String("oauth".into())), ("access".into(), str_of("access")), ("refresh".into(), str_of("refresh"))]),
        _ => Value::Object(vec![("type".into(), Value::String("api_key".into())), ("key".into(), str_of("key"))]),
    }
}

async fn run(input: &Value, dir: &std::path::Path) -> Outcome {
    let queue = scripted_from(input);
    let log: Log = Arc::default();
    let refresh = input.get("refresh").filter(|r| !matches!(r, Value::Null)).cloned();
    let base = serve(queue, log.clone(), refresh).await;
    let mut model = input.get("model").unwrap().clone();
    model.set("baseUrl", Value::String(base.clone()));
    let ctx = Context::from_json(input.get("context").unwrap());
    let mut opts = StreamOptions::from_json(input.get("options").unwrap());
    if let Some(p) = input.get("apiKeyPlaceholder").and_then(Value::as_str) {
        opts.api_key = Some(unredact(p));
    }
    opts.env.clear();
    let http = http_client();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();

    let auth_input = input.get("auth");
    let store;
    let auth_obj;
    let auth = match auth_input {
        None => Auth::Direct,
        Some(a) => {
            let path = dir.join("auth.json");
            let kind = a.get("type").and_then(Value::as_str).unwrap();
            let entry = if kind == "oauth" {
                let now = pegasus_agent::providers::now_ms();
                let expires = if a.get("expires").and_then(Value::as_str) == Some("soon") { now + 60_000.0 } else { now + 3_600_000.0 };
                format!(r#"{{"other":{{"type":"api_key","key":"keep-me"}},"anthropic":{{"type":"oauth","access":"{}","refresh":"{}","expires":{expires}}}}}"#, a.get("access").and_then(Value::as_str).unwrap(), a.get("refresh").and_then(Value::as_str).unwrap())
            } else {
                format!(r#"{{"other":{{"type":"api_key","key":"keep-me"}},"anthropic":{{"type":"api_key","key":"{}"}}}}"#, a.get("key").and_then(Value::as_str).unwrap())
            };
            std::fs::write(&path, entry).unwrap();
            store = AuthStore::new(path);
            let mut obj = AnthropicAuth::new(AuthStore::new(store.path()), http.clone());
            obj.endpoint = OAuthEndpoint { token_url: format!("{base}/v1/oauth/token"), ..OAuthEndpoint::anthropic() };
            auth_obj = obj;
            Auth::Store(&auth_obj)
        }
    };
    let final_message = stream(&http, &model, &ctx, &opts, auth, tx).await;
    let mut events = Vec::new();
    while let Ok(e) = rx.try_recv() {
        events.push(strip_volatile(e.to_json()));
    }
    assert!(matches!(events.last().map(|e| e.get("type").and_then(Value::as_str)), Some(Some("done" | "error"))), "stream ends with a terminal event");
    drop(final_message);

    let requests = log
        .lock()
        .unwrap()
        .iter()
        .map(|r| {
            if r.kind == "refresh" {
                Value::Object(vec![("kind".into(), Value::String("refresh".into())), ("path".into(), Value::String(r.path.clone())), ("bodyText".into(), Value::String(redact(&r.body)))])
            } else {
                Value::Object(vec![
                    ("kind".into(), Value::String("messages".into())),
                    ("path".into(), Value::String(r.path.clone())),
                    ("headers".into(), headers_of(r)),
                    ("bodyText".into(), Value::String(redact(&r.body))),
                ])
            }
        })
        .collect();
    let auth_after = if auth_input.is_some() { auth_summary(&AuthStore::new(dir.join("auth.json"))) } else { Value::Null };
    Outcome { requests, events, auth_after }
}

fn compare_requests(name: &str, got: &[Value], want: &[Value]) {
    assert_eq!(got.len(), want.len(), "{name}: request count");
    for (i, (g, w)) in got.iter().zip(want).enumerate() {
        assert_eq!(g.get("kind"), w.get("kind"), "{name}[{i}] kind");
        assert_eq!(g.get("path"), w.get("path"), "{name}[{i}] path");
        if g.get("kind").and_then(Value::as_str) == Some("messages") {
            assert_eq!(g.get("headers"), w.get("headers"), "{name}[{i}] headers");
            let gb = Value::parse(g.get("bodyText").and_then(Value::as_str).unwrap()).unwrap();
            let wb = Value::parse(w.get("bodyText").and_then(Value::as_str).unwrap()).unwrap();
            assert_eq!(gb, wb, "{name}[{i}] body (JSON-equal)");
            assert_eq!(gb.to_js_string(), wb.to_js_string(), "{name}[{i}] body (byte-equal after parse)");
        } else {
            assert_eq!(g.get("bodyText"), w.get("bodyText"), "{name}[{i}] refresh body");
        }
    }
}

fn compare_auth(name: &str, got: &Value, want: &Value) {
    if matches!(got, Value::Null) {
        return;
    }
    let mut want = want.clone();
    for k in ["expiresIn", "unchanged", "refreshError"] {
        want.remove(k);
    }
    assert_eq!(*got, want, "{name}: stored credential");
}

#[tokio::test]
async fn anthropic_matches_the_ts_provider() {
    let mut files: Vec<_> = std::fs::read_dir(fixture_dir()).unwrap().map(|e| e.unwrap().path()).filter(|p| p.extension().is_some_and(|e| e == "json") && !p.file_name().unwrap().to_string_lossy().starts_with("v8-")).collect();
    files.sort();
    let (mut equal, mut total) = (0, 0);
    let mut rows = Vec::new();
    for file in &files {
        let name = file.file_stem().unwrap().to_string_lossy().to_string();
        let fx = Value::parse(&std::fs::read_to_string(file).unwrap()).unwrap();
        let (input, expected) = (fx.get("input").unwrap(), fx.get("expected").unwrap());
        let dir = std::env::temp_dir().join(format!("pegasus-agent-anthropic-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let got = run(input, &dir).await;
        let _ = std::fs::remove_dir_all(&dir);
        total += 1;
        compare_requests(&name, &got.requests, expected.get("requests").and_then(Value::as_array).unwrap());
        let want_events = expected.get("events").and_then(Value::as_array).unwrap();
        assert_eq!(got.events.len(), want_events.len(), "{name}: event count\n got {:?}\nwant {:?}", got.events.iter().map(|e| e.to_js_string()).collect::<Vec<_>>(), want_events.iter().map(Value::to_js_string).collect::<Vec<_>>());
        for (i, (g, w)) in got.events.iter().zip(want_events).enumerate() {
            assert_eq!(g, w, "{name}: event {i}\n got {}\nwant {}", g.to_js_string(), w.to_js_string());
        }
        compare_auth(&name, &got.auth_after, expected.get("authAfter").unwrap_or(&Value::Null));
        equal += 1;
        rows.push(format!("{name}: {} request(s), {} event(s)", got.requests.len(), got.events.len()));
    }
    println!("PARITY {equal}/{total} fixtures equal\n{}", rows.join("\n"));
    assert_eq!(equal, total);
    assert!(total >= 30);
}
