//! USB HID shipping-scale support.
//!
//! Decodes the USB HID Point-of-Sale *Scale* device class (Usage Page
//! `0x8D`) "Weight Data" input report used by Dymo M10/M25/S100,
//! Mettler-Toledo, Fairbanks and Brecknell USB scales:
//!
//! ```text
//! byte 0  report id      0x03
//! byte 1  scale status   0x01 fault .. 0x08 requires re-zeroing
//! byte 2  weight unit    0x02 g, 0x03 kg, 0x0B oz, 0x0C lb
//! byte 3  scaling        signed base-10 exponent (i8)
//! byte 4  weight, low byte
//! byte 5  weight, high byte      weight = u16 * 10^exponent
//! ```
//!
//! The decoder and event loop are pure Rust and always compiled. Talking to
//! real hardware needs the optional `usb-hid` Cargo feature (`hidapi`).

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use thiserror::Error;

use crate::protocol::{ScaleReading, ScaleUnit};

/// HID usage page of the Scale device class.
pub const HID_USAGE_PAGE_SCALE: u16 = 0x8D;
/// Report id of the Weight Data input report.
pub const WEIGHT_REPORT_ID: u8 = 0x03;
/// Length of the Weight Data report including the report id.
pub const WEIGHT_REPORT_LEN: usize = 6;

pub const GRAMS_PER_OUNCE: f64 = 28.349_523_125;
pub const GRAMS_PER_POUND: f64 = 453.592_37;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum ScaleError {
    #[error("scale report too short: expected {WEIGHT_REPORT_LEN} bytes, got {0}")]
    TooShort(usize),
    #[error("unexpected HID report id 0x{0:02X} (expected 0x03 weight data)")]
    UnexpectedReportId(u8),
    #[error("unknown scale status code 0x{0:02X}")]
    UnknownStatus(u8),
    #[error("unsupported weight unit code 0x{0:02X}")]
    UnsupportedUnit(u8),
    #[error("scale device error: {0}")]
    Device(String),
}

/// HID Scale Status usage (Usage Page 0x8D, usages 0x70-0x78).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ScaleStatus {
    /// `0x01` — scale reports an internal fault.
    Fault,
    /// `0x02` — stable at zero (empty platter).
    StableAtZero,
    /// `0x03` — weight is still settling.
    InMotion,
    /// `0x04` — stable, non-zero weight.
    Stable,
    /// `0x05` — below zero (needs tare / re-zero).
    UnderZero,
    /// `0x06` — over the scale's capacity.
    OverWeight,
    /// `0x07` — requires calibration.
    RequiresCalibration,
    /// `0x08` — requires re-zeroing.
    RequiresRezeroing,
}

impl ScaleStatus {
    pub fn from_code(code: u8) -> Result<Self, ScaleError> {
        Ok(match code {
            0x01 => ScaleStatus::Fault,
            0x02 => ScaleStatus::StableAtZero,
            0x03 => ScaleStatus::InMotion,
            0x04 => ScaleStatus::Stable,
            0x05 => ScaleStatus::UnderZero,
            0x06 => ScaleStatus::OverWeight,
            0x07 => ScaleStatus::RequiresCalibration,
            0x08 => ScaleStatus::RequiresRezeroing,
            other => return Err(ScaleError::UnknownStatus(other)),
        })
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            ScaleStatus::Fault => "fault",
            ScaleStatus::StableAtZero => "zero",
            ScaleStatus::InMotion => "in_motion",
            ScaleStatus::Stable => "stable",
            ScaleStatus::UnderZero => "under_zero",
            ScaleStatus::OverWeight => "over_weight",
            ScaleStatus::RequiresCalibration => "requires_calibration",
            ScaleStatus::RequiresRezeroing => "requires_rezeroing",
        }
    }

    /// The weight is settled and may be used for rating a shipment.
    pub fn is_stable(&self) -> bool {
        matches!(self, ScaleStatus::Stable | ScaleStatus::StableAtZero)
    }

    /// The report carries a meaningful, non-negative weight.
    pub fn has_valid_weight(&self) -> bool {
        matches!(
            self,
            ScaleStatus::Stable | ScaleStatus::StableAtZero | ScaleStatus::InMotion
        )
    }
}

