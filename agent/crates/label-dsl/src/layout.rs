//! Resolves a [`LabelDocument`] into absolute printer-dot rectangles using
//! the `taffy` flexbox engine.

use std::collections::HashMap;

use serde::Serialize;
use taffy::prelude::*;

use crate::code128::{encode_code128, tokens_from_text};
use crate::gs1;
use crate::schema::{
    BoxAlign, BoxNode, Direction, Dpi, Justify, LabelDocument, LabelNode, TextAlign,
};
use crate::text::{max_content_width, min_content_width, wrap_text, FontMetrics};
use crate::vars::substitute_variables;
use crate::DslError;

/// Point size of the human-readable line printed under a barcode.
const BARCODE_TEXT_PT: f32 = 9.0;
/// Gap between the bars and the human-readable line.
const BARCODE_TEXT_GAP_IN: f32 = 0.03;
/// Code 128 requires a quiet zone of 10 modules on either side.
const CODE128_QUIET_ZONE_MODULES: i32 = 10;

/// Byte-mode capacity of QR versions 1..=40 at error correction level M.
const QR_BYTE_CAPACITY_M: [usize; 40] = [
    14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666,
    711, 779, 857, 911, 997, 1059, 1125, 1190, 1264, 1370, 1452, 1538, 1628, 1722, 1809, 1911,
    1989, 2099, 2213, 2331,
];

/// An axis-aligned rectangle in printer dots, origin at the label's top-left.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl Rect {
    pub fn right(&self) -> i32 {
        self.x + self.width
    }

    pub fn bottom(&self) -> i32 {
        self.y + self.height
    }

    fn inset(&self, left: i32, top: i32, right: i32, bottom: i32) -> Rect {
        Rect {
            x: self.x + left,
            y: self.y + top,
            width: (self.width - left - right).max(0),
            height: (self.height - top - bottom).max(0),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum WarningCode {
    /// A node extends beyond its parent's content box or the label edge.
    #[serde(rename = "OVERFLOW")]
    Overflow,
    /// Text exceeded `max_lines` and was cut.
    #[serde(rename = "TEXT_TRUNCATED")]
    TextTruncated,
    /// A single word is wider than the space assigned to its text node.
    #[serde(rename = "TEXT_OVERFLOW")]
    TextOverflow,
    /// `^BY1` on a 300 DPI head (~3.3 mil bars) frequently fails scanners.
    #[serde(rename = "NARROW_BARCODE_300DPI")]
    NarrowBarcode300Dpi,
    /// A Code 128 symbol has less than 10 modules of quiet zone to the label edge.
    #[serde(rename = "BARCODE_QUIET_ZONE")]
    BarcodeQuietZone,
}

impl WarningCode {
    pub fn as_str(&self) -> &'static str {
        match self {
            WarningCode::Overflow => "OVERFLOW",
            WarningCode::TextTruncated => "TEXT_TRUNCATED",
            WarningCode::TextOverflow => "TEXT_OVERFLOW",
            WarningCode::NarrowBarcode300Dpi => "NARROW_BARCODE_300DPI",
            WarningCode::BarcodeQuietZone => "BARCODE_QUIET_ZONE",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LabelWarning {
    pub code: WarningCode,
    /// Path of the offending node, e.g. `root/2/0`.
    pub path: String,
    pub message: String,
}

impl std::fmt::Display for LabelWarning {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} at {}: {}", self.code.as_str(), self.path, self.message)
    }
}

/// What to draw inside a [`PlacedItem`]'s rectangle.
#[derive(Debug, Clone, PartialEq)]
pub enum PlacedKind {
    Box {
        /// Outline thickness; `0` means the box is invisible.
        border_dots: u32,
    },
    Text {
        /// Wrapped (and possibly truncated) lines, variables substituted.
        lines: Vec<String>,
        font_height_dots: u32,
        font_width_dots: u32,
        line_height_dots: u32,
        /// Estimated advance width of each line, for previews.
        line_widths_dots: Vec<u32>,
        align: TextAlign,
        bold: bool,
    },
    Barcode128 {
        /// `^FD` payload including subset invocation codes.
        field_data: String,
        human_readable: String,
        module_width_dots: u32,
        bar_height_dots: u32,
        modules: u32,
        show_text: bool,
        text_height_dots: u32,
        text_gap_dots: u32,
        gs1: bool,
    },
    QrCode {
        data: String,
        magnification: u32,
        /// Modules per side for the estimated QR version.
        modules: u32,
    },
    Divider,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PlacedItem {
    /// Stable node path: `root`, `root/0`, `root/0/1`, ...
    pub path: String,
    pub rect: Rect,
    pub kind: PlacedKind,
}

/// The fully resolved label, in paint order (parents before children).
#[derive(Debug, Clone, PartialEq)]
pub struct LabelLayout {
    pub dpi: Dpi,
    pub width_dots: u32,
    pub height_dots: u32,
    pub items: Vec<PlacedItem>,
    pub warnings: Vec<LabelWarning>,
}

impl LabelLayout {
    /// Looks up a placed node by path.
    pub fn item(&self, path: &str) -> Option<&PlacedItem> {
        self.items.iter().find(|item| item.path == path)
    }
}

/// Measurement context attached to text leaves.
struct TextCtx {
    content: String,
    font: FontMetrics,
    max_lines: Option<u32>,
}

/// A node with variables substituted and intrinsic sizes resolved.
enum Prepared<'a> {
    Box {
        node: &'a BoxNode,
        children: Vec<Prepared<'a>>,
    },
    Text {
        content: String,
        font: FontMetrics,
        align: TextAlign,
        bold: bool,
        max_lines: Option<u32>,
    },
    Barcode {
        field_data: String,
        human_readable: String,
        module_width: u32,
        bar_height: u32,
        modules: u32,
        show_text: bool,
        text_height: u32,
        text_gap: u32,
        gs1: bool,
    },
    Qr {
        data: String,
        magnification: u32,
        modules: u32,
    },
    Divider {
        thickness: u32,
    },
}

struct Built<'a> {
    id: NodeId,
    path: String,
    prepared: Prepared<'a>,
    children: Vec<Built<'a>>,
}

struct Ctx<'a> {
    dpi: Dpi,
    defaults: &'a HashMap<String, String>,
    vars: &'a HashMap<String, String>,
}

