//! `auth.json` credentials and OAuth refresh, compatible with pi's `AuthStorage` (`proper-lockfile` lock,
//! `JSON.stringify(_, null, 2)` rewrite that keeps every other provider's entry untouched).
//! Tokens never appear in `Debug` output or in error text.

use std::fmt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use super::{now_ms, num, obj, s, str_at};
use crate::session::Value;

const MIN_VALIDITY_MS: f64 = 5.0 * 60.0 * 1000.0;
const LOCK_STALE: Duration = Duration::from_secs(30);
const REFRESH_TIMEOUT: Duration = Duration::from_secs(15);
pub const ANTHROPIC_TOKEN_URL: &str = "https://platform.claude.com/v1/oauth/token";
// pi-ai ships this public client id base64-encoded in `auth/oauth/anthropic.ts`.
const ANTHROPIC_CLIENT_ID: &str = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

#[derive(Clone, PartialEq)]
pub enum Credential {
    OAuth { access: String, refresh: String, expires: f64 },
    ApiKey { key: Option<String>, env: Vec<(String, String)> },
}

impl fmt::Debug for Credential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Credential::OAuth { expires, .. } => write!(f, "Credential::OAuth {{ expires: {expires}, .. }}"),
            Credential::ApiKey { .. } => f.write_str("Credential::ApiKey { .. }"),
        }
    }
}

#[derive(Debug)]
pub enum AuthError {
    Io(String),
    Invalid(String),
    Lock,
    Refresh(String),
    Unsupported(String),
}

impl fmt::Display for AuthError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AuthError::Io(m) | AuthError::Invalid(m) | AuthError::Refresh(m) | AuthError::Unsupported(m) => f.write_str(m),
            AuthError::Lock => f.write_str("Could not lock auth.json"),
        }
    }
}

impl std::error::Error for AuthError {}

fn io(what: &str, e: &std::io::Error) -> AuthError {
    AuthError::Io(format!("{what}: {}", e.kind()))
}

pub struct AuthStore {
    path: PathBuf,
}

struct LockGuard(PathBuf);

impl Drop for LockGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir(&self.0);
    }
}

fn parse_credential(provider: &str, v: &Value) -> Result<Credential, AuthError> {
    let invalid = || AuthError::Invalid(format!("Invalid auth.json credential for provider \"{provider}\""));
    match str_at(v, "type") {
        Some("api_key") => {
            let key = match v.get("key") {
                None | Some(Value::Null) => None,
                Some(Value::String(k)) => Some(k.clone()),
                Some(_) => return Err(invalid()),
            };
            let env = match v.get("env") {
                None | Some(Value::Null) => Vec::new(),
                Some(Value::Object(fields)) => fields.iter().map(|(k, val)| val.as_str().map(|t| (k.clone(), t.to_owned())).ok_or_else(invalid)).collect::<Result<_, _>>()?,
                Some(_) => return Err(invalid()),
            };
            Ok(Credential::ApiKey { key, env })
        }
        Some("oauth") => match (str_at(v, "access"), str_at(v, "refresh"), v.get("expires").and_then(Value::as_f64)) {
            (Some(access), Some(refresh), Some(expires)) if expires.is_finite() => Ok(Credential::OAuth { access: access.to_owned(), refresh: refresh.to_owned(), expires }),
            _ => Err(invalid()),
        },
        _ => Err(invalid()),
    }
}

impl AuthStore {
    pub fn new(path: impl Into<PathBuf>) -> AuthStore {
        AuthStore { path: path.into() }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn lock_dir(&self) -> PathBuf {
        let mut name = self.path.as_os_str().to_owned();
        name.push(".lock");
        PathBuf::from(name)
    }

    fn read_value(&self) -> Result<Value, AuthError> {
        let text = match std::fs::read_to_string(&self.path) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(obj([])),
            Err(e) => return Err(io("Failed to read auth.json", &e)),
        };
        let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
        if text.trim().is_empty() {
            return Ok(obj([]));
        }
        match Value::parse(text) {
            Ok(v @ Value::Object(_)) => Ok(v),
            _ => Err(AuthError::Invalid("Invalid auth.json: expected an object".into())),
        }
    }

