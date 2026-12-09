//! Code 128 symbol planning for ZPL `^BC` in mode `N`.
//!
//! The encoder chooses between subsets B and C and emits the explicit ZPL
//! invocation codes (`>:` start B, `>;` start C, `>5`/`>6` subset switches,
//! `>8` FNC1). Planning the symbols ourselves (rather than using `^BC` auto
//! mode) means the layout engine knows the exact printed width in modules.

use crate::DslError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Code128Token {
    /// A printable ASCII data character (0x20..=0x7E).
    Char(u8),
    /// The FNC1 function character.
    Fnc1,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Code128Encoding {
    /// Contents for `^FD ... ^FS`, including start/subset invocation codes.
    pub zpl_field_data: String,
    /// Symbol characters including the start character, excluding the
    /// printer-computed check character and the stop pattern.
    pub symbol_count: u32,
    /// Total printed width in modules (X-dimensions), excluding quiet zones.
    pub modules: u32,
}

#[derive(Clone, Copy, PartialEq)]
enum Subset {
    B,
    C,
}

fn digits_ahead(tokens: &[Code128Token], from: usize) -> usize {
    tokens[from..]
        .iter()
        .take_while(|t| matches!(t, Code128Token::Char(c) if c.is_ascii_digit()))
        .count()
}

/// Plans the symbol sequence for `tokens`.
pub fn encode_code128(tokens: &[Code128Token]) -> Result<Code128Encoding, DslError> {
    let display: String = tokens
        .iter()
        .map(|t| match t {
            Code128Token::Char(c) => *c as char,
            Code128Token::Fnc1 => '\u{241D}',
        })
        .collect();
    let invalid = |reason: &str| DslError::InvalidBarcodeData {
        data: display.clone(),
        reason: reason.to_string(),
    };
    if !tokens.iter().any(|t| matches!(t, Code128Token::Char(_))) {
        return Err(invalid("barcode data is empty"));
    }
    if tokens
        .iter()
        .any(|t| matches!(t, Code128Token::Char(c) if !(0x20..=0x7e).contains(c)))
    {
        return Err(invalid(
            "Code 128 subset B/C supports printable ASCII (0x20-0x7E) only",
        ));
    }

    // Subset C pays off when the symbol opens with >= 4 digits (after an
    // optional leading FNC1), or consists of exactly one digit pair.
    let first_data = usize::from(matches!(tokens.first(), Some(Code128Token::Fnc1)));
    let leading_digits = digits_ahead(tokens, first_data);
    let data_chars = tokens.len() - first_data;
    let mut subset = if leading_digits >= 4 || (leading_digits == 2 && data_chars == 2) {
        Subset::C
    } else {
        Subset::B
    };

    let mut out = String::from(if subset == Subset::C { ">;" } else { ">:" });
    let mut symbols: u32 = 1;
    let mut i = 0;
    while i < tokens.len() {
        match tokens[i] {
            Code128Token::Fnc1 => {
                out.push_str(">8");
                symbols += 1;
                i += 1;
            }
            Code128Token::Char(c) => match subset {
                Subset::C => {
                    if digits_ahead(tokens, i) >= 2 {
                        let Code128Token::Char(d2) = tokens[i + 1] else {
                            unreachable!("digits_ahead guarantees a second digit")
                        };
                        out.push(c as char);
                        out.push(d2 as char);
                        symbols += 1;
                        i += 2;
                    } else {
                        out.push_str(">6");
                        symbols += 1;
                        subset = Subset::B;
                    }
                }
                Subset::B => {
                    let run = digits_ahead(tokens, i);
                    if run >= 4 && run % 2 == 0 {
                        out.push_str(">5");
                        symbols += 1;
                        subset = Subset::C;
                    } else {
                        match c {
                            // ZPL escapes for characters that collide with
                            // the command/invocation prefixes.
                            b'>' => out.push_str(">0"),
                            b'^' => out.push_str("><"),
                            b'~' => out.push_str(">="),
                            other => out.push(other as char),
                        }
                        symbols += 1;
                        i += 1;
                    }
                }
            },
        }
    }

    Ok(Code128Encoding {
        zpl_field_data: out,
        symbol_count: symbols,
        // 11 modules per symbol and check character, 13 for the stop pattern.
        modules: (symbols + 1) * 11 + 13,
    })
}

pub(crate) fn tokens_from_text(text: &str) -> Vec<Code128Token> {
    text.bytes().map(Code128Token::Char).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sscc18_is_fully_subset_c_with_fnc1() {
        let mut tokens = vec![Code128Token::Fnc1];
        tokens.extend(tokens_from_text("00106141411234567897"));
        let enc = encode_code128(&tokens).unwrap();
        assert_eq!(enc.zpl_field_data, ">;>800106141411234567897");
        // start + FNC1 + 10 digit pairs
        assert_eq!(enc.symbol_count, 12);
        assert_eq!(enc.modules, 13 * 11 + 13);
    }

    #[test]
    fn alphanumeric_uses_subset_b() {
        let enc = encode_code128(&tokens_from_text("PO-4471")).unwrap();
        // "4471" is a trailing even run of 4 digits: switch to C.
        assert_eq!(enc.zpl_field_data, ">:PO->54471");
        assert_eq!(enc.symbol_count, 1 + 3 + 1 + 2);
    }

    #[test]
    fn odd_digit_runs_keep_pairs_aligned() {
        // 5 digits after a letter: one digit in B, then two pairs in C.
        let enc = encode_code128(&tokens_from_text("A12345")).unwrap();
        assert_eq!(enc.zpl_field_data, ">:A1>52345");
        // Odd total digits starting in C: last digit falls back to B.
        let enc = encode_code128(&tokens_from_text("12345")).unwrap();
        assert_eq!(enc.zpl_field_data, ">;1234>65");
    }

    #[test]
    fn escapes_zpl_control_characters() {
        let enc = encode_code128(&tokens_from_text("a>b^c~d")).unwrap();
        assert_eq!(enc.zpl_field_data, ">:a>0b><c>=d");
        assert!(!enc.zpl_field_data.contains('^'));
        assert!(!enc.zpl_field_data.contains('~'));
    }

    #[test]
    fn rejects_empty_and_non_ascii() {
        assert!(encode_code128(&[]).is_err());
        assert!(encode_code128(&[Code128Token::Fnc1]).is_err());
        assert!(encode_code128(&tokens_from_text("caf\u{e9}")).is_err());
    }
}
