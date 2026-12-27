//! Remote desktop API for other devices (the Mac client today, the phone next), ported from
//! apps/desktop/electron/remote/remote-desktop-http-host.ts with the same wire format:
//!   POST /v1/invoke  {method, args} -> {"version":1,"result":..} | {"version":1,"error":{code,message}}
//!   GET  /v1/events  text/event-stream: `ready`, then stateChanged / selectedTranscriptChanged / terminal*
//! Requests are relayed to Electron's per-device broker over the host connection that called
//! `remote.serve` (a `remoteInvoke` event, answered with `remote.reply`); events arrive through
//! `remote.publish`. Serialization, Brotli and stream bookkeeping run here, off Electron's main thread.
use crate::host::Host;
use bytes::Bytes;
use http_body_util::{combinators::BoxBody, BodyExt, Full, Limited, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::header::{HeaderMap, HeaderValue};
use hyper::{Method, Request, Response, StatusCode};
use pegasus_core::protocol::{ErrorCode, HostError, HostEvent, RemoteError, RemoteReplyParams, RemoteServeParams};
use std::collections::{HashMap, HashSet, VecDeque};
use std::convert::Infallible;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot, Notify};

/// `/v1/ws`: events and calls on one WebSocket (the phone).
mod ws;
mod upload;

const MAX_BODY_BYTES: usize = 48 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 24 * 1024 * 1024;
const MAX_SSE_STREAMS: usize = 32;
const MAX_SSE_PER_CLIENT: usize = 4;
const MAX_SSE_BUFFER_BYTES: usize = 24 * 1024 * 1024;
const MAX_SSE_QUEUED_FRAMES: usize = 64 + 2;
const HEARTBEAT: Duration = Duration::from_secs(15);
const MIN_COMPRESSED_BYTES: usize = 2048;
const INVOKE_TIMEOUT: Duration = Duration::from_secs(70);
/// A client's recent frames are kept this long after its last stream, so a reconnect resumes with
/// `Last-Event-ID` instead of a whole new state and transcript.
const RESUME_WINDOW: Duration = Duration::from_secs(60);

/// RESUME_WINDOW, or PEGASUS_REMOTE_RESUME_MS for tests that need the relay to stop quickly.
fn resume_window() -> Duration {
    static WINDOW: std::sync::OnceLock<Duration> = std::sync::OnceLock::new();
    *WINDOW.get_or_init(|| {
        std::env::var("PEGASUS_REMOTE_RESUME_MS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .map(Duration::from_millis)
            .unwrap_or(RESUME_WINDOW)
    })
}
/// The resume log's caps; well under the per-stream caps, so a replay always fits one stream.
const LOG_MAX_BYTES: usize = 8 * 1024 * 1024;
const LOG_MAX_FRAMES: usize = 48;
/// A repeated `Idempotency-Key` within this time gets the first call's answer instead of a second call.
const IDEMPOTENCY_TTL: Duration = Duration::from_secs(600);
const IDEMPOTENCY_MAX: usize = 512;

type Body = BoxBody<Bytes, Infallible>;

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

#[derive(Clone)]
struct SseFrame {
    is_state: bool,
    text: Arc<String>,
    revision: Option<f64>,
    /// The SSE `id` within this host run (sent as `<epoch>-<id>`); set when the frame is logged.
    id: u64,
}

/// One client's frames since its last baseline: the newest state plus everything after it.
struct ClientLog {
    frames: VecDeque<SseFrame>,
    bytes: usize,
    /// A client that has seen this id (or later) can resume from here.
    base: u64,
    last: u64,
    /// When a stream of this client was last open.
    seen: std::time::Instant,
}

impl ClientLog {
    fn new(base: u64) -> Self {
        ClientLog { frames: VecDeque::new(), bytes: 0, base, last: base, seen: std::time::Instant::now() }
    }
    fn push(&mut self, f: SseFrame) {
        // A state is a whole snapshot: an older one in the log is never needed again.
        if f.is_state {
            self.frames.retain(|x| !x.is_state);
            self.bytes = self.frames.iter().map(|x| x.text.len()).sum();
        }
        self.last = f.id;
        self.bytes += f.text.len();
        self.frames.push_back(f);
        while self.bytes > LOG_MAX_BYTES || self.frames.len() > LOG_MAX_FRAMES {
            let Some(old) = self.frames.pop_front() else { break };
            self.bytes -= old.text.len();
            self.base = old.id;
        }
    }
    /// The frames after `after`, or None when some of them are gone.
    fn replay(&self, after: u64) -> Option<Vec<SseFrame>> {
        (self.base <= after && after <= self.last).then(|| self.frames.iter().filter(|f| f.id > after).cloned().collect())
    }
}

type Reply = Result<Option<Box<serde_json::value::RawValue>>, (u16, String, String)>;

/// Calls made with an `Idempotency-Key`: a repeat waits for or returns the first call's answer.
#[derive(Default)]
struct Idempotency {
    /// (client, key) -> (first seen, method and args of the first call, its answer)
    entries: HashMap<(String, String), (std::time::Instant, String, tokio::sync::watch::Receiver<Option<Reply>>)>,
}

impl Idempotency {
    fn prune(&mut self) {
        self.entries.retain(|_, (at, _, _)| at.elapsed() < IDEMPOTENCY_TTL);
        while self.entries.len() >= IDEMPOTENCY_MAX {
            let Some(oldest) = self.entries.iter().min_by_key(|(_, (at, _, _))| *at).map(|(k, _)| k.clone()) else { break };
            self.entries.remove(&oldest);
        }
    }
}

fn valid_idempotency_key(k: &str) -> bool {
    (8..=128).contains(&k.len()) && k.bytes().all(|b| b.is_ascii_alphanumeric() || b"._~-".contains(&b))
}

struct StreamState {
    initializing: bool,
    queue: VecDeque<SseFrame>,
    queued_bytes: usize,
    in_flight: usize,
    highest_rev: Option<f64>,
    last_sent_rev: Option<f64>,
    closed: bool,
}

struct SseStream {
    client_id: String,
    state: Mutex<StreamState>,
    wake: Notify,
    /// Bytes handed to the HTTP body but not yet taken by hyper (a paused client stops taking).
    in_body: Arc<std::sync::atomic::AtomicUsize>,
    /// Drops this stream's HTTP connection; a paused client never reads, so only that frees it.
    kill: Arc<Notify>,
    /// A WebSocket session: a newer one of the same client replaces it (a phone has one link).
    socket: bool,
}

impl SseStream {
    fn pending_bytes(&self, st: &StreamState) -> usize {
        st.queued_bytes + st.in_flight + self.in_body.load(Ordering::SeqCst)
    }
}

impl SseStream {
    fn close(&self) {
        lock(&self.state).closed = true;
        self.wake.notify_one();
    }
    /// Like the TS host's destroyStream: close and drop the connection at once.
    fn abort(&self) {
        crate::info!("sse stream for {} aborted (byte or frame cap, or a broken frame)", self.client_id);
        self.close();
        self.kill.notify_one();
    }
}

struct Server {
    /// Host headers this server answers to: `127.0.0.1:port` and each extra bind.
    hosts: HashSet<String>,
    origins: HashSet<String>,
    /// sha256(token) hex -> client id
    clients: HashMap<String, String>,
    /// Published phone app updates (crate::updates), served without a token.
    updates_dir: std::path::PathBuf,
    stop: Arc<Notify>,
}

pub struct Remote {
    server: Mutex<Option<Arc<Server>>>,
    /// Host connection that serves remote calls (Electron main).
    provider: Mutex<Option<u64>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<RemoteReplyParams>>>,
    next_request: AtomicU64,
    streams: Mutex<Vec<Arc<SseStream>>>,
    event_sequence: AtomicU64,
    /// Lock order: logs, then streams, then a stream's state.
    logs: Mutex<HashMap<String, ClientLog>>,
    /// Tells this host run's event ids from another's: a restarted host must not resume old ids.
    epoch: String,
    idempotency: Mutex<Idempotency>,
}

impl Default for Remote {
    fn default() -> Self {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
        Remote {
            server: Mutex::new(None),
            provider: Mutex::new(None),
            pending: Mutex::new(HashMap::new()),
            next_request: AtomicU64::new(1),
            streams: Mutex::new(Vec::new()),
            event_sequence: AtomicU64::new(1),
            logs: Mutex::new(HashMap::new()),
            epoch: format!("{:x}{:x}", nanos, std::process::id()),
            idempotency: Mutex::new(Idempotency::default()),
        }
    }
}

fn host_err(msg: impl Into<String>) -> HostError {
    HostError::new(ErrorCode::BadParams, msg)
}

fn valid_origin(o: &str) -> bool {
    if o == "file://" {
        return true;
    }
    let rest = o.strip_prefix("http://").or_else(|| o.strip_prefix("https://"));
    match rest.and_then(|r| r.strip_prefix("127.0.0.1")) {
        Some("") => true,
        Some(port) => port.strip_prefix(':').is_some_and(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit())),
        None => false,
    }
}