    pub fn read(&self, provider: &str) -> Result<Option<Credential>, AuthError> {
        self.read_value()?.get(provider).map(|v| parse_credential(provider, v)).transpose()
    }

    /// proper-lockfile compatible: `<file>.lock` is a directory; one older than 30 s is stale and taken over.
    async fn lock(&self) -> Result<LockGuard, AuthError> {
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| io("Failed to create the auth.json folder", &e))?;
        }
        if !self.path.exists() {
            std::fs::write(&self.path, "{}").map_err(|e| io("Failed to create auth.json", &e))?;
        }
        let lock = self.lock_dir();
        let deadline = std::time::Instant::now() + LOCK_STALE;
        let mut attempt = 0u32;
        loop {
            match std::fs::create_dir(&lock) {
                Ok(()) => return Ok(LockGuard(lock)),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists || e.kind() == std::io::ErrorKind::PermissionDenied => {
                    let stale = std::fs::metadata(&lock).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_some_and(|age| age > LOCK_STALE);
                    if stale {
                        let _ = std::fs::remove_dir(&lock);
                        continue;
                    }
                    if std::time::Instant::now() >= deadline {
                        return Err(AuthError::Lock);
                    }
                    tokio::time::sleep(Duration::from_millis((10u64 << attempt.min(7)).min(1000))).await;
                    attempt += 1;
                }
                Err(e) => return Err(io("Failed to lock auth.json", &e)),
            }
        }
    }

    /// Replaces one provider's entry under the lock, rewriting the file like pi does.
    pub async fn modify<F, Fut>(&self, provider: &str, f: F) -> Result<Option<Credential>, AuthError>
    where
        F: FnOnce(Option<Credential>) -> Fut,
        Fut: std::future::Future<Output = Result<Option<Value>, AuthError>>,
    {
        let _guard = self.lock().await?;
        let mut data = self.read_value()?;
        let current = data.get(provider).map(|v| parse_credential(provider, v)).transpose()?;
        let Some(next) = f(current.clone()).await? else { return Ok(current) };
        let parsed = parse_credential(provider, &next)?;
        data.set(provider, next);
        write_private(&self.path, &data.to_js_pretty())?;
        Ok(Some(parsed))
    }
}

fn write_private(path: &Path, text: &str) -> Result<(), AuthError> {
    use std::io::Write;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
    let mut file = opts.open(path).map_err(|e| io("Failed to write auth.json", &e))?;
    file.write_all(text.as_bytes()).map_err(|e| io("Failed to write auth.json", &e))
}

#[derive(Clone)]
pub struct OAuthEndpoint {
    pub token_url: String,
    pub client_id: String,
}

impl OAuthEndpoint {
    pub fn anthropic() -> OAuthEndpoint {
        OAuthEndpoint { token_url: ANTHROPIC_TOKEN_URL.to_owned(), client_id: ANTHROPIC_CLIENT_ID.to_owned() }
    }

    async fn refresh(&self, http: &reqwest::Client, refresh_token: &str) -> Result<Value, AuthError> {
        let body = obj([("grant_type", s("refresh_token")), ("client_id", s(self.client_id.as_str())), ("refresh_token", s(refresh_token))]).to_js_string();
        let failed = |why: &str| AuthError::Refresh(format!("OAuth refresh failed for anthropic: {why}"));
        let request = http
            .post(&self.token_url)
            .header("content-type", "application/json")
            .header("accept", "application/json")
            .body(body)
            .timeout(REFRESH_TIMEOUT)
            .send();
        let response = request.await.map_err(|e| failed(if e.is_timeout() { "request timed out" } else { "request failed" }))?;
        let status = response.status();
        let text = response.text().await.map_err(|_| failed("unreadable response"))?;
        if !status.is_success() {
            return Err(failed(&format!("HTTP {}", status.as_u16())));
        }
        let data = Value::parse(&text).map_err(|_| failed("invalid JSON"))?;
        let (Some(access), Some(refresh), Some(expires_in)) = (str_at(&data, "access_token"), str_at(&data, "refresh_token"), data.get("expires_in").and_then(Value::as_f64)) else {
            return Err(failed("incomplete token response"));
        };
        Ok(obj([("type", s("oauth")), ("refresh", s(refresh)), ("access", s(access)), ("expires", num(now_ms() + expires_in * 1000.0 - MIN_VALIDITY_MS))]))
    }
}

