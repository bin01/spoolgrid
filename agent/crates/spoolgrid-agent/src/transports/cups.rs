//! CUPS discovery and printing for macOS and Linux (`lpstat` / `lp`).
//!
//! Jobs handed to CUPS are reported as `spooled_to_os`: a zero exit status
//! from `lp` means the spooler accepted the job, not that paper came out.
//! This backend never claims `device_verified`.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use thiserror::Error;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::protocol::{ConfirmationTier, PrinterProtocol};

/// The strongest claim this backend can make.
pub const CONFIRMATION_TIER: ConfirmationTier = ConfirmationTier::SpooledToOs;

#[derive(Debug, Error)]
pub enum CupsError {
    #[error("cannot run `{program}`: {source}")]
    Spawn {
        program: String,
        source: std::io::Error,
    },
    #[error("`{program}` exited with {status}: {stderr}")]
    Failed {
        program: String,
        status: String,
        stderr: String,
    },
    #[error("`{program}` did not finish within {seconds}s")]
    Timeout { program: String, seconds: u64 },
    #[error("invalid print request: {0}")]
    InvalidRequest(String),
}

/// A print queue installed in the local CUPS server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CupsPrinter {
    pub queue: String,
    pub device_uri: Option<String>,
    /// False when the queue is disabled/paused.
    pub enabled: bool,
    /// `idle`, `printing`, `disabled` or `unknown`.
    pub state: String,
}

/// Capabilities inferred from a queue's name and device URI.
#[derive(Debug, Clone, PartialEq)]
pub struct InferredCapabilities {
    pub protocol: PrinterProtocol,
    pub dpi: u16,
    pub media_width_mm: f64,
    pub model: String,
    /// Whether payloads must bypass CUPS filters (`lp -o raw`).
    pub raw: bool,
}

impl CupsPrinter {
    /// Best-effort classification. CUPS exposes no reliable capability API
    /// through `lpstat`, so this is a heuristic over well-known label
    /// printer names; anything unrecognised is treated as a PDF page printer.
    pub fn infer_capabilities(&self) -> InferredCapabilities {
        let haystack = format!(
            "{} {}",
            self.queue.to_ascii_lowercase(),
            self.device_uri.as_deref().unwrap_or("").to_ascii_lowercase()
        );
        let has = |needles: &[&str]| needles.iter().any(|n| haystack.contains(n));
        let model = self.queue.replace('_', " ");
        if has(&["zebra", "zpl", "zd4", "zd6", "zt2", "zt4", "gk420", "gx420", "zp450", "zp505"]) {
            InferredCapabilities {
                protocol: PrinterProtocol::Zpl,
                dpi: if has(&["300dpi", "300_dpi", "-300"]) { 300 } else { 203 },
                media_width_mm: 101.6,
                model,
                raw: true,
            }
        } else if has(&["rollo", "dymo", "labelwriter", "brother_ql", "munbyn", "4xl"]) {
            InferredCapabilities {
                protocol: PrinterProtocol::RasterThermal,
                dpi: if has(&["dymo", "labelwriter", "brother_ql"]) { 300 } else { 203 },
                media_width_mm: 101.6,
                model,
                raw: false,
            }
        } else if has(&["tm-t", "tm_t", "epson_tm", "star_tsp", "escpos", "receipt"]) {
            InferredCapabilities {
                protocol: PrinterProtocol::Escpos,
                dpi: 203,
                media_width_mm: 80.0,
                model,
                raw: true,
            }
        } else {
            InferredCapabilities {
                protocol: PrinterProtocol::PdfLaser,
                dpi: 600,
                media_width_mm: 215.9,
                model,
                raw: false,
            }
        }
    }
}

