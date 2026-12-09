//! `spoolgrid.toml` configuration.

use std::path::Path;

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::protocol::{LocationHint, PrinterProtocol};

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("cannot read config {path}: {source}")]
    Read {
        path: String,
        source: std::io::Error,
    },
    #[error("cannot write config {path}: {source}")]
    Write {
        path: String,
        source: std::io::Error,
    },
    #[error("invalid config {path}: {message}")]
    Parse { path: String, message: String },
    #[error("invalid config: {0}")]
    Invalid(String),
}

fn default_location_hint() -> LocationHint {
    LocationHint::Enam
}

fn default_true() -> bool {
    true
}

/// Top-level agent configuration.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentConfig {
    /// Relay origin, e.g. `ws://127.0.0.1:8787` or `wss://relay.example.com`.
    pub relay_url: String,
    pub api_key: String,
    pub location_id: String,
    #[serde(default = "default_location_hint")]
    pub location_hint: LocationHint,
    pub station_id: String,
    pub agent_id: String,
    /// Also advertise printers installed in the OS (CUPS on macOS/Linux).
    #[serde(default = "default_true")]
    pub discover_os_printers: bool,
    #[serde(default)]
    pub maintenance_window: MaintenanceWindow,
    #[serde(default)]
    pub scales: ScaleConfig,
    /// Statically configured raw TCP 9100 printers.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub printers: Vec<PrinterConfig>,
}

fn default_port() -> u16 {
    9100
}

fn default_dpi() -> u16 {
    203
}

fn default_model() -> String {
    "Zebra ZPL".to_string()
}

fn default_roles() -> Vec<String> {
    vec!["shipping_label_4x6".to_string()]
}

fn default_protocol() -> PrinterProtocol {
    PrinterProtocol::Zpl
}

fn default_media_width_mm() -> f64 {
    101.6
}

/// A network printer reachable on raw TCP port 9100.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PrinterConfig {
    /// Stable printer id. Defaults to a slug of `name`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    #[serde(default = "default_roles")]
    pub roles: Vec<String>,
    #[serde(default = "default_dpi")]
    pub dpi: u16,
    #[serde(default = "default_model")]
    pub model: String,
    /// Overrides the agent's station for this printer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub station_id: Option<String>,
    /// `zpl` printers are `~HS` verified; `escpos` printers are write-only.
    #[serde(default = "default_protocol")]
    pub protocol: PrinterProtocol,
    #[serde(default = "default_media_width_mm")]
    pub media_width_mm: f64,
}

impl PrinterConfig {
    pub fn printer_id(&self) -> String {
        self.id.clone().unwrap_or_else(|| slug(&self.name))
    }
}

/// Lowercase `[a-z0-9-]` identifier derived from a display name.
pub fn slug(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    let trimmed = out.trim_end_matches('-');
    if trimmed.is_empty() {
        "printer".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Local-time window in which disruptive maintenance (self-update, restart)
/// is permitted. `start == end` means "never". Windows may wrap midnight
/// (`start_hour_local = 22`, `end_hour_local = 4`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MaintenanceWindow {
    pub start_hour_local: u8,
    pub end_hour_local: u8,
}

impl Default for MaintenanceWindow {
    fn default() -> Self {
        Self {
            start_hour_local: 2,
            end_hour_local: 4,
        }
    }
}

impl MaintenanceWindow {
    /// True when `hour` (0-23, local) falls inside `[start, end)`.
    pub fn contains_hour(&self, hour: u8) -> bool {
        let (start, end) = (self.start_hour_local, self.end_hour_local);
        if start == end {
            false
        } else if start < end {
            (start..end).contains(&hour)
        } else {
            hour >= start || hour < end
        }
    }

    /// The gate any disruptive action must pass: inside the window *and* no
    /// print job in flight. A packing line is never interrupted mid-shift.
    pub fn allows_maintenance(&self, hour_local: u8, jobs_in_flight: usize) -> bool {
        jobs_in_flight == 0 && self.contains_hour(hour_local)
    }

    /// [`Self::contains_hour`] for the machine's current local time.
    pub fn is_open_now(&self) -> bool {
        use chrono::Timelike;
        self.contains_hour(chrono::Local::now().hour() as u8)
    }
}

fn default_poll_interval_ms() -> u64 {
    250
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScaleConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_poll_interval_ms")]
    pub poll_interval_ms: u64,
}

impl Default for ScaleConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            poll_interval_ms: default_poll_interval_ms(),
        }
    }
}

impl AgentConfig {
    /// Parses and validates TOML.
    pub fn from_toml(text: &str) -> Result<Self, ConfigError> {
        let config: AgentConfig = toml::from_str(text).map_err(|e| ConfigError::Parse {
            path: "<inline>".into(),
            message: e.to_string(),
        })?;
        config.validate()?;
        Ok(config)
    }

