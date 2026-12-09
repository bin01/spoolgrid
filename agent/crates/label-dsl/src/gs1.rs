//! GS1 element-string parsing and validation (SSCC-18, GTIN-14, ...).

use crate::code128::Code128Token;
use crate::DslError;

/// One `(AI)value` pair of a GS1 element string.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Gs1Element {
    pub ai: String,
    pub value: String,
}

/// Computes the GS1 Mod-10 check digit for a GTIN/SSCC body (all digits
/// *without* the trailing check digit). Returns `None` for non-digit input.
///
/// Identical to `computeGs1CheckDigit` in `@spoolgrid/protocol`.
pub fn gs1_check_digit(digits_without_check: &str) -> Option<u8> {
    if digits_without_check.is_empty() || !digits_without_check.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let sum: u32 = digits_without_check
        .bytes()
        .rev()
        .enumerate()
        .map(|(i, b)| {
            let d = u32::from(b - b'0');
            if i % 2 == 0 {
                d * 3
            } else {
                d
            }
        })
        .sum();
    Some(((10 - (sum % 10)) % 10) as u8)
}

/// Data length (excluding the AI itself) of AIs whose length is predefined by
/// the GS1 General Specifications (figure 7.8.5-2). Elements using these AIs
/// are not terminated by an FNC1 separator.
fn predefined_value_len(ai: &str) -> Option<usize> {
    let prefix: u8 = ai.get(..2)?.parse().ok()?;
    let total: usize = match prefix {
        0 => 20,
        1..=3 => 16,
        4 => 18,
        11..=19 => 8,
        20 => 4,
        31..=36 => 10,
        41 => 16,
        _ => return None,
    };
    total.checked_sub(ai.len())
}

/// Parses `(00)106141411234567897`, `(01)10614141000415(10)LOT42`, or the
/// unbracketed fixed forms `00` + 18 digits / `01` + 14 digits.
pub fn parse_gs1_element_string(data: &str) -> Result<Vec<Gs1Element>, DslError> {
    let err = |reason: &str| DslError::InvalidGs1 {
        data: data.to_string(),
        reason: reason.to_string(),
    };
    let data_trimmed = data.trim();
    if data_trimmed.is_empty() {
        return Err(err("element string is empty"));
    }

    if !data_trimmed.starts_with('(') {
        let all_digits = data_trimmed.bytes().all(|b| b.is_ascii_digit());
        return match (all_digits, data_trimmed.len(), data_trimmed.get(..2)) {
            (true, 20, Some("00")) | (true, 16, Some("01")) => Ok(vec![Gs1Element {
                ai: data_trimmed[..2].to_string(),
                value: data_trimmed[2..].to_string(),
            }]),
            _ => Err(err(
                "write application identifiers in parentheses, e.g. (00)106141411234567897",
            )),
        };
    }

    let mut elements = Vec::new();
    let mut rest = data_trimmed;
    while !rest.is_empty() {
        let Some(after_open) = rest.strip_prefix('(') else {
            return Err(err("expected `(` at the start of an application identifier"));
        };
        let Some(close) = after_open.find(')') else {
            return Err(err("unterminated application identifier"));
        };
        let ai = &after_open[..close];
        if !(2..=4).contains(&ai.len()) || !ai.bytes().all(|b| b.is_ascii_digit()) {
            return Err(err("application identifiers are 2-4 digits"));
        }
        let after_ai = &after_open[close + 1..];
        let value_end = after_ai.find('(').unwrap_or(after_ai.len());
        let value = &after_ai[..value_end];
        if value.is_empty() {
            return Err(err("application identifier has no data"));
        }
        elements.push(Gs1Element {
            ai: ai.to_string(),
            value: value.to_string(),
        });
        rest = &after_ai[value_end..];
    }
    Ok(elements)
}

/// Validates element lengths, character sets and the Mod-10 check digits of
/// SSCC-18 `(00)` and GTIN-14 `(01)`/`(02)`.
pub fn validate_gs1_elements(data: &str, elements: &[Gs1Element]) -> Result<(), DslError> {
    let err = |reason: String| DslError::InvalidGs1 {
        data: data.to_string(),
        reason,
    };
    for el in elements {
        let is_digits = el.value.bytes().all(|b| b.is_ascii_digit());
        if let Some(expected_len) = predefined_value_len(&el.ai) {
            if el.value.len() != expected_len || !is_digits {
                return Err(err(format!(
                    "AI ({}) requires exactly {} digits, got `{}`",
                    el.ai, expected_len, el.value
                )));
            }
        } else if el.value.len() > 90 || !el.value.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
            return Err(err(format!(
                "AI ({}) data must be 1-90 printable ASCII characters without spaces",
                el.ai
            )));
        }
        if matches!(el.ai.as_str(), "00" | "01" | "02") {
            let (body, check) = el.value.split_at(el.value.len() - 1);
            let expected = gs1_check_digit(body).expect("validated digits");
            let actual = check.as_bytes()[0] - b'0';
            if expected != actual {
                return Err(DslError::InvalidGs1CheckDigit {
                    ai: el.ai.clone(),
                    value: el.value.clone(),
                    expected,
                    actual,
                });
            }
        }
    }
    Ok(())
}

