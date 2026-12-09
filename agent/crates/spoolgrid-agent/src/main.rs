//! `spoolgrid-agent` command-line interface.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use clap::{Parser, Subcommand, ValueEnum};
use label_dsl::{compile_to_svg, compile_to_zpl, Dpi, LabelDocument};
use spoolgrid_agent::config::{slug, AgentConfig, MaintenanceWindow, ScaleConfig};
use spoolgrid_agent::protocol::LocationHint;
use spoolgrid_agent::relay_client::{collect_printers, run_agent, AgentOptions, PrinterBackend};
use spoolgrid_agent::transports::cups::CupsBackend;

#[derive(Parser)]
#[command(
    name = "spoolgrid-agent",
    version,
    about = "SpoolGrid local packing-station agent",
    propagate_version = true
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Write (or update) the agent config; suitable for unattended provisioning
    Enroll(EnrollArgs),
    /// List the printers installed on this machine and their capabilities
    Discover(DiscoverArgs),
    /// Run the agent daemon until SIGINT/SIGTERM
    Run(RunArgs),
    /// Compile a label-dsl document to ZPL (stdout) and optionally an SVG preview
    CompileLabel(CompileLabelArgs),
}

#[derive(clap::Args)]
struct EnrollArgs {
    /// Relay origin, e.g. ws://127.0.0.1:8787 or wss://relay.example.com
    #[arg(long)]
    relay: String,
    /// API key used to authenticate with the relay
    #[arg(long, env = "SPOOLGRID_API_KEY", hide_env_values = true)]
    token: String,
    /// Warehouse location id
    #[arg(long)]
    location: String,
    /// Packing station id
    #[arg(long)]
    station: String,
    /// Agent id (defaults to agent-<hostname>)
    #[arg(long)]
    agent_id: Option<String>,
    /// Cloudflare location hint for the warehouse's Durable Object
    #[arg(long, value_enum, default_value_t = HintArg::Enam)]
    location_hint: HintArg,
    /// Do not advertise printers installed in the OS
    #[arg(long)]
    no_discover: bool,
    /// Config file to write
    #[arg(long, default_value = "spoolgrid.toml")]
    config: PathBuf,
}

#[derive(clap::Args)]
struct DiscoverArgs {
    /// Also list the TCP 9100 printers configured in this file
    #[arg(long)]
    config: Option<PathBuf>,
    /// Emit JSON instead of a table
    #[arg(long)]
    json: bool,
}

#[derive(clap::Args)]
struct RunArgs {
    #[arg(long, default_value = "spoolgrid.toml")]
    config: PathBuf,
}

#[derive(clap::Args)]
struct CompileLabelArgs {
    /// Built-in template to compile
    #[arg(long, value_enum, required_unless_present = "input", conflicts_with = "input")]
    preset: Option<Preset>,
    /// Label document (JSON) to compile instead of a preset
    #[arg(long)]
    input: Option<PathBuf>,
    /// Target print-head resolution (overrides the document's dpi)
    #[arg(long, value_parser = parse_dpi)]
    dpi: Option<Dpi>,
    /// Template variable, repeatable: --var sscc=106141411234567897
    #[arg(long = "var", value_name = "NAME=VALUE", value_parser = parse_var)]
    vars: Vec<(String, String)>,
    /// Write an SVG preview to this file
    #[arg(long, value_name = "FILE")]
    svg: Option<PathBuf>,
    /// Write the ZPL to this file instead of stdout
    #[arg(long, value_name = "FILE")]
    out: Option<PathBuf>,
}

#[derive(Clone, Copy, ValueEnum)]
enum Preset {
    /// 4x6 GS1-128 SSCC-18 retail carton compliance label
    RetailGs1,
}