impl Remote {
    pub fn is_provider(&self, conn: u64) -> bool {
        *lock(&self.provider) == Some(conn)
    }

    /// Start (or replace) the loopback server. The calling connection becomes the provider.
    pub async fn serve(self: &Arc<Self>, host: &Arc<Host>, p: RemoteServeParams, conn: u64) -> Result<(), HostError> {
        if p.allowed_origins.is_empty() {
            return Err(host_err("Remote desktop origins are required."));
        }
        if p.allowed_origins.iter().any(|o| o.len() > 256 || !valid_origin(o)) {
            return Err(host_err("Remote desktop origins must be exact file or loopback origins."));
        }
        if p.clients.is_empty() {
            return Err(host_err("At least one remote desktop client is required."));
        }
        let mut clients = HashMap::new();
        let mut ids = HashSet::new();
        for c in &p.clients {
            let digest_ok = c.token_sha256.len() == 64 && c.token_sha256.bytes().all(|b| b.is_ascii_hexdigit());
            if c.id.is_empty() || c.id.len() > 256 || c.id.contains('\0') || !ids.insert(c.id.clone()) {
                return Err(host_err("Remote desktop client IDs must be unique."));
            }
            if !digest_ok || clients.insert(c.token_sha256.to_ascii_lowercase(), c.id.clone()).is_some() {
                return Err(host_err("Remote desktop tokens must be unique."));
            }
        }
        let mut addrs: Vec<std::net::Ipv4Addr> = vec![std::net::Ipv4Addr::LOCALHOST];
        for b in p.extra_binds.iter().flatten() {
            let ip: std::net::Ipv4Addr = b.parse().map_err(|_| host_err(format!("not an IPv4 address: {b}")))?;
            // Only the Tailscale range (100.64.0.0/10): never every interface, never the LAN by accident.
            let o = ip.octets();
            if !(o[0] == 100 && (64..128).contains(&o[1])) {
                return Err(host_err(format!("{b} is not a Tailscale address (100.64.0.0/10)")));
            }
            if !addrs.contains(&ip) {
                addrs.push(ip);
            }
        }
        self.stop();
        let mut listeners = Vec::new();
        for ip in &addrs {
            let l = tokio::net::TcpListener::bind((*ip, p.port))
                .await
                .map_err(|e| HostError::new(ErrorCode::Io, format!("remote {ip}:{}: {e}", p.port)))?;
            listeners.push(l);
        }
        let server = Arc::new(Server {
            hosts: addrs.iter().map(|ip| format!("{ip}:{}", p.port)).collect(),
            origins: p.allowed_origins.into_iter().collect(),
            clients,
            updates_dir: host.mobile_updates_dir(),
            stop: Arc::new(Notify::new()),
        });
        *lock(&self.server) = Some(server.clone());
        *lock(&self.provider) = Some(conn);
        for listener in listeners {
            self.accept_loop(host, server.clone(), listener);
        }
        Ok(())
    }

    fn accept_loop(self: &Arc<Self>, host: &Arc<Host>, server: Arc<Server>, listener: tokio::net::TcpListener) {
        let (me, host) = (self.clone(), host.clone());
        tokio::spawn(async move {
            let at = listener.local_addr().map(|a| a.to_string()).unwrap_or_default();
            crate::info!("remote desktop API on {at}");
            loop {
                let accepted = tokio::select! {
                    a = listener.accept() => a,
                    _ = server.stop.notified() => {
                        // Wake the other listeners of this server too.
                        server.stop.notify_waiters();
                        break;
                    }
                };
                let Ok((tcp, _)) = accepted else { continue };
                let (me, server, host) = (me.clone(), server.clone(), host.clone());
                tokio::spawn(async move {
                    // A second handle to the socket, so an aborted stream can be reset (RST) even
                    // while hyper owns the connection and a paused client has megabytes queued.
                    let Ok(std_tcp) = tcp.into_std() else { return };
                    let Ok(reset_handle) = std_tcp.try_clone() else { return };
                    let Ok(tcp) = tokio::net::TcpStream::from_std(std_tcp) else { return };
                    let io = hyper_util::rt::TokioIo::new(tcp);
                    let kill = Arc::new(Notify::new());
                    let kill_for_service = kill.clone();
                    let service = hyper::service::service_fn(move |req| {
                        let (me, server, host, kill) = (me.clone(), server.clone(), host.clone(), kill_for_service.clone());
                        async move { Ok::<_, Infallible>(me.handle(&host, &server, req, kill).await) }
                    });
                    let conn = hyper::server::conn::http1::Builder::new()
                        .timer(hyper_util::rt::TokioTimer::new())
                        .max_buf_size(64 * 1024)
                        .header_read_timeout(Duration::from_secs(10))
                        .serve_connection(io, service)
                        .with_upgrades();
                    tokio::select! {
                        _ = conn => {}
                        _ = kill.notified() => {
                            crate::info!("remote connection reset");
                            // Like Node's destroy(): drop what is queued instead of draining it.
                            let _ = socket2::SockRef::from(&reset_handle).set_linger(Some(Duration::ZERO));
                        }
                    }
                    drop(reset_handle);
                });
            }
            crate::info!("remote desktop API on {at} stopped");
        });
    }

