//! Text metrics and word wrapping for the scalable ZPL font `0`
//! (CG Triumvirate Bold Condensed).
//!
//! Printers rasterise the real font; the compiler only needs advance widths
//! that are close enough to wrap and size boxes deterministically. Widths are
//! approximated per character class as a fraction of the font height and err
//! slightly wide so text does not spill out of its box on the device.

/// Extra horizontal scale applied to bold text (`^A0N,h,1.2h`).
pub(crate) const BOLD_WIDTH_SCALE: f32 = 1.2;
/// Line pitch as a multiple of the font height.
pub(crate) const LINE_HEIGHT_FACTOR: f32 = 1.2;

fn char_width_factor(c: char) -> f32 {
    match c {
        ' ' => 0.26,
        'i' | 'j' | 'l' | 'I' | '.' | ',' | ':' | ';' | '\'' | '!' | '|' | '`' => 0.24,
        'f' | 't' | 'r' | '(' | ')' | '[' | ']' | '-' | '/' | '\\' | '"' | '*' => 0.32,
        'm' | 'w' | 'M' | 'W' | '@' | '%' => 0.76,
        '0'..='9' => 0.5,
        'A'..='Z' | '#' | '&' | '$' | '+' | '=' | '<' | '>' | '?' | '_' => 0.56,
        'a'..='z' => 0.48,
        _ => 0.58,
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct FontMetrics {
    /// Glyph cell height in dots (`^A0N,h`).
    pub height: f32,
    /// Glyph cell width in dots (`^A0N,h,w`).
    pub width: f32,
}

impl FontMetrics {
    pub fn new(height_dots: f32, bold: bool) -> Self {
        let height = height_dots.round().max(1.0);
        let width = if bold {
            (height * BOLD_WIDTH_SCALE).round()
        } else {
            height
        };
        Self { height, width }
    }

    pub fn line_height(&self) -> f32 {
        (self.height * LINE_HEIGHT_FACTOR).round()
    }

    pub fn text_width(&self, text: &str) -> f32 {
        text.chars().map(char_width_factor).sum::<f32>() * self.width
    }
}

/// Greedy whitespace wrapping. Explicit `\n` always breaks. A single word
/// wider than `max_width` is kept whole on its own line (and reported as an
/// overflow by the layout pass) rather than being split mid-word.
pub(crate) fn wrap_text(text: &str, font: &FontMetrics, max_width: f32) -> Vec<String> {
    let mut lines = Vec::new();
    for paragraph in text.split('\n') {
        let mut current = String::new();
        for word in paragraph.split_whitespace() {
            if current.is_empty() {
                current.push_str(word);
                continue;
            }
            let candidate_width =
                font.text_width(&current) + font.text_width(" ") + font.text_width(word);
            if candidate_width <= max_width {
                current.push(' ');
                current.push_str(word);
            } else {
                lines.push(std::mem::take(&mut current));
                current.push_str(word);
            }
        }
        lines.push(current);
    }
    lines
}

/// Width of the widest unbreakable word.
pub(crate) fn min_content_width(text: &str, font: &FontMetrics) -> f32 {
    text.split_whitespace()
        .map(|w| font.text_width(w))
        .fold(0.0, f32::max)
}

/// Width of the widest explicit line when nothing wraps.
pub(crate) fn max_content_width(text: &str, font: &FontMetrics) -> f32 {
    text.split('\n')
        .map(|line| {
            let normalised = line.split_whitespace().collect::<Vec<_>>().join(" ");
            font.text_width(&normalised)
        })
        .fold(0.0, f32::max)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wraps_on_whitespace_and_newlines() {
        let font = FontMetrics::new(20.0, false);
        let wide = wrap_text("SHIP TO DC 6094", &font, 10_000.0);
        assert_eq!(wide, vec!["SHIP TO DC 6094"]);
        let limit = font.text_width("SHIP TO").max(font.text_width("DC 6094")) + 1.0;
        let narrow = wrap_text("SHIP TO DC 6094", &font, limit);
        assert_eq!(narrow, vec!["SHIP TO", "DC 6094"]);
        let forced = wrap_text("A\nB", &font, 10_000.0);
        assert_eq!(forced, vec!["A", "B"]);
    }

    #[test]
    fn bold_is_wider_and_metrics_scale_linearly() {
        let regular = FontMetrics::new(30.0, false);
        let bold = FontMetrics::new(30.0, true);
        assert!(bold.text_width("CARTON") > regular.text_width("CARTON"));
        let double = FontMetrics::new(60.0, false);
        assert!((double.text_width("CARTON") - 2.0 * regular.text_width("CARTON")).abs() < 0.01);
    }
}