fn qr_modules(data: &str) -> Result<u32, DslError> {
    let len = data.len();
    QR_BYTE_CAPACITY_M
        .iter()
        .position(|cap| len <= *cap)
        .map(|idx| 17 + 4 * (idx as u32 + 1))
        .ok_or_else(|| DslError::InvalidBarcodeData {
            data: format!("{}...", data.chars().take(24).collect::<String>()),
            reason: format!("{len} bytes exceeds QR capacity at error correction level M"),
        })
}

fn prepare<'a>(node: &'a LabelNode, ctx: &Ctx<'_>) -> Result<Prepared<'a>, DslError> {
    let subst = |s: &str| substitute_variables(s, ctx.defaults, ctx.vars);
    Ok(match node {
        LabelNode::Box(b) => Prepared::Box {
            node: b,
            children: b
                .children
                .iter()
                .map(|child| prepare(child, ctx))
                .collect::<Result<_, _>>()?,
        },
        LabelNode::Text(t) => {
            // Control characters would corrupt the ZPL stream.
            let content: String = subst(&t.content)?
                .chars()
                .filter(|c| *c == '\n' || !c.is_control())
                .collect();
            Prepared::Text {
                content,
                font: FontMetrics::new(ctx.dpi.points_to_dots(t.font_pt), t.bold),
                align: t.align,
                bold: t.bold,
                max_lines: t.max_lines,
            }
        }
        LabelNode::Barcode128(b) => {
            let data = subst(&b.data)?;
            let (encoding, human_readable) = if b.gs1 {
                let elements = gs1::parse_gs1_element_string(&data)?;
                gs1::validate_gs1_elements(&data, &elements)?;
                (
                    encode_code128(&gs1::to_code128_tokens(&elements))?,
                    gs1::human_readable(&elements),
                )
            } else {
                (encode_code128(&tokens_from_text(&data))?, data.clone())
            };
            let module_width = b.module_width_dots.unwrap_or(match ctx.dpi {
                Dpi::D203 => 2,
                Dpi::D300 => 3,
            });
            Prepared::Barcode {
                field_data: encoding.zpl_field_data,
                human_readable,
                module_width,
                bar_height: ctx.dpi.inches_to_dots(b.height_in).round().max(1.0) as u32,
                modules: encoding.modules,
                show_text: b.show_text,
                text_height: ctx.dpi.points_to_dots(BARCODE_TEXT_PT).round() as u32,
                text_gap: ctx.dpi.inches_to_dots(BARCODE_TEXT_GAP_IN).round() as u32,
                gs1: b.gs1,
            }
        }
        LabelNode::QrCode(q) => {
            let data = subst(&q.data)?;
            if data.is_empty() {
                return Err(DslError::InvalidBarcodeData {
                    data,
                    reason: "QR data is empty".into(),
                });
            }
            let modules = qr_modules(&data)?;
            Prepared::Qr {
                data,
                magnification: q.magnification,
                modules,
            }
        }
        LabelNode::Divider(d) => Prepared::Divider {
            thickness: ctx.dpi.points_to_dots(d.thickness_pt).round().max(1.0) as u32,
        },
    })
}

