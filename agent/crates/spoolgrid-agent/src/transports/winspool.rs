//! Windows print spooler backend (`winspool.drv`) — **interface stub**.
//!
//! This module defines the cross-platform surface the agent uses for Windows
//! print queues and compiles on macOS, Linux and Windows. The Win32
//! implementation is not written yet: every operation returns
//! [`WinspoolError::NotImplemented`] on Windows and
//! [`WinspoolError::UnsupportedPlatform`] elsewhere, and the agent reports
//! affected jobs as `failed` rather than pretending they printed.
//!
//! ## Intended Win32 implementation
//!
//! * **Discovery** — `EnumPrintersW(PRINTER_ENUM_LOCAL | PRINTER_ENUM_CONNECTIONS,
//!   level 2)` yielding `PRINTER_INFO_2W` (name, driver, port, status bits).
//! * **Raw jobs** (ZPL, ESC/POS) — `OpenPrinterW` → `StartDocPrinterW` with
//!   `DOC_INFO_1W { pDatatype: "RAW" }` → `StartPagePrinter` → `WritePrinter`
//!   → `EndPagePrinter` → `EndDocPrinter` → `ClosePrinter`.
//! * **PDF jobs** — rasterise each page with an embedded PDFium
//!   (`FPDF_RenderPageBitmap`) at the device DPI and blit through GDI
//!   (`CreateDCW` → `StartDocW` → `StretchDIBits` → `EndPage` → `EndDoc`), so
//!   no PDF reader needs to be installed on the packing station.
//! * **Confirmation tier** — always `spooled_to_os`. The spooler accepting a
//!   job says nothing about the label leaving the printer; do not upgrade
//!   this to `device_verified` from `JOB_STATUS_PRINTED`, which many drivers
//!   set as soon as bytes reach the port monitor.

use thiserror::Error;

use crate::protocol::ConfirmationTier;

/// The strongest claim this backend may ever make.
pub const CONFIRMATION_TIER: ConfirmationTier = ConfirmationTier::SpooledToOs;

#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum WinspoolError {
    #[error("the Windows print spooler is only available on Windows")]
    UnsupportedPlatform,
    #[error("winspool {0} is not implemented in this agent build")]
    NotImplemented(&'static str),
}

/// A Windows print queue (`PRINTER_INFO_2W`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WinspoolPrinter {
    pub name: String,
    pub driver: String,
    pub port: String,
}

/// A job accepted by the Windows spooler.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WinspoolJob {
    pub job_id: u32,
    pub confirmation_tier: ConfirmationTier,
}

/// True when this build targets an OS that has the Windows spooler.
pub const fn is_supported_platform() -> bool {
    cfg!(target_os = "windows")
}

#[cfg(target_os = "windows")]
mod imp {
    use super::{WinspoolError, WinspoolJob, WinspoolPrinter};

    pub fn discover() -> Result<Vec<WinspoolPrinter>, WinspoolError> {
        Err(WinspoolError::NotImplemented("printer discovery (EnumPrintersW)"))
    }

    pub fn print_raw(
        _printer: &str,
        _document_name: &str,
        _payload: &[u8],
        _copies: u32,
    ) -> Result<WinspoolJob, WinspoolError> {
        Err(WinspoolError::NotImplemented("RAW printing (WritePrinter)"))
    }

    pub fn print_pdf(
        _printer: &str,
        _document_name: &str,
        _pdf: &[u8],
        _copies: u32,
    ) -> Result<WinspoolJob, WinspoolError> {
        Err(WinspoolError::NotImplemented("PDF printing (PDFium + GDI)"))
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use super::{WinspoolError, WinspoolJob, WinspoolPrinter};

    pub fn discover() -> Result<Vec<WinspoolPrinter>, WinspoolError> {
        Err(WinspoolError::UnsupportedPlatform)
    }

    pub fn print_raw(
        _printer: &str,
        _document_name: &str,
        _payload: &[u8],
        _copies: u32,
    ) -> Result<WinspoolJob, WinspoolError> {
        Err(WinspoolError::UnsupportedPlatform)
    }

    pub fn print_pdf(
        _printer: &str,
        _document_name: &str,
        _pdf: &[u8],
        _copies: u32,
    ) -> Result<WinspoolJob, WinspoolError> {
        Err(WinspoolError::UnsupportedPlatform)
    }
}

/// Enumerates local and connected Windows printers.
pub fn discover() -> Result<Vec<WinspoolPrinter>, WinspoolError> {
    imp::discover()
}

/// Sends a RAW datatype job (ZPL, ESC/POS) straight to the port monitor.
pub fn print_raw(
    printer: &str,
    document_name: &str,
    payload: &[u8],
    copies: u32,
) -> Result<WinspoolJob, WinspoolError> {
    imp::print_raw(printer, document_name, payload, copies)
}

/// Rasterises a PDF with PDFium and prints it through GDI.
pub fn print_pdf(
    printer: &str,
    document_name: &str,
    pdf: &[u8],
    copies: u32,
) -> Result<WinspoolJob, WinspoolError> {
    imp::print_pdf(printer, document_name, pdf, copies)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stub_fails_loudly_instead_of_pretending_to_print() {
        let expected_discover = if is_supported_platform() {
            matches!(discover(), Err(WinspoolError::NotImplemented(_)))
        } else {
            discover() == Err(WinspoolError::UnsupportedPlatform)
        };
        assert!(expected_discover);
        assert!(print_raw("Zebra", "job_1", b"^XA^XZ", 1).is_err());
        assert!(print_pdf("Laser", "job_2", b"%PDF-1.7", 1).is_err());
        assert_eq!(CONFIRMATION_TIER, ConfirmationTier::SpooledToOs);
    }
}
