//! Built-in label templates.

use std::collections::HashMap;

use crate::schema::{
    Barcode128Node, BoxAlign, BoxNode, DividerNode, Direction, Dpi, Justify, LabelDocument,
    LabelNode, TextAlign, TextNode,
};

fn text(content: &str, font_pt: f32) -> LabelNode {
    LabelNode::Text(TextNode::new(content, font_pt))
}

fn bold(content: &str, font_pt: f32) -> LabelNode {
    LabelNode::Text(TextNode {
        bold: true,
        ..TextNode::new(content, font_pt)
    })
}

fn one_line(content: &str, font_pt: f32, is_bold: bool) -> LabelNode {
    LabelNode::Text(TextNode {
        bold: is_bold,
        max_lines: Some(1),
        ..TextNode::new(content, font_pt)
    })
}

fn rule() -> LabelNode {
    LabelNode::Divider(DividerNode { thickness_pt: 1.5 })
}

/// A padded column "zone" of the carton label.
fn zone(children: Vec<LabelNode>) -> BoxNode {
    BoxNode {
        direction: Direction::Column,
        padding_in: 0.06,
        gap_in: 0.025,
        children,
        ..BoxNode::default()
    }
}

fn row(height_in: f32, children: Vec<LabelNode>) -> LabelNode {
    LabelNode::Box(BoxNode {
        direction: Direction::Row,
        height_in: Some(height_in),
        children,
        ..BoxNode::default()
    })
}

/// [`retail_gs1_carton_template_for`] at 203 DPI.
pub fn retail_gs1_carton_template() -> LabelDocument {
    retail_gs1_carton_template_for(Dpi::D203)
}

