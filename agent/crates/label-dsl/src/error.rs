use thiserror::Error;

/// Errors raised while validating, laying out or compiling a label document.
#[derive(Debug, Error, Clone, PartialEq)]
pub enum DslError {
    #[error("invalid label document: {0}")]
    InvalidDocument(String),
    #[error("variable `{{{{{0}}}}}` is not defined")]
    MissingVariable(String),
    #[error("unterminated `{{{{` variable reference in `{0}`")]
    UnterminatedVariable(String),
    #[error("invalid GS1 element string `{data}`: {reason}")]
    InvalidGs1 { data: String, reason: String },
    #[error("GS1 AI ({ai}) value {value} has invalid check digit {actual} (expected {expected})")]
    InvalidGs1CheckDigit {
        ai: String,
        value: String,
        expected: u8,
        actual: u8,
    },
    #[error("invalid barcode data `{data}`: {reason}")]
    InvalidBarcodeData { data: String, reason: String },
    #[error("layout engine error: {0}")]
    Layout(String),
}
