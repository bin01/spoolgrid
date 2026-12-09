//! Raw TCP port 9100 transport for Zebra (ZPL) printers, with `~HS` host
//! status telemetry and honest post-print verification.

use std::time::{Duration, Instant};

use thiserror::Error;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::time::timeout;

use crate::protocol::{
    ConfirmationTier, JobAckStatus, PrinterHealthStatus, PrinterTelemetry, SafeRpcAction,
};

const STX: u8 = 0x02;
const ETX: u8 = 0x03;

#[derive(Debug, Error)]
pub enum TransportError {
    #[error("cannot connect to {addr}: {source}")]
    Connect {
        addr: String,
        source: std::io::Error,
    },
    #[error("timed out {operation} {addr}")]
    Timeout {
        operation: &'static str,
        addr: String,
    },
    #[error("I/O error talking to {addr}: {source}")]
    Io {
        addr: String,
        source: std::io::Error,
    },
    #[error("printer at {addr} returned an unparseable ~HS response: {raw:?}")]
    MalformedHostStatus { addr: String, raw: String },
}

/// Parsed Zebra `~HS` Host Status Return. Field for field identical to
/// `ZplHostStatus` in `@spoolgrid/protocol`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ZplHostStatus {
    pub paper_out: bool,
    pub paused: bool,
    pub label_length_dots: u64,
    pub formats_in_buffer: u64,
    pub buffer_full: bool,
    pub comm_diagnostic_mode: bool,
    pub partial_format_in_progress: bool,
    pub corrupt_ram: bool,
    pub head_under_temp: bool,
    pub head_over_temp: bool,
    pub head_up: bool,
    pub ribbon_out: bool,
    pub thermal_transfer_mode: bool,
    pub labels_remaining: u64,
}

/// JavaScript `Number.parseInt(v, 10)` semantics clamped at zero: optional
/// sign, leading digits, anything unparseable or negative is `0`.
fn parse_int_prefix(field: Option<&&str>) -> u64 {
    let Some(text) = field else { return 0 };
    let text = text.trim();
    let unsigned = text.strip_prefix('+').unwrap_or(text);
    let digits: &str = {
        let end = unsigned
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(unsigned.len());
        &unsigned[..end]
    };
    digits.parse().unwrap_or(0)
}

fn bit(field: Option<&&str>) -> bool {
    field.is_some_and(|v| v.trim() == "1")
}

/// Parses the standard three-line `~HS` payload:
///
/// ```text
/// <STX>aaa,b,c,dddd,eee,f,g,h,iii,j,k,l<ETX><CR><LF>
/// <STX>mmm,n,o,p,q,r,s,t,uuuuuuuu,v,www<ETX><CR><LF>
/// <STX>xxxx,y<ETX><CR><LF>
/// ```
///
/// Behaves identically to `parseZplHostStatus` in `@spoolgrid/protocol`,
/// including tolerating a missing third line.
pub fn parse_zpl_host_status(raw: &str) -> Option<ZplHostStatus> {
    let cleaned: Vec<String> = raw
        .replace('\r', "")
        .split('\n')
        .map(|line| line.replace(['\u{2}', '\u{3}'], "").trim().to_string())
        .filter(|line| !line.is_empty())
        .collect();
    if cleaned.len() < 2 {
        return None;
    }
    let line1: Vec<&str> = cleaned[0].split(',').collect();
    let line2: Vec<&str> = cleaned[1].split(',').collect();
    if line1.len() < 12 || line2.len() < 11 {
        return None;
    }
    Some(ZplHostStatus {
        paper_out: bit(line1.get(1)),
        paused: bit(line1.get(2)),
        label_length_dots: parse_int_prefix(line1.get(3)),
        formats_in_buffer: parse_int_prefix(line1.get(4)),
        buffer_full: bit(line1.get(5)),
        comm_diagnostic_mode: bit(line1.get(6)),
        partial_format_in_progress: bit(line1.get(7)),
        corrupt_ram: bit(line1.get(9)),
        head_under_temp: bit(line1.get(10)),
        head_over_temp: bit(line1.get(11)),
        head_up: bit(line2.get(2)),
        ribbon_out: bit(line2.get(3)),
        thermal_transfer_mode: bit(line2.get(4)),
        labels_remaining: parse_int_prefix(line2.get(8)),
    })
}