    pub fn stop(&self) {
        if let Some(s) = lock(&self.server).take() {
            s.stop.notify_waiters();
            s.stop.notify_one();
        }
        // A new provider is a new desktop run (revisions and transcript sequences restart).
        lock(&self.logs).clear();
        lock(&self.idempotency).entries.clear();
        for s in lock(&self.streams).drain(..) {
            s.close();
        }
        for (_, tx) in lock(&self.pending).drain() {
            let _ = tx.send(RemoteReplyParams {
                request_id: 0,
                ok: false,
                value: None,
                error: Some(RemoteError { status: 503, code: "host_stopped".into(), message: "The remote desktop host stopped.".into() }),
            });
        }
        *lock(&self.provider) = None;
    }

    /// The provider went away: stop serving (devices see the stream end and reconnect later).
    pub fn connection_closed(&self, conn: u64) {
        if self.is_provider(conn) {
            crate::info!("remote provider disconnected; stopping the remote desktop API");
            self.stop();
        }
    }

    pub fn reply(&self, r: RemoteReplyParams) -> Result<(), HostError> {
        let tx = lock(&self.pending)
            .remove(&r.request_id)
            .ok_or_else(|| HostError::new(ErrorCode::NotFound, format!("no pending remote request {}", r.request_id)))?;
        let _ = tx.send(r);
        Ok(())
    }

    async fn invoke(&self, host: &Host, client_id: &str, method: &str, args: serde_json::Value) -> RemoteReplyParams {
        let request_id = self.next_request.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        lock(&self.pending).insert(request_id, tx);
        let _ = host.events.send(HostEvent::RemoteInvoke {
            request_id,
            client_id: client_id.into(),
            method: method.into(),
            args,
        });
        match tokio::time::timeout(INVOKE_TIMEOUT, rx).await {
            Ok(Ok(r)) => r,
            _ => {
                lock(&self.pending).remove(&request_id);
                RemoteReplyParams {
                    request_id,
                    ok: false,
                    value: None,
                    error: Some(RemoteError {
                        status: 504,
                        code: "operation_timed_out".into(),
                        message: "The remote native operation did not answer in time.".into(),
                    }),
                }
            }
        }
    }

    // ---------- events ----------

    /// Queues the event on the client's open streams and its resume log; false when nobody listens
    /// and no stream closed within RESUME_WINDOW (the desktop then stops relaying).
    pub fn publish(&self, client_id: &str, event: &serde_json::value::RawValue) -> bool {
        let mut logs = lock(&self.logs);
        let recipients: Vec<Arc<SseStream>> = lock(&self.streams)
            .iter()
            .filter(|s| s.client_id == client_id && !lock(&s.state).closed)
            .cloned()
            .collect();
        let warm = logs.get(client_id).is_some_and(|l| l.seen.elapsed() < resume_window());
        if recipients.is_empty() && !warm {
            logs.remove(client_id);
            return false;
        }
        match frame_of(event) {
            Some(mut f) => {
                f.id = self.event_sequence.fetch_add(1, Ordering::Relaxed);
                if let Some(log) = logs.get_mut(client_id) {
                    if !recipients.is_empty() {
                        log.seen = std::time::Instant::now();
                    }
                    log.push(f.clone());
                }
                recipients.iter().for_each(|s| enqueue(s, f.clone()));
            }
            None => {
                // Nothing can resume past a broken frame.
                logs.remove(client_id);
                recipients.iter().for_each(|s| s.abort());
            }
        }
        true
    }

    /// A stream of this client just ended: its log stays resumable for RESUME_WINDOW from now.
    fn touch(&self, client_id: &str) {
        if let Some(log) = lock(&self.logs).get_mut(client_id) {
            log.seen = std::time::Instant::now();
        }
    }

    /// The baseline frames go out first, then what was queued meanwhile; the client's log restarts
    /// from them with fresh ids in that order.
    fn bootstrap(&self, s: &SseStream, frames: Vec<SseFrame>) {
        let mut logs = lock(&self.logs);
        let mut st = lock(&s.state);
        if st.closed {
            return;
        }
        let added: usize = frames.iter().map(|f| f.text.len()).sum();
        if s.pending_bytes(&st) + added > MAX_SSE_BUFFER_BYTES || st.queue.len() + frames.len() > MAX_SSE_QUEUED_FRAMES {
            drop(st);
            s.abort();
            return;
        }
        if let Some(rev) = frames.iter().find(|f| f.is_state).and_then(|f| f.revision) {
            st.highest_rev = Some(st.highest_rev.map_or(rev, |h| h.max(rev)));
        }
        let mut all = frames;
        all.extend(st.queue.drain(..));
        let first = self.event_sequence.fetch_add(all.len() as u64, Ordering::Relaxed);
        let mut log = ClientLog::new(first.saturating_sub(1));
        for (i, f) in all.iter_mut().enumerate() {
            f.id = first + i as u64;
            log.push(f.clone());
        }
        logs.insert(s.client_id.clone(), log);
        st.queued_bytes = all.iter().map(|f| f.text.len()).sum();
        st.queue = all.into();
        st.initializing = false;
        drop(st);
        s.wake.notify_one();
    }

    // ---------- http ----------

    async fn handle(self: &Arc<Self>, host: &Arc<Host>, server: &Arc<Server>, req: Request<Incoming>, kill: Arc<Notify>) -> Response<Body> {
        let (parts, body) = req.into_parts();
        match self.route(host, server, parts, body, kill).await {
            Routed::Done(r) => r,
            Routed::Drain(body, r) => {
                drain(body).await;
                r
            }
        }
    }

