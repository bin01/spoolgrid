//! `{{var}}` interpolation.

use std::collections::HashMap;

use crate::DslError;

/// Replaces every `{{ name }}` reference in `template`.
///
/// `overrides` take precedence over `defaults`. Referencing an undefined
/// variable is an error rather than silently printing an empty field on a
/// compliance label.
pub fn substitute_variables(
    template: &str,
    defaults: &HashMap<String, String>,
    overrides: &HashMap<String, String>,
) -> Result<String, DslError> {
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else {
            return Err(DslError::UnterminatedVariable(template.to_string()));
        };
        let name = after[..end].trim();
        let value = overrides
            .get(name)
            .or_else(|| defaults.get(name))
            .ok_or_else(|| DslError::MissingVariable(name.to_string()))?;
        out.push_str(value);
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn map(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn substitutes_with_override_precedence_and_whitespace() {
        let defaults = map(&[("po", "DEFAULT"), ("store", "0042")]);
        let overrides = map(&[("po", "PO-991")]);
        let out =
            substitute_variables("PO {{po}} / STORE {{ store }}", &defaults, &overrides).unwrap();
        assert_eq!(out, "PO PO-991 / STORE 0042");
    }

    #[test]
    fn text_without_references_is_unchanged() {
        let empty = HashMap::new();
        assert_eq!(
            substitute_variables("plain {text}", &empty, &empty).unwrap(),
            "plain {text}"
        );
    }

    #[test]
    fn missing_and_unterminated_variables_are_errors() {
        let empty = HashMap::new();
        assert_eq!(
            substitute_variables("{{nope}}", &empty, &empty),
            Err(DslError::MissingVariable("nope".into()))
        );
        assert!(matches!(
            substitute_variables("oops {{nope", &empty, &empty),
            Err(DslError::UnterminatedVariable(_))
        ));
    }
}