impl ZplHostStatus {
    /// Health status with the same precedence as `zplHostStatusToTelemetry`.
    pub fn health(&self) -> PrinterHealthStatus {
        if self.head_up {
            PrinterHealthStatus::CoverOpen
        } else if self.paper_out {
            PrinterHealthStatus::PaperOut
        } else if self.ribbon_out {
            PrinterHealthStatus::RibbonOut
        } else if self.head_over_temp {
            PrinterHealthStatus::HeadOverheat
        } else if self.paused {
            PrinterHealthStatus::Paused
        } else if self.corrupt_ram {
            PrinterHealthStatus::Error
        } else {
            PrinterHealthStatus::Online
        }
    }

    /// The fault that prevents printing, if any (`cover_open`, `paper_out`,
    /// `ribbon_out`, `head_overheat`, `paused`, `error`).
    pub fn fault_reason(&self) -> Option<&'static str> {
        match self.health() {
            PrinterHealthStatus::Online => None,
            fault => Some(fault.as_str()),
        }
    }

    /// True once the printer has nothing queued or half-parsed.
    pub fn is_idle(&self) -> bool {
        self.formats_in_buffer == 0 && !self.partial_format_in_progress
    }

    pub fn to_telemetry(&self, raw_hs: &str, now_ms: i64) -> PrinterTelemetry {
        PrinterTelemetry {
            status: self.health(),
            paper_out: self.paper_out,
            cover_open: self.head_up,
            ribbon_out: self.ribbon_out,
            paused: self.paused,
            head_overheat: self.head_over_temp,
            labels_remaining: Some(self.labels_remaining),
            raw_hs: Some(raw_hs.to_string()),
            updated_at_ms: now_ms,
        }
    }
}

/// A parsed `~HS` reply together with the raw bytes it came from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostStatusReply {
    pub status: ZplHostStatus,
    pub raw: String,
}

impl HostStatusReply {
    pub fn telemetry(&self, now_ms: i64) -> PrinterTelemetry {
        self.status.to_telemetry(&self.raw, now_ms)
    }
}

/// The ZPL immediate command for a safe RPC action.
pub fn rpc_command(action: SafeRpcAction) -> &'static str {
    match action {
        SafeRpcAction::CancelJob => "~JA",
        SafeRpcAction::CalibrateZplMedia => "~JC",
        SafeRpcAction::ResumePrinter => "~PS",
        SafeRpcAction::RefreshTelemetry => "~HS",
    }
}

/// Result of [`Tcp9100Transport::send_safe_rpc`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RpcOutcome {
    /// The immediate command that was written, e.g. `~JC`.
    pub command: &'static str,
    /// Host status sampled after the command, when the printer answered.
    pub host_status: Option<HostStatusReply>,
}

/// Outcome of a verified print, ready to be turned into a `job.ack`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrintOutcome {
    pub status: JobAckStatus,
    pub confirmation_tier: Option<ConfirmationTier>,
    /// For `held_printer_fault`: a `PrinterHealthStatus` literal. For
    /// `failed`: a short machine-readable reason.
    pub fault_reason: Option<String>,
    /// Most recent host status observed during the job.
    pub host_status: Option<HostStatusReply>,
    /// Whether any payload bytes were written to the printer.
    pub payload_sent: bool,
}

impl PrintOutcome {
    fn failed(reason: String) -> Self {
        Self {
            status: JobAckStatus::Failed,
            confirmation_tier: None,
            fault_reason: Some(reason),
            host_status: None,
            payload_sent: false,
        }
    }
}