fn unit_from_code(code: u8) -> Result<ScaleUnit, ScaleError> {
    Ok(match code {
        0x02 => ScaleUnit::G,
        0x03 => ScaleUnit::Kg,
        0x0B => ScaleUnit::Oz,
        0x0C => ScaleUnit::Lb,
        other => return Err(ScaleError::UnsupportedUnit(other)),
    })
}

fn grams_per_unit(unit: ScaleUnit) -> f64 {
    match unit {
        ScaleUnit::G => 1.0,
        ScaleUnit::Kg => 1000.0,
        ScaleUnit::Oz => GRAMS_PER_OUNCE,
        ScaleUnit::Lb => GRAMS_PER_POUND,
    }
}

/// A decoded Weight Data report.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HidScaleReport {
    pub status: ScaleStatus,
    pub unit: ScaleUnit,
    /// Base-10 exponent applied to `raw_weight`.
    pub exponent: i8,
    pub raw_weight: u16,
}

/// Decodes a 6-byte Weight Data report
/// `[report_id, status, unit, exponent, weight_lo, weight_hi]`.
pub fn decode_report(bytes: &[u8]) -> Result<HidScaleReport, ScaleError> {
    if bytes.len() < WEIGHT_REPORT_LEN {
        return Err(ScaleError::TooShort(bytes.len()));
    }
    if bytes[0] != WEIGHT_REPORT_ID {
        return Err(ScaleError::UnexpectedReportId(bytes[0]));
    }
    Ok(HidScaleReport {
        status: ScaleStatus::from_code(bytes[1])?,
        unit: unit_from_code(bytes[2])?,
        exponent: bytes[3] as i8,
        raw_weight: u16::from_le_bytes([bytes[4], bytes[5]]),
    })
}

impl HidScaleReport {
    /// Weight in the scale's native unit.
    pub fn weight_native(&self) -> f64 {
        f64::from(self.raw_weight) * 10f64.powi(i32::from(self.exponent))
    }

    pub fn weight_grams(&self) -> f64 {
        self.weight_native() * grams_per_unit(self.unit)
    }

    pub fn weight_oz(&self) -> f64 {
        self.weight_grams() / GRAMS_PER_OUNCE
    }

    pub fn weight_lb(&self) -> f64 {
        self.weight_grams() / GRAMS_PER_POUND
    }

    /// Builds the protocol `ScaleReading`, or `None` when the status carries
    /// no usable weight (fault, under zero, over weight, needs calibration).
    pub fn to_reading(&self, identity: &ScaleIdentity, timestamp_ms: i64) -> Option<ScaleReading> {
        if !self.status.has_valid_weight() {
            return None;
        }
        // Round away binary noise (5.8 oz must not become 5.800000000000001).
        let round = |v: f64, places: i32| {
            let factor = 10f64.powi(places);
            (v * factor).round() / factor
        };
        Some(ScaleReading {
            scale_id: identity.scale_id.clone(),
            agent_id: identity.agent_id.clone(),
            location_id: identity.location_id.clone(),
            station_id: identity.station_id.clone(),
            model: identity.model.clone(),
            weight_grams: round(self.weight_grams(), 2),
            weight_oz: round(self.weight_oz(), 3),
            weight_lb: round(self.weight_lb(), 4),
            stable: self.status.is_stable(),
            unit_native: self.unit,
            timestamp_ms,
        })
    }
}

/// Who a reading belongs to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScaleIdentity {
    pub scale_id: String,
    pub agent_id: String,
    pub location_id: String,
    pub station_id: String,
    pub model: String,
}

/// What the event loop reports upstream.
#[derive(Debug, Clone, PartialEq)]
pub enum ScaleEvent {
    /// A new weight, or a change in stability.
    Reading(ScaleReading),
    /// The scale entered a non-weighing condition (fault, over weight, ...).
    Condition(ScaleStatus),
}

/// Collapses the scale's continuous report stream (Dymo scales emit ~4-8
/// identical reports per second) into change events.
#[derive(Debug, Default)]
pub struct ScaleMonitor {
    last_weight: Option<(i64, bool)>,
    last_condition: Option<ScaleStatus>,
}

