//! JSON schema of the label DSL.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::DslError;

/// Supported thermal print-head resolutions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[serde(try_from = "u16", into = "u16")]
pub enum Dpi {
    /// 8 dots/mm (203 DPI).
    #[default]
    D203,
    /// 12 dots/mm (300 DPI).
    D300,
}

impl Dpi {
    pub fn dots_per_inch(self) -> u16 {
        match self {
            Dpi::D203 => 203,
            Dpi::D300 => 300,
        }
    }

    /// Converts inches to (fractional) printer dots.
    pub fn inches_to_dots(self, inches: f32) -> f32 {
        inches * f32::from(self.dots_per_inch())
    }

    /// Converts typographic points (1/72 in) to (fractional) printer dots.
    pub fn points_to_dots(self, points: f32) -> f32 {
        points / 72.0 * f32::from(self.dots_per_inch())
    }
}

impl TryFrom<u16> for Dpi {
    type Error = String;

    fn try_from(value: u16) -> Result<Self, Self::Error> {
        match value {
            203 => Ok(Dpi::D203),
            300 => Ok(Dpi::D300),
            other => Err(format!("unsupported dpi {other} (expected 203 or 300)")),
        }
    }
}

impl From<Dpi> for u16 {
    fn from(value: Dpi) -> Self {
        value.dots_per_inch()
    }
}

fn default_width_in() -> f32 {
    4.0
}

fn default_height_in() -> f32 {
    6.0
}

/// A complete label: physical media description plus a node tree.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LabelDocument {
    #[serde(default = "default_width_in")]
    pub width_in: f32,
    #[serde(default = "default_height_in")]
    pub height_in: f32,
    #[serde(default)]
    pub dpi: Dpi,
    /// Unprinted margin applied on all four sides of the label.
    #[serde(default)]
    pub padding_in: f32,
    /// Default values for `{{var}}` references. Values passed to the
    /// compilers take precedence over these.
    #[serde(default)]
    pub variables: HashMap<String, String>,
    pub root: LabelNode,
}

impl LabelDocument {
    /// Creates a 4x6 in, 203 DPI document around `root`.
    pub fn new(root: LabelNode) -> Self {
        Self {
            width_in: default_width_in(),
            height_in: default_height_in(),
            dpi: Dpi::default(),
            padding_in: 0.0,
            variables: HashMap::new(),
            root,
        }
    }

    pub fn from_json(json: &str) -> Result<Self, DslError> {
        serde_json::from_str(json).map_err(|e| DslError::InvalidDocument(e.to_string()))
    }

    pub fn to_json_pretty(&self) -> String {
        serde_json::to_string_pretty(self).expect("label documents always serialise")
    }

    pub fn width_dots(&self) -> u32 {
        self.dpi.inches_to_dots(self.width_in).round() as u32
    }

    pub fn height_dots(&self) -> u32 {
        self.dpi.inches_to_dots(self.height_in).round() as u32
    }