#[derive(Clone)]
pub struct Resolved {
    pub api_key: Option<String>,
    pub headers: Vec<(String, Option<String>)>,
    pub env: Vec<(String, String)>,
    pub oauth: bool,
}

impl fmt::Debug for Resolved {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "Resolved {{ oauth: {}, .. }}", self.oauth)
    }
}

fn resolve_config_value(config: &str, env: &[(String, String)]) -> Result<Option<String>, AuthError> {
    if config.starts_with('!') {
        return Err(AuthError::Unsupported("auth.json key commands (\"!cmd\") are not supported by the Rust provider yet".into()));
    }
    let lookup = |name: &str| env.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone()).filter(|v| !v.is_empty()).or_else(|| std::env::var(name).ok().filter(|v| !v.is_empty()));
    let bytes = config.as_bytes();
    let (mut out, mut i) = (String::new(), 0);
    while i < config.len() {
        let Some(dollar) = config[i..].find('$').map(|d| d + i) else {
            out.push_str(&config[i..]);
            break;
        };
        out.push_str(&config[i..dollar]);
        match bytes.get(dollar + 1) {
            Some(b'$' | b'!') => {
                out.push(bytes[dollar + 1] as char);
                i = dollar + 2;
            }
            Some(b'{') => match config[dollar + 2..].find('}') {
                Some(end) => {
                    let name = &config[dollar + 2..dollar + 2 + end];
                    if !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') && !name.as_bytes()[0].is_ascii_digit() {
                        match lookup(name) {
                            Some(v) => out.push_str(&v),
                            None => return Ok(None),
                        }
                    } else {
                        out.push_str(&config[dollar..dollar + 3 + end]);
                    }
                    i = dollar + 3 + end;
                }
                None => {
                    out.push('$');
                    i = dollar + 1;
                }
            },
            _ => {
                let name: String = config[dollar + 1..].chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
                if name.is_empty() || name.as_bytes()[0].is_ascii_digit() {
                    out.push('$');
                    i = dollar + 1;
                } else {
                    match lookup(&name) {
                        Some(v) => out.push_str(&v),
                        None => return Ok(None),
                    }
                    i = dollar + 1 + name.len();
                }
            }
        }
    }
    Ok(Some(out))
}

/// A stored credential owns the provider; environment variables apply only when nothing is stored.
pub struct AnthropicAuth {
    pub store: AuthStore,
    pub endpoint: OAuthEndpoint,
    pub http: reqwest::Client,
    pub env: Vec<(String, String)>,
}

impl AnthropicAuth {
    pub fn new(store: AuthStore, http: reqwest::Client) -> AnthropicAuth {
        AnthropicAuth { store, endpoint: OAuthEndpoint::anthropic(), http, env: Vec::new() }
    }

    fn env_value(&self, name: &str) -> Option<String> {
        self.env.iter().find(|(k, _)| k == name).map(|(_, v)| v.clone()).filter(|v| !v.is_empty()).or_else(|| std::env::var(name).ok().filter(|v| !v.is_empty()))
    }

    /// Refreshes under the lock when `needs_refresh` still holds for what is stored now (another process may have won).
    async fn refresh_locked(&self, needs_refresh: impl Fn(&Credential) -> bool) -> Result<Option<Credential>, AuthError> {
        let endpoint = self.endpoint.clone();
        let http = self.http.clone();
        self.store
            .modify("anthropic", |current| async move {
                let Some(Credential::OAuth { refresh, .. }) = current.as_ref().filter(|c| matches!(c, Credential::OAuth { .. })) else { return Ok(None) };
                if !needs_refresh(current.as_ref().unwrap_or(&Credential::ApiKey { key: None, env: Vec::new() })) {
                    return Ok(None);
                }
                endpoint.refresh(&http, refresh).await.map(Some)
            })
            .await
    }