impl ScaleMonitor {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feeds one decoded report; returns an event when something changed.
    pub fn observe(
        &mut self,
        report: &HidScaleReport,
        identity: &ScaleIdentity,
        timestamp_ms: i64,
    ) -> Option<ScaleEvent> {
        match report.to_reading(identity, timestamp_ms) {
            Some(reading) => {
                self.last_condition = None;
                // Compare in whole centigrams to ignore float noise.
                let key = ((reading.weight_grams * 100.0).round() as i64, reading.stable);
                if self.last_weight == Some(key) {
                    None
                } else {
                    self.last_weight = Some(key);
                    Some(ScaleEvent::Reading(reading))
                }
            }
            None => {
                self.last_weight = None;
                if self.last_condition == Some(report.status) {
                    None
                } else {
                    self.last_condition = Some(report.status);
                    Some(ScaleEvent::Condition(report.status))
                }
            }
        }
    }
}

/// A source of raw HID input reports (real `hidapi` device or a test double).
pub trait ScaleSource {
    /// Blocks up to `timeout` for the next input report. `Ok(None)` means no
    /// report arrived in time.
    fn read_report(&mut self, timeout: Duration) -> Result<Option<Vec<u8>>, ScaleError>;
}

/// Blocking scale event loop: reads reports every `poll_interval`, decodes
/// them and calls `emit` for every change until `shutdown` is set or the
/// device fails. Malformed or foreign reports are skipped, not fatal.
///
/// Run it on a blocking thread (`tokio::task::spawn_blocking`).
pub fn run_scale_loop<S: ScaleSource>(
    source: &mut S,
    identity: &ScaleIdentity,
    poll_interval: Duration,
    shutdown: &AtomicBool,
    mut now_ms: impl FnMut() -> i64,
    mut emit: impl FnMut(ScaleEvent),
) -> Result<(), ScaleError> {
    let mut monitor = ScaleMonitor::new();
    while !shutdown.load(Ordering::Relaxed) {
        match source.read_report(poll_interval)? {
            Some(bytes) => match decode_report(&bytes) {
                Ok(report) => {
                    if let Some(event) = monitor.observe(&report, identity, now_ms()) {
                        emit(event);
                    }
                }
                Err(error) => tracing::trace!(%error, "ignoring undecodable scale report"),
            },
            None => continue,
        }
    }
    Ok(())
}

/// Real hardware access through `hidapi` (feature `usb-hid`).
#[cfg(feature = "usb-hid")]
pub mod hid {
    use super::*;

    /// USB vendor ids of common shipping scales, used when the platform HID
    /// backend cannot report usage pages (Linux libusb backend).
    const KNOWN_SCALE_VENDORS: [(u16, &str); 3] = [
        (0x0922, "Dymo"),
        (0x0EB8, "Mettler-Toledo"),
        (0x0B67, "Fairbanks"),
    ];

    /// An open USB HID scale.
    pub struct HidScaleSource {
        device: hidapi::HidDevice,
        /// Product string reported by the device, e.g. `M25 25 lb Digital Postal Scale`.
        pub model: String,
        /// `usb-<vid>-<pid>[-<serial>]`.
        pub scale_id: String,
    }

    /// Opens the first attached device in the HID Scale usage page (or from
    /// a known scale vendor).
    pub fn open_first_scale() -> Result<HidScaleSource, ScaleError> {
        let api = hidapi::HidApi::new().map_err(|e| ScaleError::Device(e.to_string()))?;
        let info = api
            .device_list()
            .find(|d| {
                d.usage_page() == HID_USAGE_PAGE_SCALE
                    || KNOWN_SCALE_VENDORS.iter().any(|(vid, _)| *vid == d.vendor_id())
            })
            .ok_or_else(|| ScaleError::Device("no USB HID scale attached".into()))?;
        let vendor = KNOWN_SCALE_VENDORS
            .iter()
            .find(|(vid, _)| *vid == info.vendor_id())
            .map(|(_, name)| *name);
        let model = match (vendor, info.product_string()) {
            (Some(vendor), Some(product)) if !product.contains(vendor) => {
                format!("{vendor} {product}")
            }
            (_, Some(product)) => product.to_string(),
            (Some(vendor), None) => format!("{vendor} USB scale"),
            (None, None) => "USB HID scale".to_string(),
        };
        let mut scale_id = format!("usb-{:04x}-{:04x}", info.vendor_id(), info.product_id());
        if let Some(serial) = info.serial_number().filter(|s| !s.is_empty()) {
            scale_id.push('-');
            scale_id.push_str(serial);
        }
        let device = info
            .open_device(&api)
            .map_err(|e| ScaleError::Device(e.to_string()))?;
        Ok(HidScaleSource {
            device,
            model,
            scale_id,
        })
    }

