//! Wire protocol shared with the relay.
//!
//! These types mirror the zod schemas in
//! `packages/protocol/src/types.ts` field for field. Two rules keep the JSON
//! byte-compatible with zod's parser:
//!
//! * optional fields are **omitted** when `None` (zod `.optional()` rejects
//!   `null`),
//! * enums serialise as the exact snake_case literals.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocationHint {
    Wnam,
    Enam,
    Sam,
    Weur,
    Eeur,
    Apac,
    Oc,
    Afr,
    Me,
}

impl LocationHint {
    pub fn as_str(&self) -> &'static str {
        match self {
            LocationHint::Wnam => "wnam",
            LocationHint::Enam => "enam",
            LocationHint::Sam => "sam",
            LocationHint::Weur => "weur",
            LocationHint::Eeur => "eeur",
            LocationHint::Apac => "apac",
            LocationHint::Oc => "oc",
            LocationHint::Afr => "afr",
            LocationHint::Me => "me",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrinterProtocol {
    Zpl,
    RasterThermal,
    PdfLaser,
    Escpos,
    Tspl,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PrinterTransport {
    #[serde(rename = "tcp_9100")]
    Tcp9100,
    #[serde(rename = "winspool")]
    Winspool,
    #[serde(rename = "cups_ipp")]
    CupsIpp,
    #[serde(rename = "zebra_weblink")]
    ZebraWeblink,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrinterHealthStatus {
    Online,
    Offline,
    PaperOut,
    CoverOpen,
    RibbonOut,
    Paused,
    HeadOverheat,
    Error,
}

impl PrinterHealthStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            PrinterHealthStatus::Online => "online",
            PrinterHealthStatus::Offline => "offline",
            PrinterHealthStatus::PaperOut => "paper_out",
            PrinterHealthStatus::CoverOpen => "cover_open",
            PrinterHealthStatus::RibbonOut => "ribbon_out",
            PrinterHealthStatus::Paused => "paused",
            PrinterHealthStatus::HeadOverheat => "head_overheat",
            PrinterHealthStatus::Error => "error",
        }
    }
}

/// How strongly a "printed" claim is backed by evidence.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfirmationTier {
    /// The device itself confirmed (Zebra `~HS`, WebLink, IPP completed).
    DeviceVerified,
    /// Handed to an OS spooler or an unverifiable device.
    SpooledToOs,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PrinterCapabilities {
    pub protocol: PrinterProtocol,
    pub transport: PrinterTransport,
    /// 203, 300 or 600.
    pub dpi: u16,
    pub media_width_mm: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_height_mm: Option<f64>,
    pub supports_device_verification: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PrinterTelemetry {
    pub status: PrinterHealthStatus,
    #[serde(default)]
    pub paper_out: bool,
    #[serde(default)]
    pub cover_open: bool,
    #[serde(default)]
    pub ribbon_out: bool,
    #[serde(default)]
    pub paused: bool,
    #[serde(default)]
    pub head_overheat: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub labels_remaining: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_hs: Option<String>,
    pub updated_at_ms: i64,
}

impl PrinterTelemetry {
    /// Telemetry with only a status and no fault flags.
    pub fn simple(status: PrinterHealthStatus, updated_at_ms: i64) -> Self {
        Self {
            status,
            paper_out: false,
            cover_open: false,
            ribbon_out: false,
            paused: false,
            head_overheat: false,
            labels_remaining: None,
            raw_hs: None,
            updated_at_ms,
        }
    }

    /// True when the two reports describe the same device state (ignores the
    /// timestamp and raw payload).
    pub fn same_state(&self, other: &PrinterTelemetry) -> bool {
        self.status == other.status
            && self.paper_out == other.paper_out
            && self.cover_open == other.cover_open
            && self.ribbon_out == other.ribbon_out
            && self.paused == other.paused
            && self.head_overheat == other.head_overheat
    }
}

/// One printer entry inside `agent.hello`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HelloPrinter {
    pub printer_id: String,
    /// Overrides the agent-level station for printers shared between benches.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub station_id: Option<String>,
    pub name: String,
    pub model: String,
    #[serde(default)]
    pub roles: Vec<String>,
    pub capabilities: PrinterCapabilities,
    pub telemetry: PrinterTelemetry,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScaleUnit {
    G,
    Kg,
    Oz,
    Lb,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScaleReading {
    pub scale_id: String,
    pub agent_id: String,
    pub location_id: String,
    pub station_id: String,
    pub model: String,
    pub weight_grams: f64,
    pub weight_oz: f64,
    pub weight_lb: f64,
    pub stable: bool,
    pub unit_native: ScaleUnit,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum JobAckStatus {
    SpooledToOs,
    DeviceVerifiedPrinted,
    HeldPrinterFault,
    Failed,
}

impl JobAckStatus {
    /// True for outcomes where the document physically left the agent.
    pub fn is_printed(&self) -> bool {
        matches!(
            self,
            JobAckStatus::SpooledToOs | JobAckStatus::DeviceVerifiedPrinted
        )
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentHello {
    pub agent_id: String,
    pub station_id: String,
    pub agent_version: String,
    pub os: String,
    pub printers: Vec<HelloPrinter>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PrinterTelemetryUpdate {
    pub printer_id: String,
    pub telemetry: PrinterTelemetry,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JobAck {
    pub job_id: String,
    pub status: JobAckStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmation_tier: Option<ConfirmationTier>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fault_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hardware_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScaleReadingMessage {
    pub reading: ScaleReading,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcResult {
    pub rpc_id: String,
    pub ok: bool,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Map<String, serde_json::Value>>,
}

/// Messages sent from the agent to `SiteRelayDO`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum AgentToRelayMessage {
    #[serde(rename = "agent.hello")]
    AgentHello(AgentHello),
    #[serde(rename = "printer.telemetry")]
    PrinterTelemetry(PrinterTelemetryUpdate),
    #[serde(rename = "job.ack")]
    JobAck(JobAck),
    #[serde(rename = "scale.reading")]
    ScaleReading(ScaleReadingMessage),
    #[serde(rename = "rpc.result")]
    RpcResult(RpcResult),
}

impl AgentToRelayMessage {
    /// Messages that must survive a reconnect. Telemetry and scale readings
    /// are point-in-time and are simply re-sampled instead.
    pub fn is_durable(&self) -> bool {
        matches!(
            self,
            AgentToRelayMessage::JobAck(_) | AgentToRelayMessage::RpcResult(_)
        )
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string(self).expect("protocol messages always serialise")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DispatchFormat {
    Zpl,
    Pdf,
    RasterInstructions,
    Escpos,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct TranscodeInstructions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crop_to_4x6: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rasterize_zpl_threshold: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_dpi: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RelayWelcome {
    pub location_id: String,
    pub server_time_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JobDispatch {
    pub job_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bundle_id: Option<String>,
    pub printer_id: String,
    pub copies: u32,
    pub format: DispatchFormat,
    /// ZPL text for `zpl`/`raster_instructions`; base64 for `pdf`/`escpos`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload_inline: Option<String>,
    /// Relay-relative signed blob path (`/v1/blobs/:id?token=...`) or, for
    /// `pdf_url` sources, the customer's absolute URL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blob_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blob_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcode_instructions: Option<TranscodeInstructions>,
    pub dispatched_at_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SafeRpcAction {
    CancelJob,
    CalibrateZplMedia,
    ResumePrinter,
    RefreshTelemetry,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcInvoke {
    pub rpc_id: String,
    pub printer_id: String,
    pub action: SafeRpcAction,
}

/// Messages sent from `SiteRelayDO` to the agent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum RelayToAgentMessage {
    #[serde(rename = "relay.welcome")]
    RelayWelcome(RelayWelcome),
    #[serde(rename = "job.dispatch")]
    JobDispatch(JobDispatch),
    #[serde(rename = "rpc.invoke")]
    RpcInvoke(RpcInvoke),
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn telemetry() -> PrinterTelemetry {
        PrinterTelemetry {
            labels_remaining: Some(412),
            ..PrinterTelemetry::simple(PrinterHealthStatus::Online, 1_700_000_000_000)
        }
    }

    #[test]
    fn agent_hello_matches_the_zod_schema_shape() {
        let msg = AgentToRelayMessage::AgentHello(AgentHello {
            agent_id: "agent-1".into(),
            station_id: "pack-01".into(),
            agent_version: "0.1.0".into(),
            os: "macos".into(),
            printers: vec![
                HelloPrinter {
                    printer_id: "zd421".into(),
                    station_id: Some("pack-02".into()),
                    name: "Zebra ZD421".into(),
                    model: "ZD421".into(),
                    roles: vec!["shipping_label_4x6".into()],
                    capabilities: PrinterCapabilities {
                        protocol: PrinterProtocol::Zpl,
                        transport: PrinterTransport::Tcp9100,
                        dpi: 203,
                        media_width_mm: 101.6,
                        media_height_mm: None,
                        supports_device_verification: true,
                    },
                    telemetry: telemetry(),
                },
                HelloPrinter {
                    printer_id: "laser".into(),
                    station_id: None,
                    name: "Laser".into(),
                    model: "HP".into(),
                    roles: vec![],
                    capabilities: PrinterCapabilities {
                        protocol: PrinterProtocol::PdfLaser,
                        transport: PrinterTransport::CupsIpp,
                        dpi: 600,
                        media_width_mm: 215.9,
                        media_height_mm: Some(279.4),
                        supports_device_verification: false,
                    },
                    telemetry: PrinterTelemetry::simple(PrinterHealthStatus::Offline, 5),
                },
            ],
        });
        let value: serde_json::Value = serde_json::from_str(&msg.to_json()).unwrap();
        assert_eq!(
            value,
            json!({
                "type": "agent.hello",
                "agent_id": "agent-1",
                "station_id": "pack-01",
                "agent_version": "0.1.0",
                "os": "macos",
                "printers": [
                    {
                        "printer_id": "zd421",
                        "station_id": "pack-02",
                        "name": "Zebra ZD421",
                        "model": "ZD421",
                        "roles": ["shipping_label_4x6"],
                        "capabilities": {
                            "protocol": "zpl",
                            "transport": "tcp_9100",
                            "dpi": 203,
                            "media_width_mm": 101.6,
                            "supports_device_verification": true
                        },
                        "telemetry": {
                            "status": "online",
                            "paper_out": false,
                            "cover_open": false,
                            "ribbon_out": false,
                            "paused": false,
                            "head_overheat": false,
                            "labels_remaining": 412,
                            "updated_at_ms": 1_700_000_000_000i64
                        }
                    },
                    {
                        "printer_id": "laser",
                        "name": "Laser",
                        "model": "HP",
                        "roles": [],
                        "capabilities": {
                            "protocol": "pdf_laser",
                            "transport": "cups_ipp",
                            "dpi": 600,
                            "media_width_mm": 215.9,
                            "media_height_mm": 279.4,
                            "supports_device_verification": false
                        },
                        "telemetry": {
                            "status": "offline",
                            "paper_out": false,
                            "cover_open": false,
                            "ribbon_out": false,
                            "paused": false,
                            "head_overheat": false,
                            "updated_at_ms": 5
                        }
                    }
                ]
            })
        );
    }

    #[test]
    fn job_ack_omits_absent_optionals_instead_of_sending_null() {
        let ack = AgentToRelayMessage::JobAck(JobAck {
            job_id: "job_1".into(),
            status: JobAckStatus::DeviceVerifiedPrinted,
            confirmation_tier: Some(ConfirmationTier::DeviceVerified),
            fault_reason: None,
            agent_ms: Some(4),
            hardware_ms: Some(96),
        });
        assert_eq!(
            ack.to_json(),
            r#"{"type":"job.ack","job_id":"job_1","status":"device_verified_printed","confirmation_tier":"device_verified","agent_ms":4,"hardware_ms":96}"#
        );

        let held = AgentToRelayMessage::JobAck(JobAck {
            job_id: "job_2".into(),
            status: JobAckStatus::HeldPrinterFault,
            confirmation_tier: None,
            fault_reason: Some("cover_open".into()),
            agent_ms: None,
            hardware_ms: None,
        });
        assert_eq!(
            held.to_json(),
            r#"{"type":"job.ack","job_id":"job_2","status":"held_printer_fault","fault_reason":"cover_open"}"#
        );
        assert!(!held.to_json().contains("null"));
    }

    #[test]
    fn remaining_agent_messages_serialise_with_dotted_type_tags() {
        let telemetry = AgentToRelayMessage::PrinterTelemetry(PrinterTelemetryUpdate {
            printer_id: "p1".into(),
            telemetry: PrinterTelemetry {
                status: PrinterHealthStatus::HeadOverheat,
                head_overheat: true,
                ..PrinterTelemetry::simple(PrinterHealthStatus::Online, 1)
            },
        });
        let v: serde_json::Value = serde_json::from_str(&telemetry.to_json()).unwrap();
        assert_eq!(v["type"], "printer.telemetry");
        assert_eq!(v["telemetry"]["status"], "head_overheat");

        let scale = AgentToRelayMessage::ScaleReading(ScaleReadingMessage {
            reading: ScaleReading {
                scale_id: "s1".into(),
                agent_id: "a".into(),
                location_id: "l".into(),
                station_id: "st".into(),
                model: "Dymo M25".into(),
                weight_grams: 453.59,
                weight_oz: 16.0,
                weight_lb: 1.0,
                stable: true,
                unit_native: ScaleUnit::Oz,
                timestamp_ms: 9,
            },
        });
        let v: serde_json::Value = serde_json::from_str(&scale.to_json()).unwrap();
        assert_eq!(v["type"], "scale.reading");
        assert_eq!(v["reading"]["unit_native"], "oz");

        let mut details = serde_json::Map::new();
        details.insert("command".into(), json!("~JC"));
        let rpc = AgentToRelayMessage::RpcResult(RpcResult {
            rpc_id: "rpc_1".into(),
            ok: true,
            message: "calibrating".into(),
            details: Some(details),
        });
        assert_eq!(
            rpc.to_json(),
            r#"{"type":"rpc.result","rpc_id":"rpc_1","ok":true,"message":"calibrating","details":{"command":"~JC"}}"#
        );
        assert!(rpc.is_durable());
        assert!(!scale.is_durable());
    }

    #[test]
    fn parses_relay_messages_exactly_as_the_relay_emits_them() {
        let welcome: RelayToAgentMessage = serde_json::from_str(
            r#"{"type":"relay.welcome","location_id":"wh-1","server_time_ms":1700000000000}"#,
        )
        .unwrap();
        assert_eq!(
            welcome,
            RelayToAgentMessage::RelayWelcome(RelayWelcome {
                location_id: "wh-1".into(),
                server_time_ms: 1_700_000_000_000,
            })
        );

        // JSON.stringify drops `undefined`, so optional fields are absent.
        let dispatch: RelayToAgentMessage = serde_json::from_str(
            r#"{"type":"job.dispatch","job_id":"job_9","printer_id":"zd421","copies":2,
                "format":"zpl","payload_inline":"^XA^XZ","dispatched_at_ms":17}"#,
        )
        .unwrap();
        let RelayToAgentMessage::JobDispatch(d) = dispatch else {
            panic!("expected job.dispatch")
        };
        assert_eq!(d.copies, 2);
        assert_eq!(d.format, DispatchFormat::Zpl);
        assert_eq!(d.payload_inline.as_deref(), Some("^XA^XZ"));
        assert_eq!((d.bundle_id, d.blob_path, d.blob_sha256), (None, None, None));

        let blob: RelayToAgentMessage = serde_json::from_str(
            r#"{"type":"job.dispatch","job_id":"job_10","bundle_id":"b1","printer_id":"laser",
                "copies":1,"format":"pdf","blob_path":"/v1/blobs/blob_ab?token=99.ff",
                "blob_sha256":"abc","transcode_instructions":{"crop_to_4x6":true,"target_dpi":203},
                "dispatched_at_ms":18}"#,
        )
        .unwrap();
        let RelayToAgentMessage::JobDispatch(d) = blob else {
            panic!("expected job.dispatch")
        };
        assert_eq!(d.format, DispatchFormat::Pdf);
        assert_eq!(
            d.transcode_instructions,
            Some(TranscodeInstructions {
                crop_to_4x6: Some(true),
                rasterize_zpl_threshold: None,
                target_dpi: Some(203),
            })
        );

        for (action, expected) in [
            ("cancel_job", SafeRpcAction::CancelJob),
            ("calibrate_zpl_media", SafeRpcAction::CalibrateZplMedia),
            ("resume_printer", SafeRpcAction::ResumePrinter),
            ("refresh_telemetry", SafeRpcAction::RefreshTelemetry),
        ] {
            let raw = format!(
                r#"{{"type":"rpc.invoke","rpc_id":"r","printer_id":"p","action":"{action}"}}"#
            );
            let parsed: RelayToAgentMessage = serde_json::from_str(&raw).unwrap();
            assert!(matches!(
                parsed,
                RelayToAgentMessage::RpcInvoke(RpcInvoke { action, .. }) if action == expected
            ));
        }

        assert!(serde_json::from_str::<RelayToAgentMessage>(r#"{"type":"nope"}"#).is_err());
    }

    #[test]
    fn enum_literals_match_the_protocol() {
        let s = |v: serde_json::Value| v.as_str().unwrap().to_string();
        assert_eq!(s(json!(PrinterTransport::Tcp9100)), "tcp_9100");
        assert_eq!(s(json!(PrinterTransport::ZebraWeblink)), "zebra_weblink");
        assert_eq!(s(json!(PrinterProtocol::RasterThermal)), "raster_thermal");
        assert_eq!(s(json!(DispatchFormat::RasterInstructions)), "raster_instructions");
        assert_eq!(s(json!(ConfirmationTier::SpooledToOs)), "spooled_to_os");
        assert_eq!(s(json!(LocationHint::Enam)), LocationHint::Enam.as_str());
        for status in [
            PrinterHealthStatus::Online,
            PrinterHealthStatus::Offline,
            PrinterHealthStatus::PaperOut,
            PrinterHealthStatus::CoverOpen,
            PrinterHealthStatus::RibbonOut,
            PrinterHealthStatus::Paused,
            PrinterHealthStatus::HeadOverheat,
            PrinterHealthStatus::Error,
        ] {
            assert_eq!(s(json!(status)), status.as_str());
        }
    }
}