#[derive(Clone, Copy, ValueEnum)]
enum HintArg {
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

impl From<HintArg> for LocationHint {
    fn from(value: HintArg) -> Self {
        match value {
            HintArg::Wnam => LocationHint::Wnam,
            HintArg::Enam => LocationHint::Enam,
            HintArg::Sam => LocationHint::Sam,
            HintArg::Weur => LocationHint::Weur,
            HintArg::Eeur => LocationHint::Eeur,
            HintArg::Apac => LocationHint::Apac,
            HintArg::Oc => LocationHint::Oc,
            HintArg::Afr => LocationHint::Afr,
            HintArg::Me => LocationHint::Me,
        }
    }
}

fn parse_dpi(value: &str) -> Result<Dpi, String> {
    value
        .parse::<u16>()
        .map_err(|_| format!("`{value}` is not a number"))
        .and_then(Dpi::try_from)
}

fn parse_var(value: &str) -> Result<(String, String), String> {
    match value.split_once('=') {
        Some((name, v)) if !name.trim().is_empty() => Ok((name.trim().to_string(), v.to_string())),
        _ => Err(format!("expected NAME=VALUE, got `{value}`")),
    }
}

fn init_logging() {
    let filter = tracing_subscriber::EnvFilter::try_from_env("SPOOLGRID_LOG")
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .init();
}

fn hostname() -> Option<String> {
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

fn enroll(args: EnrollArgs) -> Result<()> {
    let existing = if args.config.exists() {
        Some(
            AgentConfig::load(&args.config)
                .with_context(|| format!("existing config {} is invalid", args.config.display()))?,
        )
    } else {
        None
    };
    let default_agent_id = {
        let host = hostname().unwrap_or_else(|| args.station.clone());
        let mut id = format!("agent-{}", slug(&host));
        id.truncate(64);
        id
    };
    let updating = existing.is_some();
    // Re-enrolling keeps printers, scale and maintenance settings.
    let config = match existing {
        Some(previous) => AgentConfig {
            relay_url: args.relay,
            api_key: args.token,
            location_id: args.location,
            location_hint: args.location_hint.into(),
            station_id: args.station,
            agent_id: args.agent_id.unwrap_or(previous.agent_id),
            discover_os_printers: previous.discover_os_printers && !args.no_discover,
            ..previous
        },
        None => AgentConfig {
            relay_url: args.relay,
            api_key: args.token,
            location_id: args.location,
            location_hint: args.location_hint.into(),
            station_id: args.station,
            agent_id: args.agent_id.unwrap_or(default_agent_id),
            discover_os_printers: !args.no_discover,
            maintenance_window: MaintenanceWindow::default(),
            scales: ScaleConfig::default(),
            printers: Vec::new(),
        },
    };
    config.save(&args.config)?;
    println!(
        "{} {}",
        if updating { "Updated" } else { "Enrolled" },
        args.config.display()
    );
    println!("  relay        {}", config.relay_url);
    println!("  location     {} ({})", config.location_id, config.location_hint.as_str());
    println!("  station      {}", config.station_id);
    println!("  agent        {}", config.agent_id);
    println!("  api key      (stored, {} characters)", config.api_key.len());
    println!("  printers     {} configured, OS discovery {}", config.printers.len(),
        if config.discover_os_printers { "on" } else { "off" });
    println!("Start the agent with: spoolgrid-agent run --config {}", args.config.display());
    Ok(())
}

async fn discover(args: DiscoverArgs) -> Result<()> {
    let cups = CupsBackend::default();
    let mut rows: Vec<serde_json::Value> = Vec::new();

    if let Some(path) = &args.config {
        let config = AgentConfig::load(path)?;
        let configured = AgentConfig {
            discover_os_printers: false,
            ..config
        };
        for spec in collect_printers(&configured, &cups).await {
            rows.push(printer_row(&spec, "configured"));
        }
    }
    // A throwaway config is the simplest way to reuse the daemon's own
    // discovery path, so `discover` shows exactly what `run` would advertise.
    let probe = AgentConfig {
        relay_url: "ws://localhost".into(),
        api_key: "discover".into(),
        location_id: "discover".into(),
        location_hint: LocationHint::Enam,
        station_id: "discover".into(),
        agent_id: "discover".into(),
        discover_os_printers: true,
        maintenance_window: MaintenanceWindow::default(),
        scales: ScaleConfig::default(),
        printers: Vec::new(),
    };
    for spec in collect_printers(&probe, &cups).await {
        if rows.iter().all(|r| r["printer_id"] != spec.printer_id.as_str()) {
            rows.push(printer_row(&spec, "os"));
        }
    }

    if args.json {
        println!("{}", serde_json::to_string_pretty(&rows)?);
        return Ok(());
    }
    if rows.is_empty() {
        println!("No printers found on this machine.");
        println!("Install a queue in the OS, or add a [[printers]] TCP 9100 entry to spoolgrid.toml.");
        return Ok(());
    }
    let columns = [
        ("PRINTER ID", "printer_id"),
        ("NAME", "name"),
        ("SOURCE", "source"),
        ("PROTOCOL", "protocol"),
        ("TRANSPORT", "transport"),
        ("DPI", "dpi"),
        ("WIDTH MM", "media_width_mm"),
        ("CONFIRMATION", "confirmation"),
        ("TARGET", "target"),
    ];
    let cell = |row: &serde_json::Value, key: &str| match &row[key] {
        serde_json::Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    let widths: Vec<usize> = columns
        .iter()
        .map(|(title, key)| {
            rows.iter()
                .map(|r| cell(r, key).chars().count())
                .max()
                .unwrap_or(0)
                .max(title.len())
        })
        .collect();
    let print_line = |cells: Vec<String>| {
        let line: Vec<String> = cells
            .iter()
            .zip(&widths)
            .map(|(c, w)| format!("{c:<w$}"))
            .collect();
        println!("{}", line.join("  ").trim_end());
    };
    print_line(columns.iter().map(|(title, _)| title.to_string()).collect());
    for row in &rows {
        print_line(columns.iter().map(|(_, key)| cell(row, key)).collect());
    }
    println!("\n{} printer(s). OS queues are reported as spooled_to_os; only Zebra TCP 9100 printers are device_verified.", rows.len());
    Ok(())
}

fn printer_row(spec: &spoolgrid_agent::relay_client::PrinterSpec, source: &str) -> serde_json::Value {
    let caps = &spec.capabilities;
    let literal = |v: serde_json::Value| v.as_str().unwrap_or_default().to_string();
    serde_json::json!({
        "printer_id": spec.printer_id,
        "name": spec.name,
        "model": spec.model,
        "source": source,
        "roles": spec.roles,
        "protocol": literal(serde_json::json!(caps.protocol)),
        "transport": literal(serde_json::json!(caps.transport)),
        "dpi": caps.dpi,
        "media_width_mm": caps.media_width_mm,
        "confirmation": if caps.supports_device_verification { "device_verified" } else { "spooled_to_os" },
        "target": match &spec.backend {
            PrinterBackend::Tcp9100 { host, port } => format!("{host}:{port}"),
            PrinterBackend::Cups { queue, raw } => {
                format!("cups:{queue}{}", if *raw { " (raw)" } else { "" })
            }
        },
    })
}

async fn run(args: RunArgs) -> Result<()> {
    let config = AgentConfig::load(&args.config)?;
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    tokio::spawn(async move {
        wait_for_signal().await;
        tracing::info!("shutdown signal received; finishing in-flight jobs");
        let _ = shutdown_tx.send(true);
        // A second signal skips the grace period.
        wait_for_signal().await;
        tracing::warn!("second signal received; exiting immediately");
        std::process::exit(130);
    });
    run_agent(config, AgentOptions::default(), shutdown_rx).await?;
    Ok(())
}

async fn wait_for_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        match signal(SignalKind::terminate()) {
            Ok(mut terminate) => {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = terminate.recv() => {}
                }
            }
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

fn write_file(path: &Path, contents: &str) -> Result<()> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("cannot create {}", parent.display()))?;
    }
    std::fs::write(path, contents).with_context(|| format!("cannot write {}", path.display()))
}