    async fn route(self: &Arc<Self>, host: &Arc<Host>, server: &Arc<Server>, parts: hyper::http::request::Parts, body: Incoming, kill: Arc<Notify>) -> Routed {
        let mut req = Request::from_parts(parts, ());
        let headers = req.headers().clone();
        macro_rules! early {
            ($r:expr) => {
                Routed::Drain(body, $r)
            };
        }
        if !header(&headers, "host").is_some_and(|h| server.hosts.contains(h)) {
            crate::info!("remote request with Host {:?}; allowed {:?}", header(&headers, "host"), server.hosts);
            return early!(error(400, "invalid_host", "The loopback Host header is invalid.", None));
        }
        // Phone app updates: read-only and signed by the publisher, so they need no token (the app
        // fetches them before it can read its pairing). Still only on these binds and Host names.
        if req.method() == Method::GET && crate::updates::is_update_path(req.uri().path()) {
            if req.uri().query().is_some() {
                return early!(error(400, "invalid_url", "The request URL is not allowed.", None));
            }
            let reply = crate::updates::handle(&server.updates_dir, req.uri().path(), &headers).await;
            return early!(reply.map(BoxBody::new));
        }
        // Browsers always send Origin on these requests, so a present one must be allowed. A native
        // app (the phone) sends none; it still needs its bearer token.
        // iOS's WebSocket (SocketRocket) always sends Origin = http://<the Host it dialed>. A browser
        // page cannot set Authorization on a WebSocket, so on /v1/ws that same-host origin is safe:
        // the bearer token below still decides.
        let same_host_ws = req.uri().path() == "/v1/ws"
            && header(&headers, "origin").zip(header(&headers, "host")).is_some_and(|(o, h)| o.strip_prefix("http://") == Some(h));
        let origin = match header(&headers, "origin") {
            None => String::new(),
            Some(_) if same_host_ws => String::new(),
            Some(o) if server.origins.contains(o) => o.to_string(),
            Some(_) => return early!(error(403, "origin_denied", "The request origin is not allowed.", None)),
        };
        let Some(client_id) = authenticate(&headers, &server.clients) else {
            return early!(error(401, "unauthorized", "A valid bearer token is required.", Some(&origin)));
        };
        let uri = req.uri();
        if uri.query().is_some() || uri.authority().is_some() || !uri.path().starts_with('/') {
            return early!(error(400, "invalid_url", "The request URL is not allowed.", Some(&origin)));
        }
        let path = uri.path().to_string();
        let method = req.method().clone();
        if method == Method::POST && path == "/v1/invoke" {
            let brotli = accepts_brotli(&headers);
            let key = match header(&headers, "idempotency-key") {
                None => None,
                Some(k) if valid_idempotency_key(k) => Some(k.to_string()),
                Some(_) => return early!(error(400, "invalid_idempotency_key", "Idempotency-Key must be 8 to 128 URL-safe characters.", Some(&origin))),
            };
            return match self.handle_invoke(host, &client_id, &headers, body, key).await {
                Ok(value) => {
                    let raw = value.as_ref().map_or("null", |v| v.get());
                    let mut body = Vec::with_capacity(raw.len() + 24);
                    body.extend_from_slice(b"{\"version\":1,\"result\":");
                    body.extend_from_slice(raw.as_bytes());
                    body.push(b'}');
                    Routed::Done(json_response(200, body, brotli, &origin).await)
                }
                Err((status, code, message, rest)) => match rest {
                    Some(b) => Routed::Drain(b, error(status, &code, &message, Some(&origin))),
                    None => Routed::Done(error(status, &code, &message, Some(&origin))),
                },
            };
        }
        if path.starts_with("/v1/phone/") {
            return self.handle_phone(host, &client_id, &method, &path, &headers, body, &origin).await;
        }
        if path == "/v1/ws" {
            return early!(ws::accept(self, host, client_id, &mut req));
        }
        if method == Method::GET && path == "/v1/events" {
            let has_body = headers.contains_key("transfer-encoding") || header(&headers, "content-length").is_some_and(|l| l != "0");
            if has_body {
                return early!(error(400, "unexpected_body", "The event stream has no body.", Some(&origin)));
            }
            return Routed::Done(self.handle_events(host, &client_id, &headers, &origin, kill).await);
        }
        early!(error(404, "not_found", "The remote desktop route was not found.", Some(&origin)))
    }

    async fn handle_invoke(self: &Arc<Self>, host: &Arc<Host>, client_id: &str, headers: &HeaderMap, body: Incoming, key: Option<String>) -> Result<Option<Box<serde_json::value::RawValue>>, (u16, String, String, Option<Incoming>)> {
        let fail = |s: u16, c: &str, m: &str| Err((s, c.to_string(), m.to_string(), None));
        let value = read_json_object(headers, body).await?;
        let obj = value.as_object().expect("checked object");
        if obj.keys().any(|k| k != "method" && k != "args") {
            return fail(400, "invalid_request", "The request contains an unsupported field.");
        }
        let (Some(method), Some(args)) = (obj.get("method").and_then(|m| m.as_str()), obj.get("args").filter(|a| a.is_array())) else {
            return fail(400, "invalid_request", "The remote method request is invalid.");
        };
        let reply = match key {
            Some(key) => self.relay_once(host, client_id, key, method, args.clone()).await,
            None => self.relay(host, client_id, method, args.clone()).await,
        };
        reply.map_err(|(s, c, m)| (s, c, m, None))
    }

    /// One call per (client, key): a repeat (a double tap, or iOS resending a POST whose connection
    /// dropped) waits for the first call and gets its answer. The call runs in its own task, so a
    /// dropped first request cannot cancel it and let the repeat call the desktop a second time. A
    /// failed call is forgotten, so retrying it with the same key tries again.
    async fn relay_once(self: &Arc<Self>, host: &Arc<Host>, client_id: &str, key: String, method: &str, args: serde_json::Value) -> Reply {
        let mut rx = {
            let mut idem = lock(&self.idempotency);
            idem.prune();
            let id = (client_id.to_string(), key);
            let request = format!("{method}\n{args}");
            match idem.entries.get(&id) {
                // The same key for another call is a client bug; answering the first would hide it.
                Some((_, first, _)) if *first != request => {
                    return Err((422, "idempotency_key_reused".into(), "This Idempotency-Key was used for a different call.".into()));
                }
                Some((_, _, rx)) => {
                    crate::info!("remote call repeated with the same idempotency key; answering the first");
                    rx.clone()
                }
                None => {
                    let (tx, rx) = tokio::sync::watch::channel(None);
                    idem.entries.insert(id.clone(), (std::time::Instant::now(), request, rx.clone()));
                    let (me, host, cid, method) = (self.clone(), host.clone(), client_id.to_string(), method.to_string());
                    tokio::spawn(async move {
                        let r = me.relay(&host, &cid, &method, args).await;
                        if r.is_err() {
                            lock(&me.idempotency).entries.remove(&id);
                        }
                        let _ = tx.send(Some(r));
                    });
                    rx
                }
            }
        };
        match rx.wait_for(Option::is_some).await {
            Ok(r) => r.clone().unwrap_or_else(|| Err((500, "operation_failed".into(), "The remote native operation failed.".into()))),
            Err(_) => Err((503, "host_stopped".into(), "The remote desktop host stopped.".into())),
        }
    }