fn uniform(value: f32) -> taffy::Rect<LengthPercentage> {
    taffy::Rect {
        left: length(value),
        right: length(value),
        top: length(value),
        bottom: length(value),
    }
}

fn fixed_leaf(width: f32, height: f32) -> Style {
    Style {
        size: Size {
            width: length(width),
            height: length(height),
        },
        flex_shrink: 0.0,
        ..Default::default()
    }
}

fn border_dots(dpi: Dpi, border_pt: f32) -> u32 {
    if border_pt > 0.0 {
        dpi.points_to_dots(border_pt).round().max(1.0) as u32
    } else {
        0
    }
}

fn box_style(b: &BoxNode, dpi: Dpi, parent_dir: Direction, force_grow: bool) -> Style {
    let dots = |inches: f32| dpi.inches_to_dots(inches).round();
    let main_size_is_explicit = match parent_dir {
        Direction::Row => b.width_in.is_some(),
        Direction::Column => b.height_in.is_some(),
    };
    let grow = if b.grow == 0.0 && force_grow && !main_size_is_explicit {
        1.0
    } else {
        b.grow
    };
    Style {
        display: Display::Flex,
        flex_direction: match b.direction {
            Direction::Row => FlexDirection::Row,
            Direction::Column => FlexDirection::Column,
        },
        gap: Size {
            width: length(dots(b.gap_in)),
            height: length(dots(b.gap_in)),
        },
        padding: uniform(dots(b.padding_in)),
        border: uniform(border_dots(dpi, b.border_pt) as f32),
        justify_content: match b.justify {
            Justify::Start => JustifyContent::FLEX_START,
            Justify::Center => JustifyContent::CENTER,
            Justify::End => JustifyContent::FLEX_END,
            Justify::SpaceBetween => JustifyContent::SPACE_BETWEEN,
            Justify::SpaceAround => JustifyContent::SPACE_AROUND,
            Justify::SpaceEvenly => JustifyContent::SPACE_EVENLY,
        },
        align_items: match b.align {
            BoxAlign::Start => AlignItems::FLEX_START,
            BoxAlign::Center => AlignItems::CENTER,
            BoxAlign::End => AlignItems::FLEX_END,
            BoxAlign::Stretch => AlignItems::STRETCH,
        },
        size: Size {
            width: b.width_in.map_or(auto(), |w| length(dots(w))),
            height: b.height_in.map_or(auto(), |h| length(dots(h))),
        },
        flex_grow: grow,
        flex_shrink: if main_size_is_explicit { 0.0 } else { 1.0 },
        // `flex: <grow>` semantics: growing siblings share free space in
        // proportion to their factors instead of their content sizes.
        flex_basis: if grow > 0.0 && !main_size_is_explicit {
            length(0.0)
        } else {
            auto()
        },
        ..Default::default()
    }
}