/// Human-readable interpretation, e.g. `(00)106141411234567897`.
pub(crate) fn human_readable(elements: &[Gs1Element]) -> String {
    elements
        .iter()
        .map(|el| format!("({}){}", el.ai, el.value))
        .collect()
}

/// Flattens elements into Code 128 tokens: a leading FNC1 (the GS1-128
/// symbology identifier) and FNC1 separators after variable-length elements
/// that are not last.
pub(crate) fn to_code128_tokens(elements: &[Gs1Element]) -> Vec<Code128Token> {
    let mut tokens = vec![Code128Token::Fnc1];
    for (i, el) in elements.iter().enumerate() {
        tokens.extend(el.ai.bytes().map(Code128Token::Char));
        tokens.extend(el.value.bytes().map(Code128Token::Char));
        let last = i + 1 == elements.len();
        if !last && predefined_value_len(&el.ai).is_none() {
            tokens.push(Code128Token::Fnc1);
        }
    }
    tokens
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn check_digit_matches_published_gs1_examples() {
        // GS1 General Specifications worked examples.
        assert_eq!(gs1_check_digit("10614141123456789"), Some(7)); // SSCC-18
        assert_eq!(gs1_check_digit("1061414100041"), Some(5)); // GTIN-14
        assert_eq!(gs1_check_digit("629104150021"), Some(3)); // GTIN-13
        assert_eq!(gs1_check_digit("12a"), None);
        assert_eq!(gs1_check_digit(""), None);
    }

    #[test]
    fn accepts_valid_sscc18_in_both_notations() {
        for data in ["(00)106141411234567897", "00106141411234567897"] {
            let els = parse_gs1_element_string(data).unwrap();
            assert_eq!(els.len(), 1);
            assert_eq!(els[0].ai, "00");
            assert_eq!(els[0].value, "106141411234567897");
            validate_gs1_elements(data, &els).unwrap();
        }
    }

    #[test]
    fn rejects_sscc18_with_bad_check_digit() {
        let data = "(00)106141411234567890";
        let els = parse_gs1_element_string(data).unwrap();
        assert_eq!(
            validate_gs1_elements(data, &els),
            Err(DslError::InvalidGs1CheckDigit {
                ai: "00".into(),
                value: "106141411234567890".into(),
                expected: 7,
                actual: 0,
            })
        );
    }

    #[test]
    fn rejects_sscc18_with_wrong_length() {
        let data = "(00)10614141123456789";
        let els = parse_gs1_element_string(data).unwrap();
        assert!(matches!(
            validate_gs1_elements(data, &els),
            Err(DslError::InvalidGs1 { .. })
        ));
    }

    #[test]
    fn validates_gtin14_check_digit() {
        let good = "(01)10614141000415";
        validate_gs1_elements(good, &parse_gs1_element_string(good).unwrap()).unwrap();
        let bad = "(01)10614141000416";
        assert!(matches!(
            validate_gs1_elements(bad, &parse_gs1_element_string(bad).unwrap()),
            Err(DslError::InvalidGs1CheckDigit { expected: 5, actual: 6, .. })
        ));
    }

    #[test]
    fn parses_compound_strings_and_inserts_fnc1_after_variable_length_ais() {
        let data = "(01)10614141000415(10)LOT42(21)SER9";
        let els = parse_gs1_element_string(data).unwrap();
        validate_gs1_elements(data, &els).unwrap();
        assert_eq!(els.len(), 3);
        assert_eq!(human_readable(&els), data);
        let tokens = to_code128_tokens(&els);
        let fnc1_count = tokens
            .iter()
            .filter(|t| matches!(t, Code128Token::Fnc1))
            .count();
        // leading FNC1 + separator after variable-length (10); none after the
        // fixed-length (01) and none after the final element.
        assert_eq!(fnc1_count, 2);
    }

    #[test]
    fn rejects_malformed_element_strings() {
        for data in ["", "(00", "(0)123", "(00)", "123456", "(ab)123"] {
            assert!(
                parse_gs1_element_string(data).is_err(),
                "{data:?} should be rejected"
            );
        }
    }
}