    pub async fn resolve(&self) -> Result<Resolved, AuthError> {
        let stored = self.store.read("anthropic")?;
        match stored {
            Some(Credential::OAuth { access, expires, .. }) => {
                let expires_soon = |e: f64| now_ms() + MIN_VALIDITY_MS >= e;
                let access = if expires_soon(expires) {
                    match self.refresh_locked(|c| matches!(c, Credential::OAuth { expires, .. } if expires_soon(*expires))).await? {
                        Some(Credential::OAuth { access, .. }) => access,
                        _ => return Err(AuthError::Refresh("OAuth credential for anthropic was removed".into())),
                    }
                } else {
                    access
                };
                Ok(Resolved { api_key: Some(access), headers: Vec::new(), env: Vec::new(), oauth: true })
            }
            Some(Credential::ApiKey { key, env }) => {
                let key = key.filter(|k| !k.is_empty()).map(|k| resolve_config_value(&k, &env)).transpose()?.flatten();
                match key {
                    Some(k) => Ok(Resolved { api_key: Some(k), headers: Vec::new(), env, oauth: false }),
                    None => self.env_credentials(env),
                }
            }
            None => self.env_credentials(Vec::new()),
        }
    }

    fn env_credentials(&self, env: Vec<(String, String)>) -> Result<Resolved, AuthError> {
        if let Some(token) = self.env_value("ANTHROPIC_AUTH_TOKEN") {
            return Ok(Resolved { api_key: None, headers: vec![("Authorization".into(), Some(format!("Bearer {token}")))], env, oauth: false });
        }
        for name in ["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"] {
            if let Some(key) = self.env_value(name) {
                return Ok(Resolved { api_key: Some(key), headers: Vec::new(), env, oauth: false });
            }
        }
        Err(AuthError::Invalid("No API key for provider: anthropic".into()))
    }

    /// After a 401 for `rejected`: another process may already have stored a newer token, else refresh now.
    pub async fn refresh_after_rejection(&self, rejected: &str) -> Result<Option<String>, AuthError> {
        let rejected = rejected.to_owned();
        match self.refresh_locked(move |c| matches!(c, Credential::OAuth { access, .. } if *access == rejected)).await? {
            Some(Credential::OAuth { access, .. }) => Ok(Some(access)),
            _ => Ok(None),
        }
    }

    pub fn has_oauth_credential(&self) -> bool {
        matches!(self.store.read("anthropic"), Ok(Some(Credential::OAuth { .. })))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_values_follow_pi_templates() {
        let env = vec![("A".to_owned(), "va".to_owned())];
        assert_eq!(resolve_config_value("plain", &env).unwrap().as_deref(), Some("plain"));
        assert_eq!(resolve_config_value("$A-${A}", &env).unwrap().as_deref(), Some("va-va"));
        assert_eq!(resolve_config_value("$$A $!x ${NOPE_NOT_SET_1}", &env).unwrap(), None);
        assert_eq!(resolve_config_value("cost $5 ${x y}", &env).unwrap().as_deref(), Some("cost $5 ${x y}"));
        assert!(matches!(resolve_config_value("!echo hi", &env), Err(AuthError::Unsupported(_))));
    }

    #[test]
    fn debug_output_never_shows_tokens() {
        let c = Credential::OAuth { access: "sk-ant-oat-SECRET".into(), refresh: "REFRESH-SECRET".into(), expires: 5.0 };
        let text = format!("{c:?} {:?}", Resolved { api_key: Some("sk-SECRET".into()), headers: vec![], env: vec![], oauth: true });
        assert!(!text.contains("SECRET"));
    }

    #[test]
    fn rejects_malformed_credentials() {
        let v = Value::parse(r#"{"type":"oauth","access":"a","refresh":"r"}"#).unwrap();
        assert!(matches!(parse_credential("anthropic", &v), Err(AuthError::Invalid(_))));
    }
}
