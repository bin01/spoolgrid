//! `spoolgrid-agent enroll` end to end: the real binary against an in-process
//! mock of the control plane's `POST /v1/pairing-codes/claim`.

use std::net::SocketAddr;
use std::path::Path;
use std::process::Output;
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use spoolgrid_agent::config::AgentConfig;
use spoolgrid_agent::enroll::{claim_pairing_code, ClaimRequest, EnrollError};
use spoolgrid_agent::protocol::LocationHint;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

const API_KEY: &str = "sg_live_0123456789abcdef0123456789abcdef";

#[derive(Debug, Clone)]
struct Claim {
    method: String,
    target: String,
    content_type: Option<String>,
    body: Value,
}

/// A control plane that answers every request with one canned response and
/// records what it was sent.
struct MockControl {
    addr: SocketAddr,
    claims: Arc<Mutex<Vec<Claim>>>,
    task: JoinHandle<()>,
}

impl Drop for MockControl {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl MockControl {
    async fn start(status: u16, response: Value) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let claims = Arc::new(Mutex::new(Vec::new()));
        let seen = claims.clone();
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { return };
                let seen = seen.clone();
                let payload = response.to_string();
                tokio::spawn(async move {
                    // Read the head, then exactly Content-Length body bytes.
                    let mut buf = Vec::new();
                    let mut chunk = [0u8; 4096];
                    let head_end = loop {
                        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            break i + 4;
                        }
                        match stream.read(&mut chunk).await {
                            Ok(n) if n > 0 => buf.extend_from_slice(&chunk[..n]),
                            _ => return,
                        }
                    };
                    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
                    let mut lines = head.split("\r\n");
                    let mut request_line = lines.next().unwrap_or_default().split_whitespace();
                    let method = request_line.next().unwrap_or_default().to_string();
                    let target = request_line.next().unwrap_or_default().to_string();
                    let header = |name: &str| {
                        head.split("\r\n").skip(1).find_map(|line| {
                            let (k, v) = line.split_once(':')?;
                            k.trim().eq_ignore_ascii_case(name).then(|| v.trim().to_string())
                        })
                    };
                    let length: usize = header("content-length").and_then(|v| v.parse().ok()).unwrap_or(0);
                    while buf.len() < head_end + length {
                        match stream.read(&mut chunk).await {
                            Ok(n) if n > 0 => buf.extend_from_slice(&chunk[..n]),
                            _ => return,
                        }
                    }
                    let body = serde_json::from_slice(&buf[head_end..head_end + length]).unwrap_or(Value::Null);
                    seen.lock().unwrap().push(Claim {
                        method,
                        target,
                        content_type: header("content-type"),
                        body,
                    });
                    let reply = format!(
                        "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                        payload.len()
                    );
                    let _ = stream.write_all(reply.as_bytes()).await;
                    let _ = stream.shutdown().await;
                });
            }
        });
        Self { addr, claims, task }
    }

    fn origin(&self) -> String {
        format!("http://{}", self.addr)
    }

    fn claims(&self) -> Vec<Claim> {
        self.claims.lock().unwrap().clone()
    }
}

fn claim_response() -> Value {
    json!({
        "agent_id": "agent-pack-07",
        "api_key": API_KEY,
        "key_id": "key_0011223344556677",
        "relay_url": "ws://127.0.0.1:8787",
        "location_id": "wh-memphis",
        "location_hint": "wnam",
        "station_id": "pack-07",
    })
}