    pub fn to_toml(&self) -> String {
        toml::to_string_pretty(self).expect("agent config always serialises")
    }

    pub fn load(path: &Path) -> Result<Self, ConfigError> {
        let display = path.display().to_string();
        let text = std::fs::read_to_string(path).map_err(|source| ConfigError::Read {
            path: display.clone(),
            source,
        })?;
        let config: AgentConfig = toml::from_str(&text).map_err(|e| ConfigError::Parse {
            path: display,
            message: e.to_string(),
        })?;
        config.validate()?;
        Ok(config)
    }

    /// Writes the config. The file holds the API key, so on Unix it is
    /// created readable by the owner only.
    pub fn save(&self, path: &Path) -> Result<(), ConfigError> {
        self.validate()?;
        let werr = |source: std::io::Error| ConfigError::Write {
            path: path.display().to_string(),
            source,
        };
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent).map_err(werr)?;
        }
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(path).map_err(werr)?;
        std::io::Write::write_all(&mut file, self.to_toml().as_bytes()).map_err(werr)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // `mode` only applies on creation; tighten pre-existing files too.
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
                .map_err(werr)?;
        }
        Ok(())
    }

    pub fn validate(&self) -> Result<(), ConfigError> {
        let invalid = |m: String| Err(ConfigError::Invalid(m));
        let url = match url::Url::parse(&self.relay_url) {
            Ok(url) => url,
            Err(e) => return invalid(format!("relay_url `{}`: {e}", self.relay_url)),
        };
        if !matches!(url.scheme(), "ws" | "wss" | "http" | "https") || url.host_str().is_none() {
            return invalid(format!(
                "relay_url `{}` must be a ws://, wss://, http:// or https:// URL",
                self.relay_url
            ));
        }
        for (name, value, max) in [
            ("api_key", &self.api_key, 512),
            ("location_id", &self.location_id, 128),
            // WebSocket attachments cap these at 64 bytes on the relay.
            ("station_id", &self.station_id, 64),
            ("agent_id", &self.agent_id, 64),
        ] {
            if value.trim().is_empty() || value.len() > max {
                return invalid(format!("{name} must be 1-{max} characters"));
            }
        }
        for hour in [
            self.maintenance_window.start_hour_local,
            self.maintenance_window.end_hour_local,
        ] {
            if hour > 23 {
                return invalid(format!("maintenance_window hours must be 0-23, got {hour}"));
            }
        }
        if self.scales.poll_interval_ms == 0 {
            return invalid("scales.poll_interval_ms must be greater than 0".into());
        }
        let mut seen = std::collections::HashSet::new();
        for printer in &self.printers {
            let id = printer.printer_id();
            if printer.name.trim().is_empty() || printer.host.trim().is_empty() {
                return invalid(format!("printer `{id}` needs a name and a host"));
            }
            if printer.port == 0 {
                return invalid(format!("printer `{id}` has an invalid port"));
            }
            if !matches!(printer.dpi, 203 | 300 | 600) {
                return invalid(format!(
                    "printer `{id}` dpi must be 203, 300 or 600, got {}",
                    printer.dpi
                ));
            }
            if !matches!(
                printer.protocol,
                PrinterProtocol::Zpl | PrinterProtocol::Escpos
            ) {
                return invalid(format!(
                    "printer `{id}`: TCP 9100 printers must use protocol `zpl` or `escpos`"
                ));
            }
            if !(printer.media_width_mm.is_finite() && printer.media_width_mm > 0.0) {
                return invalid(format!("printer `{id}` media_width_mm must be positive"));
            }
            if !seen.insert(id.clone()) {
                return invalid(format!("duplicate printer id `{id}`"));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FULL: &str = r#"
relay_url = "ws://127.0.0.1:8787"
api_key = "sk_test_123"
location_id = "wh-memphis"
location_hint = "wnam"
station_id = "pack-01"
agent_id = "agent-pack-01"
discover_os_printers = false

[maintenance_window]
start_hour_local = 22
end_hour_local = 4

[scales]
enabled = true
poll_interval_ms = 100

[[printers]]
name = "Zebra ZD421 Bench 1"
host = "10.0.4.21"
roles = ["shipping_label_4x6", "gs1_carton"]
dpi = 300
model = "ZD421-300dpi"
station_id = "pack-02"

[[printers]]
id = "receipt"
name = "Epson TM-T88"
host = "10.0.4.30"
port = 9101
protocol = "escpos"
media_width_mm = 80.0
"#;

    #[test]
    fn parses_a_full_config() {
        let cfg = AgentConfig::from_toml(FULL).unwrap();
        assert_eq!(cfg.relay_url, "ws://127.0.0.1:8787");
        assert_eq!(cfg.location_hint, LocationHint::Wnam);
        assert!(!cfg.discover_os_printers);
        assert_eq!(
            cfg.maintenance_window,
            MaintenanceWindow { start_hour_local: 22, end_hour_local: 4 }
        );
        assert_eq!(cfg.scales, ScaleConfig { enabled: true, poll_interval_ms: 100 });
        assert_eq!(cfg.printers.len(), 2);
        let zebra = &cfg.printers[0];
        assert_eq!(zebra.printer_id(), "zebra-zd421-bench-1");
        assert_eq!((zebra.port, zebra.dpi), (9100, 300));
        assert_eq!(zebra.station_id.as_deref(), Some("pack-02"));
        assert_eq!(zebra.protocol, PrinterProtocol::Zpl);
        let receipt = &cfg.printers[1];
        assert_eq!(receipt.printer_id(), "receipt");
        assert_eq!(receipt.protocol, PrinterProtocol::Escpos);
        assert_eq!(receipt.roles, vec!["shipping_label_4x6"]);
    }

    #[test]
    fn applies_defaults_for_a_minimal_config() {
        let cfg = AgentConfig::from_toml(
            r#"
relay_url = "wss://relay.example.com"
api_key = "k"
location_id = "wh"
station_id = "s"
agent_id = "a"
"#,
        )
        .unwrap();
        assert_eq!(cfg.location_hint, LocationHint::Enam);
        assert!(cfg.discover_os_printers);
        assert_eq!(cfg.maintenance_window, MaintenanceWindow::default());
        assert_eq!(cfg.scales, ScaleConfig { enabled: false, poll_interval_ms: 250 });
        assert!(cfg.printers.is_empty());
    }

    #[test]
    fn save_and_load_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join("spoolgrid.toml");
        let cfg = AgentConfig::from_toml(FULL).unwrap();
        cfg.save(&path).unwrap();
        assert_eq!(AgentConfig::load(&path).unwrap(), cfg);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "config holds the API key");
        }
    }

    #[test]
    fn rejects_invalid_configs() {
        let base = AgentConfig::from_toml(FULL).unwrap();
        let mut bad_url = base.clone();
        bad_url.relay_url = "ftp://relay".into();
        assert!(bad_url.validate().is_err());

        let mut empty_key = base.clone();
        empty_key.api_key = " ".into();
        assert!(empty_key.validate().is_err());

        let mut long_station = base.clone();
        long_station.station_id = "x".repeat(65);
        assert!(long_station.validate().is_err());

        let mut bad_hour = base.clone();
        bad_hour.maintenance_window.end_hour_local = 24;
        assert!(bad_hour.validate().is_err());

        let mut dup = base.clone();
        dup.printers[1].id = Some("zebra-zd421-bench-1".into());
        assert!(matches!(dup.validate(), Err(ConfigError::Invalid(m)) if m.contains("duplicate")));

        let mut bad_dpi = base.clone();
        bad_dpi.printers[0].dpi = 150;
        assert!(bad_dpi.validate().is_err());

        assert!(matches!(
            AgentConfig::from_toml("relay_url = 1"),
            Err(ConfigError::Parse { .. })
        ));
        assert!(AgentConfig::from_toml(&format!("{FULL}\n[surprise]\nx = 1\n")).is_err());
        assert!(matches!(
            AgentConfig::load(Path::new("/definitely/not/here.toml")),
            Err(ConfigError::Read { .. })
        ));
    }

    #[test]
    fn maintenance_window_handles_wraparound_and_busy_stations() {
        let night = MaintenanceWindow { start_hour_local: 22, end_hour_local: 4 };
        for hour in [22, 23, 0, 3] {
            assert!(night.contains_hour(hour), "{hour}");
        }
        for hour in [4, 12, 21] {
            assert!(!night.contains_hour(hour), "{hour}");
        }
        let early = MaintenanceWindow { start_hour_local: 2, end_hour_local: 4 };
        assert!(early.contains_hour(2) && early.contains_hour(3));
        assert!(!early.contains_hour(4) && !early.contains_hour(1));
        let never = MaintenanceWindow { start_hour_local: 5, end_hour_local: 5 };
        assert!((0..24).all(|h| !never.contains_hour(h)));

        assert!(early.allows_maintenance(3, 0));
        assert!(!early.allows_maintenance(3, 1), "never interrupt a print");
        assert!(!early.allows_maintenance(9, 0));
    }

    #[test]
    fn slugs_are_stable_identifiers() {
        assert_eq!(slug("Zebra ZD421 (Bench #1)"), "zebra-zd421-bench-1");
        assert_eq!(slug("  HP_LaserJet  "), "hp-laserjet");
        assert_eq!(slug("***"), "printer");
    }
}