    async fn relay(&self, host: &Host, client_id: &str, method: &str, args: serde_json::Value) -> Result<Option<Box<serde_json::value::RawValue>>, (u16, String, String)> {
        let r = self.invoke(host, client_id, method, args).await;
        if r.ok {
            Ok(r.value)
        } else {
            let e = r.error.unwrap_or(RemoteError { status: 400, code: "operation_failed".into(), message: "The remote native operation failed.".into() });
            Err((e.status, e.code, e.message))
        }
    }

    /// Phone views (remote-phone.md): the same relayed reads, cut down here instead of on the phone.
    #[allow(clippy::too_many_arguments)]
    async fn handle_phone(&self, host: &Host, client_id: &str, method: &Method, path: &str, headers: &HeaderMap, body: Incoming, origin: &str) -> Routed {
        let brotli = accepts_brotli(headers);
        let fail = |(s, c, m): (u16, String, String)| error(s, &c, &m, Some(origin));
        let value = |raw: Option<Box<serde_json::value::RawValue>>| raw.and_then(|r| serde_json::from_str::<serde_json::Value>(r.get()).ok()).unwrap_or(serde_json::Value::Null);
        let ok = |v: &serde_json::Value| serde_json::to_vec(&serde_json::json!({ "version": 1, "result": v })).unwrap_or_default();
        match (method.as_str(), path) {
            ("POST", "/v1/phone/upload") => upload::handle(&host.phone_uploads_dir(), client_id, headers, body, origin).await,
            ("GET", "/v1/phone/chats") => {
                if headers.contains_key("transfer-encoding") || header(headers, "content-length").is_some_and(|l| l != "0") {
                    return Routed::Drain(body, error(400, "unexpected_body", "This route has no body.", Some(origin)));
                }
                let state = match self.relay(host, client_id, "getState", serde_json::json!([])).await {
                    Ok(v) => value(v),
                    Err(e) => return Routed::Done(fail(e)),
                };
                if !state.get("workspaces").is_some_and(|w| w.is_array()) {
                    return Routed::Done(error(502, "invalid_state", "The desktop state was not readable.", Some(origin)));
                }
                let list = crate::phone::chat_list(&state);
                let etag = format!("\"{}\"", list["etag"].as_str().unwrap_or(""));
                let mut resp = if header(headers, "if-none-match").is_some_and(|m| m.split(',').any(|t| t.trim() == etag)) {
                    let mut r = base_json(304, vec![], Some(origin), false);
                    r.headers_mut().remove("content-type");
                    r
                } else {
                    json_response(200, ok(&list), brotli, origin).await
                };
                if let Ok(v) = HeaderValue::from_str(&etag) {
                    resp.headers_mut().insert("etag", v);
                }
                Routed::Done(resp)
            }
            ("POST", "/v1/phone/transcript") => {
                #[derive(serde::Deserialize)]
                #[serde(deny_unknown_fields, rename_all = "camelCase")]
                struct Input {
                    workspace_id: String,
                    session_id: String,
                    limit: Option<usize>,
                    before: Option<String>,
                }
                let input: Input = match read_input(headers, body).await {
                    Ok(i) => i,
                    Err(r) => return r,
                };
                let t = match self.relay(host, client_id, "getSelectedTranscript", serde_json::json!([])).await {
                    Ok(v) => value(v),
                    Err(e) => return Routed::Done(fail(e)),
                };
                let limit = input.limit.unwrap_or(crate::phone::DEFAULT_PAGE);
                match crate::phone::transcript_page(&t, &input.workspace_id, &input.session_id, limit, input.before.as_deref()) {
                    Ok(page) => Routed::Done(json_response(200, ok(&page), brotli, origin).await),
                    Err(crate::phone::PageError::NotSelected) => Routed::Done(error(409, "not_selected", "Open the chat first (selectSession), then page it.", Some(origin))),
                    Err(crate::phone::PageError::UnknownEntry) => Routed::Done(error(410, "unknown_entry", "That entry is gone; load the newest page again.", Some(origin))),
                }
            }
            ("POST", "/v1/phone/diff") => {
                #[derive(serde::Deserialize)]
                #[serde(deny_unknown_fields, rename_all = "camelCase")]
                struct Input {
                    review_id: String,
                    file_id: String,
                    max_bytes: Option<usize>,
                }
                let input: Input = match read_input(headers, body).await {
                    Ok(i) => i,
                    Err(r) => return r,
                };
                let args = serde_json::json!([{ "reviewId": input.review_id, "fileId": input.file_id }]);
                let mut file = match self.relay(host, client_id, "getReviewFile", args).await {
                    Ok(v) => value(v),
                    Err(e) => return Routed::Done(fail(e)),
                };
                // An issue (stale, unavailable) passes through as the desktop sent it.
                if let Some(patch) = file.get("patch").and_then(|p| p.as_str()).map(str::to_owned) {
                    let max = input.max_bytes.unwrap_or(crate::phone::DEFAULT_DIFF_BYTES);
                    let parsed = tokio::task::spawn_blocking(move || crate::phone::parse_patch(&patch, max)).await.unwrap_or_default();
                    if let Some(o) = file.as_object_mut() {
                        o.remove("patch");
                        o.insert("diff".into(), parsed);
                    }
                }
                Routed::Done(json_response(200, ok(&file), brotli, origin).await)
            }
            ("POST", "/v1/phone/atlas") => {
                #[derive(serde::Deserialize)]
                #[serde(deny_unknown_fields, rename_all = "camelCase")]
                struct Input {
                    workspace_id: String,
                }
                let input: Input = match read_input(headers, body).await {
                    Ok(i) => i,
                    Err(r) => return r,
                };
                let state = match self.relay(host, client_id, "getState", serde_json::json!([])).await {
                    Ok(v) => value(v),
                    Err(e) => return Routed::Done(fail(e)),
                };
                let Some(path) = crate::phone::workspace_path(&state, &input.workspace_id) else {
                    return Routed::Done(error(404, "unknown_workspace", "That project is not open on the PC.", Some(origin)));
                };
                // Scanning is blocking file work; it runs off the async workers and reuses the last scan.
                let built = tokio::task::spawn_blocking(move || {
                    let root = std::path::PathBuf::from(path);
                    crate::atlas::run(&root, None).and_then(|b| std::fs::read_to_string(&b.index).map(|html| (html, b)).map_err(|e| e.to_string()))
                })
                .await;
                match built {
                    Ok(Ok((html, b))) => {
                        let result = serde_json::json!({ "html": html, "files": b.files, "reused": b.reused, "scanMs": b.scan_ms });
                        Routed::Done(json_response(200, ok(&result), brotli, origin).await)
                    }
                    Ok(Err(m)) => Routed::Done(error(500, "atlas_failed", &m, Some(origin))),
                    Err(_) => Routed::Done(error(500, "atlas_failed", "The map could not be built.", Some(origin))),
                }
            }
            _ => Routed::Drain(body, error(404, "not_found", "The remote desktop route was not found.", Some(origin))),
        }
    }
}