fn leaf_node(
    tree: &mut TaffyTree<TextCtx>,
    prepared: &Prepared<'_>,
    parent_dir: Direction,
) -> Result<NodeId, taffy::TaffyError> {
    match prepared {
        Prepared::Box { .. } => unreachable!("boxes are built by `build`"),
        Prepared::Text {
            content,
            font,
            max_lines,
            ..
        } => tree.new_leaf_with_context(
            Style {
                // In a column, never squash text vertically below its
                // measured height; in a row, allow shrinking so it wraps.
                flex_shrink: match parent_dir {
                    Direction::Column => 0.0,
                    Direction::Row => 1.0,
                },
                ..Default::default()
            },
            TextCtx {
                content: content.clone(),
                font: *font,
                max_lines: *max_lines,
            },
        ),
        Prepared::Barcode {
            module_width,
            bar_height,
            modules,
            show_text,
            text_height,
            text_gap,
            ..
        } => {
            let text_block = if *show_text { text_gap + text_height } else { 0 };
            tree.new_leaf(fixed_leaf(
                (modules * module_width) as f32,
                (bar_height + text_block) as f32,
            ))
        }
        Prepared::Qr {
            magnification,
            modules,
            ..
        } => {
            let side = (modules * magnification) as f32;
            tree.new_leaf(fixed_leaf(side, side))
        }
        Prepared::Divider { thickness } => {
            let t = *thickness as f32;
            let size = match parent_dir {
                Direction::Column => Size {
                    width: auto(),
                    height: length(t),
                },
                Direction::Row => Size {
                    width: length(t),
                    height: auto(),
                },
            };
            tree.new_leaf(Style {
                size,
                flex_shrink: 0.0,
                align_self: Some(AlignSelf::STRETCH),
                ..Default::default()
            })
        }
    }
}

fn build<'a>(
    tree: &mut TaffyTree<TextCtx>,
    prepared: Prepared<'a>,
    dpi: Dpi,
    parent_dir: Direction,
    force_grow: bool,
    path: String,
) -> Result<Built<'a>, DslError> {
    let terr = |e: taffy::TaffyError| DslError::Layout(e.to_string());
    let (id, prepared, children) = match prepared {
        Prepared::Box { node, children } => {
            let mut built_children = Vec::with_capacity(children.len());
            for (i, child) in children.into_iter().enumerate() {
                built_children.push(build(
                    tree,
                    child,
                    dpi,
                    node.direction,
                    false,
                    format!("{path}/{i}"),
                )?);
            }
            let ids: Vec<NodeId> = built_children.iter().map(|c| c.id).collect();
            let id = tree
                .new_with_children(box_style(node, dpi, parent_dir, force_grow), &ids)
                .map_err(terr)?;
            let stripped = Prepared::Box {
                node,
                children: Vec::new(),
            };
            (id, stripped, built_children)
        }
        leaf => {
            let id = leaf_node(tree, &leaf, parent_dir).map_err(terr)?;
            (id, leaf, Vec::new())
        }
    };
    Ok(Built {
        id,
        path,
        prepared,
        children,
    })
}

fn clamp_lines(mut lines: Vec<String>, max_lines: Option<u32>) -> (Vec<String>, bool) {
    match max_lines {
        Some(max) if lines.len() > max as usize => {
            lines.truncate(max as usize);
            if let Some(last) = lines.last_mut() {
                last.push_str("...");
            }
            (lines, true)
        }
        _ => (lines, false),
    }
}

fn measure_text(
    known: Size<Option<f32>>,
    available: Size<AvailableSpace>,
    text: &TextCtx,
) -> Size<f32> {
    let natural = max_content_width(&text.content, &text.font).ceil();
    let minimum = min_content_width(&text.content, &text.font).ceil();
    let width = known.width.unwrap_or(match available.width {
        AvailableSpace::MinContent => minimum,
        AvailableSpace::MaxContent => natural,
        AvailableSpace::Definite(w) => w.min(natural).max(minimum),
    });
    let height = known.height.unwrap_or_else(|| {
        let wrapped = wrap_text(&text.content, &text.font, width + 0.5);
        let (lines, _) = clamp_lines(wrapped, text.max_lines);
        lines.len() as f32 * text.font.line_height()
    });
    Size { width, height }
}

