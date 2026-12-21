use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use pegasus_agent::providers::openai::{Context, OpenAiOptions, http_client, stream_codex, stream_completions, stream_responses};
use pegasus_agent::session::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const KEEP: [&str; 12] = ["authorization", "accept", "content-type", "openai-beta", "chatgpt-account-id", "session-id", "x-client-request-id", "x-session-id", "originator", "x-extra", "x-model", "content-encoding"];

struct Scripted {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
    chunk: usize,
}

struct Recorded {
    path: String,
    headers: Vec<(String, String)>,
    body: String,
}

type Queue = Arc<Mutex<VecDeque<Scripted>>>;
type Log = Arc<Mutex<Vec<Recorded>>>;

async fn serve(queue: Queue, log: Log) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else { return };
            let (queue, log) = (queue.clone(), log.clone());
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
                let path = lines.next().unwrap_or("").split(' ').nth(1).unwrap_or("").to_owned();
                let headers = lines.filter_map(|l| l.split_once(':').map(|(k, v)| (k.trim().to_lowercase(), v.trim().to_owned()))).collect();
                let body = String::from_utf8_lossy(&buf[head_end..head_end + content_length]).to_string();
                log.lock().unwrap().push(Recorded { path, headers, body });
                let scripted = queue.lock().unwrap().pop_front().unwrap_or(Scripted { status: 599, headers: vec![], body: b"queue empty".to_vec(), chunk: 0 });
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

fn secrets(input: &Value) -> Vec<(String, String)> {
    match input.get("secrets") {
        Some(Value::Object(fields)) => fields.iter().map(|(placeholder, real)| (placeholder.clone(), real.as_str().unwrap_or("").to_owned())).collect(),
        _ => Vec::new(),
    }
}

fn redact(text: &str, secrets: &[(String, String)]) -> String {
    secrets.iter().fold(text.to_owned(), |t, (placeholder, real)| t.replace(real, placeholder))
}

fn unredact(text: &str, secrets: &[(String, String)]) -> String {
    secrets.iter().fold(text.to_owned(), |t, (placeholder, real)| t.replace(placeholder, real))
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

fn sorted(headers: Vec<(String, Value)>) -> Value {
    let mut headers = headers;
    headers.sort_by(|a, b| a.0.cmp(&b.0));
    Value::Object(headers)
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

fn origin_path(url: &str) -> &str {
    url.split_once("://").and_then(|(_, rest)| rest.find('/').map(|i| &rest[i..])).unwrap_or("")
}

struct Outcome {
    requests: Vec<Value>,
    events: Vec<Value>,
}

async fn run(input: &Value) -> Outcome {
    let secrets = secrets(input);
    let log: Log = Arc::default();
    let base = serve(scripted_from(input), log.clone()).await;
    let model = input.get("model").unwrap().clone();
    let ctx = Context::from_json(input.get("context").unwrap());
    let mut opts = OpenAiOptions::from_json(input.get("options").unwrap());
    if let Some(p) = input.get("apiKeyPlaceholder").and_then(Value::as_str) {
        opts.api_key = Some(unredact(p, &secrets));
    }
    for (_, value) in opts.headers.iter_mut() {
        *value = value.as_deref().map(|v| unredact(v, &secrets));
    }
    opts.base_url_override = Some(format!("{base}{}", origin_path(model.get("baseUrl").and_then(Value::as_str).unwrap())));
    opts.env.clear();
    let http = http_client();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    match model.get("api").and_then(Value::as_str).unwrap() {
        "openai-responses" => stream_responses(&http, &model, &ctx, &opts, tx).await,
        "openai-completions" => stream_completions(&http, &model, &ctx, &opts, tx).await,
        _ => stream_codex(&http, &model, &ctx, &opts, tx).await,
    };
    let mut events = Vec::new();
    while let Ok(e) = rx.try_recv() {
        events.push(strip_volatile(e.to_json()));
    }
    let requests = log
        .lock()
        .unwrap()
        .iter()
        .map(|r| {
            let headers = KEEP
                .iter()
                .filter(|k| **k != "content-encoding")
                .filter_map(|k| r.headers.iter().find(|(name, _)| name == k).map(|(_, v)| ((*k).to_owned(), Value::String(redact(v, &secrets)))))
                .collect();
            Value::Object(vec![
                ("path".into(), Value::String(r.path.clone())),
                ("headers".into(), sorted(headers)),
                ("bodyText".into(), Value::String(redact(&r.body, &secrets))),
            ])
        })
        .collect();
    Outcome { requests, events }
}

fn fixture_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/openai")
}

fn expected_headers(want: &Value) -> Value {
    let Some(Value::Object(fields)) = want.get("headers") else { panic!("headers missing") };
    sorted(fields.iter().filter(|(k, _)| k != "content-encoding").cloned().collect())
}

#[tokio::test]
async fn openai_clients_match_the_ts_providers() {
    let mut files: Vec<_> = std::fs::read_dir(fixture_dir()).unwrap().map(|e| e.unwrap().path()).filter(|p| p.extension().is_some_and(|e| e == "json")).collect();
    files.sort();
    let (mut equal, mut closed, mut requests_total, mut events_total) = (0, 0, 0, 0);
    for file in &files {
        let name = file.file_stem().unwrap().to_string_lossy().to_string();
        let fx = Value::parse(&std::fs::read_to_string(file).unwrap()).unwrap();
        let (input, expected) = (fx.get("input").unwrap(), fx.get("expected").unwrap());
        let got = run(input).await;
        if input.get("failClosed").and_then(Value::as_bool) == Some(true) && name.contains("unported") {
            let last = got.events.last().unwrap();
            let message = last.get("error").and_then(|e| e.get("errorMessage")).and_then(Value::as_str).unwrap_or("");
            assert!(got.requests.is_empty() && message.contains("not ported"), "{name}: expected a fail-closed error, got {}", last.to_js_string());
            closed += 1;
            continue;
        }
        let want_requests = expected.get("requests").and_then(Value::as_array).unwrap();
        assert_eq!(got.requests.len(), want_requests.len(), "{name}: request count");
        for (i, (g, w)) in got.requests.iter().zip(want_requests).enumerate() {
            assert_eq!(g.get("path"), w.get("path"), "{name}[{i}] path");
            assert_eq!(g.get("headers").unwrap(), &expected_headers(w), "{name}[{i}] headers");
            assert_eq!(g.get("bodyText"), w.get("bodyText"), "{name}[{i}] body bytes");
        }
        let mut want_events: Vec<Value> = expected.get("events").and_then(Value::as_array).unwrap().clone();
        if want_events.last().and_then(|e| e.get("type")).and_then(Value::as_str) == Some("thrown") {
            panic!("{name}: the TS reference threw: {}", want_events.last().unwrap().to_js_string());
        }
        want_events.iter_mut().for_each(|e| *e = strip_volatile(e.clone()));
        assert_eq!(got.events.len(), want_events.len(), "{name}: event count\n got {:?}\nwant {:?}", got.events.iter().map(Value::to_js_string).collect::<Vec<_>>(), want_events.iter().map(Value::to_js_string).collect::<Vec<_>>());
        for (i, (g, w)) in got.events.iter().zip(&want_events).enumerate() {
            assert_eq!(g.to_js_string(), w.to_js_string(), "{name}: event {i}");
        }
        requests_total += got.requests.len();
        events_total += got.events.len();
        equal += 1;
    }
    println!("PARITY {equal} fixtures equal ({requests_total} request bodies byte-equal, {events_total} events equal), {closed} fail-closed");
    assert!(equal >= 65 && closed >= 1);
}