/// Async raw-socket transport. Cheap to clone; holds only timeouts.
#[derive(Debug, Clone)]
pub struct Tcp9100Transport {
    pub connect_timeout: Duration,
    /// Per read/write operation.
    pub io_timeout: Duration,
    /// How long to wait for a `~HS` reply.
    pub status_timeout: Duration,
    /// How long to keep polling `~HS` for the receive buffer to drain before
    /// downgrading the result to `spooled_to_os`.
    pub verify_timeout: Duration,
    pub verify_poll_interval: Duration,
    /// When a fault appears after the payload was sent, issue `~JA` so the
    /// label is not left in the printer's buffer. The relay holds the job and
    /// re-dispatches it once the printer is healthy; without the cancel the
    /// buffered copy would print as a duplicate when the fault clears.
    pub cancel_on_fault: bool,
}

impl Default for Tcp9100Transport {
    fn default() -> Self {
        Self {
            connect_timeout: Duration::from_secs(3),
            io_timeout: Duration::from_secs(5),
            status_timeout: Duration::from_millis(1500),
            verify_timeout: Duration::from_secs(5),
            verify_poll_interval: Duration::from_millis(150),
            cancel_on_fault: true,
        }
    }
}

struct Session<'t> {
    transport: &'t Tcp9100Transport,
    stream: TcpStream,
    addr: String,
}

impl Session<'_> {
    async fn write(&mut self, bytes: &[u8]) -> Result<(), TransportError> {
        let io = |source| TransportError::Io {
            addr: self.addr.clone(),
            source,
        };
        match timeout(self.transport.io_timeout, async {
            self.stream.write_all(bytes).await?;
            self.stream.flush().await
        })
        .await
        {
            Ok(result) => result.map_err(io),
            Err(_) => Err(TransportError::Timeout {
                operation: "writing to",
                addr: self.addr.clone(),
            }),
        }
    }

    /// Sends `~HS` and reads until three `<ETX>` terminated lines arrive.
    async fn host_status(&mut self) -> Result<HostStatusReply, TransportError> {
        self.write(b"~HS").await?;
        let deadline = Instant::now() + self.transport.status_timeout;
        let mut buf: Vec<u8> = Vec::with_capacity(128);
        let mut chunk = [0u8; 256];
        loop {
            let etx_count = buf.iter().filter(|b| **b == ETX).count();
            if etx_count >= 3 {
                break;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            match timeout(remaining, self.stream.read(&mut chunk)).await {
                Ok(Ok(0)) => break,
                Ok(Ok(n)) => buf.extend_from_slice(&chunk[..n]),
                Ok(Err(source)) => {
                    return Err(TransportError::Io {
                        addr: self.addr.clone(),
                        source,
                    })
                }
                // Some firmware omits line 3; two complete lines still parse.
                Err(_) if etx_count >= 2 => break,
                Err(_) => {
                    return Err(TransportError::Timeout {
                        operation: "waiting for ~HS from",
                        addr: self.addr.clone(),
                    })
                }
            }
        }
        // Discard anything before the first STX (stale bytes on the socket).
        let start = buf.iter().position(|b| *b == STX).unwrap_or(0);
        let raw = String::from_utf8_lossy(&buf[start..]).into_owned();
        match parse_zpl_host_status(&raw) {
            Some(status) => Ok(HostStatusReply { status, raw }),
            None => Err(TransportError::MalformedHostStatus {
                addr: self.addr.clone(),
                raw,
            }),
        }
    }

    async fn close(mut self) {
        let _ = self.stream.shutdown().await;
    }
}

