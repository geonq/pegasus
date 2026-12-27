use std::path::Path;
use std::time::Duration;

use pegasus_agent::providers::anthropic::{self, Auth, StreamOptions};
use pegasus_agent::providers::openai::{Context, OpenAiOptions, http_client, stream_codex, stream_completions, stream_responses};
use pegasus_agent::session::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::mpsc::unbounded_channel;
use tokio_util::sync::CancellationToken;

const STALLED_ERROR_BODY: &str = "HTTP/1.1 500 X\r\ncontent-length: 100\r\n\r\npartial";

async fn stalling_server(reply: &'static str, cancel: CancellationToken) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 8192];
        let _ = sock.read(&mut buf).await;
        let _ = sock.write_all(reply.as_bytes()).await;
        let _ = sock.flush().await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        cancel.cancel();
        while sock.read(&mut buf).await.is_ok_and(|n| n > 0) {}
    });
    base
}

fn fixture(path: &str) -> Value {
    let file = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(path);
    Value::parse(&std::fs::read_to_string(file).unwrap()).unwrap().get("input").unwrap().clone()
}

async fn assert_aborts(name: &str, request: impl Future<Output = Value>) {
    let message = tokio::time::timeout(Duration::from_secs(5), request).await.unwrap_or_else(|_| panic!("{name}: cancel did not end the request"));
    assert_eq!(message.get("stopReason").and_then(Value::as_str), Some("aborted"), "{name}: {}", message.to_js_string());
}

async fn openai_aborts(path: &str, reply: &'static str) {
    let input = fixture(path);
    let (model, ctx) = (input.get("model").unwrap(), Context::from_json(input.get("context").unwrap()));
    let mut opts = OpenAiOptions::from_json(input.get("options").unwrap());
    let placeholder = input.get("apiKeyPlaceholder").and_then(Value::as_str).unwrap_or("key");
    let secret = input.get("secrets").and_then(|s| s.get(placeholder)).and_then(Value::as_str);
    opts.api_key = Some(secret.unwrap_or(placeholder).to_owned());
    let cancel = CancellationToken::new();
    opts.cancel = Some(cancel.clone());
    opts.base_url_override = Some(stalling_server(reply, cancel).await);
    let (http, (tx, _rx)) = (http_client(), unbounded_channel());
    match model.get("api").and_then(Value::as_str).unwrap() {
        "openai-responses" => assert_aborts(path, stream_responses(&http, model, &ctx, &opts, tx)).await,
        "openai-completions" => assert_aborts(path, stream_completions(&http, model, &ctx, &opts, tx)).await,
        _ => assert_aborts(path, stream_codex(&http, model, &ctx, &opts, tx)).await,
    }
}

async fn anthropic_aborts(reply: &'static str) {
    let cancel = CancellationToken::new();
    let model = Value::parse(&format!(
        r#"{{"id":"m","api":"anthropic-messages","provider":"anthropic","baseUrl":"{}","maxTokens":100,"input":["text"],"cost":{{"input":0,"output":0,"cacheRead":0,"cacheWrite":0}}}}"#,
        stalling_server(reply, cancel.clone()).await
    ))
    .unwrap();
    let ctx = anthropic::Context::from_json(&Value::parse(r#"{"messages":[{"role":"user","content":"hi","timestamp":0}]}"#).unwrap());
    let mut opts = StreamOptions::from_json(&Value::parse("{}").unwrap());
    opts.api_key = Some("key".to_owned());
    opts.cancel = Some(cancel);
    let (http, (tx, _rx)) = (http_client(), unbounded_channel());
    assert_aborts("anthropic", anthropic::stream(&http, &model, &ctx, &opts, Auth::Direct, tx)).await;
}

#[tokio::test]
async fn responses_cancel_before_the_stream_starts() {
    openai_aborts("openai/resp_cache_none.json", "").await;
    openai_aborts("openai/resp_cache_none.json", STALLED_ERROR_BODY).await;
}

#[tokio::test]
async fn completions_cancel_before_the_stream_starts() {
    openai_aborts("openai/comp_cache_long.json", "").await;
    openai_aborts("openai/comp_cache_long.json", STALLED_ERROR_BODY).await;
}

#[tokio::test]
async fn codex_cancel_before_the_stream_starts() {
    openai_aborts("openai/codex_no_session_no_system.json", "").await;
    openai_aborts("openai/codex_no_session_no_system.json", STALLED_ERROR_BODY).await;
}

#[tokio::test]
async fn anthropic_cancel_before_the_stream_starts() {
    anthropic_aborts("").await;
    anthropic_aborts(STALLED_ERROR_BODY).await;
}