type BodyFail = (u16, String, String, Option<Incoming>);

/// A bounded `application/json` object body, with the same rules as /v1/invoke.
async fn read_json_object(headers: &HeaderMap, body: Incoming) -> Result<serde_json::Value, BodyFail> {
    let fail = |s: u16, c: &str, m: &str| Err((s, c.to_string(), m.to_string(), None));
    let ct = header(headers, "content-type").unwrap_or("");
        if ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase() != "application/json" {
            return Err((415, "unsupported_media_type".into(), "Content-Type must be application/json.".into(), Some(body)));
        }
        if let Some(len) = header(headers, "content-length") {
            if !len.bytes().all(|b| b.is_ascii_digit()) || len.parse::<usize>().map_or(true, |n| n > MAX_BODY_BYTES) {
                return Err((413, "body_too_large".into(), "The request body exceeds its size limit.".into(), Some(body)));
            }
        }
        let body = match Limited::new(body, MAX_BODY_BYTES).collect().await {
            Ok(b) => b.to_bytes(),
            Err(_) => return fail(413, "body_too_large", "The request body exceeds its size limit."),
        };
    match serde_json::from_slice(&body) {
        Ok(v @ serde_json::Value::Object(_)) => Ok(v),
        _ => fail(400, "invalid_json", "A JSON object is required."),
    }
}

/// A phone route's typed input; any failure is already the reply.
async fn read_input<T: serde::de::DeserializeOwned>(headers: &HeaderMap, body: Incoming) -> Result<T, Routed> {
    let origin = header(headers, "origin").unwrap_or("").to_string();
    match read_json_object(headers, body).await {
        Ok(v) => serde_json::from_value(v).map_err(|_| Routed::Done(error(400, "invalid_request", "The phone request is invalid.", Some(&origin)))),
        Err((s, c, m, rest)) => Err(match rest {
            Some(b) => Routed::Drain(b, error(s, &c, &m, Some(&origin))),
            None => Routed::Done(error(s, &c, &m, Some(&origin))),
        }),
    }
}

impl Remote {
    async fn handle_events(self: &Arc<Self>, host: &Arc<Host>, client_id: &str, headers: &HeaderMap, origin: &str, kill: Arc<Notify>) -> Response<Body> {
        if !header(headers, "accept").is_some_and(|a| a.split(',').any(|v| v.trim().starts_with("text/event-stream"))) {
            return error(406, "event_stream_required", "Accept: text/event-stream is required.", Some(origin));
        }
        let after = self.resume_point(header(headers, "last-event-id"));
        let Some((stream, resumed)) = self.open_stream(host, client_id, after, kill, false) else {
            return error(429, "too_many_event_streams", "The event-stream limit was reached.", Some(origin));
        };
        let brotli = accepts_brotli(headers);
        let (tx, rx) = mpsc::channel::<(Bytes, usize)>(1);
        // `resumed`: the frames after the client's Last-Event-ID follow, and no baseline.
        let ready = format!("event: ready\ndata: {{\"version\":1,\"resumed\":{resumed}}}\n\n");
        tokio::spawn(write_loop(self.clone(), stream.clone(), tx, brotli, ready));
        self.event_response(stream, rx, brotli, origin)
    }

    /// A Last-Event-ID `<epoch>-<id>` from this host run, as the id to resume after.
    fn resume_point(&self, last_event_id: Option<&str>) -> Option<u64> {
        last_event_id
            .and_then(|v| v.split_once('-'))
            .filter(|(epoch, _)| *epoch == self.epoch)
            .and_then(|(_, id)| id.parse::<u64>().ok())
    }

    /// Registers an event stream for the client (SSE or WebSocket). With every frame after `after`
    /// still logged it resumes there (true); otherwise the current state and transcript are fetched
    /// as its baseline. None: the stream limit is reached.
    fn open_stream(self: &Arc<Self>, host: &Arc<Host>, client_id: &str, after: Option<u64>, kill: Arc<Notify>, socket: bool) -> Option<(Arc<SseStream>, bool)> {
        let mut logs = lock(&self.logs);
        let replay = after.and_then(|a| logs.get(client_id).and_then(|l| l.replay(a)));
        let stream = {
            let mut streams = lock(&self.streams);
            if socket {
                // The phone's older socket is dead or about to be (it reconnected): free its slot now
                // instead of after the read timeout, so a flapping link never hits the limit.
                for old in streams.iter().filter(|s| s.socket && s.client_id == client_id) {
                    old.close();
                    old.kill.notify_one();
                }
            }
            streams.retain(|s| !lock(&s.state).closed);
            let mine = streams.iter().filter(|s| s.client_id == client_id).count();
            if streams.len() >= MAX_SSE_STREAMS || mine >= MAX_SSE_PER_CLIENT {
                return None;
            }
            let queue: VecDeque<SseFrame> = replay.clone().unwrap_or_default().into();
            let s = Arc::new(SseStream {
                client_id: client_id.to_string(),
                state: Mutex::new(StreamState {
                    initializing: replay.is_none(),
                    queued_bytes: queue.iter().map(|f| f.text.len()).sum(),
                    highest_rev: queue.iter().filter_map(|f| f.revision).reduce(f64::max),
                    queue,
                    in_flight: 0,
                    last_sent_rev: None,
                    closed: false,
                }),
                wake: Notify::new(),
                in_body: Arc::new(std::sync::atomic::AtomicUsize::new(0)),
                kill,
                socket,
            });
            streams.push(s.clone());
            s
        };
        let resumed = replay.is_some();
        if let Some(log) = logs.get_mut(client_id) {
            log.seen = std::time::Instant::now();
        }
        drop(logs);
        crate::info!("{} stream opened for {client_id} ({})", if socket { "ws" } else { "sse" }, if resumed { "resumed" } else { "baseline" });
        if resumed {
            stream.wake.notify_one();
            return Some((stream, true));
        }
        // Bootstrap: the current state and transcript go out before anything queued meanwhile.
        let (me, host2, cid, s2) = (self.clone(), host.clone(), client_id.to_string(), stream.clone());
        tokio::spawn(async move {
            let state = me.invoke(&host2, &cid, "getState", serde_json::json!([])).await;
            let transcript = me.invoke(&host2, &cid, "getSelectedTranscript", serde_json::json!([])).await;
            if !state.ok || !transcript.ok {
                s2.abort();
                return;
            }
            let mut frames = vec![];
            // A state only counts when it has a workspaces array (as the TS host checked).
            #[derive(serde::Deserialize)]
            struct Shape {
                workspaces: Option<serde_json::value::Value>,
            }
            let is_state = |raw: &serde_json::value::RawValue| {
                serde_json::from_str::<Shape>(raw.get()).ok().and_then(|s| s.workspaces).is_some_and(|w| w.is_array())
            };
            if let Some(st) = state.value.as_deref().filter(|v| is_state(v)) {
                match wrap_event("stateChanged", "state", st.get()).as_deref().and_then(frame_of) {
                    Some(f) => frames.push(f),
                    None => return s2.abort(),
                }
            }
            let tr = transcript.value.as_deref().map(|v| v.get()).filter(|t| t.trim_start().starts_with('{')).unwrap_or("null");
            match wrap_event("selectedTranscriptChanged", "transcript", tr).as_deref().and_then(frame_of) {
                Some(f) => frames.push(f),
                None => return s2.abort(),
            }
            me.bootstrap(&s2, frames);
        });
        Some((stream, false))
    }