/// Runs the real `spoolgrid-agent` binary with a clean enrollment environment.
async fn agent(args: &[&str]) -> Output {
    tokio::process::Command::new(env!("CARGO_BIN_EXE_spoolgrid-agent"))
        .args(args)
        .env_remove("SPOOLGRID_API_KEY")
        .env_remove("SPOOLGRID_CONTROL_URL")
        .env("HOSTNAME", "PACK-07.warehouse.lan")
        .output()
        .await
        .expect("spoolgrid-agent binary runs")
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn path_str(path: &Path) -> &str {
    path.to_str().unwrap()
}

#[tokio::test]
async fn enroll_pair_claims_the_code_and_writes_a_valid_config() {
    let control = MockControl::start(200, claim_response()).await;
    let dir = tempfile::tempdir().unwrap();
    let config_path = dir.path().join("station").join("spoolgrid.toml");

    // Typed the way an operator reads it off a screen.
    let output = agent(&[
        "enroll", "--pair", "k7p 492", "--control", &control.origin(), "--config", path_str(&config_path),
    ])
    .await;
    let (stdout, stderr) = (text(&output.stdout), text(&output.stderr));
    assert!(output.status.success(), "stdout: {stdout}\nstderr: {stderr}");

    let claims = control.claims();
    assert_eq!(claims.len(), 1, "the code is claimed exactly once");
    let claim = &claims[0];
    assert_eq!((claim.method.as_str(), claim.target.as_str()), ("POST", "/v1/pairing-codes/claim"));
    assert_eq!(claim.content_type.as_deref(), Some("application/json"));
    assert_eq!(
        claim.body,
        json!({ "code": "K7P-492", "hostname": "PACK-07", "os": std::env::consts::OS })
    );

    // `load` parses and validates: this is a config `run` will accept.
    let config = AgentConfig::load(&config_path).unwrap();
    assert_eq!(config.api_key, API_KEY);
    assert_eq!(config.relay_url, "ws://127.0.0.1:8787");
    assert_eq!(config.location_id, "wh-memphis");
    assert_eq!(config.location_hint, LocationHint::Wnam);
    assert_eq!(config.station_id, "pack-07");
    assert_eq!(config.agent_id, "agent-pack-07");
    assert!(config.discover_os_printers);
    assert!(config.printers.is_empty());

    let raw = std::fs::read_to_string(&config_path).unwrap();
    assert!(raw.contains(r#"location_hint = "wnam""#), "{raw}");
    assert!(!raw.contains("key_id"), "unknown response fields are not persisted: {raw}");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&config_path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600, "config holds the API key");
    }

    assert!(stdout.contains("Paired K7P-492"), "{stdout}");
    assert!(stdout.contains("wh-memphis (wnam)") && stdout.contains("pack-07"), "{stdout}");
    assert!(!stdout.contains(API_KEY) && !stderr.contains(API_KEY), "the key is never printed");
    assert!(!stderr.contains("plain HTTP"), "loopback pairing needs no warning: {stderr}");
}

#[tokio::test]
async fn enroll_pair_preserves_printers_and_sends_an_explicit_agent_id() {
    let control = MockControl::start(200, claim_response()).await;
    let dir = tempfile::tempdir().unwrap();
    let config_path = dir.path().join("spoolgrid.toml");
    std::fs::write(
        &config_path,
        r#"
relay_url = "wss://old-relay.example.com"
api_key = "old-key"
location_id = "wh-old"
station_id = "pack-01"
agent_id = "agent-old"
discover_os_printers = false

[scales]
enabled = true

[[printers]]
name = "Zebra ZD421 Bench 1"
host = "10.0.4.21"
dpi = 300
"#,
    )
    .unwrap();

    let output = agent(&[
        "enroll", "--pair", "K7P-492", "--control", &format!("{}/", control.origin()),
        "--agent-id", "agent-pack-07", "--config", path_str(&config_path),
    ])
    .await;
    assert!(output.status.success(), "{}", text(&output.stderr));
    assert!(text(&output.stdout).contains("Updated"));
    assert_eq!(control.claims()[0].body["agent_id"], "agent-pack-07");

    let config = AgentConfig::load(&config_path).unwrap();
    assert_eq!((config.api_key.as_str(), config.location_id.as_str()), (API_KEY, "wh-memphis"));
    assert_eq!(config.relay_url, "ws://127.0.0.1:8787");
    assert!(!config.discover_os_printers, "re-enrolling keeps OS discovery off");
    assert!(config.scales.enabled);
    assert_eq!(config.printers.len(), 1);
    assert_eq!((config.printers[0].host.as_str(), config.printers[0].dpi), ("10.0.4.21", 300));
}

#[tokio::test]
async fn enroll_pair_reports_rejections_and_writes_nothing() {
    let control = MockControl::start(
        409,
        json!({ "error": { "code": "INVALID_REQUEST", "message": "This pairing code has already been used." } }),
    )
    .await;
    let dir = tempfile::tempdir().unwrap();
    let config_path = dir.path().join("spoolgrid.toml");
    let config = path_str(&config_path);

    let output = agent(&["enroll", "--pair", "K7P-492", "--control", &control.origin(), "--config", config]).await;
    assert!(!output.status.success());
    let stderr = text(&output.stderr);
    assert!(stderr.contains("HTTP 409") && stderr.contains("already been used"), "{stderr}");
    assert!(!config_path.exists(), "no config is written for a failed claim");

    // A malformed code and a bad control URL fail before any request is made.
    let malformed = agent(&["enroll", "--pair", "nope", "--control", &control.origin(), "--config", config]).await;
    assert!(!malformed.status.success());
    assert!(text(&malformed.stderr).contains("not a pairing code"));
    let bad_url = agent(&["enroll", "--pair", "K7P-492", "--control", "ws://127.0.0.1:1", "--config", config]).await;
    assert!(text(&bad_url.stderr).contains("http:// or https://"));
    assert_eq!(control.claims().len(), 1);

    // An existing config that cannot be parsed stops enrollment before the
    // single-use code is spent.
    std::fs::write(&config_path, "relay_url = 1").unwrap();
    let broken = agent(&["enroll", "--pair", "K7P-492", "--control", &control.origin(), "--config", config]).await;
    assert!(text(&broken.stderr).contains("is invalid"));
    assert_eq!(control.claims().len(), 1, "the code was not spent");

    // CLI contract: --pair needs --control and excludes the manual flags.
    let no_control = agent(&["enroll", "--pair", "K7P-492", "--config", config]).await;
    assert!(text(&no_control.stderr).contains("--control"));
    let mixed = agent(&[
        "enroll", "--pair", "K7P-492", "--control", &control.origin(), "--relay", "ws://127.0.0.1:8787",
    ])
    .await;
    assert!(text(&mixed.stderr).contains("cannot be used with"));

    // A response missing required fields is an error, not a half-written config.
    let partial = MockControl::start(200, json!({ "agent_id": "a", "api_key": API_KEY })).await;
    let err = claim_pairing_code(
        &partial.origin(),
        &ClaimRequest { code: "K7P-492".into(), agent_id: None, hostname: None, os: "linux".into() },
    )
    .await
    .unwrap_err();
    assert!(matches!(&err, EnrollError::InvalidResponse(_)), "{err}");
    assert!(!err.to_string().contains(API_KEY));

    let unreachable = claim_pairing_code(
        "http://127.0.0.1:1",
        &ClaimRequest { code: "K7P-492".into(), agent_id: None, hostname: None, os: "linux".into() },
    )
    .await
    .unwrap_err();
    assert!(matches!(unreachable, EnrollError::Request { .. }));
}

#[tokio::test]
async fn manual_enrollment_is_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let config_path = dir.path().join("spoolgrid.toml");
    let config = path_str(&config_path);

    let output = agent(&[
        "enroll", "--relay", "ws://127.0.0.1:8787", "--token", "sg_dev_local_key", "--location", "wh-memphis",
        "--station", "pack-01", "--location-hint", "weur", "--no-discover", "--config", config,
    ])
    .await;
    assert!(output.status.success(), "{}", text(&output.stderr));
    assert!(text(&output.stdout).starts_with("Enrolled"));
    let enrolled = AgentConfig::load(&config_path).unwrap();
    assert_eq!(enrolled.relay_url, "ws://127.0.0.1:8787");
    assert_eq!(enrolled.api_key, "sg_dev_local_key");
    assert_eq!((enrolled.location_id.as_str(), enrolled.station_id.as_str()), ("wh-memphis", "pack-01"));
    assert_eq!(enrolled.location_hint, LocationHint::Weur);
    assert_eq!(enrolled.agent_id, "agent-pack-07", "derived from the hostname");
    assert!(!enrolled.discover_os_printers);

    // The token may still come from the environment.
    let from_env = tokio::process::Command::new(env!("CARGO_BIN_EXE_spoolgrid-agent"))
        .args(["enroll", "--relay", "wss://relay.example.com", "--location", "wh-2", "--station", "pack-02", "--config", config])
        .env("SPOOLGRID_API_KEY", "env-token")
        .output()
        .await
        .unwrap();
    assert!(from_env.status.success(), "{}", text(&from_env.stderr));
    assert!(text(&from_env.stdout).starts_with("Updated"));
    let updated = AgentConfig::load(&config_path).unwrap();
    assert_eq!((updated.api_key.as_str(), updated.station_id.as_str()), ("env-token", "pack-02"));
    assert_eq!(updated.agent_id, "agent-pack-07", "re-enrolling keeps the agent id");

    // The manual flags stay mandatory without --pair.
    let missing = agent(&["enroll", "--relay", "ws://127.0.0.1:8787", "--config", config]).await;
    assert!(!missing.status.success());
    assert!(text(&missing.stderr).contains("--token"));
}
