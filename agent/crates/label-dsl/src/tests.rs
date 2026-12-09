//! Crate-level compiler tests: layout accuracy, ZPL validity, SVG output.

use std::collections::HashMap;

use crate::*;

fn no_vars() -> Variables {
    HashMap::new()
}

fn vars(pairs: &[(&str, &str)]) -> Variables {
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

fn boxed(b: BoxNode) -> LabelNode {
    LabelNode::Box(b)
}

fn txt(content: &str, font_pt: f32) -> LabelNode {
    LabelNode::Text(TextNode::new(content, font_pt))
}

/// 4x6 with 0.25in padding: a 1in header, a rule, then two equal columns.
fn grid_doc(dpi: Dpi) -> LabelDocument {
    LabelDocument {
        dpi,
        padding_in: 0.25,
        ..LabelDocument::new(boxed(BoxNode {
            children: vec![
                boxed(BoxNode {
                    height_in: Some(1.0),
                    border_pt: 1.0,
                    ..BoxNode::default()
                }),
                LabelNode::Divider(DividerNode { thickness_pt: 2.0 }),
                boxed(BoxNode {
                    direction: Direction::Row,
                    grow: 1.0,
                    children: vec![
                        boxed(BoxNode {
                            grow: 1.0,
                            ..BoxNode::default()
                        }),
                        boxed(BoxNode {
                            grow: 1.0,
                            ..BoxNode::default()
                        }),
                    ],
                    ..BoxNode::default()
                }),
            ],
            ..BoxNode::default()
        }))
    }
}

fn rect_of(layout: &LabelLayout, path: &str) -> Rect {
    layout
        .item(path)
        .unwrap_or_else(|| panic!("no node at {path}"))
        .rect
}

#[test]
fn taffy_layout_is_exact_at_203_dpi() {
    let layout = layout_label(&grid_doc(Dpi::D203), &no_vars()).unwrap();
    assert_eq!((layout.width_dots, layout.height_dots), (812, 1218));
    // 0.25in padding = 50.75 -> 51 dots.
    assert_eq!(
        rect_of(&layout, "root"),
        Rect { x: 51, y: 51, width: 710, height: 1116 }
    );
    assert_eq!(
        rect_of(&layout, "root/0"),
        Rect { x: 51, y: 51, width: 710, height: 203 }
    );
    // 2pt rule = 5.64 -> 6 dots, directly under the header.
    assert_eq!(
        rect_of(&layout, "root/1"),
        Rect { x: 51, y: 254, width: 710, height: 6 }
    );
    // The row takes the remaining 1116 - 203 - 6 = 907 dots.
    assert_eq!(
        rect_of(&layout, "root/2"),
        Rect { x: 51, y: 260, width: 710, height: 907 }
    );
    assert_eq!(
        rect_of(&layout, "root/2/0"),
        Rect { x: 51, y: 260, width: 355, height: 907 }
    );
    assert_eq!(
        rect_of(&layout, "root/2/1"),
        Rect { x: 406, y: 260, width: 355, height: 907 }
    );
    assert!(layout.warnings.is_empty(), "{:?}", layout.warnings);
}

#[test]
fn taffy_layout_is_exact_at_300_dpi() {
    let layout = layout_label(&grid_doc(Dpi::D300), &no_vars()).unwrap();
    assert_eq!((layout.width_dots, layout.height_dots), (1200, 1800));
    assert_eq!(
        rect_of(&layout, "root"),
        Rect { x: 75, y: 75, width: 1050, height: 1650 }
    );
    assert_eq!(
        rect_of(&layout, "root/0"),
        Rect { x: 75, y: 75, width: 1050, height: 300 }
    );
    // 2pt rule = 8.33 -> 8 dots.
    assert_eq!(
        rect_of(&layout, "root/1"),
        Rect { x: 75, y: 375, width: 1050, height: 8 }
    );
    assert_eq!(
        rect_of(&layout, "root/2/0"),
        Rect { x: 75, y: 383, width: 525, height: 1342 }
    );
    assert_eq!(
        rect_of(&layout, "root/2/1"),
        Rect { x: 600, y: 383, width: 525, height: 1342 }
    );
}

#[test]
fn layouts_scale_proportionally_between_dpis() {
    let lo = layout_label(&retail_gs1_carton_template_for(Dpi::D203), &no_vars()).unwrap();
    let hi = layout_label(&retail_gs1_carton_template_for(Dpi::D300), &no_vars()).unwrap();
    assert_eq!(lo.items.len(), hi.items.len());
    let ratio = 300.0 / 203.0;
    for (a, b) in lo.items.iter().zip(&hi.items) {
        assert_eq!(a.path, b.path);
        // Structural boxes (not intrinsically sized barcodes/text) must land
        // on the same physical position within rounding error.
        if matches!(a.kind, PlacedKind::Box { .. } | PlacedKind::Divider) {
            for (lo_v, hi_v) in [(a.rect.x, b.rect.x), (a.rect.y, b.rect.y)] {
                let expected = lo_v as f32 * ratio;
                assert!(
                    (hi_v as f32 - expected).abs() <= 4.0,
                    "{}: {lo_v} dots @203 should be ~{expected} @300, got {hi_v}",
                    a.path
                );
            }
        }
    }
}

#[test]
fn justify_and_align_center_position_children() {
    let doc = LabelDocument::new(boxed(BoxNode {
        direction: Direction::Row,
        justify: Justify::Center,
        align: BoxAlign::Center,
        children: vec![boxed(BoxNode {
            width_in: Some(1.0),
            height_in: Some(1.0),
            ..BoxNode::default()
        })],
        ..BoxNode::default()
    }));
    let layout = layout_label(&doc, &no_vars()).unwrap();
    // (812 - 203) / 2 = 304.5 and (1218 - 203) / 2 = 507.5
    let child = rect_of(&layout, "root/0");
    assert_eq!((child.width, child.height), (203, 203));
    assert!((304..=305).contains(&child.x), "x = {}", child.x);
    assert!((507..=508).contains(&child.y), "y = {}", child.y);
}

#[test]
fn padding_border_and_gap_offset_children() {
    let doc = LabelDocument {
        dpi: Dpi::D300,
        ..LabelDocument::new(boxed(BoxNode {
            padding_in: 0.1,
            border_pt: 2.4, // exactly 10 dots at 300 DPI
            gap_in: 0.05,
            children: vec![
                boxed(BoxNode {
                    height_in: Some(0.5),
                    ..BoxNode::default()
                }),
                boxed(BoxNode {
                    height_in: Some(0.5),
                    ..BoxNode::default()
                }),
            ],
            ..BoxNode::default()
        }))
    };
    let layout = layout_label(&doc, &no_vars()).unwrap();
    // border 10 + padding 30 = 40 dot inset; 15 dot gap.
    assert_eq!(
        rect_of(&layout, "root/0"),
        Rect { x: 40, y: 40, width: 1120, height: 150 }
    );
    assert_eq!(rect_of(&layout, "root/1").y, 40 + 150 + 15);
    assert_eq!(
        layout.item("root").unwrap().kind,
        PlacedKind::Box { border_dots: 10 }
    );
}

#[test]
fn dividers_follow_the_parent_direction() {
    let doc = LabelDocument::new(boxed(BoxNode {
        direction: Direction::Row,
        children: vec![
            boxed(BoxNode {
                grow: 1.0,
                ..BoxNode::default()
            }),
            LabelNode::Divider(DividerNode { thickness_pt: 1.0 }),
            boxed(BoxNode {
                grow: 1.0,
                ..BoxNode::default()
            }),
        ],
        ..BoxNode::default()
    }));
    let layout = layout_label(&doc, &no_vars()).unwrap();
    let rule = rect_of(&layout, "root/1");
    assert_eq!(rule.width, 3); // 1pt = 2.82 dots
    assert_eq!(rule.height, 1218);
    let zpl = compile_to_zpl(&doc, &no_vars()).unwrap().zpl;
    assert!(zpl.contains(&format!("^FO{},0^GB3,1218,3,B,0^FS", rule.x)), "{zpl}");
}

#[test]
fn text_is_sized_by_font_and_wraps_to_its_box() {
    let content = "FRAGILE HANDLE WITH CARE THIS SIDE UP";
    let make = |width_in: f32| {
        LabelDocument::new(boxed(BoxNode {
            width_in: Some(width_in),
            align: BoxAlign::Start,
            children: vec![boxed(BoxNode {
                width_in: Some(width_in),
                children: vec![txt(content, 12.0)],
                ..BoxNode::default()
            })],
            ..BoxNode::default()
        }))
    };
    let wide = layout_label(&make(4.0), &no_vars()).unwrap();
    let narrow = layout_label(&make(1.2), &no_vars()).unwrap();
    let lines_of = |layout: &LabelLayout| match &layout.item("root/0/0").unwrap().kind {
        PlacedKind::Text { lines, font_height_dots, line_height_dots, .. } => {
            // 12pt at 203 DPI = 33.8 -> 34 dots, 1.2x line pitch.
            assert_eq!(*font_height_dots, 34);
            assert_eq!(*line_height_dots, 41);
            lines.clone()
        }
        other => panic!("expected text, got {other:?}"),
    };
    let wide_lines = lines_of(&wide);
    let narrow_lines = lines_of(&narrow);
    assert_eq!(wide_lines, vec![content.to_string()]);
    assert!(narrow_lines.len() > 1, "{narrow_lines:?}");
    assert_eq!(narrow_lines.join(" "), content);
    assert_eq!(
        rect_of(&narrow, "root/0/0").height,
        narrow_lines.len() as i32 * 41
    );
}

#[test]
fn variables_are_substituted_with_overrides() {
    let mut doc = LabelDocument::new(boxed(BoxNode {
        children: vec![txt("PO {{po}} STORE {{ store }}", 10.0)],
        ..BoxNode::default()
    }));
    doc.variables = vars(&[("po", "DEFAULT-PO"), ("store", "0042")]);

    let defaults = compile_to_zpl(&doc, &no_vars()).unwrap();
    assert!(defaults.zpl.contains("^FDPO DEFAULT-PO STORE 0042^FS"));

    let overridden = compile_to_zpl(&doc, &vars(&[("po", "4500999")])).unwrap();
    assert!(overridden.zpl.contains("^FDPO 4500999 STORE 0042^FS"));

    doc.variables.clear();
    assert_eq!(
        compile_to_zpl(&doc, &vars(&[("po", "1")])),
        Err(DslError::MissingVariable("store".into()))
    );
}

fn sscc_doc(sscc: &str, dpi: Dpi) -> LabelDocument {
    let mut doc = LabelDocument::new(boxed(BoxNode {
        align: BoxAlign::Center,
        padding_in: 0.3,
        children: vec![LabelNode::Barcode128(Barcode128Node {
            data: "(00){{sscc}}".into(),
            height_in: 1.25,
            module_width_dots: None,
            show_text: true,
            gs1: true,
        })],
        ..BoxNode::default()
    }));
    doc.dpi = dpi;
    doc.variables = vars(&[("sscc", sscc)]);
    doc
}

#[test]
fn gs1_sscc18_with_valid_check_digit_emits_fnc1_prefix() {
    let compiled = compile_to_zpl(&sscc_doc("106141411234567897", Dpi::D203), &no_vars()).unwrap();
    // >; = start subset C, >8 = FNC1 (GS1-128), then AI 00 + SSCC.
    assert!(
        compiled.zpl.contains("^BCN,254,N,N,N,N^FD>;>800106141411234567897^FS"),
        "{}",
        compiled.zpl
    );
    assert!(compiled.zpl.contains("^BY2,3,254"));
    assert!(compiled.zpl.contains("^FD(00)106141411234567897^FS"));
    assert_eq!(compiled.barcode_count, 1);
    assert!(compiled.warnings.is_empty(), "{:?}", compiled.warnings);

    // 156 modules x 2 dots, centred on the 812 dot label.
    let layout = layout_label(&sscc_doc("106141411234567897", Dpi::D203), &no_vars()).unwrap();
    let barcode = rect_of(&layout, "root/0");
    assert_eq!(barcode.width, 312);
    assert_eq!(barcode.x, (812 - 312) / 2);
}

#[test]
fn gs1_sscc18_with_bad_check_digit_is_rejected() {
    let doc = sscc_doc("106141411234567891", Dpi::D203);
    let expected = Err(DslError::InvalidGs1CheckDigit {
        ai: "00".into(),
        value: "106141411234567891".into(),
        expected: 7,
        actual: 1,
    });
    assert_eq!(compile_to_zpl(&doc, &no_vars()), expected);
    assert!(compile_to_svg(&doc, &no_vars()).is_err());
    // The same document compiles once the caller supplies a valid SSCC.
    assert!(compile_to_zpl(&doc, &vars(&[("sscc", "106141411234567897")])).is_ok());
}

#[test]
fn gs1_gtin14_check_digit_is_validated() {
    let make = |gtin: &str| {
        LabelDocument::new(boxed(BoxNode {
            padding_in: 0.3,
            children: vec![LabelNode::Barcode128(Barcode128Node {
                data: format!("(01){gtin}"),
                height_in: 0.75,
                module_width_dots: Some(2),
                show_text: false,
                gs1: true,
            })],
            ..BoxNode::default()
        }))
    };
    let ok = compile_to_zpl(&make("10614141000415"), &no_vars()).unwrap();
    assert!(ok.zpl.contains("^FD>;>80110614141000415^FS"), "{}", ok.zpl);
    assert!(matches!(
        compile_to_zpl(&make("10614141000410"), &no_vars()),
        Err(DslError::InvalidGs1CheckDigit { expected: 5, actual: 0, .. })
    ));
}

#[test]
fn non_gs1_barcodes_skip_gs1_validation() {
    let doc = LabelDocument::new(boxed(BoxNode {
        padding_in: 0.3,
        children: vec![LabelNode::Barcode128(Barcode128Node {
            data: "BIN-A7".into(),
            height_in: 0.5,
            module_width_dots: Some(2),
            show_text: true,
            gs1: false,
        })],
        ..BoxNode::default()
    }));
    let compiled = compile_to_zpl(&doc, &no_vars()).unwrap();
    assert!(compiled.zpl.contains("^FD>:BIN-A7^FS"), "{}", compiled.zpl);
    assert!(!compiled.zpl.contains(">8"));
}

/// Minimal structural ZPL lint mirroring `validateZpl` in `@spoolgrid/protocol`.
fn assert_valid_zpl(compiled: &CompiledLabel) {
    let zpl = &compiled.zpl;
    assert!(zpl.starts_with("^XA\n"), "must open with ^XA");
    assert!(zpl.trim_end().ends_with("^XZ"), "must close with ^XZ");
    assert_eq!(zpl.matches("^XA").count(), 1);
    assert_eq!(zpl.matches("^XZ").count(), 1);
    assert!(zpl.contains(&format!("^PW{}", compiled.width_dots)));
    assert!(zpl.contains(&format!("^LL{}", compiled.height_dots)));
    assert_eq!(zpl.matches("^FD").count(), compiled.field_count);
    assert!(zpl.matches("^FS").count() >= zpl.matches("^FD").count());
    assert!(!zpl.contains('~'), "no immediate commands in a format");

    // Every field origin must be on the label.
    for chunk in zpl.split("^FO").skip(1) {
        let coords: String = chunk
            .chars()
            .take_while(|c| c.is_ascii_digit() || *c == ',')
            .collect();
        let (x, y) = coords.split_once(',').expect("^FOx,y");
        let (x, y): (u32, u32) = (x.parse().unwrap(), y.parse().unwrap());
        assert!(x < compiled.width_dots, "^FO x={x} off label");
        assert!(y < compiled.height_dots, "^FO y={y} off label");
    }
    // Each line is one complete command group.
    for line in zpl.lines() {
        assert!(line.starts_with('^'), "unexpected line `{line}`");
        if line.contains("^FO") {
            assert!(line.ends_with("^FS"), "unterminated field `{line}`");
        }
    }
}

#[test]
fn retail_preset_compiles_to_valid_zpl_at_both_dpis() {
    for (dpi, pw, ll, sscc_by, postal_by) in [
        (Dpi::D203, 812, 1218, "^BY4,3,254", "^BY3,3,102"),
        (Dpi::D300, 1200, 1800, "^BY6,3,375", "^BY4,3,150"),
    ] {
        let compiled = compile_to_zpl(&retail_gs1_carton_template_for(dpi), &no_vars()).unwrap();
        assert_valid_zpl(&compiled);
        assert_eq!((compiled.width_dots, compiled.height_dots), (pw, ll));
        assert_eq!(compiled.dpi, dpi);
        assert_eq!(compiled.barcode_count, 2);
        assert!(compiled.zpl.contains(sscc_by), "{}", compiled.zpl);
        assert!(compiled.zpl.contains(postal_by), "{}", compiled.zpl);
        assert!(compiled.zpl.contains("^FD>;>800106141411234567897^FS"));
        assert!(compiled.zpl.contains("^FD>;>842072716^FS"));
        assert!(compiled.zpl.contains("^FD(00)106141411234567897^FS"));
        assert!(compiled.zpl.contains("^FDPO: 4500123456^FS"));
        assert!(
            compiled.warnings.is_empty(),
            "{dpi:?} preset should be clean: {:#?}",
            compiled.warnings
        );
    }
    assert_eq!(retail_gs1_carton_template().dpi, Dpi::D203);
}

#[test]
fn retail_preset_accepts_real_shipment_variables() {
    let doc = retail_gs1_carton_template_for(Dpi::D300);
    let compiled = compile_to_zpl(
        &doc,
        &vars(&[
            ("sscc", "000123456789012343"),
            ("po_number", "7700001"),
            ("store_number", "1187"),
        ]),
    )
    .unwrap();
    assert!(compiled.zpl.contains("^FD>;>800000123456789012343^FS"));
    assert!(compiled.zpl.contains("^FDPO: 7700001^FS"));
    assert!(compiled.zpl.contains("^FD1187^FS"));

    let bad = compile_to_zpl(&doc, &vars(&[("sscc", "000123456789012340")]));
    assert!(matches!(bad, Err(DslError::InvalidGs1CheckDigit { .. })));
}

#[test]
fn warns_about_narrow_modules_at_300_dpi_only() {
    let make = |dpi| {
        let mut doc = sscc_doc("106141411234567897", dpi);
        if let LabelNode::Box(b) = &mut doc.root {
            if let LabelNode::Barcode128(bc) = &mut b.children[0] {
                bc.module_width_dots = Some(1);
            }
        }
        doc
    };
    let hi = compile_to_zpl(&make(Dpi::D300), &no_vars()).unwrap();
    assert!(hi.zpl.contains("^BY1,3,375"));
    assert_eq!(
        hi.warnings.iter().map(|w| w.code).collect::<Vec<_>>(),
        vec![WarningCode::NarrowBarcode300Dpi]
    );
    assert_eq!(hi.warnings[0].path, "root/0");
    let lo = compile_to_zpl(&make(Dpi::D203), &no_vars()).unwrap();
    assert!(lo.warnings.is_empty(), "{:?}", lo.warnings);
}

#[test]
fn warns_when_content_overflows_the_label() {
    let doc = LabelDocument::new(boxed(BoxNode {
        align: BoxAlign::Start,
        children: vec![boxed(BoxNode {
            width_in: Some(5.0),
            height_in: Some(1.0),
            border_pt: 1.0,
            ..BoxNode::default()
        })],
        ..BoxNode::default()
    }));
    let compiled = compile_to_zpl(&doc, &no_vars()).unwrap();
    let overflow: Vec<_> = compiled
        .warnings
        .iter()
        .filter(|w| w.code == WarningCode::Overflow)
        .collect();
    assert_eq!(overflow.len(), 1, "{:?}", compiled.warnings);
    assert_eq!(overflow[0].path, "root/0");
    assert!(overflow[0].message.contains("beyond the printable label"));
    assert!(overflow[0].to_string().starts_with("OVERFLOW at root/0"));
}

#[test]
fn warns_when_a_wide_barcode_overflows_and_loses_its_quiet_zone() {
    let mut doc = sscc_doc("106141411234567897", Dpi::D203);
    if let LabelNode::Box(b) = &mut doc.root {
        if let LabelNode::Barcode128(bc) = &mut b.children[0] {
            bc.module_width_dots = Some(6); // 936 dots on an 812 dot label
        }
    }
    let codes: Vec<_> = compile_to_zpl(&doc, &no_vars())
        .unwrap()
        .warnings
        .iter()
        .map(|w| w.code)
        .collect();
    assert!(codes.contains(&WarningCode::Overflow), "{codes:?}");
    assert!(codes.contains(&WarningCode::BarcodeQuietZone), "{codes:?}");
}

#[test]
fn max_lines_truncates_with_a_warning() {
    let doc = LabelDocument::new(boxed(BoxNode {
        width_in: Some(1.0),
        children: vec![LabelNode::Text(TextNode {
            max_lines: Some(2),
            ..TextNode::new("ONE TWO THREE FOUR FIVE SIX SEVEN EIGHT NINE TEN", 12.0)
        })],
        ..BoxNode::default()
    }));
    let layout = layout_label(&doc, &no_vars()).unwrap();
    match &layout.item("root/0").unwrap().kind {
        PlacedKind::Text { lines, .. } => {
            assert_eq!(lines.len(), 2);
            assert!(lines[1].ends_with("..."));
        }
        other => panic!("{other:?}"),
    }
    assert!(layout
        .warnings
        .iter()
        .any(|w| w.code == WarningCode::TextTruncated));
}

#[test]
fn text_alignment_and_zpl_escaping() {
    let doc = LabelDocument::new(boxed(BoxNode {
        children: vec![
            LabelNode::Text(TextNode {
                align: TextAlign::Center,
                ..TextNode::new("CENTRED", 10.0)
            }),
            LabelNode::Text(TextNode {
                align: TextAlign::Right,
                bold: true,
                ..TextNode::new("RIGHT", 10.0)
            }),
            txt("50^ off ~ A_B", 10.0),
        ],
        ..BoxNode::default()
    }));
    let compiled = compile_to_zpl(&doc, &no_vars()).unwrap();
    // 10pt = 28 dots; bold widens the cell to 34.
    assert!(compiled.zpl.contains("^FO0,0^A0N,28,28^FB812,1,0,C,0^FDCENTRED^FS"));
    assert!(compiled.zpl.contains("^A0N,28,34^FB812,1,0,R,0^FDRIGHT^FS"));
    // Caret/tilde can never reach the printer unescaped.
    assert!(compiled.zpl.contains("^FH^FD50_5E off _7E A_5FB^FS"));
    assert_valid_zpl(&compiled);
}

#[test]
fn qr_codes_are_sized_from_their_version() {
    let doc = LabelDocument::new(boxed(BoxNode {
        align: BoxAlign::Start,
        children: vec![LabelNode::QrCode(QrCodeNode {
            data: "https://example.com/t/{{id}}".into(),
            magnification: 5,
        })],
        ..BoxNode::default()
    }));
    let v = vars(&[("id", "ABC123")]);
    let layout = layout_label(&doc, &v).unwrap();
    // 28 bytes -> version 3 (29x29 modules) at level M.
    let qr = rect_of(&layout, "root/0");
    assert_eq!((qr.width, qr.height), (29 * 5, 29 * 5));
    let compiled = compile_to_zpl(&doc, &v).unwrap();
    assert!(compiled
        .zpl
        .contains("^FO0,0^BQN,2,5^FDMA,https://example.com/t/ABC123^FS"));
    let svg = compile_to_svg(&doc, &v).unwrap();
    assert!(svg.contains(r#"data-kind="qr_code" data-modules="29""#));
}

#[test]
fn svg_preview_is_dimensionally_accurate() {
    for (dpi, view_box) in [(Dpi::D203, "0 0 812 1218"), (Dpi::D300, "0 0 1200 1800")] {
        let doc = retail_gs1_carton_template_for(dpi);
        let svg = compile_to_svg(&doc, &no_vars()).unwrap();
        assert!(svg.starts_with("<svg xmlns=\"http://www.w3.org/2000/svg\""));
        assert!(svg.trim_end().ends_with("</svg>"));
        assert!(svg.contains(r#"width="4in" height="6in""#), "{}", &svg[..200]);
        assert!(svg.contains(&format!(r#"viewBox="{view_box}""#)));
        assert_eq!(svg.matches("<g ").count(), svg.matches("</g>").count());
        assert_eq!(svg.matches(r#"data-kind="barcode128""#).count(), 2);
        assert!(svg.contains(">(00)106141411234567897</text>"));
        assert!(svg.contains(">PO: 4500123456</text>"));

        // The SVG draws the same rectangles taffy computed.
        let layout = layout_label(&doc, &no_vars()).unwrap();
        let rule = layout
            .items
            .iter()
            .find(|i| i.kind == PlacedKind::Divider)
            .unwrap();
        assert!(svg.contains(&format!(
            r#"data-node="{}" data-kind="divider" x="{}" y="{}" width="{}" height="{}""#,
            rule.path, rule.rect.x, rule.rect.y, rule.rect.width, rule.rect.height
        )));
    }
}

#[test]
fn svg_barcode_placeholder_spans_the_exact_symbol_width() {
    let doc = sscc_doc("106141411234567897", Dpi::D203);
    let layout = layout_label(&doc, &no_vars()).unwrap();
    let rect = rect_of(&layout, "root/0");
    let svg = compile_to_svg(&doc, &no_vars()).unwrap();
    let group = svg
        .split(r#"data-kind="barcode128""#)
        .nth(1)
        .and_then(|s| s.split("</g>").next())
        .unwrap();
    let mut max_right = 0;
    let mut min_left = i32::MAX;
    for bar in group.split("<rect ").skip(1) {
        let attr = |name: &str| -> i32 {
            let start = bar.find(&format!("{name}=\"")).unwrap() + name.len() + 2;
            bar[start..].split('"').next().unwrap().parse().unwrap()
        };
        min_left = min_left.min(attr("x"));
        max_right = max_right.max(attr("x") + attr("width"));
    }
    assert_eq!(min_left, rect.x);
    assert_eq!(max_right, rect.right());
}

#[test]
fn svg_escapes_markup_in_text() {
    let doc = LabelDocument::new(boxed(BoxNode {
        children: vec![txt("A&B <C>", 10.0)],
        ..BoxNode::default()
    }));
    let svg = compile_to_svg(&doc, &no_vars()).unwrap();
    assert!(svg.contains(">A&amp;B &lt;C&gt;</text>"));
}

#[test]
fn json_schema_defaults_and_round_trip() {
    let doc = LabelDocument::from_json(
        r#"{
            "root": {
                "type": "box",
                "direction": "row",
                "children": [
                    { "type": "text", "content": "{{sku}}", "font_pt": 14, "bold": true },
                    { "type": "divider" },
                    { "type": "barcode128", "data": "{{sku}}" },
                    { "type": "qr_code", "data": "{{sku}}" }
                ]
            },
            "variables": { "sku": "SKU-1" }
        }"#,
    )
    .unwrap();
    assert_eq!((doc.width_in, doc.height_in, doc.dpi), (4.0, 6.0, Dpi::D203));
    assert_eq!(doc.padding_in, 0.0);
    let LabelNode::Box(root) = &doc.root else {
        panic!("root should be a box")
    };
    assert_eq!(root.direction, Direction::Row);
    assert!(matches!(&root.children[2], LabelNode::Barcode128(b) if b.show_text && !b.gs1));
    assert!(matches!(&root.children[3], LabelNode::QrCode(q) if q.magnification == 4));

    let again = LabelDocument::from_json(&doc.to_json_pretty()).unwrap();
    assert_eq!(doc, again);

    let preset = retail_gs1_carton_template_for(Dpi::D300);
    let json = preset.to_json_pretty();
    assert!(json.contains("\"dpi\": 300"));
    assert_eq!(LabelDocument::from_json(&json).unwrap(), preset);
}

#[test]
fn invalid_documents_are_rejected() {
    for json in [
        r#"{"dpi": 600, "root": {"type": "divider"}}"#,
        r#"{"root": {"type": "hologram"}}"#,
        r#"{"root": {"type": "text", "content": "x", "colour": "red"}}"#,
        r#"{"wdith_in": 4, "root": {"type": "divider"}}"#,
    ] {
        assert!(
            matches!(LabelDocument::from_json(json), Err(DslError::InvalidDocument(_))),
            "{json} should be rejected"
        );
    }
    let mut doc = LabelDocument::new(txt("x", 10.0));
    doc.padding_in = 2.5;
    assert!(matches!(
        compile_to_zpl(&doc, &no_vars()),
        Err(DslError::InvalidDocument(_))
    ));
    let doc = LabelDocument::new(txt("x", 0.0));
    assert!(layout_label(&doc, &no_vars()).is_err());
}

#[test]
fn compilation_is_deterministic() {
    let doc = retail_gs1_carton_template_for(Dpi::D300);
    let a = compile_to_zpl(&doc, &no_vars()).unwrap();
    let b = compile_to_zpl(&doc, &no_vars()).unwrap();
    assert_eq!(a, b);
    assert_eq!(
        compile_to_svg(&doc, &no_vars()).unwrap(),
        compile_to_svg(&doc, &no_vars()).unwrap()
    );
}