struct Placer<'t> {
    tree: &'t TaffyTree<TextCtx>,
    dpi: Dpi,
    label: Rect,
    items: Vec<PlacedItem>,
    warnings: Vec<LabelWarning>,
}

impl Placer<'_> {
    fn warn(&mut self, code: WarningCode, path: &str, message: String) {
        self.warnings.push(LabelWarning {
            code,
            path: path.to_string(),
            message,
        });
    }

    fn place(
        &mut self,
        built: Built<'_>,
        origin_x: f32,
        origin_y: f32,
        parent_inner: Rect,
    ) -> Result<(), DslError> {
        let layout = *self
            .tree
            .layout(built.id)
            .map_err(|e| DslError::Layout(e.to_string()))?;
        let abs_x = origin_x + layout.location.x;
        let abs_y = origin_y + layout.location.y;
        let rect = Rect {
            x: abs_x.round() as i32,
            y: abs_y.round() as i32,
            width: layout.size.width.round() as i32,
            height: layout.size.height.round() as i32,
        };
        let path = built.path;

        let over_right = rect.right() - parent_inner.right();
        let over_bottom = rect.bottom() - parent_inner.bottom();
        let over_left = parent_inner.x - rect.x;
        let over_top = parent_inner.y - rect.y;
        let worst = over_right.max(over_bottom).max(over_left).max(over_top);
        if worst > 1 {
            let outside_label = rect.x < 0
                || rect.y < 0
                || rect.right() > self.label.right()
                || rect.bottom() > self.label.bottom();
            self.warn(
                WarningCode::Overflow,
                &path,
                format!(
                    "{}x{} dot node at ({}, {}) overflows its container by {} dots{}",
                    rect.width,
                    rect.height,
                    rect.x,
                    rect.y,
                    worst,
                    if outside_label {
                        " and extends beyond the printable label"
                    } else {
                        ""
                    }
                ),
            );
        }

        let kind = match built.prepared {
            Prepared::Box { node, .. } => {
                let inner = rect.inset(
                    (layout.border.left + layout.padding.left).round() as i32,
                    (layout.border.top + layout.padding.top).round() as i32,
                    (layout.border.right + layout.padding.right).round() as i32,
                    (layout.border.bottom + layout.padding.bottom).round() as i32,
                );
                self.items.push(PlacedItem {
                    path,
                    rect,
                    kind: PlacedKind::Box {
                        border_dots: border_dots(self.dpi, node.border_pt),
                    },
                });
                for child in built.children {
                    self.place(child, abs_x, abs_y, inner)?;
                }
                return Ok(());
            }
            Prepared::Text {
                content,
                font,
                align,
                bold,
                max_lines,
            } => {
                let wrapped = wrap_text(&content, &font, rect.width as f32 + 0.5);
                let (lines, truncated) = clamp_lines(wrapped, max_lines);
                if truncated {
                    self.warn(
                        WarningCode::TextTruncated,
                        &path,
                        format!(
                            "text was truncated to {} line(s)",
                            max_lines.unwrap_or_default()
                        ),
                    );
                }
                let line_widths_dots: Vec<u32> = lines
                    .iter()
                    .map(|line| font.text_width(line).ceil() as u32)
                    .collect();
                if let Some(widest) = line_widths_dots.iter().max() {
                    if *widest as i32 > rect.width + 1 {
                        self.warn(
                            WarningCode::TextOverflow,
                            &path,
                            format!(
                                "a {widest} dot wide line does not fit the {} dots available",
                                rect.width
                            ),
                        );
                    }
                }
                PlacedKind::Text {
                    lines,
                    font_height_dots: font.height as u32,
                    font_width_dots: font.width as u32,
                    line_height_dots: font.line_height() as u32,
                    line_widths_dots,
                    align,
                    bold,
                }
            }
            Prepared::Barcode {
                field_data,
                human_readable,
                module_width,
                bar_height,
                modules,
                show_text,
                text_height,
                text_gap,
                gs1,
            } => {
                if self.dpi == Dpi::D300 && module_width == 1 {
                    self.warn(
                        WarningCode::NarrowBarcode300Dpi,
                        &path,
                        "^BY1 module width on a 300 DPI printer produces ~3.3 mil bars which \
                         frequently fail carrier/retail scanners. Consider 2 or 3 dots."
                            .to_string(),
                    );
                }
                let quiet = CODE128_QUIET_ZONE_MODULES * module_width as i32;
                if rect.x - self.label.x < quiet || self.label.right() - rect.right() < quiet {
                    self.warn(
                        WarningCode::BarcodeQuietZone,
                        &path,
                        format!(
                            "barcode needs {quiet} dots of quiet zone on each side but sits at \
                             x={}..{} on a {} dot wide label",
                            rect.x,
                            rect.right(),
                            self.label.width
                        ),
                    );
                }
                PlacedKind::Barcode128 {
                    field_data,
                    human_readable,
                    module_width_dots: module_width,
                    bar_height_dots: bar_height,
                    modules,
                    show_text,
                    text_height_dots: text_height,
                    text_gap_dots: text_gap,
                    gs1,
                }
            }
            Prepared::Qr {
                data,
                magnification,
                modules,
            } => PlacedKind::QrCode {
                data,
                magnification,
                modules,
            },
            Prepared::Divider { .. } => PlacedKind::Divider,
        };
        self.items.push(PlacedItem { path, rect, kind });
        Ok(())
    }
}

