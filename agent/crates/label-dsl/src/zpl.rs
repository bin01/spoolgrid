//! Native vector ZPL II emission.

use std::collections::HashMap;
use std::fmt::Write as _;

use serde::Serialize;

use crate::layout::LabelWarning;
use crate::layout::{layout_label, LabelLayout, PlacedKind};
use crate::schema::{Dpi, LabelDocument, TextAlign};
use crate::DslError;

/// Result of [`compile_to_zpl`].
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CompiledLabel {
    /// Complete `^XA ... ^XZ` format, one command group per line.
    pub zpl: String,
    pub dpi: Dpi,
    /// `^PW` print width in dots.
    pub width_dots: u32,
    /// `^LL` label length in dots.
    pub height_dots: u32,
    /// Number of `^FD` data fields emitted.
    pub field_count: usize,
    /// Number of barcode symbols emitted.
    pub barcode_count: usize,
    /// Non-fatal findings (overflow, narrow bars, truncation, ...).
    pub warnings: Vec<LabelWarning>,
}

/// Escapes arbitrary text for a `^FD` field.
///
/// Returns `(needs_fh, data)`: when `needs_fh` is true the field must be
/// prefixed with `^FH` so the `_xx` hex escapes are decoded by the printer.
/// `in_field_block` additionally escapes the backslash, which `^FB` treats as
/// the start of a line-control sequence.
fn escape_field_data(text: &str, in_field_block: bool) -> (bool, String) {
    let needs_fh = text.contains(['^', '~', '_']);
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '^' if needs_fh => out.push_str("_5E"),
            '~' if needs_fh => out.push_str("_7E"),
            '_' if needs_fh => out.push_str("_5F"),
            '\\' if in_field_block => out.push_str("\\\\"),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    (needs_fh, out)
}

/// Renders an already computed layout as ZPL II.
pub(crate) fn render_zpl(layout: &LabelLayout) -> CompiledLabel {
    let mut zpl = String::new();
    let mut field_count = 0usize;
    let mut barcode_count = 0usize;

    // ^CI28: UTF-8 field data. ^LH0,0 / ^PON: explicit origin and orientation
    // so previously stored printer defaults cannot shift the layout.
    let _ = writeln!(zpl, "^XA");
    let _ = writeln!(zpl, "^CI28");
    let _ = writeln!(zpl, "^PW{}", layout.width_dots);
    let _ = writeln!(zpl, "^LL{}", layout.height_dots);
    let _ = writeln!(zpl, "^LH0,0");
    let _ = writeln!(zpl, "^PON");

    for item in &layout.items {
        let r = item.rect;
        match &item.kind {
            PlacedKind::Box { border_dots } => {
                if *border_dots > 0 && r.width > 0 && r.height > 0 {
                    let t = (*border_dots as i32).min(r.width).min(r.height);
                    let _ = writeln!(
                        zpl,
                        "^FO{},{}^GB{},{},{},B,0^FS",
                        r.x.max(0),
                        r.y.max(0),
                        r.width,
                        r.height,
                        t
                    );
                }
            }
            PlacedKind::Divider => {
                if r.width > 0 && r.height > 0 {
                    // A filled bar: border thickness equals the short side.
                    let _ = writeln!(
                        zpl,
                        "^FO{},{}^GB{},{},{},B,0^FS",
                        r.x.max(0),
                        r.y.max(0),
                        r.width,
                        r.height,
                        r.width.min(r.height)
                    );
                }
            }
            PlacedKind::Text {
                lines,
                font_height_dots,
                font_width_dots,
                line_height_dots,
                align,
                ..
            } => {
                for (i, line) in lines.iter().enumerate() {
                    if line.is_empty() {
                        continue;
                    }
                    let y = r.y + i as i32 * *line_height_dots as i32;
                    let use_block = *align != TextAlign::Left && r.width > 0;
                    let (needs_fh, data) = escape_field_data(line, use_block);
                    let _ = write!(
                        zpl,
                        "^FO{},{}^A0N,{},{}",
                        r.x.max(0),
                        y.max(0),
                        font_height_dots,
                        font_width_dots
                    );
                    if use_block {
                        // Single-line field block: the printer centres or
                        // right-aligns using its real font metrics.
                        let justify = if *align == TextAlign::Center { 'C' } else { 'R' };
                        let _ = write!(zpl, "^FB{},1,0,{},0", r.width, justify);
                    }
                    if needs_fh {
                        zpl.push_str("^FH");
                    }
                    let _ = writeln!(zpl, "^FD{data}^FS");
                    field_count += 1;
                }
            }
            PlacedKind::Barcode128 {
                field_data,
                human_readable,
                module_width_dots,
                bar_height_dots,
                show_text,
                text_height_dots,
                text_gap_dots,
                ..
            } => {
                // Mode N with explicit subset invocation codes in the data;
                // the interpretation line is drawn separately so GS1 AIs keep
                // their parentheses.
                let _ = writeln!(
                    zpl,
                    "^FO{},{}^BY{},3,{}^BCN,{},N,N,N,N^FD{}^FS",
                    r.x.max(0),
                    r.y.max(0),
                    module_width_dots,
                    bar_height_dots,
                    bar_height_dots,
                    field_data
                );
                field_count += 1;
                barcode_count += 1;
                if *show_text {
                    let (needs_fh, data) = escape_field_data(human_readable, true);
                    let _ = writeln!(
                        zpl,
                        "^FO{},{}^A0N,{},{}^FB{},1,0,C,0{}^FD{}^FS",
                        r.x.max(0),
                        (r.y + *bar_height_dots as i32 + *text_gap_dots as i32).max(0),
                        text_height_dots,
                        text_height_dots,
                        r.width,
                        if needs_fh { "^FH" } else { "" },
                        data
                    );
                    field_count += 1;
                }
            }
            PlacedKind::QrCode {
                data,
                magnification,
                ..
            } => {
                // Model 2, error correction M, automatic input mode.
                let (needs_fh, data) = escape_field_data(data, false);
                let _ = writeln!(
                    zpl,
                    "^FO{},{}^BQN,2,{}{}^FDMA,{}^FS",
                    r.x.max(0),
                    r.y.max(0),
                    magnification,
                    if needs_fh { "^FH" } else { "" },
                    data
                );
                field_count += 1;
                barcode_count += 1;
            }
        }
    }
    zpl.push_str("^XZ\n");

    CompiledLabel {
        zpl,
        dpi: layout.dpi,
        width_dots: layout.width_dots,
        height_dots: layout.height_dots,
        field_count,
        barcode_count,
        warnings: layout.warnings.clone(),
    }
}

/// Lays out `doc` with `taffy` and emits native vector ZPL II.
///
/// `vars` override the document's own `variables` defaults.
pub fn compile_to_zpl(
    doc: &LabelDocument,
    vars: &HashMap<String, String>,
) -> Result<CompiledLabel, DslError> {
    Ok(render_zpl(&layout_label(doc, vars)?))
}