/// Parses the combined output of `lpstat -p -v` (C locale).
///
/// ```text
/// printer Zebra_ZD421 is idle.  enabled since Tue Dec  8 09:12:01 2026
/// printer Old_Laser disabled since Mon Dec  7 18:00:00 2026 -
///         reason unknown
/// device for Zebra_ZD421: socket://10.0.4.21:9100
/// ```
pub fn parse_lpstat(output: &str) -> Vec<CupsPrinter> {
    let mut printers: Vec<CupsPrinter> = Vec::new();
    for line in output.lines() {
        if let Some(rest) = line.strip_prefix("printer ") {
            let mut parts = rest.splitn(2, char::is_whitespace);
            let Some(queue) = parts.next().filter(|q| !q.is_empty()) else {
                continue;
            };
            let detail = parts.next().unwrap_or("");
            let disabled = detail.starts_with("disabled") || detail.contains(" disabled");
            let state = if disabled {
                "disabled"
            } else if detail.contains("is idle") {
                "idle"
            } else if detail.contains("now printing") {
                "printing"
            } else {
                "unknown"
            };
            match printers.iter_mut().find(|p| p.queue == queue) {
                Some(existing) => {
                    existing.enabled = !disabled;
                    existing.state = state.to_string();
                }
                None => printers.push(CupsPrinter {
                    queue: queue.to_string(),
                    device_uri: None,
                    enabled: !disabled,
                    state: state.to_string(),
                }),
            }
        } else if let Some(rest) = line.strip_prefix("device for ") {
            let Some((queue, uri)) = rest.split_once(':') else {
                continue;
            };
            let (queue, uri) = (queue.trim(), uri.trim());
            if queue.is_empty() {
                continue;
            }
            let uri = (!uri.is_empty()).then(|| uri.to_string());
            match printers.iter_mut().find(|p| p.queue == queue) {
                Some(existing) => existing.device_uri = uri,
                None => printers.push(CupsPrinter {
                    queue: queue.to_string(),
                    device_uri: uri,
                    enabled: true,
                    state: "unknown".to_string(),
                }),
            }
        }
    }
    printers
}

/// Extracts `Zebra-42` from `request id is Zebra-42 (1 file(s))`.
pub fn parse_lp_request_id(stdout: &str) -> Option<String> {
    stdout
        .split("request id is ")
        .nth(1)
        .and_then(|rest| rest.split_whitespace().next())
        .map(str::to_string)
}

/// Options for one `lp` submission.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CupsPrintRequest<'a> {
    pub queue: &'a str,
    pub copies: u32,
    /// Bypass CUPS filters; required for ZPL / ESC/POS byte streams.
    pub raw: bool,
    /// Job title shown in the queue (the SpoolGrid job id).
    pub title: Option<&'a str>,
}

/// Builds the `lp` argument vector. The document itself is piped on stdin.
pub fn lp_args(request: &CupsPrintRequest<'_>) -> Result<Vec<String>, CupsError> {
    // Arguments are passed without a shell, but a queue starting with `-`
    // would still be parsed by `lp` as an option.
    if request.queue.is_empty()
        || request.queue.starts_with('-')
        || request.queue.chars().any(|c| c.is_whitespace() || c == '/' || c == '#')
    {
        return Err(CupsError::InvalidRequest(format!(
            "`{}` is not a valid CUPS queue name",
            request.queue
        )));
    }
    if !(1..=100).contains(&request.copies) {
        return Err(CupsError::InvalidRequest(format!(
            "copies must be 1-100, got {}",
            request.copies
        )));
    }
    let mut args = vec![
        "-d".to_string(),
        request.queue.to_string(),
        "-n".to_string(),
        request.copies.to_string(),
    ];
    if request.raw {
        args.push("-o".to_string());
        args.push("raw".to_string());
    }
    if let Some(title) = request.title {
        args.push("-t".to_string());
        args.push(title.to_string());
    }
    Ok(args)
}

/// A job accepted by the spooler.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CupsJob {
    /// CUPS request id (`<queue>-<n>`) when `lp` reported one.
    pub request_id: Option<String>,
    pub confirmation_tier: ConfirmationTier,
}

