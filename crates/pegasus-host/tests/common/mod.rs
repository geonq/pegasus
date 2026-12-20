#![allow(dead_code)]
//! The wire harness: spawn the real binary on a private endpoint and talk the framed protocol to it.
use serde_json::{json, Value};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub fn endpoint(tag: &str) -> String {
    let id = format!("{tag}-{}", std::process::id());
    if cfg!(windows) { format!(r"\\.\pipe\pegasus-host-test-{id}") } else { std::env::temp_dir().join(format!("ph-{id}.sock")).to_string_lossy().into() }
}

/// Kills the host if a test fails midway, so no orphan keeps the test's pipes open.
pub struct Proc(pub Child);
impl Drop for Proc {
    fn drop(&mut self) {
        let _ = self.0.kill();
    }
}
impl std::ops::Deref for Proc {
    type Target = Child;
    fn deref(&self) -> &Child { &self.0 }
}
impl std::ops::DerefMut for Proc {
    fn deref_mut(&mut self) -> &mut Child { &mut self.0 }
}

pub fn spawn(ep: &str, root: &std::path::Path, idle: u64) -> Proc {
    Proc(Command::new(env!("CARGO_BIN_EXE_pegasus-host"))
        .args(["--endpoint", ep, "--sessions-root"]).arg(root)
        .args(["--idle-exit-secs", &idle.to_string()])
        .arg("--log-dir").arg(root.join("logs"))
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
        .spawn().unwrap())
}

pub trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}

pub async fn connect(ep: &str) -> Box<dyn Io> {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        #[cfg(windows)]
        let r = tokio::net::windows::named_pipe::ClientOptions::new().open(ep).map(|c| Box::new(c) as Box<dyn Io>);
        #[cfg(unix)]
        let r = tokio::net::UnixStream::connect(ep).await.map(|c| Box::new(c) as Box<dyn Io>);
        match r {
            Ok(c) => return c,
            Err(e) if Instant::now() > deadline => panic!("connect {ep}: {e}"),
            Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
        }
    }
}

pub async fn send(c: &mut (impl AsyncWrite + Unpin), v: Value) {
    let b = v.to_string().into_bytes();
    c.write_all(&(b.len() as u32).to_be_bytes()).await.unwrap();
    c.write_all(&b).await.unwrap();
}

pub async fn recv(c: &mut (impl AsyncRead + Unpin)) -> Value {
    let mut len = [0u8; 4];
    c.read_exact(&mut len).await.unwrap();
    let mut b = vec![0u8; u32::from_be_bytes(len) as usize];
    c.read_exact(&mut b).await.unwrap();
    serde_json::from_slice(&b).unwrap()
}

// why: a `select!` that drops `recv` halfway loses part of a frame, so frames are read in their own task.
pub fn frames(mut r: impl AsyncRead + Unpin + Send + 'static) -> tokio::sync::mpsc::UnboundedReceiver<Value> {
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn(async move { while tx.send(recv(&mut r).await).is_ok() {} });
    rx
}

pub type Calls = std::sync::Arc<std::sync::Mutex<std::collections::HashMap<String, usize>>>;

pub fn serve_fake_desktop(c: Box<dyn Io>) -> (tokio::sync::mpsc::UnboundedSender<Value>, Calls) {
    let (publish_tx, mut publish_rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let calls = Calls::default();
    let calls2 = calls.clone();
    let (r, mut w) = tokio::io::split(c);
    let mut inbox = frames(r);
    tokio::spawn(async move {
        let mut id = 100;
        loop {
            tokio::select! {
                Some(v) = inbox.recv() => {
                    if v["event"] != "remoteInvoke" { continue; }
                    let method = v["data"]["method"].as_str().unwrap().to_string();
                    *calls2.lock().unwrap().entry(method.clone()).or_default() += 1;
                    if method == "sendText" { tokio::time::sleep(Duration::from_millis(300)).await; }
                    let value = match method.as_str() {
                        "getState" => json!({"revision": 1, "workspaces": []}),
                        "sendText" => json!({"accepted": true}),
                        _ => Value::Null,
                    };
                    id += 1;
                    send(&mut w, json!({"v":3,"id":id,"method":"remote.reply","params":{"requestId": v["data"]["requestId"], "ok": true, "value": value}})).await;
                }
                Some(event) = publish_rx.recv() => {
                    id += 1;
                    send(&mut w, json!({"v":3,"id":id,"method":"remote.publish","params":{"clientId": "phone", "event": event}})).await;
                }
                else => return,
            }
        }
    });
    (publish_tx, calls)
}

pub async fn call(c: &mut Box<dyn Io>, id: u64, method: &str, params: Value) -> Value {
    send(c, json!({"v":3,"id":id,"method":method,"params":params})).await;
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let v = tokio::time::timeout(left, recv(c)).await.unwrap_or_else(|_| panic!("{method} #{id}: no reply in 20 s"));
        if v["id"] == id { return v; }
    }
}

pub fn wait_exit(child: &mut Child, secs: u64) -> Option<i32> {
    let deadline = Instant::now() + Duration::from_secs(secs);
    while Instant::now() < deadline {
        if let Some(s) = child.try_wait().unwrap() { return s.code(); }
        std::thread::sleep(Duration::from_millis(50));
    }
    None
}
