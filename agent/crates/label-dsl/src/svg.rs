//! SVG preview rendering.
//!
//! The SVG's user units are printer dots (via `viewBox`) while `width` and
//! `height` are the physical media size in inches, so the preview is
//! dimensionally exact at any zoom level. Barcodes and QR codes are drawn as
//! deterministic *placeholder* patterns occupying the exact footprint of the
//! real symbol; they are not scannable.

use std::collections::HashMap;
use std::fmt::Write as _;

use crate::layout::{layout_label, LabelLayout, PlacedKind, Rect};
use crate::schema::{LabelDocument, TextAlign};
use crate::DslError;

fn xml_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c => out.push(c),
        }
    }
    out
}

/// FNV-1a, used to derive stable placeholder patterns from barcode data.
fn fnv1a(data: &[u8]) -> u64 {
    data.iter().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x0000_0100_0000_01b3)
    })
}

/// Bar/space width patterns (in modules, bars first) each summing to 11.
const SYMBOL_PATTERNS: [[u32; 6]; 8] = [
    [2, 1, 2, 2, 2, 2],
    [2, 2, 2, 1, 2, 2],
    [1, 2, 1, 2, 2, 3],
    [1, 3, 1, 2, 2, 2],
    [2, 1, 1, 3, 1, 3],
    [3, 1, 1, 2, 2, 2],
    [1, 1, 3, 2, 2, 2],
    [2, 3, 1, 1, 2, 2],
];
/// The Code 128 stop pattern (13 modules).
const STOP_PATTERN: [u32; 7] = [2, 3, 3, 1, 1, 1, 2];

fn draw_barcode_bars(
    svg: &mut String,
    rect: Rect,
    field_data: &str,
    module_width: u32,
    bar_height: u32,
    modules: u32,
) {
    let symbols = (modules.saturating_sub(13)) / 11;
    let mut seed = fnv1a(field_data.as_bytes());
    let mut x = rect.x.max(0) as u32;
    let mut emit = |widths: &[u32], x: &mut u32| {
        for (i, w) in widths.iter().enumerate() {
            if i % 2 == 0 {
                let _ = writeln!(
                    svg,
                    r#"    <rect x="{}" y="{}" width="{}" height="{}"/>"#,
                    *x,
                    rect.y,
                    w * module_width,
                    bar_height
                );
            }
            *x += w * module_width;
        }
    };
    for _ in 0..symbols {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        let pattern = SYMBOL_PATTERNS[(seed >> 59) as usize % SYMBOL_PATTERNS.len()];
        emit(&pattern, &mut x);
    }
    emit(&STOP_PATTERN, &mut x);
}

fn draw_qr_placeholder(svg: &mut String, rect: Rect, data: &str, mag: u32, modules: u32) {
    let is_finder = |mx: u32, my: u32| -> Option<bool> {
        let corners = [(0, 0), (modules - 7, 0), (0, modules - 7)];
        for (cx, cy) in corners {
            if mx >= cx && mx < cx + 7 && my >= cy && my < cy + 7 {
                let (dx, dy) = (mx - cx, my - cy);
                let ring = dx == 0 || dx == 6 || dy == 0 || dy == 6;
                let core = (2..=4).contains(&dx) && (2..=4).contains(&dy);
                return Some(ring || core);
            }
        }
        None
    };
    let seed = fnv1a(data.as_bytes());
    for my in 0..modules {
        for mx in 0..modules {
            let dark = is_finder(mx, my).unwrap_or_else(|| {
                let h = seed
                    ^ (u64::from(mx).wrapping_mul(0x9e37_79b9_7f4a_7c15))
                    ^ (u64::from(my).wrapping_mul(0xc2b2_ae3d_27d4_eb4f));
                (h.wrapping_mul(0xff51_afd7_ed55_8ccd) >> 61) & 1 == 1
            });
            if dark {
                let _ = writeln!(
                    svg,
                    r#"    <rect x="{}" y="{}" width="{mag}" height="{mag}"/>"#,
                    rect.x.max(0) as u32 + mx * mag,
                    rect.y.max(0) as u32 + my * mag,
                );
            }
        }
    }
}