impl Tcp9100Transport {
    async fn open(&self, host: &str, port: u16) -> Result<Session<'_>, TransportError> {
        let addr = format!("{host}:{port}");
        match timeout(self.connect_timeout, TcpStream::connect((host, port))).await {
            Ok(Ok(stream)) => {
                let _ = stream.set_nodelay(true);
                Ok(Session {
                    transport: self,
                    stream,
                    addr,
                })
            }
            Ok(Err(source)) => Err(TransportError::Connect { addr, source }),
            Err(_) => Err(TransportError::Timeout {
                operation: "connecting to",
                addr,
            }),
        }
    }

    /// Streams raw bytes (ZPL, ESC/POS, ...) to the printer. No verification.
    pub async fn send_raw(&self, host: &str, port: u16, bytes: &[u8]) -> Result<(), TransportError> {
        let mut session = self.open(host, port).await?;
        session.write(bytes).await?;
        session.close().await;
        Ok(())
    }

    /// Sends `~HS` and parses the three-line Host Status response.
    pub async fn query_host_status(
        &self,
        host: &str,
        port: u16,
    ) -> Result<ZplHostStatus, TransportError> {
        Ok(self.query_host_status_reply(host, port).await?.status)
    }

    /// Like [`Self::query_host_status`] but keeps the raw payload for
    /// telemetry (`raw_hs`).
    pub async fn query_host_status_reply(
        &self,
        host: &str,
        port: u16,
    ) -> Result<HostStatusReply, TransportError> {
        let mut session = self.open(host, port).await?;
        let reply = session.host_status().await;
        session.close().await;
        reply
    }

    /// Sends one of the allow-listed immediate commands: `~JC` (calibrate),
    /// `~PS` (resume), `~JA` (cancel all) or `~HS` (refresh telemetry), then
    /// samples host status on the same connection when the printer answers.
    pub async fn send_safe_rpc(
        &self,
        host: &str,
        port: u16,
        action: SafeRpcAction,
    ) -> Result<RpcOutcome, TransportError> {
        let command = rpc_command(action);
        let mut session = self.open(host, port).await?;
        let host_status = if action == SafeRpcAction::RefreshTelemetry {
            Some(session.host_status().await?)
        } else {
            session.write(command.as_bytes()).await?;
            // Give the firmware a moment to act before sampling state.
            tokio::time::sleep(self.verify_poll_interval).await;
            session.host_status().await.ok()
        };
        session.close().await;
        Ok(RpcOutcome {
            command,
            host_status,
        })
    }

    /// Prints `payload` `copies` times and reports what the *device* says:
    ///
    /// 1. Pre-flight `~HS`: if the printer already reports a fault the
    ///    payload is **not sent** and the job is `held_printer_fault` — a
    ///    label buffered in a faulted printer would print later, after the
    ///    relay has already held or rerouted the job.
    /// 2. The payload is streamed.
    /// 3. `~HS` is polled until the receive buffer is empty with no fault →
    ///    `device_verified_printed` (`device_verified`). A fault that appears
    ///    mid-job → `held_printer_fault` with the exact reason.
    ///
    /// When the device cannot be interrogated (no `~HS` reply, or the buffer
    /// does not drain within `verify_timeout`) the result is honestly
    /// downgraded to `spooled_to_os`; it is never reported as verified.
    pub async fn print_and_verify(
        &self,
        host: &str,
        port: u16,
        payload: &[u8],
        copies: u32,
    ) -> PrintOutcome {
        let mut session = match self.open(host, port).await {
            Ok(session) => session,
            Err(e) => return PrintOutcome::failed(format!("printer_unreachable: {e}")),
        };

        let preflight = session.host_status().await.ok();
        if let Some(reply) = &preflight {
            if let Some(reason) = reply.status.fault_reason() {
                session.close().await;
                return PrintOutcome {
                    status: JobAckStatus::HeldPrinterFault,
                    confirmation_tier: None,
                    fault_reason: Some(reason.to_string()),
                    host_status: preflight,
                    payload_sent: false,
                };
            }
        }

        for _ in 0..copies.max(1) {
            if let Err(e) = session.write(payload).await {
                return PrintOutcome {
                    payload_sent: true,
                    host_status: preflight,
                    ..PrintOutcome::failed(format!("send_failed: {e}"))
                };
            }
        }

        let unverified = |host_status: Option<HostStatusReply>| PrintOutcome {
            status: JobAckStatus::SpooledToOs,
            confirmation_tier: Some(ConfirmationTier::SpooledToOs),
            fault_reason: None,
            host_status,
            payload_sent: true,
        };

        if preflight.is_none() {
            // The device does not speak ~HS; delivery is all we can claim.
            session.close().await;
            return unverified(None);
        }

        let deadline = Instant::now() + self.verify_timeout;
        let mut latest = preflight;
        loop {
            tokio::time::sleep(self.verify_poll_interval).await;
            let reply = match session.host_status().await {
                Ok(reply) => reply,
                Err(_) => {
                    session.close().await;
                    return unverified(latest);
                }
            };
            if let Some(reason) = reply.status.fault_reason() {
                if self.cancel_on_fault {
                    let _ = session.write(b"~JA").await;
                }
                session.close().await;
                return PrintOutcome {
                    status: JobAckStatus::HeldPrinterFault,
                    confirmation_tier: None,
                    fault_reason: Some(reason.to_string()),
                    host_status: Some(reply),
                    payload_sent: true,
                };
            }
            if reply.status.is_idle() {
                session.close().await;
                return PrintOutcome {
                    status: JobAckStatus::DeviceVerifiedPrinted,
                    confirmation_tier: Some(ConfirmationTier::DeviceVerified),
                    fault_reason: None,
                    host_status: Some(reply),
                    payload_sent: true,
                };
            }
            latest = Some(reply);
            if Instant::now() >= deadline {
                session.close().await;
                return unverified(latest);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::{MockFault, MockZebra};

    const ZPL: &str = "^XA^FO50,50^A0N,40,40^FDHELLO SPOOLGRID^FS^XZ";

    fn fast() -> Tcp9100Transport {
        Tcp9100Transport {
            connect_timeout: Duration::from_secs(2),
            io_timeout: Duration::from_secs(2),
            status_timeout: Duration::from_millis(400),
            verify_timeout: Duration::from_secs(2),
            verify_poll_interval: Duration::from_millis(15),
            cancel_on_fault: true,
        }
    }

    #[test]
    fn parses_a_healthy_host_status() {
        let raw = "\x02030,0,0,1218,000,0,0,0,000,0,0,0\x03\r\n\
                   \x02000,0,0,0,1,2,4,0,00000412,1,000\x03\r\n\
                   \x021234,0\x03\r\n";
        let hs = parse_zpl_host_status(raw).unwrap();
        assert_eq!(
            hs,
            ZplHostStatus {
                label_length_dots: 1218,
                thermal_transfer_mode: true,
                labels_remaining: 412,
                ..ZplHostStatus::default()
            }
        );
        assert_eq!(hs.health(), PrinterHealthStatus::Online);
        assert_eq!(hs.fault_reason(), None);
        assert!(hs.is_idle());
        let telemetry = hs.to_telemetry(raw, 77);
        assert_eq!(telemetry.status, PrinterHealthStatus::Online);
        assert_eq!(telemetry.labels_remaining, Some(412));
        assert_eq!(telemetry.raw_hs.as_deref(), Some(raw));
        assert_eq!(telemetry.updated_at_ms, 77);
    }

    #[test]
    fn parses_every_flag() {
        let raw = "\x02030,1,1,0812,007,1,1,1,000,1,1,1\x03\r\n\
                   \x02000,0,1,1,0,2,4,0,00000000,1,000\x03\r\n\
                   \x021234,0\x03\r\n";
        let hs = parse_zpl_host_status(raw).unwrap();
        assert_eq!(
            hs,
            ZplHostStatus {
                paper_out: true,
                paused: true,
                label_length_dots: 812,
                formats_in_buffer: 7,
                buffer_full: true,
                comm_diagnostic_mode: true,
                partial_format_in_progress: true,
                corrupt_ram: true,
                head_under_temp: true,
                head_over_temp: true,
                head_up: true,
                ribbon_out: true,
                thermal_transfer_mode: false,
                labels_remaining: 0,
            }
        );
        assert!(!hs.is_idle());
    }

    #[test]
    fn fault_precedence_matches_the_protocol_package() {
        let base = ZplHostStatus::default();
        let cases = [
            (ZplHostStatus { head_up: true, paper_out: true, paused: true, ..base.clone() }, "cover_open"),
            (ZplHostStatus { paper_out: true, ribbon_out: true, paused: true, ..base.clone() }, "paper_out"),
            (ZplHostStatus { ribbon_out: true, head_over_temp: true, ..base.clone() }, "ribbon_out"),
            (ZplHostStatus { head_over_temp: true, paused: true, ..base.clone() }, "head_overheat"),
            (ZplHostStatus { paused: true, corrupt_ram: true, ..base.clone() }, "paused"),
            (ZplHostStatus { corrupt_ram: true, ..base.clone() }, "error"),
        ];
        for (hs, expected) in cases {
            assert_eq!(hs.fault_reason(), Some(expected));
            assert_eq!(hs.health().as_str(), expected);
        }
    }

    #[test]
    fn parser_edge_cases_match_parse_int_semantics() {
        // Two lines are enough; LF-only line endings; no STX/ETX framing.
        let hs = parse_zpl_host_status(
            "030,0,0,1218,002,0,0,0,000,0,0,0\n000,0,0,0,0,2,4,0,12abc,1,000\n",
        )
        .unwrap();
        assert_eq!(hs.formats_in_buffer, 2);
        assert_eq!(hs.labels_remaining, 12, "parseInt reads the digit prefix");
        // Negative and non-numeric values clamp to zero.
        let hs = parse_zpl_host_status(
            "030,0,0,-5,xyz,0,0,0,000,0,0,0\n000,0,0,0,0,2,4,0,,1,000\n",
        )
        .unwrap();
        assert_eq!((hs.label_length_dots, hs.formats_in_buffer, hs.labels_remaining), (0, 0, 0));
        // Too few lines or fields.
        assert_eq!(parse_zpl_host_status(""), None);
        assert_eq!(parse_zpl_host_status("\x02030,0,0\x03\r\n"), None);
        assert_eq!(
            parse_zpl_host_status("030,0,0,1218,000,0,0,0,000,0,0\n000,0,0,0,0,2,4,0,0,1,000\n"),
            None
        );
        assert_eq!(
            parse_zpl_host_status("030,0,0,1218,000,0,0,0,000,0,0,0\n000,0,0,0,0,2,4,0,0,1\n"),
            None
        );
    }

    #[test]
    fn safe_rpc_actions_map_to_immediate_commands() {
        assert_eq!(rpc_command(SafeRpcAction::CalibrateZplMedia), "~JC");
        assert_eq!(rpc_command(SafeRpcAction::ResumePrinter), "~PS");
        assert_eq!(rpc_command(SafeRpcAction::CancelJob), "~JA");
        assert_eq!(rpc_command(SafeRpcAction::RefreshTelemetry), "~HS");
    }

    #[tokio::test]
    async fn send_raw_delivers_exact_bytes_to_port_9100() {
        let zebra = MockZebra::start().await;
        fast()
            .send_raw(&zebra.host(), zebra.port(), ZPL.as_bytes())
            .await
            .unwrap();
        zebra.wait_for_data(ZPL.len()).await;
        assert_eq!(zebra.received_text(), ZPL);
        assert!(zebra.commands().is_empty());
    }

    #[tokio::test]
    async fn query_host_status_reads_the_three_line_response() {
        let zebra = MockZebra::start().await;
        zebra.set_labels_remaining(321);
        let hs = fast()
            .query_host_status(&zebra.host(), zebra.port())
            .await
            .unwrap();
        assert_eq!(hs.labels_remaining, 321);
        assert_eq!(hs.fault_reason(), None);
        assert_eq!(zebra.commands(), vec!["~HS"]);

        let reply = fast()
            .query_host_status_reply(&zebra.host(), zebra.port())
            .await
            .unwrap();
        assert!(reply.raw.starts_with('\u{2}'));
        assert_eq!(reply.raw.matches('\u{3}').count(), 3);
    }

    #[tokio::test]
    async fn online_printer_is_device_verified_after_buffer_drains() {
        let zebra = MockZebra::start().await;
        // Pre-flight sees an idle printer; then the label is still in the
        // buffer for two polls before the printer reports idle again.
        zebra.script_formats_in_buffer(&[0, 1, 1, 0]);
        let outcome = fast()
            .print_and_verify(&zebra.host(), zebra.port(), ZPL.as_bytes(), 1)
            .await;
        assert_eq!(outcome.status, JobAckStatus::DeviceVerifiedPrinted);
        assert_eq!(outcome.confirmation_tier, Some(ConfirmationTier::DeviceVerified));
        assert_eq!(outcome.fault_reason, None);
        assert!(outcome.payload_sent);
        assert!(outcome.host_status.unwrap().status.is_idle());
        assert_eq!(zebra.received_text(), ZPL);
        // pre-flight + three verification polls, all on one connection.
        assert_eq!(zebra.commands(), vec!["~HS", "~HS", "~HS", "~HS"]);
        assert_eq!(zebra.connection_count(), 1);
    }

    #[tokio::test]
    async fn copies_are_streamed_back_to_back() {
        let zebra = MockZebra::start().await;
        let outcome = fast()
            .print_and_verify(&zebra.host(), zebra.port(), ZPL.as_bytes(), 3)
            .await;
        assert_eq!(outcome.status, JobAckStatus::DeviceVerifiedPrinted);
        assert_eq!(zebra.received_text(), ZPL.repeat(3));
    }

    #[tokio::test]
    async fn cover_open_holds_the_job_without_sending_the_label() {
        let zebra = MockZebra::start().await;
        zebra.set_fault(MockFault::CoverOpen, true);
        let outcome = fast()
            .print_and_verify(&zebra.host(), zebra.port(), ZPL.as_bytes(), 1)
            .await;
        assert_eq!(outcome.status, JobAckStatus::HeldPrinterFault);
        assert_eq!(outcome.fault_reason.as_deref(), Some("cover_open"));
        assert_eq!(outcome.confirmation_tier, None);
        assert!(!outcome.payload_sent);
        assert_eq!(zebra.received_text(), "", "a faulted printer must not buffer the label");
        assert!(outcome.host_status.unwrap().status.head_up);
    }

    #[tokio::test]
    async fn each_fault_flag_maps_to_its_exact_reason() {
        for (fault, reason) in [
            (MockFault::PaperOut, "paper_out"),
            (MockFault::RibbonOut, "ribbon_out"),
            (MockFault::Paused, "paused"),
            (MockFault::HeadOverTemp, "head_overheat"),
        ] {
            let zebra = MockZebra::start().await;
            zebra.set_fault(fault, true);
            let outcome = fast()
                .print_and_verify(&zebra.host(), zebra.port(), ZPL.as_bytes(), 1)
                .await;
            assert_eq!(outcome.status, JobAckStatus::HeldPrinterFault, "{reason}");
            assert_eq!(outcome.fault_reason.as_deref(), Some(reason));
        }
    }

    #[tokio::test]
    async fn paper_out_mid_job_is_held_and_the_buffer_is_cancelled() {
        let zebra = MockZebra::start().await;
        zebra.script_formats_in_buffer(&[0, 1, 1]);
        // The roll runs out once the label data has arrived.
        zebra.fault_after_data(MockFault::PaperOut);
        let outcome = fast()
            .print_and_verify(&zebra.host(), zebra.port(), ZPL.as_bytes(), 1)
            .await;
        assert_eq!(outcome.status, JobAckStatus::HeldPrinterFault);
        assert_eq!(outcome.fault_reason.as_deref(), Some("paper_out"));
        assert!(outcome.payload_sent);
        zebra.wait_for_command("~JA").await;
        assert_eq!(zebra.commands().last().map(String::as_str), Some("~JA"));

        // With cancel_on_fault disabled the buffer is left alone.
        let zebra = MockZebra::start().await;
        zebra.fault_after_data(MockFault::PaperOut);
        let transport = Tcp9100Transport { cancel_on_fault: false, ..fast() };
        let outcome = transport
            .print_and_verify(&zebra.host(), zebra.port(), ZPL.as_bytes(), 1)
            .await;
        assert_eq!(outcome.status, JobAckStatus::HeldPrinterFault);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(!zebra.commands().iter().any(|c| c == "~JA"));
    }

    #[tokio::test]
    async fn a_buffer_that_never_drains_is_not_claimed_as_verified() {
        let zebra = MockZebra::start().await;
        zebra.set_stuck_formats(2);
        let transport = Tcp9100Transport {
            verify_timeout: Duration::from_millis(120),
            ..fast()
        };
        let outcome = transport
            .print_and_verify(&zebra.host(), zebra.port(), ZPL.as_bytes(), 1)
            .await;
        assert_eq!(outcome.status, JobAckStatus::SpooledToOs);
        assert_eq!(outcome.confirmation_tier, Some(ConfirmationTier::SpooledToOs));
        assert_eq!(outcome.host_status.unwrap().status.formats_in_buffer, 2);
    }

    #[tokio::test]
    async fn a_device_without_host_status_is_only_spooled() {
        let zebra = MockZebra::start().await;
        zebra.set_answers_host_status(false);
        let transport = Tcp9100Transport {
            status_timeout: Duration::from_millis(80),
            ..fast()
        };
        let outcome = transport
            .print_and_verify(&zebra.host(), zebra.port(), ZPL.as_bytes(), 1)
            .await;
        assert_eq!(outcome.status, JobAckStatus::SpooledToOs);
        assert_eq!(outcome.confirmation_tier, Some(ConfirmationTier::SpooledToOs));
        assert!(outcome.payload_sent);
        zebra.wait_for_data(ZPL.len()).await;
        assert_eq!(zebra.received_text(), ZPL);

        let err = transport
            .query_host_status(&zebra.host(), zebra.port())
            .await
            .unwrap_err();
        assert!(matches!(err, TransportError::Timeout { .. }), "{err}");
    }

    #[tokio::test]
    async fn an_unreachable_printer_fails_the_job() {
        // Bind then drop to obtain a port nothing is listening on.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let outcome = fast()
            .print_and_verify("127.0.0.1", port, ZPL.as_bytes(), 1)
            .await;
        assert_eq!(outcome.status, JobAckStatus::Failed);
        assert!(outcome.fault_reason.unwrap().starts_with("printer_unreachable"));
        assert!(!outcome.payload_sent);
        assert!(matches!(
            fast().send_raw("127.0.0.1", port, b"x").await,
            Err(TransportError::Connect { .. })
        ));
    }

    #[tokio::test]
    async fn safe_rpc_commands_reach_the_printer() {
        let zebra = MockZebra::start().await;
        let transport = fast();

        let calibrate = transport
            .send_safe_rpc(&zebra.host(), zebra.port(), SafeRpcAction::CalibrateZplMedia)
            .await
            .unwrap();
        assert_eq!(calibrate.command, "~JC");
        assert!(calibrate.host_status.is_some());

        // ~PS really resumes a paused printer.
        zebra.set_fault(MockFault::Paused, true);
        let resume = transport
            .send_safe_rpc(&zebra.host(), zebra.port(), SafeRpcAction::ResumePrinter)
            .await
            .unwrap();
        assert_eq!(resume.command, "~PS");
        assert_eq!(resume.host_status.unwrap().status.fault_reason(), None);

        // ~JA clears the receive buffer.
        zebra.set_stuck_formats(3);
        let cancel = transport
            .send_safe_rpc(&zebra.host(), zebra.port(), SafeRpcAction::CancelJob)
            .await
            .unwrap();
        assert_eq!(cancel.command, "~JA");
        assert_eq!(cancel.host_status.unwrap().status.formats_in_buffer, 0);

        let refresh = transport
            .send_safe_rpc(&zebra.host(), zebra.port(), SafeRpcAction::RefreshTelemetry)
            .await
            .unwrap();
        assert_eq!(refresh.command, "~HS");
        assert!(refresh.host_status.is_some());

        assert_eq!(
            zebra.commands(),
            vec!["~JC", "~HS", "~PS", "~HS", "~JA", "~HS", "~HS"]
        );
        assert_eq!(zebra.received_text(), "", "RPCs never send label data");
    }
}