    /// Structural validation that does not require variables.
    pub fn validate(&self) -> Result<(), DslError> {
        let finite_positive = |name: &str, v: f32, max: f32| {
            if v.is_finite() && v > 0.0 && v <= max {
                Ok(())
            } else {
                Err(DslError::InvalidDocument(format!(
                    "{name} must be in (0, {max}] inches, got {v}"
                )))
            }
        };
        finite_positive("width_in", self.width_in, 8.5)?;
        finite_positive("height_in", self.height_in, 40.0)?;
        if !self.padding_in.is_finite()
            || self.padding_in < 0.0
            || self.padding_in * 2.0 >= self.width_in.min(self.height_in)
        {
            return Err(DslError::InvalidDocument(format!(
                "padding_in {} leaves no printable area",
                self.padding_in
            )));
        }
        self.root.validate("root")
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum LabelNode {
    Box(BoxNode),
    Text(TextNode),
    Barcode128(Barcode128Node),
    QrCode(QrCodeNode),
    Divider(DividerNode),
}

impl LabelNode {
    fn validate(&self, path: &str) -> Result<(), DslError> {
        let non_negative = |name: &str, v: f32| {
            if v.is_finite() && v >= 0.0 {
                Ok(())
            } else {
                Err(DslError::InvalidDocument(format!(
                    "{path}: {name} must be a non-negative number, got {v}"
                )))
            }
        };
        let positive = |name: &str, v: f32| {
            if v.is_finite() && v > 0.0 {
                Ok(())
            } else {
                Err(DslError::InvalidDocument(format!(
                    "{path}: {name} must be a positive number, got {v}"
                )))
            }
        };
        match self {
            LabelNode::Box(b) => {
                non_negative("gap_in", b.gap_in)?;
                non_negative("padding_in", b.padding_in)?;
                non_negative("border_pt", b.border_pt)?;
                non_negative("grow", b.grow)?;
                if let Some(w) = b.width_in {
                    positive("width_in", w)?;
                }
                if let Some(h) = b.height_in {
                    positive("height_in", h)?;
                }
                for (i, child) in b.children.iter().enumerate() {
                    child.validate(&format!("{path}/{i}"))?;
                }
                Ok(())
            }
            LabelNode::Text(t) => {
                positive("font_pt", t.font_pt)?;
                if t.max_lines == Some(0) {
                    return Err(DslError::InvalidDocument(format!(
                        "{path}: max_lines must be at least 1"
                    )));
                }
                Ok(())
            }
            LabelNode::Barcode128(b) => {
                positive("height_in", b.height_in)?;
                match b.module_width_dots {
                    Some(m) if !(1..=10).contains(&m) => Err(DslError::InvalidDocument(format!(
                        "{path}: module_width_dots must be 1..=10 (ZPL ^BY range), got {m}"
                    ))),
                    _ => Ok(()),
                }
            }
            LabelNode::QrCode(q) => {
                if (1..=10).contains(&q.magnification) {
                    Ok(())
                } else {
                    Err(DslError::InvalidDocument(format!(
                        "{path}: magnification must be 1..=10 (ZPL ^BQ range), got {}",
                        q.magnification
                    )))
                }
            }
            LabelNode::Divider(d) => positive("thickness_pt", d.thickness_pt),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Direction {
    Row,
    #[default]
    Column,
}

/// Main-axis distribution of a box's children (`justify-content`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Justify {
    #[default]
    Start,
    Center,
    End,
    SpaceBetween,
    SpaceAround,
    SpaceEvenly,
}

/// Cross-axis alignment of a box's children (`align-items`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BoxAlign {
    Start,
    Center,
    End,
    #[default]
    Stretch,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TextAlign {
    #[default]
    Left,
    Center,
    Right,
}

fn is_zero(v: &f32) -> bool {
    *v == 0.0
}

fn is_false(v: &bool) -> bool {
    !*v
}

/// Flexbox container.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BoxNode {
    #[serde(default)]
    pub direction: Direction,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub gap_in: f32,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub padding_in: f32,
    /// Outline drawn on the box's border edge, in points. `0` draws nothing.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub border_pt: f32,
    #[serde(default)]
    pub justify: Justify,
    #[serde(default)]
    pub align: BoxAlign,
    /// `flex-grow` factor inside the parent box.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub grow: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width_in: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height_in: Option<f32>,
    #[serde(default)]
    pub children: Vec<LabelNode>,
}

fn default_font_pt() -> f32 {
    10.0
}

/// A run of text rendered with the scalable ZPL font `0`. Text wraps on
/// whitespace to the width assigned by the layout; `\n` forces a line break.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TextNode {
    pub content: String,
    #[serde(default = "default_font_pt")]
    pub font_pt: f32,
    /// Font `0` has a single weight; bold is rendered by widening the glyph
    /// cell 20% (`^A0N,h,w` with `w = 1.2h`), the conventional ZPL emphasis.
    #[serde(default, skip_serializing_if = "is_false")]
    pub bold: bool,
    #[serde(default)]
    pub align: TextAlign,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_lines: Option<u32>,
}

impl TextNode {
    pub fn new(content: impl Into<String>, font_pt: f32) -> Self {
        Self {
            content: content.into(),
            font_pt,
            bold: false,
            align: TextAlign::Left,
            max_lines: None,
        }
    }
}

fn default_barcode_height_in() -> f32 {
    1.0
}

fn default_true() -> bool {
    true
}

/// Code 128 barcode. With `gs1: true` the data is a GS1 element string such as
/// `(00)106141411234567897`; it is validated and encoded as GS1-128 (FNC1 in
/// the first position, ZPL `>;>8`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Barcode128Node {
    pub data: String,
    #[serde(default = "default_barcode_height_in")]
    pub height_in: f32,
    /// Narrow-bar (X-dimension) width in dots. Defaults to 2 at 203 DPI and
    /// 3 at 300 DPI (~10 mil).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub module_width_dots: Option<u32>,
    /// Print the human-readable interpretation centred under the bars.
    #[serde(default = "default_true")]
    pub show_text: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub gs1: bool,
}

fn default_magnification() -> u32 {
    4
}

/// QR Code (model 2, error correction level M).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct QrCodeNode {
    pub data: String,
    /// Dots per QR module (`^BQ` magnification, 1..=10).
    #[serde(default = "default_magnification")]
    pub magnification: u32,
}

fn default_thickness_pt() -> f32 {
    1.0
}

/// A solid rule. Horizontal inside a column box, vertical inside a row box.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DividerNode {
    #[serde(default = "default_thickness_pt")]
    pub thickness_pt: f32,
}

impl Default for DividerNode {
    fn default() -> Self {
        Self {
            thickness_pt: default_thickness_pt(),
        }
    }
}
