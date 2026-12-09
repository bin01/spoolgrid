//! # label-dsl
//!
//! A deterministic, structured **flexbox label DSL**. A [`LabelDocument`] is a
//! small JSON-serialisable tree of boxes, text, barcodes and dividers. Layout
//! is resolved by [`taffy`] into exact printer-dot coordinates for the target
//! DPI, and the result is emitted as native vector ZPL II
//! ([`compile_to_zpl`]) or as a dimensionally accurate SVG preview
//! ([`compile_to_svg`]).
//!
//! No HTML, no headless browser and no bitmaps are involved: the same document
//! always compiles to the same bytes.

mod code128;
mod error;
mod gs1;
mod layout;
mod presets;
mod schema;
mod svg;
mod text;
mod vars;
mod zpl;

pub use code128::{encode_code128, Code128Encoding, Code128Token};
pub use error::DslError;
pub use gs1::{gs1_check_digit, parse_gs1_element_string, validate_gs1_elements, Gs1Element};
pub use layout::{layout_label, LabelLayout, PlacedItem, PlacedKind, Rect};
pub use presets::{retail_gs1_carton_template, retail_gs1_carton_template_for};
pub use schema::{
    Barcode128Node, BoxAlign, BoxNode, DividerNode, Direction, Dpi, Justify, LabelDocument,
    LabelNode, QrCodeNode, TextAlign, TextNode,
};
pub use svg::compile_to_svg;
pub use vars::substitute_variables;
pub use layout::{LabelWarning, WarningCode};
pub use zpl::{compile_to_zpl, CompiledLabel};

/// Convenience alias for the variable map accepted by the compilers.
pub type Variables = std::collections::HashMap<String, String>;

#[cfg(test)]
mod tests;