fn compile_label(args: CompileLabelArgs) -> Result<()> {
    let mut doc = match (&args.preset, &args.input) {
        (Some(Preset::RetailGs1), _) => {
            label_dsl::retail_gs1_carton_template_for(args.dpi.unwrap_or_default())
        }
        (None, Some(path)) => {
            let json = std::fs::read_to_string(path)
                .with_context(|| format!("cannot read {}", path.display()))?;
            LabelDocument::from_json(&json)?
        }
        (None, None) => bail!("either --preset or --input is required"),
    };
    if let Some(dpi) = args.dpi {
        doc.dpi = dpi;
    }
    let vars: HashMap<String, String> = args.vars.into_iter().collect();

    let compiled = compile_to_zpl(&doc, &vars)?;
    for warning in &compiled.warnings {
        eprintln!("warning: {warning}");
    }
    if let Some(path) = &args.svg {
        write_file(path, &compile_to_svg(&doc, &vars)?)?;
        eprintln!("wrote SVG preview to {}", path.display());
    }
    eprintln!(
        "compiled {}x{} dots @ {} dpi: {} fields, {} barcodes, {} warning(s)",
        compiled.width_dots,
        compiled.height_dots,
        compiled.dpi.dots_per_inch(),
        compiled.field_count,
        compiled.barcode_count,
        compiled.warnings.len()
    );
    match &args.out {
        Some(path) => {
            write_file(path, &compiled.zpl)?;
            eprintln!("wrote ZPL to {}", path.display());
        }
        None => print!("{}", compiled.zpl),
    }
    Ok(())
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    match cli.command {
        // Pure, synchronous commands need no runtime or logger.
        Command::Enroll(args) => enroll(args),
        Command::CompileLabel(args) => compile_label(args),
        Command::Discover(args) => runtime()?.block_on(discover(args)),
        Command::Run(args) => {
            init_logging();
            runtime()?.block_on(run(args))
        }
    }
}

fn runtime() -> Result<tokio::runtime::Runtime> {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("cannot start async runtime")
}
