//! Agent enrollment: building `spoolgrid.toml`, either from explicit settings
//! or by redeeming a short pairing code with the control plane.
//!
//! Pairing (`spoolgrid-agent enroll --pair K7P-492 --control <URL>`) trades a
//! single-use, ten-minute code shown in the dashboard for a scoped API key and
//! the station's relay coordinates, so nobody has to paste a long-lived secret
//! onto a packing bench.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::config::{slug, AgentConfig, MaintenanceWindow, ScaleConfig};
use crate::protocol::LocationHint;

/// Path of the public claim endpoint on the control plane.
pub const CLAIM_PATH: &str = "/v1/pairing-codes/claim";

// The claim response is a small JSON object; anything larger is not ours.
const MAX_RESPONSE_BYTES: usize = 64 * 1024;

#[derive(Debug, Error)]
pub enum EnrollError {
    #[error("`{0}` is not a pairing code; expected the form K7P-492")]
    InvalidCode(String),
    #[error("control URL `{0}` must be an http:// or https:// URL")]
    InvalidControlUrl(String),
    #[error("cannot reach the control plane at {url}: {message}")]
    Request { url: String, message: String },
    #[error("pairing failed (HTTP {status}): {message}")]
    Rejected { status: u16, message: String },
    #[error("the control plane sent an unexpected response: {0}")]
    InvalidResponse(String),
}

/// Everything `enroll` decides; printers, scales and the maintenance window
/// are carried over from an existing config.
#[derive(Clone, PartialEq, Eq)]
pub struct EnrollSettings {
    pub relay_url: String,
    pub api_key: String,
    pub location_id: String,
    pub location_hint: LocationHint,
    pub station_id: String,
    /// `None` keeps the existing config's agent id, or derives one from the
    /// hostname for a fresh config.
    pub agent_id: Option<String>,
    pub no_discover: bool,
}

/// This machine's short hostname, if it can be determined.
pub fn hostname() -> Option<String> {
    let from_env = ["HOSTNAME", "COMPUTERNAME"]
        .iter()
        .find_map(|name| std::env::var(name).ok());
    let from_command = || {
        std::process::Command::new("hostname")
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
    };
    from_env
        .or_else(from_command)
        .map(|h| h.split('.').next().unwrap_or_default().to_string())
        .filter(|h| !h.is_empty())
}

/// `agent-<hostname>`, falling back to the station id, capped at the relay's
/// 64-byte attachment limit.
pub fn default_agent_id(station_id: &str) -> String {
    let host = hostname().unwrap_or_else(|| station_id.to_string());
    let mut id = format!("agent-{}", slug(&host));
    id.truncate(64);
    id
}

/// Applies `settings` on top of `existing`. Re-enrolling keeps printers,
/// scale and maintenance settings.
pub fn build_config(existing: Option<AgentConfig>, settings: EnrollSettings) -> AgentConfig {
    match existing {
        Some(previous) => AgentConfig {
            relay_url: settings.relay_url,
            api_key: settings.api_key,
            location_id: settings.location_id,
            location_hint: settings.location_hint,
            station_id: settings.station_id,
            agent_id: settings.agent_id.unwrap_or(previous.agent_id),
            discover_os_printers: previous.discover_os_printers && !settings.no_discover,
            ..previous
        },
        None => {
            let agent_id = settings
                .agent_id
                .unwrap_or_else(|| default_agent_id(&settings.station_id));
            AgentConfig {
                relay_url: settings.relay_url,
                api_key: settings.api_key,
                location_id: settings.location_id,
                location_hint: settings.location_hint,
                station_id: settings.station_id,
                agent_id,
                discover_os_printers: !settings.no_discover,
                maintenance_window: MaintenanceWindow::default(),
                scales: ScaleConfig::default(),
                printers: Vec::new(),
            }
        }
    }
}

// Mirrors the control plane's alphabet: no I, L, O, 0 or 1.
const CODE_ALPHABET: &str = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/// Canonicalises what an operator typed (`k7p492`, `K7P 492`) to `K7P-492`.
pub fn normalize_pairing_code(input: &str) -> Result<String, EnrollError> {
    let compact: String = input
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .map(|c| c.to_ascii_uppercase())
        .collect();
    let valid = compact.len() == 6
        && compact[..3].chars().all(|c| CODE_ALPHABET.contains(c))
        && compact[3..].chars().all(|c| c.is_ascii_digit());
    if !valid {
        return Err(EnrollError::InvalidCode(input.trim().to_string()));
    }
    Ok(format!("{}-{}", &compact[..3], &compact[3..]))
}