/// Handle to the local CUPS command-line tools.
#[derive(Debug, Clone)]
pub struct CupsBackend {
    pub lpstat_program: PathBuf,
    pub lp_program: PathBuf,
    pub command_timeout: Duration,
}

impl Default for CupsBackend {
    fn default() -> Self {
        Self {
            lpstat_program: PathBuf::from("lpstat"),
            lp_program: PathBuf::from("lp"),
            command_timeout: Duration::from_secs(15),
        }
    }
}

impl CupsBackend {
    /// Lists installed queues via `lpstat -p -v`.
    ///
    /// Returns an empty list when CUPS is not installed, the scheduler is not
    /// running, or no printers exist — a packing station without OS printers
    /// is a normal configuration, not an error.
    pub async fn discover(&self) -> Vec<CupsPrinter> {
        let mut command = Command::new(&self.lpstat_program);
        command
            .args(["-p", "-v"])
            // Force untranslated output so the parser is locale independent.
            .env("LC_ALL", "C")
            .env("LANG", "C")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        match tokio::time::timeout(self.command_timeout, command.output()).await {
            Ok(Ok(output)) => {
                // lpstat exits non-zero when there are no destinations but may
                // still have printed partial results; parse whatever we got.
                parse_lpstat(&String::from_utf8_lossy(&output.stdout))
            }
            Ok(Err(error)) => {
                tracing::debug!(%error, "lpstat unavailable; no OS printers discovered");
                Vec::new()
            }
            Err(_) => {
                tracing::warn!("lpstat timed out; no OS printers discovered");
                Vec::new()
            }
        }
    }

    /// Submits `payload` with `lp -d <queue> -n <copies> [-o raw]`.
    pub async fn print(
        &self,
        request: &CupsPrintRequest<'_>,
        payload: &[u8],
    ) -> Result<CupsJob, CupsError> {
        let program = self.lp_program.display().to_string();
        let args = lp_args(request)?;
        if payload.is_empty() {
            return Err(CupsError::InvalidRequest("document is empty".into()));
        }
        let mut child = Command::new(&self.lp_program)
            .args(&args)
            .env("LC_ALL", "C")
            .env("LANG", "C")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|source| CupsError::Spawn {
                program: program.clone(),
                source,
            })?;

