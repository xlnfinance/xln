/// ECMAScript WhiteSpace + LineTerminator, exactly as TS String.trim().
/// Rust includes U+0085 and excludes U+FEFF; either difference forks commitments.
#[must_use]
pub fn trim_ecmascript(text: &str) -> &str {
    text.trim_matches(|c| {
        matches!(c,
            '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' |
            '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' |
            '\u{205f}' | '\u{3000}' | '\u{feff}'
        )
    })
}
