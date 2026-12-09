//! # label-dsl-wasm
//!
//! WebAssembly bindings for [`label_dsl`], so a browser previews a label with
//! the very same layout engine and ZPL emitter the packing-station agent
//! prints with. Build with:
//!
//! ```text
//! wasm-pack build --target web --out-dir pkg
//! ```
//!
//! Every export takes and returns plain strings (JSON or SVG) and reports
//! failures as a thrown JS `Error` carrying the compiler's message.
//!
//! The logic lives in the [`native`] module as ordinary `Result<String,
//! String>` functions; the `#[wasm_bindgen]` exports are thin wrappers. That
//! keeps it testable with plain `cargo test`, where `JsValue` is unavailable.

use wasm_bindgen::prelude::*;

/// Target-independent implementations of the exported functions.
pub mod native {
    use label_dsl::{
        compile_to_svg, compile_to_zpl, retail_gs1_carton_template_for, Dpi, LabelDocument,
        Variables,
    };
    use serde_json::{json, Value};

    /// Parses the `vars_json` argument: a JSON object of variable overrides.
    ///
    /// An empty string or `null` means "no overrides". Numbers and booleans
    /// are accepted and stringified, because form state in a UI is rarely all
    /// strings; nested values are rejected.
    pub fn parse_vars(vars_json: &str) -> Result<Variables, String> {
        if vars_json.trim().is_empty() {
            return Ok(Variables::new());
        }
        let value: Value = serde_json::from_str(vars_json)
            .map_err(|e| format!("invalid variables JSON: {e}"))?;
        let object = match value {
            Value::Null => return Ok(Variables::new()),
            Value::Object(object) => object,
            _ => return Err("variables must be a JSON object of name -> value".to_string()),
        };
        object
            .into_iter()
            .map(|(name, value)| {
                let text = match value {
                    Value::String(s) => s,
                    Value::Number(n) => n.to_string(),
                    Value::Bool(b) => b.to_string(),
                    _ => {
                        return Err(format!(
                            "variable `{name}` must be a string, number or boolean"
                        ))
                    }
                };
                Ok((name, text))
            })
            .collect()
    }

    fn parse_document(dsl_json: &str) -> Result<LabelDocument, String> {
        LabelDocument::from_json(dsl_json).map_err(|e| e.to_string())
    }

    /// See [`crate::compile_dsl_to_zpl`].
    pub fn compile_dsl_to_zpl(dsl_json: &str, vars_json: &str) -> Result<String, String> {
        let doc = parse_document(dsl_json)?;
        let vars = parse_vars(vars_json)?;
        let compiled = compile_to_zpl(&doc, &vars).map_err(|e| e.to_string())?;
        Ok(json!({
            "zpl": compiled.zpl,
            "dpi": compiled.dpi,
            "width_dots": compiled.width_dots,
            "height_dots": compiled.height_dots,
            "field_count": compiled.field_count,
            "barcode_count": compiled.barcode_count,
            "warnings": compiled.warnings,
        })
        .to_string())
    }

    /// See [`crate::compile_dsl_to_svg`].
    pub fn compile_dsl_to_svg(dsl_json: &str, vars_json: &str) -> Result<String, String> {
        let doc = parse_document(dsl_json)?;
        let vars = parse_vars(vars_json)?;
        compile_to_svg(&doc, &vars).map_err(|e| e.to_string())
    }

    /// See [`crate::retail_gs1_preset_json`].
    pub fn retail_gs1_preset_json(dpi: u16) -> Result<String, String> {
        let dpi = Dpi::try_from(dpi)?;
        Ok(retail_gs1_carton_template_for(dpi).to_json_pretty())
    }
}

fn js_error(message: String) -> JsValue {
    JsError::new(&message).into()
}

/// Compiles a label document to ZPL II.
///
/// `dsl_json` is a `LabelDocument`; `vars_json` is a JSON object of variable
/// overrides (or `""`). Returns a JSON string:
/// `{ zpl, dpi, width_dots, height_dots, field_count, barcode_count, warnings }`
/// where each warning is `{ code, path, message }`.
#[wasm_bindgen]
pub fn compile_dsl_to_zpl(dsl_json: &str, vars_json: &str) -> Result<String, JsValue> {
    native::compile_dsl_to_zpl(dsl_json, vars_json).map_err(js_error)
}