/// A 4x6 in retail carton compliance label in the GS1 Logistic Label zone
/// layout used by big-box retailer routing guides:
///
/// | Zone | Content |
/// |------|---------|
/// | A / B | Ship from / ship to |
/// | C / D | Ship-to postal code GS1-128 `(420)` / carrier, PRO, B/L |
/// | E / F | PO, department, item / carton `n OF m` |
/// | G / H | Store number / distribution centre |
/// | I | SSCC-18 GS1-128 `(00)` with human-readable interpretation |
///
/// Barcode X-dimensions are chosen per DPI: the SSCC prints at ~20 mil (the
/// GS1 general-distribution minimum is 19.5 mil) and 1.25 in tall.
///
/// Every field is a `{{variable}}` with a sample default so the template
/// compiles as-is; pass real values through the compiler's `vars` argument.
pub fn retail_gs1_carton_template_for(dpi: Dpi) -> LabelDocument {
    let (postal_module, sscc_module) = match dpi {
        Dpi::D203 => (3, 4),
        Dpi::D300 => (4, 6),
    };

    let ship_from = LabelNode::Box(BoxNode {
        width_in: Some(1.45),
        ..zone(vec![
            bold("SHIP FROM", 6.0),
            one_line("{{ship_from_name}}", 8.0, false),
            one_line("{{ship_from_address}}", 8.0, false),
            one_line("{{ship_from_city_state_zip}}", 8.0, false),
        ])
    });
    let ship_to = LabelNode::Box(BoxNode {
        grow: 1.0,
        ..zone(vec![
            bold("SHIP TO", 6.0),
            one_line("{{ship_to_name}}", 12.0, true),
            one_line("{{ship_to_address}}", 10.0, false),
            one_line("{{ship_to_city_state_zip}}", 10.0, false),
        ])
    });

    let postal = LabelNode::Box(BoxNode {
        grow: 1.0,
        align: BoxAlign::Center,
        ..zone(vec![
            bold("SHIP TO POSTAL CODE", 6.0),
            text("(420) {{ship_to_postal}}", 10.0),
            LabelNode::Barcode128(Barcode128Node {
                data: "(420){{ship_to_postal}}".into(),
                height_in: 0.5,
                module_width_dots: Some(postal_module),
                show_text: false,
                gs1: true,
            }),
        ])
    });
    let carrier = LabelNode::Box(BoxNode {
        width_in: Some(1.7),
        ..zone(vec![
            bold("CARRIER", 6.0),
            one_line("{{carrier}}", 11.0, true),
            one_line("PRO: {{pro_number}}", 8.0, false),
            one_line("B/L: {{bol_number}}", 8.0, false),
        ])
    });

    let order = LabelNode::Box(BoxNode {
        grow: 1.0,
        ..zone(vec![
            one_line("PO: {{po_number}}", 13.0, true),
            one_line("DEPT: {{department}}   TYPE: {{po_type}}", 9.0, false),
            one_line("ITEM: {{item_number}}", 9.0, false),
        ])
    });
    let carton = LabelNode::Box(BoxNode {
        width_in: Some(1.3),
        align: BoxAlign::Center,
        ..zone(vec![
            bold("CARTON", 6.0),
            one_line("{{carton_number}} OF {{carton_count}}", 14.0, true),
            one_line("QTY: {{carton_quantity}}", 9.0, false),
        ])
    });

    let store = LabelNode::Box(BoxNode {
        grow: 1.0,
        ..zone(vec![
            bold("STORE NUMBER", 6.0),
            one_line("{{store_number}}", 30.0, true),
        ])
    });
    let dc = LabelNode::Box(BoxNode {
        width_in: Some(1.7),
        ..zone(vec![
            bold("DISTRIBUTION CENTER", 6.0),
            one_line("{{dc_number}}", 22.0, true),
        ])
    });

    let sscc = LabelNode::Box(BoxNode {
        grow: 1.0,
        align: BoxAlign::Center,
        justify: Justify::Center,
        gap_in: 0.05,
        ..zone(vec![
            LabelNode::Text(TextNode {
                bold: true,
                align: TextAlign::Center,
                ..TextNode::new("SSCC-18", 7.0)
            }),
            LabelNode::Barcode128(Barcode128Node {
                data: "(00){{sscc}}".into(),
                height_in: 1.25,
                module_width_dots: Some(sscc_module),
                show_text: true,
                gs1: true,
            }),
        ])
    });

    let root = LabelNode::Box(BoxNode {
        direction: Direction::Column,
        border_pt: 1.5,
        children: vec![
            row(0.95, vec![ship_from, rule(), ship_to]),
            rule(),
            row(1.0, vec![postal, rule(), carrier]),
            rule(),
            row(0.85, vec![order, rule(), carton]),
            rule(),
            row(0.85, vec![store, rule(), dc]),
            rule(),
            sscc,
        ],
        ..BoxNode::default()
    });

    let variables: HashMap<String, String> = [
        ("ship_from_name", "ACME SUPPLY CO"),
        ("ship_from_address", "1200 INDUSTRIAL PKWY"),
        ("ship_from_city_state_zip", "MEMPHIS, TN 38118"),
        ("ship_to_name", "RETAIL DC 6094"),
        ("ship_to_address", "5000 DISTRIBUTION WAY"),
        ("ship_to_city_state_zip", "BENTONVILLE, AR 72716"),
        ("ship_to_postal", "72716"),
        ("carrier", "ACME FREIGHT"),
        ("pro_number", "4471002219"),
        ("bol_number", "BOL00044710"),
        ("po_number", "4500123456"),
        ("department", "0092"),
        ("po_type", "0033"),
        ("item_number", "000787420"),
        ("carton_number", "1"),
        ("carton_count", "12"),
        ("carton_quantity", "24"),
        ("store_number", "0042"),
        ("dc_number", "6094"),
        // GS1 General Specifications sample SSCC (valid Mod-10 check digit).
        ("sscc", "106141411234567897"),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();

    LabelDocument {
        width_in: 4.0,
        height_in: 6.0,
        dpi,
        padding_in: 0.1,
        variables,
        root,
    }
}