        let mut stdin = child.stdin.take().expect("stdin was piped");
        let run = async {
            // A failed write (lp exited early) surfaces through the exit
            // status and stderr below, which is the more useful error.
            let _ = stdin.write_all(payload).await;
            let _ = stdin.shutdown().await;
            drop(stdin);
            child.wait_with_output().await
        };
        let output = match tokio::time::timeout(self.command_timeout, run).await {
            Ok(Ok(output)) => output,
            Ok(Err(source)) => return Err(CupsError::Spawn { program, source }),
            Err(_) => {
                return Err(CupsError::Timeout {
                    program,
                    seconds: self.command_timeout.as_secs(),
                })
            }
        };
        if !output.status.success() {
            return Err(CupsError::Failed {
                program,
                status: output.status.to_string(),
                stderr: String::from_utf8_lossy(&output.stderr).trim().to_string(),
            });
        }
        Ok(CupsJob {
            request_id: parse_lp_request_id(&String::from_utf8_lossy(&output.stdout)),
            confirmation_tier: CONFIRMATION_TIER,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LPSTAT: &str = "\
printer Zebra_ZD421 is idle.  enabled since Tue Dec  8 09:12:01 2026
printer HP_LaserJet_M404 now printing HP_LaserJet_M404-17.  enabled since Tue Dec  8 09:14:44 2026
printer Old_Rollo disabled since Mon Dec  7 18:00:00 2026 -
\treason unknown
device for Zebra_ZD421: socket://10.0.4.21:9100
device for HP_LaserJet_M404: ipp://hp-m404.local/ipp/print
device for Old_Rollo: usb://Rollo/Printer?serial=R1
";

    #[test]
    fn parses_lpstat_printers_and_devices() {
        let printers = parse_lpstat(LPSTAT);
        assert_eq!(
            printers,
            vec![
                CupsPrinter {
                    queue: "Zebra_ZD421".into(),
                    device_uri: Some("socket://10.0.4.21:9100".into()),
                    enabled: true,
                    state: "idle".into(),
                },
                CupsPrinter {
                    queue: "HP_LaserJet_M404".into(),
                    device_uri: Some("ipp://hp-m404.local/ipp/print".into()),
                    enabled: true,
                    state: "printing".into(),
                },
                CupsPrinter {
                    queue: "Old_Rollo".into(),
                    device_uri: Some("usb://Rollo/Printer?serial=R1".into()),
                    enabled: false,
                    state: "disabled".into(),
                },
            ]
        );
    }

    #[test]
    fn empty_or_error_output_yields_no_printers() {
        assert!(parse_lpstat("").is_empty());
        assert!(parse_lpstat("lpstat: No destinations added.\n").is_empty());
        assert!(parse_lpstat("lpstat: Bad file descriptor\n").is_empty());
        // Device lines alone still produce a queue.
        let only_devices = parse_lpstat("device for Q1: ipp://x/y\n");
        assert_eq!(only_devices.len(), 1);
        assert_eq!(only_devices[0].state, "unknown");
    }

    #[test]
    fn infers_capabilities_from_queue_names() {
        let printers = parse_lpstat(LPSTAT);
        let zebra = printers[0].infer_capabilities();
        assert_eq!((zebra.protocol, zebra.dpi, zebra.raw), (PrinterProtocol::Zpl, 203, true));
        assert_eq!(zebra.model, "Zebra ZD421");
        let laser = printers[1].infer_capabilities();
        assert_eq!((laser.protocol, laser.raw), (PrinterProtocol::PdfLaser, false));
        let rollo = printers[2].infer_capabilities();
        assert_eq!((rollo.protocol, rollo.dpi, rollo.raw), (PrinterProtocol::RasterThermal, 203, false));
    }

    #[test]
    fn builds_lp_arguments() {
        let pdf = CupsPrintRequest { queue: "HP_LaserJet", copies: 2, raw: false, title: None };
        assert_eq!(lp_args(&pdf).unwrap(), ["-d", "HP_LaserJet", "-n", "2"]);
        let zpl = CupsPrintRequest { queue: "Zebra", copies: 1, raw: true, title: Some("job_1") };
        assert_eq!(
            lp_args(&zpl).unwrap(),
            ["-d", "Zebra", "-n", "1", "-o", "raw", "-t", "job_1"]
        );
        for queue in ["", "-oraw", "has space", "a/b"] {
            let bad = CupsPrintRequest { queue, copies: 1, raw: false, title: None };
            assert!(matches!(lp_args(&bad), Err(CupsError::InvalidRequest(_))), "{queue:?}");
        }
        let too_many = CupsPrintRequest { queue: "Q", copies: 101, raw: false, title: None };
        assert!(lp_args(&too_many).is_err());
    }

    #[test]
    fn parses_lp_request_ids() {
        assert_eq!(
            parse_lp_request_id("request id is Zebra_ZD421-42 (1 file(s))\n").as_deref(),
            Some("Zebra_ZD421-42")
        );
        assert_eq!(parse_lp_request_id("something else"), None);
    }

    #[tokio::test]
    async fn discovery_is_empty_when_lpstat_is_missing() {
        let backend = CupsBackend {
            lpstat_program: PathBuf::from("/nonexistent/spoolgrid-lpstat"),
            ..CupsBackend::default()
        };
        assert!(backend.discover().await.is_empty());
    }

    #[cfg(unix)]
    mod with_fake_tools {
        use super::*;
        use std::os::unix::fs::PermissionsExt;

        fn script(dir: &std::path::Path, name: &str, body: &str) -> PathBuf {
            let path = dir.join(name);
            std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        }

        #[tokio::test]
        async fn discover_runs_lpstat_and_parses_its_output() {
            let dir = tempfile::tempdir().unwrap();
            let lpstat = script(
                dir.path(),
                "lpstat",
                "echo \"$@\" > \"$(dirname \"$0\")/lpstat.args\"\n\
                 echo 'printer Zebra_Bench is idle.  enabled since today'\n\
                 echo 'device for Zebra_Bench: socket://10.0.0.9:9100'",
            );
            let backend = CupsBackend { lpstat_program: lpstat, ..CupsBackend::default() };
            let printers = backend.discover().await;
            assert_eq!(printers.len(), 1);
            assert_eq!(printers[0].queue, "Zebra_Bench");
            assert_eq!(printers[0].device_uri.as_deref(), Some("socket://10.0.0.9:9100"));
            let args = std::fs::read_to_string(dir.path().join("lpstat.args")).unwrap();
            assert_eq!(args.trim(), "-p -v");
        }

        #[tokio::test]
        async fn discover_tolerates_a_stopped_scheduler() {
            let dir = tempfile::tempdir().unwrap();
            let lpstat = script(
                dir.path(),
                "lpstat",
                "echo 'lpstat: Unable to connect to server' >&2\nexit 1",
            );
            let backend = CupsBackend { lpstat_program: lpstat, ..CupsBackend::default() };
            assert!(backend.discover().await.is_empty());
        }

        #[tokio::test]
        async fn print_pipes_the_document_to_lp_and_reports_spooled_to_os() {
            let dir = tempfile::tempdir().unwrap();
            let lp = script(
                dir.path(),
                "lp",
                "d=\"$(dirname \"$0\")\"\n\
                 echo \"$@\" > \"$d/lp.args\"\n\
                 cat > \"$d/lp.stdin\"\n\
                 echo 'request id is Zebra_Bench-7 (1 file(s))'",
            );
            let backend = CupsBackend { lp_program: lp, ..CupsBackend::default() };
            let request = CupsPrintRequest {
                queue: "Zebra_Bench",
                copies: 2,
                raw: true,
                title: Some("job_abc"),
            };
            let job = backend.print(&request, b"^XA^FDhi^FS^XZ").await.unwrap();
            assert_eq!(job.request_id.as_deref(), Some("Zebra_Bench-7"));
            assert_eq!(job.confirmation_tier, ConfirmationTier::SpooledToOs);
            assert_eq!(
                std::fs::read_to_string(dir.path().join("lp.args")).unwrap().trim(),
                "-d Zebra_Bench -n 2 -o raw -t job_abc"
            );
            assert_eq!(
                std::fs::read(dir.path().join("lp.stdin")).unwrap(),
                b"^XA^FDhi^FS^XZ"
            );
        }

        #[tokio::test]
        async fn print_surfaces_lp_failures_with_stderr() {
            let dir = tempfile::tempdir().unwrap();
            let lp = script(
                dir.path(),
                "lp",
                "cat > /dev/null\necho 'lp: The printer or class does not exist.' >&2\nexit 1",
            );
            let backend = CupsBackend { lp_program: lp, ..CupsBackend::default() };
            let request = CupsPrintRequest { queue: "Ghost", copies: 1, raw: false, title: None };
            let err = backend.print(&request, b"%PDF-1.4").await.unwrap_err();
            match err {
                CupsError::Failed { status, stderr, .. } => {
                    assert!(status.contains('1'), "{status}");
                    assert_eq!(stderr, "lp: The printer or class does not exist.");
                }
                other => panic!("expected Failed, got {other}"),
            }

            let missing = CupsBackend {
                lp_program: PathBuf::from("/nonexistent/spoolgrid-lp"),
                ..CupsBackend::default()
            };
            assert!(matches!(
                missing.print(&request, b"%PDF").await,
                Err(CupsError::Spawn { .. })
            ));
            assert!(matches!(
                backend.print(&request, b"").await,
                Err(CupsError::InvalidRequest(_))
            ));
        }
    }
}