    fn event_response(&self, stream: Arc<SseStream>, rx: mpsc::Receiver<(Bytes, usize)>, brotli: bool, origin: &str) -> Response<Body> {
        let mut resp = Response::new(BoxBody::new(StreamBody::new(Counted { rx, in_body: stream.in_body.clone() })));
        let h = resp.headers_mut();
        h.insert("cache-control", HeaderValue::from_static("no-cache, no-transform"));
        h.insert("connection", HeaderValue::from_static("keep-alive"));
        h.insert("content-type", HeaderValue::from_static("text/event-stream; charset=utf-8"));
        h.insert("x-accel-buffering", HeaderValue::from_static("no"));
        h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
        cors(h, origin);
        if brotli {
            h.insert("content-encoding", HeaderValue::from_static("br"));
            h.insert("vary", HeaderValue::from_static("Origin, Accept-Encoding"));
        }
        resp
    }
}

// ---------- SSE queue (same rules as the TS host) ----------

/// An SSE frame from an event's raw JSON: only `type` and `state.revision` are read.
fn frame_of(event: &serde_json::value::RawValue) -> Option<SseFrame> {
    #[derive(serde::Deserialize)]
    struct Revision {
        revision: Option<f64>,
    }
    #[derive(serde::Deserialize)]
    struct Head<'a> {
        #[serde(rename = "type", borrow)]
        ty: std::borrow::Cow<'a, str>,
        state: Option<Revision>,
    }
    let json = event.get();
    let head: Head = serde_json::from_str(json).ok()?;
    let ty = head.ty.as_ref();
    if !matches!(
        ty,
        "stateChanged" | "statePatch" | "sessionTranscriptDelta" | "selectedTranscriptChanged" | "terminalData" | "terminalExit" | "terminalError"
    ) {
        return None;
    }
    let mut text = String::with_capacity(json.len() + ty.len() + 16);
    text.push_str("event: ");
    text.push_str(ty);
    text.push_str("\ndata: ");
    text.push_str(json);
    text.push_str("\n\n");
    if text.len() > MAX_RESPONSE_BYTES {
        return None;
    }
    let is_state = ty == "stateChanged";
    let revision = if is_state { head.state.and_then(|s| s.revision) } else { None };
    Some(SseFrame { is_state, text: Arc::new(text), revision, id: 0 })
}

/// `{"type":..,"<key>":<raw>}` without re-encoding the raw part.
fn wrap_event(ty: &str, key: &str, raw: &str) -> Option<Box<serde_json::value::RawValue>> {
    serde_json::value::RawValue::from_string(format!("{{\"type\":\"{ty}\",\"{key}\":{raw}}}")).ok()
}

fn enqueue(s: &SseStream, f: SseFrame) {
    let mut st = lock(&s.state);
    if st.closed {
        return;
    }
    if f.is_state {
        if let (Some(prev), Some(rev)) = (st.highest_rev, f.revision) {
            if rev <= prev {
                return;
            }
        }
        st.highest_rev = f.revision.or(st.highest_rev);
    }
    // A queued snapshot is replaced by a newer one instead of piling up.
    let replace = f.is_state && st.queue.back().is_some_and(|t| t.is_state);
    let replaced = if replace { st.queue.back().map_or(0, |t| t.text.len()) } else { 0 };
    let next_bytes = st.queued_bytes - replaced + f.text.len();
    let next_count = st.queue.len() + usize::from(!replace);
    let elsewhere = st.in_flight + s.in_body.load(Ordering::SeqCst);
    if std::env::var_os("PEGASUS_REMOTE_TRACE").is_some() {
        crate::info!("sse enqueue: queued {} in_flight {} in_body {} next {}", st.queued_bytes, st.in_flight, s.in_body.load(Ordering::SeqCst), f.text.len());
    }
    if elsewhere + next_bytes > MAX_SSE_BUFFER_BYTES || next_count > MAX_SSE_QUEUED_FRAMES {
        drop(st);
        s.abort();
        return;
    }
    if replace {
        *st.queue.back_mut().expect("non-empty") = f;
    } else {
        st.queue.push_back(f);
    }
    st.queued_bytes = next_bytes;
    drop(st);
    s.wake.notify_one();
}

struct Encoder(Option<brotli::CompressorWriter<Vec<u8>>>);

impl Encoder {
    fn new(brotli_on: bool) -> Self {
        Encoder(brotli_on.then(|| {
            let params = brotli::enc::BrotliEncoderParams {
                quality: 4,
                lgwin: 24,
                mode: brotli::enc::backward_references::BrotliEncoderMode::BROTLI_MODE_TEXT,
                ..Default::default()
            };
            brotli::CompressorWriter::with_params(Vec::new(), 64 * 1024, &params)
        }))
    }
    fn encode(&mut self, text: &str) -> Bytes {
        use std::io::Write;
        match &mut self.0 {
            None => Bytes::copy_from_slice(text.as_bytes()),
            Some(w) => {
                let _ = w.write_all(text.as_bytes());
                let _ = w.flush();
                Bytes::from(std::mem::take(w.get_mut()))
            }
        }
    }
}

/// The next frame to write, skipping snapshots older than one already sent; it counts as in flight.
fn take_next(st: &mut StreamState) -> Option<SseFrame> {
    if st.initializing {
        return None;
    }
    while let Some(f) = st.queue.pop_front() {
        st.queued_bytes -= f.text.len();
        if f.is_state && matches!((st.last_sent_rev, f.revision), (Some(last), Some(r)) if r <= last) {
            continue;
        }
        if f.is_state {
            st.last_sent_rev = f.revision;
        }
        st.in_flight = f.text.len();
        return Some(f);
    }
    None
}

