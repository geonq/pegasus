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

pub async fn send(c: &mut Box<dyn Io>, v: Value) {
    let b = v.to_string().into_bytes();
    c.write_all(&(b.len() as u32).to_be_bytes()).await.unwrap();
    c.write_all(&b).await.unwrap();
}

pub async fn recv(c: &mut Box<dyn Io>) -> Value {
    let mut len = [0u8; 4];
    c.read_exact(&mut len).await.unwrap();
    let mut b = vec![0u8; u32::from_be_bytes(len) as usize];
    c.read_exact(&mut b).await.unwrap();
    serde_json::from_slice(&b).unwrap()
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