/// Body of `POST /v1/pairing-codes/claim`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ClaimRequest {
    pub code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hostname: Option<String>,
    pub os: String,
}

impl ClaimRequest {
    /// A claim for this machine: its hostname and operating system.
    pub fn for_this_machine(code: &str, agent_id: Option<String>) -> Result<Self, EnrollError> {
        Ok(Self {
            code: normalize_pairing_code(code)?,
            agent_id,
            hostname: hostname(),
            os: std::env::consts::OS.to_string(),
        })
    }
}

/// What the control plane returns for a successful claim.
#[derive(Clone, PartialEq, Eq, Deserialize)]
pub struct PairingClaim {
    pub agent_id: String,
    pub api_key: String,
    pub relay_url: String,
    pub location_id: String,
    pub location_hint: LocationHint,
    pub station_id: String,
}

// Hand-written so the freshly minted key can never end up in a log line.
impl std::fmt::Debug for PairingClaim {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PairingClaim")
            .field("agent_id", &self.agent_id)
            .field("api_key", &"<redacted>")
            .field("relay_url", &self.relay_url)
            .field("location_id", &self.location_id)
            .field("location_hint", &self.location_hint)
            .field("station_id", &self.station_id)
            .finish()
    }
}

impl PairingClaim {
    pub fn into_settings(self, no_discover: bool) -> EnrollSettings {
        EnrollSettings {
            relay_url: self.relay_url,
            api_key: self.api_key,
            location_id: self.location_id,
            location_hint: self.location_hint,
            station_id: self.station_id,
            // The control plane recorded this id against the pairing code.
            agent_id: Some(self.agent_id),
            no_discover,
        }
    }
}