/// Resolves once the stream is marked closed (byte cap, provider stop).
async fn closed_signal(s: &SseStream) {
    loop {
        if lock(&s.state).closed {
            return;
        }
        s.wake.notified().await;
    }
}

async fn write_loop(remote: Arc<Remote>, s: Arc<SseStream>, tx: mpsc::Sender<(Bytes, usize)>, brotli_on: bool, ready: String) {
    let mut enc = Encoder::new(brotli_on);
    let done = AtomicBool::new(false);
    let in_body = s.in_body.clone();
    let send = |bytes: Bytes, raw: usize| {
        in_body.fetch_add(raw, Ordering::SeqCst);
        tx.send((bytes, raw))
    };
    if send(enc.encode(&ready), ready.len()).await.is_err() {
        done.store(true, Ordering::Relaxed);
    }
    while !done.load(Ordering::Relaxed) {
        let next = {
            let mut st = lock(&s.state);
            if st.closed {
                break;
            }
            take_next(&mut st)
        };
        match next {
            Some(f) => {
                let bytes = enc.encode(&format!("id: {}-{}\n{}", remote.epoch, f.id, f.text));
                // A paused client blocks here; closing it (byte cap) or its disconnect ends the wait.
                // The frame counts as pending (in_flight) until the body channel has taken it.
                tokio::select! {
                    r = send(bytes, f.text.len()) => if r.is_err() { break },
                    _ = tx.closed() => break,
                    _ = closed_signal(&s) => break,
                }
                lock(&s.state).in_flight = 0;
            }
            None => {
                tokio::select! {
                    _ = s.wake.notified() => {}
                    // hyper dropped the body: the client went away; free its slot now.
                    _ = tx.closed() => break,
                    _ = tokio::time::sleep(HEARTBEAT) => {
                        let idle = { let st = lock(&s.state); !st.initializing && st.queue.is_empty() };
                        let beat = ": keep-alive\n\n";
                        if idle && send(enc.encode(beat), beat.len()).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
    }
    s.close();
    lock(&remote.streams).retain(|x| !Arc::ptr_eq(x, &s));
    remote.touch(&s.client_id);
}

/// The SSE body: frames from the writer task; each one taken by hyper stops counting as pending.
struct Counted {
    rx: mpsc::Receiver<(Bytes, usize)>,
    in_body: Arc<std::sync::atomic::AtomicUsize>,
}

impl tokio_stream::Stream for Counted {
    type Item = Result<Frame<Bytes>, Infallible>;
    fn poll_next(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<Option<Self::Item>> {
        self.rx.poll_recv(cx).map(|item| {
            item.map(|(bytes, raw)| {
                self.in_body.fetch_sub(raw, Ordering::SeqCst);
                Ok(Frame::data(bytes))
            })
        })
    }
}

// ---------- helpers ----------

enum Routed {
    Done(Response<Body>),
    /// Reply after reading and discarding the request body, so the client's upload is not reset.
    Drain(Incoming, Response<Body>),
}

/// Read and discard a request body (bounded in size and time) before an early error reply.
async fn drain(mut body: Incoming) {
    let mut seen = 0usize;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while let Ok(Some(frame)) = tokio::time::timeout_at(deadline, body.frame()).await {
        match frame {
            Ok(f) => {
                seen += f.data_ref().map_or(0, |d| d.len());
                if seen > 2 * MAX_BODY_BYTES {
                    return;
                }
            }
            Err(_) => return,
        }
    }
}

fn header<'a>(h: &'a HeaderMap, name: &str) -> Option<&'a str> {
    h.get(name).and_then(|v| v.to_str().ok())
}

fn accepts_brotli(h: &HeaderMap) -> bool {
    header(h, "accept-encoding").is_some_and(|v| v.split(',').any(|p| p.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("br")))
}

fn authenticate(h: &HeaderMap, clients: &HashMap<String, String>) -> Option<String> {
    let raw = header(h, "authorization")?;
    let token = raw.strip_prefix("Bearer ")?;
    let ok = (32..=256).contains(&token.len()) && token.bytes().all(|b| b.is_ascii_alphanumeric() || b"._~-".contains(&b));
    let digest = crate::review::digest(token.as_bytes());
    // Compare against every client so timing does not reveal which digest matched.
    let mut found = None;
    for (d, id) in clients {
        let equal = d.len() == digest.len() && d.bytes().zip(digest.bytes()).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0;
        if equal && ok {
            found = Some(id.clone());
        }
    }
    found
}

fn cors(h: &mut HeaderMap, origin: &str) {
    if origin.is_empty() {
        return;
    }
    if let Ok(v) = HeaderValue::from_str(origin) {
        h.insert("access-control-allow-origin", v);
        h.insert("vary", HeaderValue::from_static("Origin"));
    }
}

fn base_json(status: u16, body: Vec<u8>, origin: Option<&str>, br: bool) -> Response<Body> {
    let mut resp = Response::new(BoxBody::new(Full::new(Bytes::from(body))));
    *resp.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let h = resp.headers_mut();
    h.insert("cache-control", HeaderValue::from_static("no-store"));
    h.insert("content-type", HeaderValue::from_static("application/json; charset=utf-8"));
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    if let Some(o) = origin {
        cors(h, o);
    }
    if br {
        h.insert("content-encoding", HeaderValue::from_static("br"));
        h.insert("vary", HeaderValue::from_static("Origin, Accept-Encoding"));
    }
    resp
}

fn error(status: u16, code: &str, message: &str, origin: Option<&str>) -> Response<Body> {
    // Every refused remote request is logged: a client that silently fails to connect is otherwise opaque.
    crate::info!("remote request refused: {status} {code}");
    let body = serde_json::to_vec(&serde_json::json!({ "version": 1, "error": { "code": code, "message": message } })).unwrap_or_default();
    base_json(status, body, origin, false)
}

async fn json_response(status: u16, body: Vec<u8>, brotli_ok: bool, origin: &str) -> Response<Body> {
    if body.len() > MAX_RESPONSE_BYTES {
        return error(413, "response_too_large", "The remote response exceeds its size limit.", Some(origin));
    }
    if !brotli_ok || body.len() < MIN_COMPRESSED_BYTES {
        return base_json(status, body, Some(origin), false);
    }
    let encoded = tokio::task::spawn_blocking(move || {
        let mut out = Vec::new();
        let params = brotli::enc::BrotliEncoderParams {
            quality: 5,
            mode: brotli::enc::backward_references::BrotliEncoderMode::BROTLI_MODE_TEXT,
            size_hint: body.len(),
            ..Default::default()
        };
        let _ = brotli::BrotliCompress(&mut &body[..], &mut out, &params);
        out
    })
    .await
    .unwrap_or_default();
    base_json(status, encoded, Some(origin), true)
}