    impl ScaleSource for HidScaleSource {
        fn read_report(&mut self, timeout: Duration) -> Result<Option<Vec<u8>>, ScaleError> {
            let mut buf = [0u8; 16];
            let n = self
                .device
                .read_timeout(&mut buf, timeout.as_millis().min(i32::MAX as u128) as i32)
                .map_err(|e| ScaleError::Device(e.to_string()))?;
            Ok((n > 0).then(|| buf[..n].to_vec()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;

    fn identity() -> ScaleIdentity {
        ScaleIdentity {
            scale_id: "usb-0922-8003".into(),
            agent_id: "agent-1".into(),
            location_id: "wh-1".into(),
            station_id: "pack-01".into(),
            model: "Dymo M25".into(),
        }
    }

    fn close(a: f64, b: f64, tolerance: f64) -> bool {
        (a - b).abs() <= tolerance
    }

    #[test]
    fn decodes_dymo_m25_ounces_with_negative_exponent() {
        // Dymo M25 in oz mode: 0x003A = 58 tenths of an ounce = 5.8 oz.
        let report = decode_report(&[0x03, 0x04, 0x0B, 0xFF, 0x3A, 0x00]).unwrap();
        assert_eq!(
            report,
            HidScaleReport {
                status: ScaleStatus::Stable,
                unit: ScaleUnit::Oz,
                exponent: -1,
                raw_weight: 58,
            }
        );
        assert!(close(report.weight_native(), 5.8, 1e-9));
        assert!(close(report.weight_grams(), 164.427, 0.001));
        assert!(close(report.weight_lb(), 0.3625, 1e-6));

        let reading = report.to_reading(&identity(), 1_700_000_000_000).unwrap();
        assert_eq!(reading.weight_oz, 5.8);
        assert_eq!(reading.weight_grams, 164.43);
        assert_eq!(reading.weight_lb, 0.3625);
        assert!(reading.stable);
        assert_eq!(reading.unit_native, ScaleUnit::Oz);
        assert_eq!(reading.scale_id, "usb-0922-8003");
        assert_eq!(reading.timestamp_ms, 1_700_000_000_000);
    }

    #[test]
    fn decodes_mettler_grams() {
        // Mettler-Toledo PS60 in gram mode: 0x04D2 = 1234 g, exponent 0.
        let report = decode_report(&[0x03, 0x04, 0x02, 0x00, 0xD2, 0x04]).unwrap();
        assert_eq!(report.unit, ScaleUnit::G);
        assert_eq!(report.raw_weight, 1234);
        let reading = report.to_reading(&identity(), 1).unwrap();
        assert_eq!(reading.weight_grams, 1234.0);
        assert!(close(reading.weight_oz, 43.528, 0.001));
        assert!(close(reading.weight_lb, 2.7205, 0.0001));
        assert!(reading.stable);
    }

    #[test]
    fn decodes_pounds_and_kilograms_with_exponents() {
        // 0x04E2 = 1250 * 10^-2 lb = 12.50 lb.
        let lb = decode_report(&[0x03, 0x04, 0x0C, 0xFE, 0xE2, 0x04]).unwrap();
        assert!(close(lb.weight_lb(), 12.5, 1e-9));
        assert!(close(lb.weight_grams(), 5669.905, 0.001));
        assert!(close(lb.weight_oz(), 200.0, 1e-6));
        // 0x0019 = 25 * 10^-1 kg = 2.5 kg.
        let kg = decode_report(&[0x03, 0x04, 0x03, 0xFF, 0x19, 0x00]).unwrap();
        assert!(close(kg.weight_grams(), 2500.0, 1e-9));
        // Positive exponent: 3 * 10^2 g = 300 g.
        let coarse = decode_report(&[0x03, 0x04, 0x02, 0x02, 0x03, 0x00]).unwrap();
        assert!(close(coarse.weight_grams(), 300.0, 1e-9));
        // Full 16-bit range, little endian.
        let max = decode_report(&[0x03, 0x04, 0x02, 0x00, 0xFF, 0xFF]).unwrap();
        assert_eq!(max.raw_weight, 65_535);
    }

    #[test]
    fn settling_weight_is_reported_as_unstable() {
        let report = decode_report(&[0x03, 0x03, 0x0B, 0xFF, 0x2C, 0x01]).unwrap();
        assert_eq!(report.status, ScaleStatus::InMotion);
        assert_eq!(report.status.as_str(), "in_motion");
        let reading = report.to_reading(&identity(), 1).unwrap();
        assert!(!reading.stable);
        assert_eq!(reading.weight_oz, 30.0);
    }

    #[test]
    fn stable_at_zero_is_a_stable_zero_reading() {
        let report = decode_report(&[0x03, 0x02, 0x0B, 0xFF, 0x00, 0x00]).unwrap();
        assert_eq!(report.status, ScaleStatus::StableAtZero);
        let reading = report.to_reading(&identity(), 1).unwrap();
        assert!(reading.stable);
        assert_eq!(reading.weight_grams, 0.0);
    }

    #[test]
    fn over_weight_fault_and_under_zero_produce_no_reading() {
        let over = decode_report(&[0x03, 0x06, 0x0C, 0xFF, 0x00, 0x00]).unwrap();
        assert_eq!(over.status, ScaleStatus::OverWeight);
        assert_eq!(over.to_reading(&identity(), 1), None);

        let fault = decode_report(&[0x03, 0x01, 0x02, 0x00, 0x00, 0x00]).unwrap();
        assert_eq!(fault.status, ScaleStatus::Fault);
        assert_eq!(fault.to_reading(&identity(), 1), None);

        let under = decode_report(&[0x03, 0x05, 0x0B, 0xFF, 0x05, 0x00]).unwrap();
        assert_eq!(under.status, ScaleStatus::UnderZero);
        assert_eq!(under.to_reading(&identity(), 1), None);

        for (code, status) in [
            (0x07, ScaleStatus::RequiresCalibration),
            (0x08, ScaleStatus::RequiresRezeroing),
        ] {
            let report = decode_report(&[0x03, code, 0x02, 0x00, 0x00, 0x00]).unwrap();
            assert_eq!(report.status, status);
            assert!(!status.has_valid_weight());
        }
    }

    #[test]
    fn rejects_malformed_reports() {
        assert_eq!(decode_report(&[0x03, 0x04, 0x0B]), Err(ScaleError::TooShort(3)));
        assert_eq!(decode_report(&[]), Err(ScaleError::TooShort(0)));
        assert_eq!(
            decode_report(&[0x04, 0x04, 0x0B, 0xFF, 0x3A, 0x00]),
            Err(ScaleError::UnexpectedReportId(0x04))
        );
        assert_eq!(
            decode_report(&[0x03, 0x00, 0x0B, 0xFF, 0x3A, 0x00]),
            Err(ScaleError::UnknownStatus(0x00))
        );
        assert_eq!(
            decode_report(&[0x03, 0x09, 0x0B, 0xFF, 0x3A, 0x00]),
            Err(ScaleError::UnknownStatus(0x09))
        );
        // 0x04 = carats: a valid HID unit that the protocol cannot express.
        assert_eq!(
            decode_report(&[0x03, 0x04, 0x04, 0x00, 0x3A, 0x00]),
            Err(ScaleError::UnsupportedUnit(0x04))
        );
        // Trailing bytes (hidapi pads some reports) are ignored.
        assert!(decode_report(&[0x03, 0x04, 0x0B, 0xFF, 0x3A, 0x00, 0x00, 0x00]).is_ok());
    }

    struct ScriptedScale {
        reports: VecDeque<Result<Option<Vec<u8>>, ScaleError>>,
        shutdown: std::sync::Arc<AtomicBool>,
    }

    impl ScaleSource for ScriptedScale {
        fn read_report(&mut self, _timeout: Duration) -> Result<Option<Vec<u8>>, ScaleError> {
            match self.reports.pop_front() {
                Some(next) => next,
                None => {
                    self.shutdown.store(true, Ordering::Relaxed);
                    Ok(None)
                }
            }
        }
    }

    fn run(reports: Vec<Result<Option<Vec<u8>>, ScaleError>>) -> (Vec<ScaleEvent>, Result<(), ScaleError>) {
        let shutdown = std::sync::Arc::new(AtomicBool::new(false));
        let mut source = ScriptedScale {
            reports: reports.into(),
            shutdown: shutdown.clone(),
        };
        let mut events = Vec::new();
        let mut clock = 100;
        let result = run_scale_loop(
            &mut source,
            &identity(),
            Duration::from_millis(1),
            &shutdown,
            || {
                clock += 1;
                clock
            },
            |event| events.push(event),
        );
        (events, result)
    }

    #[test]
    fn event_loop_emits_changes_only() {
        let zero = vec![0x03, 0x02, 0x0B, 0xFF, 0x00, 0x00];
        let settling = vec![0x03, 0x03, 0x0B, 0xFF, 0x30, 0x00];
        let stable = vec![0x03, 0x04, 0x0B, 0xFF, 0x3A, 0x00];
        let over = vec![0x03, 0x06, 0x0B, 0xFF, 0x00, 0x00];
        let (events, result) = run(vec![
            Ok(Some(zero.clone())),
            Ok(Some(zero.clone())), // duplicate: suppressed
            Ok(None),               // poll timeout
            Ok(Some(settling)),
            Ok(Some(stable.clone())),
            Ok(Some(stable.clone())), // duplicate: suppressed
            Ok(Some(vec![0x01, 0x02])), // foreign/short report: skipped
            Ok(Some(over.clone())),
            Ok(Some(over)), // duplicate condition: suppressed
            Ok(Some(stable)), // weight returns after the condition clears
        ]);
        assert_eq!(result, Ok(()));
        let summary: Vec<String> = events
            .iter()
            .map(|e| match e {
                ScaleEvent::Reading(r) => format!("{}oz stable={}", r.weight_oz, r.stable),
                ScaleEvent::Condition(c) => format!("condition:{}", c.as_str()),
            })
            .collect();
        assert_eq!(
            summary,
            vec![
                "0oz stable=true",
                "4.8oz stable=false",
                "5.8oz stable=true",
                "condition:over_weight",
                "5.8oz stable=true",
            ]
        );
        // Timestamps come from the injected clock and increase.
        let stamps: Vec<i64> = events
            .iter()
            .filter_map(|e| match e {
                ScaleEvent::Reading(r) => Some(r.timestamp_ms),
                ScaleEvent::Condition(_) => None,
            })
            .collect();
        assert!(stamps.windows(2).all(|w| w[0] < w[1]), "{stamps:?}");
    }

    #[test]
    fn event_loop_stops_on_device_errors() {
        let (events, result) = run(vec![
            Ok(Some(vec![0x03, 0x04, 0x02, 0x00, 0x64, 0x00])),
            Err(ScaleError::Device("unplugged".into())),
            Ok(Some(vec![0x03, 0x04, 0x02, 0x00, 0x65, 0x00])),
        ]);
        assert_eq!(result, Err(ScaleError::Device("unplugged".into())));
        assert_eq!(events.len(), 1);
    }

    #[test]
    fn event_loop_honours_shutdown_before_reading() {
        let shutdown = AtomicBool::new(true);
        struct Never;
        impl ScaleSource for Never {
            fn read_report(&mut self, _: Duration) -> Result<Option<Vec<u8>>, ScaleError> {
                panic!("must not read after shutdown");
            }
        }
        let result = run_scale_loop(
            &mut Never,
            &identity(),
            Duration::from_millis(1),
            &shutdown,
            || 0,
            |_| panic!("no events expected"),
        );
        assert_eq!(result, Ok(()));
    }
}
