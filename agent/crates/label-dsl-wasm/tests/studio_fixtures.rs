//! Cross-language contract test: every document the control plane's label
//! studio emits must deserialise (`deny_unknown_fields`), validate and compile
//! cleanly through the same entry points the browser calls.

use std::path::PathBuf;

use label_dsl_wasm::native::{compile_dsl_to_svg, compile_dsl_to_zpl};
use serde_json::Value;

fn fixtures() -> Vec<(String, String)> {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let mut out: Vec<(String, String)> = std::fs::read_dir(&dir)
        .expect("fixtures directory exists")
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .map(|path| {
            let name = path.file_stem().unwrap().to_string_lossy().into_owned();
            (name, std::fs::read_to_string(&path).unwrap())
        })
        .collect();
    out.sort();
    out
}

#[test]
fn every_studio_fixture_compiles_without_warnings() {
    let fixtures = fixtures();
    assert!(fixtures.len() >= 9, "expected the full fixture set, found {}", fixtures.len());

    for (name, json) in &fixtures {
        let doc: Value = serde_json::from_str(json).unwrap();
        let out = compile_dsl_to_zpl(json, "")
            .unwrap_or_else(|e| panic!("{name} does not compile: {e}"));
        let compiled: Value = serde_json::from_str(&out).unwrap();

        assert_eq!(compiled["warnings"], Value::Array(vec![]), "{name} has layout warnings");
        assert_eq!(compiled["dpi"], doc["dpi"], "{name}");
        let dpi = doc["dpi"].as_f64().unwrap();
        let expected_width = (doc["width_in"].as_f64().unwrap() * dpi).round() as u64;
        assert_eq!(compiled["width_dots"].as_u64(), Some(expected_width), "{name}");
        assert!(compiled["barcode_count"].as_u64().unwrap() >= 1, "{name}");
        let zpl = compiled["zpl"].as_str().unwrap();
        assert!(zpl.starts_with("^XA") && zpl.trim_end().ends_with("^XZ"), "{name}");

        let svg = compile_dsl_to_svg(json, "{}")
            .unwrap_or_else(|e| panic!("{name} has no SVG preview: {e}"));
        assert!(svg.starts_with("<svg") && svg.trim_end().ends_with("</svg>"), "{name}");
    }
}

#[test]
fn retail_fixtures_carry_a_gs1_128_sscc() {
    for (name, json) in fixtures() {
        if !name.contains("gs1") && !name.contains("sscc") {
            continue;
        }
        let doc: Value = serde_json::from_str(&json).unwrap();
        let sscc = doc["variables"]["sscc"].as_str().unwrap();
        assert_eq!(sscc.len(), 18, "{name}");
        let check = label_dsl::gs1_check_digit(&sscc[..17]).unwrap();
        assert_eq!(check, sscc.as_bytes()[17] - b'0', "{name}");

        let out = compile_dsl_to_zpl(&json, "").unwrap();
        let compiled: Value = serde_json::from_str(&out).unwrap();
        // GS1-128: FNC1 in first position (`>8`) followed by AI 00 and the SSCC.
        let zpl = compiled["zpl"].as_str().unwrap();
        assert!(zpl.contains(">8") && zpl.contains(&format!("00{sscc}")), "{name}: {zpl}");

        // A per-carton override with a bad check digit must be refused.
        let bad = format!(r#"{{"sscc":"{}0"}}"#, &sscc[..17]);
        if check != 0 {
            let err = compile_dsl_to_zpl(&json, &bad).unwrap_err();
            assert!(err.contains("check digit"), "{name}: {err}");
        }
    }
}