/// Resolves the claim endpoint under `control_url` (a trailing slash and a
/// path prefix are both fine).
pub fn claim_url(control_url: &str) -> Result<url::Url, EnrollError> {
    let invalid = || EnrollError::InvalidControlUrl(control_url.to_string());
    let base = url::Url::parse(control_url.trim()).map_err(|_| invalid())?;
    if !matches!(base.scheme(), "http" | "https") || base.host_str().is_none() {
        return Err(invalid());
    }
    let path = format!("{}{CLAIM_PATH}", base.path().trim_end_matches('/'));
    let mut url = base;
    url.set_path(&path);
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

/// True when the pairing exchange would cross a network in cleartext.
pub fn is_insecure_remote(control_url: &url::Url) -> bool {
    let loopback = match control_url.host() {
        Some(url::Host::Domain(domain)) => domain == "localhost" || domain.ends_with(".localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    };
    control_url.scheme() == "http" && !loopback
}

fn error_message(status: u16, body: &[u8]) -> String {
    serde_json::from_slice::<serde_json::Value>(body)
        .ok()
        .and_then(|v| v["error"]["message"].as_str().map(str::to_string))
        .unwrap_or_else(|| match status {
            404 => "pairing code not found".to_string(),
            409 => "pairing code already used".to_string(),
            410 => "pairing code expired".to_string(),
            _ => "the control plane rejected the request".to_string(),
        })
}

/// Redeems a pairing code. The code is single-use: on success the returned
/// key exists nowhere else and must be persisted by the caller.
pub async fn claim_pairing_code(
    control_url: &str,
    request: &ClaimRequest,
) -> Result<PairingClaim, EnrollError> {
    let url = claim_url(control_url)?;
    let request_error = |message: String| EnrollError::Request {
        url: url.to_string(),
        message,
    };
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .connect_timeout(Duration::from_secs(10))
        // The body carries the pairing code; never replay it to another host.
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("spoolgrid-agent/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| request_error(e.to_string()))?;
    let body = serde_json::to_vec(request).expect("claim requests always serialise");
    let response = client
        .post(url.clone())
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .header(reqwest::header::ACCEPT, "application/json")
        .body(body)
        .send()
        .await
        .map_err(|e| request_error(e.without_url().to_string()))?;
    let status = response.status();
    let bytes = response
        .bytes()
        .await
        .map_err(|e| request_error(e.without_url().to_string()))?;
    if bytes.len() > MAX_RESPONSE_BYTES {
        return Err(EnrollError::InvalidResponse(format!(
            "{} byte response",
            bytes.len()
        )));
    }
    if !status.is_success() {
        return Err(EnrollError::Rejected {
            status: status.as_u16(),
            message: error_message(status.as_u16(), &bytes),
        });
    }
    // serde's messages name fields and types but never echo values, so a
    // malformed response cannot leak the key into the error text.
    serde_json::from_slice(&bytes).map_err(|e| EnrollError::InvalidResponse(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_typed_pairing_codes() {
        for typed in ["K7P-492", "k7p-492", " k7p 492 ", "K7P492"] {
            assert_eq!(normalize_pairing_code(typed).unwrap(), "K7P-492", "{typed}");
        }
        for bad in ["", "K7P-49", "K7P-4921", "KOP-492", "K1P-492", "K7P-49A", "é7P-492"] {
            assert!(
                matches!(normalize_pairing_code(bad), Err(EnrollError::InvalidCode(_))),
                "{bad}"
            );
        }
    }

    #[test]
    fn builds_the_claim_url() {
        let url = |base: &str| claim_url(base).unwrap().to_string();
        assert_eq!(url("http://127.0.0.1:8788"), "http://127.0.0.1:8788/v1/pairing-codes/claim");
        assert_eq!(url("https://control.example.com/"), "https://control.example.com/v1/pairing-codes/claim");
        assert_eq!(url("https://example.com/control/?x=1#y"), "https://example.com/control/v1/pairing-codes/claim");
        for bad in ["ws://127.0.0.1:8787", "control.example.com", "", "file:///etc/passwd"] {
            assert!(matches!(claim_url(bad), Err(EnrollError::InvalidControlUrl(_))), "{bad}");
        }
    }

    #[test]
    fn flags_cleartext_pairing_over_a_network() {
        let insecure = |u: &str| is_insecure_remote(&url::Url::parse(u).unwrap());
        assert!(insecure("http://10.0.4.2:8788"));
        assert!(insecure("http://control.example.com"));
        assert!(!insecure("http://127.0.0.1:8788"));
        assert!(!insecure("http://localhost:8788"));
        assert!(!insecure("http://[::1]:8788"));
        assert!(!insecure("https://control.example.com"));
    }

    #[test]
    fn claim_debug_output_redacts_the_key() {
        let claim: PairingClaim = serde_json::from_str(
            r#"{"agent_id":"a","api_key":"sg_live_secret","relay_url":"ws://r","location_id":"l",
                "location_hint":"weur","station_id":"s","key_id":"ignored"}"#,
        )
        .unwrap();
        assert_eq!(claim.location_hint, LocationHint::Weur);
        assert!(!format!("{claim:?}").contains("sg_live_secret"));
    }

    #[test]
    fn re_enrolling_keeps_station_hardware_settings() {
        let settings = EnrollSettings {
            relay_url: "wss://relay.example.com".into(),
            api_key: "new".into(),
            location_id: "wh-2".into(),
            location_hint: LocationHint::Weur,
            station_id: "pack-02".into(),
            agent_id: None,
            no_discover: false,
        };
        let fresh = build_config(None, settings.clone());
        assert!(fresh.agent_id.starts_with("agent-"));
        assert!(fresh.discover_os_printers && fresh.printers.is_empty());

        let mut previous = fresh.clone();
        previous.agent_id = "agent-kept".into();
        previous.scales.enabled = true;
        previous.maintenance_window.start_hour_local = 22;
        let updated = build_config(Some(previous.clone()), settings.clone());
        assert_eq!(updated.agent_id, "agent-kept");
        assert_eq!((updated.scales, updated.maintenance_window), (previous.scales, previous.maintenance_window));
        assert_eq!((updated.api_key.as_str(), updated.station_id.as_str()), ("new", "pack-02"));

        let explicit = build_config(
            Some(previous),
            EnrollSettings { agent_id: Some("agent-x".into()), no_discover: true, ..settings },
        );
        assert_eq!(explicit.agent_id, "agent-x");
        assert!(!explicit.discover_os_printers);
    }
}