/// Compiles a label document to a dimensionally accurate SVG preview.
#[wasm_bindgen]
pub fn compile_dsl_to_svg(dsl_json: &str, vars_json: &str) -> Result<String, JsValue> {
    native::compile_dsl_to_svg(dsl_json, vars_json).map_err(js_error)
}

/// Returns the built-in 4x6 in GS1 retail carton template as pretty JSON.
/// `dpi` must be 203 or 300.
#[wasm_bindgen]
pub fn retail_gs1_preset_json(dpi: u16) -> Result<String, JsValue> {
    native::retail_gs1_preset_json(dpi).map_err(js_error)
}

#[cfg(test)]
mod tests {
    use super::native::*;
    use serde_json::Value;

    #[test]
    fn preset_round_trips_through_the_zpl_compiler() {
        for dpi in [203u16, 300] {
            let preset = retail_gs1_preset_json(dpi).unwrap();
            let out = compile_dsl_to_zpl(&preset, "").unwrap();
            let compiled: Value = serde_json::from_str(&out).unwrap();
            let keys: Vec<&str> = compiled.as_object().unwrap().keys().map(String::as_str).collect();
            for key in ["zpl", "width_dots", "height_dots", "field_count", "barcode_count", "warnings"] {
                assert!(keys.contains(&key), "missing `{key}` in {keys:?}");
            }
            assert_eq!(compiled["dpi"], dpi);
            assert_eq!(compiled["width_dots"], u32::from(dpi) * 4);
            assert_eq!(compiled["height_dots"], u32::from(dpi) * 6);
            assert_eq!(compiled["barcode_count"], 2);
            assert!(compiled["field_count"].as_u64().unwrap() > 10);
            assert!(compiled["warnings"].is_array());
            assert!(compiled["zpl"].as_str().unwrap().contains("106141411234567897"));
        }
        assert!(retail_gs1_preset_json(600).unwrap_err().contains("unsupported dpi"));
    }

    #[test]
    fn variables_override_document_defaults() {
        let preset = retail_gs1_preset_json(203).unwrap();
        let out = compile_dsl_to_zpl(&preset, r#"{"po_number":"PO-991","carton_number":7}"#).unwrap();
        let zpl = serde_json::from_str::<Value>(&out).unwrap()["zpl"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(zpl.contains("PO: PO-991"), "{zpl}");
        assert!(zpl.contains("7 OF 12"), "numbers are stringified: {zpl}");

        let svg = compile_dsl_to_svg(&preset, r#"{"store_number":"7777"}"#).unwrap();
        assert!(svg.starts_with("<svg") && svg.contains("7777"));
    }

    #[test]
    fn warnings_are_structured() {
        let doc = r#"{"width_in":1,"height_in":1,"root":{"type":"text","content":"A_VERY_LONG_UNBREAKABLE_WORD_THAT_CANNOT_FIT","font_pt":20}}"#;
        let out = compile_dsl_to_zpl(doc, "").unwrap();
        let warnings = serde_json::from_str::<Value>(&out).unwrap()["warnings"].clone();
        let first = &warnings.as_array().expect("warnings array")[0];
        assert!(first["code"].is_string() && first["path"].is_string() && first["message"].is_string());
    }

    #[test]
    fn errors_are_readable_strings() {
        let err = compile_dsl_to_zpl("{", "").unwrap_err();
        assert!(err.contains("invalid label document"), "{err}");

        let unknown = r#"{"root":{"type":"text","content":"x","colour":"red"}}"#;
        assert!(compile_dsl_to_svg(unknown, "").unwrap_err().contains("colour"));

        let missing = r#"{"root":{"type":"text","content":"{{nope}}"}}"#;
        assert!(compile_dsl_to_zpl(missing, "{}").unwrap_err().contains("nope"));

        let preset = retail_gs1_preset_json(203).unwrap();
        let bad_sscc = compile_dsl_to_zpl(&preset, r#"{"sscc":"106141411234567890"}"#).unwrap_err();
        assert!(bad_sscc.contains("check digit"), "{bad_sscc}");

        assert!(compile_dsl_to_zpl(&preset, "[1]").unwrap_err().contains("JSON object"));
        assert!(compile_dsl_to_zpl(&preset, r#"{"a":{}}"#).unwrap_err().contains("`a`"));
        assert!(compile_dsl_to_zpl(&preset, "nope").unwrap_err().contains("invalid variables JSON"));
        assert!(parse_vars("null").unwrap().is_empty());
        assert!(parse_vars("  ").unwrap().is_empty());
    }
}