/// Substitutes variables, validates barcode data and computes the exact dot
/// rectangle of every node.
pub fn layout_label(
    doc: &LabelDocument,
    vars: &HashMap<String, String>,
) -> Result<LabelLayout, DslError> {
    doc.validate()?;
    let dpi = doc.dpi;
    let ctx = Ctx {
        dpi,
        defaults: &doc.variables,
        vars,
    };
    let prepared = prepare(&doc.root, &ctx)?;

    let terr = |e: taffy::TaffyError| DslError::Layout(e.to_string());
    let mut tree: TaffyTree<TextCtx> = TaffyTree::new();
    let built = build(
        &mut tree,
        prepared,
        dpi,
        Direction::Column,
        true,
        "root".to_string(),
    )?;

    let width = doc.width_dots() as f32;
    let height = doc.height_dots() as f32;
    let padding = dpi.inches_to_dots(doc.padding_in).round();
    let page = tree
        .new_with_children(
            Style {
                display: Display::Flex,
                flex_direction: FlexDirection::Column,
                size: Size {
                    width: length(width),
                    height: length(height),
                },
                padding: uniform(padding),
                ..Default::default()
            },
            &[built.id],
        )
        .map_err(terr)?;

    tree.compute_layout_with_measure(
        page,
        Size {
            width: AvailableSpace::Definite(width),
            height: AvailableSpace::Definite(height),
        },
        |inputs, _node_id, node_context, style| {
            taffy::compute_leaf_layout(
                inputs,
                style,
                |_, _| 0.0,
                |known, available| match node_context {
                    Some(text) => measure_text(known, available, text),
                    None => Size::ZERO,
                },
            )
        },
    )
    .map_err(terr)?;

    let label = Rect {
        x: 0,
        y: 0,
        width: width as i32,
        height: height as i32,
    };
    let pad = padding as i32;
    let mut placer = Placer {
        tree: &tree,
        dpi,
        label,
        items: Vec::new(),
        warnings: Vec::new(),
    };
    placer.place(built, 0.0, 0.0, label.inset(pad, pad, pad, pad))?;

    Ok(LabelLayout {
        dpi,
        width_dots: width as u32,
        height_dots: height as u32,
        items: placer.items,
        warnings: placer.warnings,
    })
}