/// Renders an already computed layout as an SVG document.
pub(crate) fn render_svg(layout: &LabelLayout, width_in: f32, height_in: f32) -> String {
    const FONT_STACK: &str = "'Arial Narrow','Helvetica Neue',Helvetica,Arial,sans-serif";
    let (w, h) = (layout.width_dots, layout.height_dots);
    let mut svg = String::new();
    let _ = writeln!(
        svg,
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="{width_in}in" height="{height_in}in" viewBox="0 0 {w} {h}" data-dpi="{}">"#,
        layout.dpi.dots_per_inch()
    );
    let _ = writeln!(
        svg,
        r##"  <rect x="0" y="0" width="{w}" height="{h}" fill="#ffffff" stroke="#b0b0b0" stroke-width="1"/>"##
    );

    for item in &layout.items {
        let r = item.rect;
        let path = xml_escape(&item.path);
        match &item.kind {
            PlacedKind::Box { border_dots } => {
                if *border_dots > 0 {
                    // SVG strokes straddle the outline; inset by half the
                    // thickness so the border stays inside the box like ^GB.
                    let t = *border_dots as f32;
                    let _ = writeln!(
                        svg,
                        r##"  <rect data-node="{path}" data-kind="box" x="{}" y="{}" width="{}" height="{}" fill="none" stroke="#000000" stroke-width="{t}"/>"##,
                        r.x as f32 + t / 2.0,
                        r.y as f32 + t / 2.0,
                        (r.width as f32 - t).max(0.0),
                        (r.height as f32 - t).max(0.0),
                    );
                }
            }
            PlacedKind::Divider => {
                let _ = writeln!(
                    svg,
                    r##"  <rect data-node="{path}" data-kind="divider" x="{}" y="{}" width="{}" height="{}" fill="#000000"/>"##,
                    r.x, r.y, r.width, r.height
                );
            }
            PlacedKind::Text {
                lines,
                font_height_dots,
                line_height_dots,
                line_widths_dots,
                align,
                bold,
                ..
            } => {
                let (anchor, x) = match align {
                    TextAlign::Left => ("start", r.x as f32),
                    TextAlign::Center => ("middle", r.x as f32 + r.width as f32 / 2.0),
                    TextAlign::Right => ("end", r.right() as f32),
                };
                let _ = writeln!(
                    svg,
                    r##"  <g data-node="{path}" data-kind="text" font-family="{FONT_STACK}" font-size="{font_height_dots}" font-weight="{}" fill="#000000" text-anchor="{anchor}">"##,
                    if *bold { 800 } else { 600 }
                );
                for (i, line) in lines.iter().enumerate() {
                    if line.is_empty() {
                        continue;
                    }
                    // Baseline sits ~80% down the glyph cell; textLength pins
                    // the run to the width the layout engine budgeted.
                    let baseline = r.y as f32
                        + i as f32 * *line_height_dots as f32
                        + *font_height_dots as f32 * 0.8;
                    let _ = writeln!(
                        svg,
                        r#"    <text x="{x}" y="{baseline}" textLength="{}" lengthAdjust="spacingAndGlyphs">{}</text>"#,
                        line_widths_dots.get(i).copied().unwrap_or(0).max(1),
                        xml_escape(line)
                    );
                }
                let _ = writeln!(svg, "  </g>");
            }
            PlacedKind::Barcode128 {
                field_data,
                human_readable,
                module_width_dots,
                bar_height_dots,
                modules,
                show_text,
                text_height_dots,
                text_gap_dots,
                gs1,
            } => {
                let _ = writeln!(
                    svg,
                    r##"  <g data-node="{path}" data-kind="barcode128" data-gs1="{gs1}" data-modules="{modules}" data-placeholder="true" fill="#000000">"##
                );
                draw_barcode_bars(
                    &mut svg,
                    r,
                    field_data,
                    *module_width_dots,
                    *bar_height_dots,
                    *modules,
                );
                if *show_text {
                    let _ = writeln!(
                        svg,
                        r#"    <text x="{}" y="{}" font-family="{FONT_STACK}" font-size="{text_height_dots}" font-weight="600" text-anchor="middle">{}</text>"#,
                        r.x as f32 + r.width as f32 / 2.0,
                        r.y as f32
                            + *bar_height_dots as f32
                            + *text_gap_dots as f32
                            + *text_height_dots as f32 * 0.8,
                        xml_escape(human_readable)
                    );
                }
                let _ = writeln!(svg, "  </g>");
            }
            PlacedKind::QrCode {
                data,
                magnification,
                modules,
            } => {
                let _ = writeln!(
                    svg,
                    r##"  <g data-node="{path}" data-kind="qr_code" data-modules="{modules}" data-placeholder="true" fill="#000000">"##
                );
                draw_qr_placeholder(&mut svg, r, data, *magnification, *modules);
                let _ = writeln!(svg, "  </g>");
            }
        }
    }
    svg.push_str("</svg>\n");
    svg
}

/// Lays out `doc` with `taffy` and renders an SVG preview of the exact
/// computed boxes, text, dividers and barcode placeholders.
pub fn compile_to_svg(
    doc: &LabelDocument,
    vars: &HashMap<String, String>,
) -> Result<String, DslError> {
    let layout = layout_label(doc, vars)?;
    Ok(render_svg(&layout, doc.width_in, doc.height_in))
}
