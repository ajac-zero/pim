//! Native LaTeX formula typesetting for chat Markdown.
//!
//! - Splits display math blocks (\[ ... \] and $$ ... $$) outside fenced code blocks into dedicated
//!   native Rune equation blocks with true 2D stacked fractions (\frac{a}{b}) and multi-line alignment (\\).
//! - Typesets inline math (\( ... \) and $ ... $) outside code spans/fences into crisp Unicode math.

use rune::{El, col, el, row, text};

use crate::theme::Tokens;
use crate::widgets::font;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Segment {
    Markdown(String),
    DisplayMath(String),
}

/// Fast-path check so messages with zero math delimiters allocate nothing.
pub fn contains_math(src: &str) -> bool {
    src.contains("\\(") || src.contains("\\[") || src.contains('$')
}

/// Splits src into Markdown chunks (with inline LaTeX typeset) and standalone DisplayMath blocks,
/// leaving fenced code blocks and inline code spans untouched.
pub fn split_and_format(src: &str) -> Vec<Segment> {
    if !contains_math(src) {
        return vec![Segment::Markdown(src.to_string())];
    }

    let mut segments: Vec<Segment> = Vec::new();
    let mut md_buf = String::with_capacity(src.len());
    let bytes = src.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut at_line_start = true;
    let mut in_fence = false;
    let mut fence_char = b'\x60';
    let mut fence_len = 0usize;

    let flush_md = |segments: &mut Vec<Segment>, buf: &mut String| {
        if !buf.is_empty() {
            segments.push(Segment::Markdown(std::mem::take(buf)));
        }
    };

    while i < len {
        // Track fenced code blocks (backticks or tildes) at line starts.
        if at_line_start {
            let mut j = i;
            while j < len && (bytes[j] == b' ' || bytes[j] == b'\t') && j - i < 3 {
                j += 1;
            }
            if j < len && (bytes[j] == b'\x60' || bytes[j] == b'~') {
                let ch = bytes[j];
                let mut k = j;
                while k < len && bytes[k] == ch {
                    k += 1;
                }
                let run = k - j;
                if !in_fence && run >= 3 {
                    in_fence = true;
                    fence_char = ch;
                    fence_len = run;
                } else if in_fence && ch == fence_char && run >= fence_len {
                    let mut m = k;
                    while m < len && (bytes[m] == b' ' || bytes[m] == b'\t' || bytes[m] == b'\r') {
                        m += 1;
                    }
                    if m == len || bytes[m] == b'\n' {
                        in_fence = false;
                    }
                }
            }
        }

        if in_fence {
            let ch = src[i..].chars().next().unwrap();
            md_buf.push(ch);
            at_line_start = ch == '\n';
            i += ch.len_utf8();
            continue;
        }

        // Preserve inline code spans.
        if bytes[i] == b'\x60' {
            let mut ticks = 0usize;
            while i + ticks < len && bytes[i + ticks] == b'\x60' {
                ticks += 1;
            }
            let start = i;
            i += ticks;
            let mut found = None;
            let mut scan = i;
            while scan < len {
                if bytes[scan] == b'\x60' {
                    let mut run = 0usize;
                    while scan + run < len && bytes[scan + run] == b'\x60' {
                        run += 1;
                    }
                    if run == ticks {
                        found = Some(scan + run);
                        break;
                    }
                    scan += run;
                } else {
                    scan += 1;
                }
            }
            let end = found.unwrap_or(len);
            md_buf.push_str(&src[start..end]);
            at_line_start = src[start..end].ends_with('\n');
            i = end;
            continue;
        }

        // Display math: \[ ... \]
        if i + 1 < len && bytes[i] == b'\\' && bytes[i + 1] == b'[' {
            if let Some(rel_end) = src[i + 2..].find("\\]") {
                let inner = &src[i + 2..i + 2 + rel_end];
                flush_md(&mut segments, &mut md_buf);
                segments.push(Segment::DisplayMath(inner.trim().to_string()));
                i = i + 2 + rel_end + 2;
                at_line_start = false;
                continue;
            }
        }

        // Display math: $$ ... $$
        if i + 1 < len && bytes[i] == b'$' && bytes[i + 1] == b'$' {
            if let Some(rel_end) = src[i + 2..].find("$$") {
                let inner = &src[i + 2..i + 2 + rel_end];
                if !inner.trim().is_empty() {
                    flush_md(&mut segments, &mut md_buf);
                    segments.push(Segment::DisplayMath(inner.trim().to_string()));
                    i = i + 2 + rel_end + 2;
                    at_line_start = false;
                    continue;
                }
            }
        }

        // Inline math: \( ... \)
        if i + 1 < len && bytes[i] == b'\\' && bytes[i + 1] == b'(' {
            if let Some(rel_end) = src[i + 2..].find("\\)") {
                let inner = &src[i + 2..i + 2 + rel_end];
                md_buf.push_str(&latex_to_unicode(inner));
                i = i + 2 + rel_end + 2;
                at_line_start = false;
                continue;
            }
        }

        // Inline math: $ ... $ (single line, non-empty, not currency like "$50 per seat").
        if bytes[i] == b'$'
            && (i == 0 || bytes[i - 1] != b'\\')
            && (i + 1 < len && bytes[i + 1] != b'$' && bytes[i + 1] != b' ' && bytes[i + 1] != b'\n')
        {
            if let Some(end) = find_closing_inline_dollar(src, i + 1) {
                let inner = &src[i + 1..end];
                if looks_like_inline_math(inner) {
                    md_buf.push_str(&latex_to_unicode(inner));
                    i = end + 1;
                    at_line_start = false;
                    continue;
                }
            }
        }

        let ch = src[i..].chars().next().unwrap();
        md_buf.push(ch);
        at_line_start = ch == '\n';
        i += ch.len_utf8();
    }

    flush_md(&mut segments, &mut md_buf);
    if segments.is_empty() {
        segments.push(Segment::Markdown(String::new()));
    }
    segments
}

fn find_closing_inline_dollar(src: &str, start: usize) -> Option<usize> {
    let bytes = src.as_bytes();
    let mut j = start;
    while j < bytes.len() {
        match bytes[j] {
            b'\n' => return None,
            b'\\' => j += 2,
            b'$' => {
                if j > start && bytes[j - 1] != b' ' {
                    return Some(j);
                }
                return None;
            }
            _ => j += 1,
        }
    }
    None
}

fn looks_like_inline_math(inner: &str) -> bool {
    let trimmed = inner.trim();
    if trimmed.is_empty() {
        return false;
    }
    let has_math_signal = trimmed.contains('\\')
        || trimmed.contains('^')
        || trimmed.contains('_')
        || trimmed.contains('=')
        || trimmed.contains('+')
        || trimmed.contains('-')
        || trimmed.contains('*')
        || trimmed.contains('/')
        || trimmed.contains('<')
        || trimmed.contains('>')
        || trimmed.contains('{')
        || trimmed.chars().all(|c| c.is_ascii_alphabetic() || c.is_ascii_digit() || c == '\'' || c == '(' || c == ')' || c == ',' || c == ' ');
    if !has_math_signal {
        return false;
    }
    if trimmed.chars().next().is_some_and(|c| c.is_ascii_digit())
        && trimmed.contains(' ')
        && !trimmed.contains('\\')
        && !trimmed.contains('=')
        && !trimmed.contains('^')
        && !trimmed.contains('_')
    {
        return false;
    }
    true
}

/// Renders a standalone display math block as a native Rune equation surface.
pub fn render_display_math(expr: &str, key: String, t: &Tokens) -> El {
    let cleaned = strip_display_env(expr);
    let lines = split_display_lines(&cleaned);

    let mut stack = col().gap(8.0).items_center();
    for (idx, line) in lines.iter().enumerate() {
        let line_trimmed = line.trim();
        if line_trimmed.is_empty() {
            continue;
        }
        stack = stack.child(render_equation_line(line_trimmed, &format!("{key}-l{idx}"), t));
    }

    row()
        .key(key)
        .w_full()
        .px(16.0)
        .py(12.0)
        .radius(10.0)
        .continuous_corners()
        .fill(t.muted.alpha(0.55))
        .border(1.0, t.border.alpha(0.65))
        .center()
        .child(stack)
}

fn strip_display_env(expr: &str) -> String {
    let mut s = expr.trim().to_string();
    for env in ["aligned", "align*", "align", "equation*", "equation", "gather*", "gather", "split"] {
        let open = format!("\\begin{{{env}}}");
        let close = format!("\\end{{{env}}}");
        if let Some(rest) = s.strip_prefix(&open) {
            if let Some(inner) = rest.strip_suffix(&close) {
                s = inner.trim().to_string();
                break;
            }
        }
    }
    s.replace('&', " ")
}

fn split_display_lines(expr: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let bytes = expr.as_bytes();
    let mut i = 0usize;
    let mut depth = 0i32;
    while i < bytes.len() {
        match bytes[i] {
            b'{' => {
                depth += 1;
                cur.push('{');
                i += 1;
            }
            b'}' => {
                depth = (depth - 1).max(0);
                cur.push('}');
                i += 1;
            }
            b'\\' if depth == 0 && i + 1 < bytes.len() && bytes[i + 1] == b'\\' => {
                out.push(std::mem::take(&mut cur));
                i += 2;
                if i < bytes.len() && bytes[i] == b'[' {
                    if let Some(close) = expr[i..].find(']') {
                        i += close + 1;
                    }
                }
            }
            _ => {
                let ch = expr[i..].chars().next().unwrap();
                cur.push(ch);
                i += ch.len_utf8();
            }
        }
    }
    if !cur.trim().is_empty() || out.is_empty() {
        out.push(cur);
    }
    out
}

/// Renders one display equation line with native 2D stacked \frac{num}{den} blocks and crisp math text.
fn render_equation_line(line: &str, key: &str, t: &Tokens) -> El {
    let mut parts = row().key(key.to_string()).gap(6.0).center_y().wrap();
    let mut rest = line;
    let mut idx = 0usize;

    while let Some((before, num, den, after)) = split_next_top_level_frac(rest) {
        let before_txt = latex_to_unicode(before);
        if !before_txt.trim().is_empty() {
            parts = parts.child(
                text(before_txt)
                    .font(font(15.5, 500.0))
                    .color(t.foreground)
                    .selectable(true),
            );
        }
        let num_txt = latex_to_unicode(num);
        let den_txt = latex_to_unicode(den);
        let frac_el = col()
            .key(format!("{key}-f{idx}"))
            .gap(2.0)
            .items_center()
            .px(4.0)
            .child(text(num_txt).font(font(13.5, 500.0)).color(t.foreground).selectable(true))
            .child(el().w_full().min_w(22.0).h(1.0).fill(t.foreground.alpha(0.75)))
            .child(text(den_txt).font(font(13.5, 500.0)).color(t.foreground).selectable(true));
        parts = parts.child(frac_el);
        rest = after;
        idx += 1;
    }

    let tail_txt = latex_to_unicode(rest);
    if !tail_txt.trim().is_empty() || idx == 0 {
        parts = parts.child(
            text(tail_txt)
                .font(font(15.5, 500.0))
                .color(t.foreground)
                .selectable(true)
                .wrap(),
        );
    }
    parts
}

fn split_next_top_level_frac(s: &str) -> Option<(&str, &str, &str, &str)> {
    let bytes = s.as_bytes();
    let mut i = 0usize;
    let mut depth = 0i32;
    while i < bytes.len() {
        match bytes[i] {
            b'{' => {
                depth += 1;
                i += 1;
            }
            b'}' => {
                depth = (depth - 1).max(0);
                i += 1;
            }
            b'\\' if depth == 0 => {
                for cmd in ["\\frac", "\\dfrac", "\\tfrac"] {
                    if s[i..].starts_with(cmd) {
                        let after_cmd = i + cmd.len();
                        if let Some((num, after_num)) = read_braced_arg(s, after_cmd) {
                            if let Some((den, after_den)) = read_braced_arg(s, after_num) {
                                return Some((&s[..i], num, den, &s[after_den..]));
                            }
                        }
                    }
                }
                i += 1;
            }
            _ => i += 1,
        }
    }
    None
}

fn read_braced_arg(s: &str, mut pos: usize) -> Option<(&str, usize)> {
    let bytes = s.as_bytes();
    while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
        pos += 1;
    }
    if pos >= bytes.len() {
        return None;
    }
    if bytes[pos] != b'{' {
        let ch = s[pos..].chars().next()?;
        return Some((&s[pos..pos + ch.len_utf8()], pos + ch.len_utf8()));
    }
    let start = pos + 1;
    let mut depth = 1i32;
    let mut i = start;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'{' => {
                depth += 1;
                i += 1;
            }
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return Some((&s[start..i], i + 1));
                }
                i += 1;
            }
            _ => i += 1,
        }
    }
    None
}

/// Converts a LaTeX math expression into clean Unicode mathematical typesetting.
pub fn latex_to_unicode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;

    while i < len {
        match bytes[i] {
            b'\\' => {
                i += 1;
                if i >= len {
                    break;
                }
                let next = input[i..].chars().next().unwrap();
                if !next.is_ascii_alphabetic() {
                    match next {
                        ',' | ';' | ':' | ' ' => out.push(' '),
                        '!' => {}
                        '{' | '}' | '%' | '_' | '&' | '#' | '$' => out.push(next),
                        '\\' => out.push_str("  "),
                        _ => out.push(next),
                    }
                    i += next.len_utf8();
                    continue;
                }
                let cmd_start = i;
                while i < len && bytes[i].is_ascii_alphabetic() {
                    i += 1;
                }
                let cmd = &input[cmd_start..i];
                match cmd {
                    "frac" | "dfrac" | "tfrac" => {
                        if let Some((num, p1)) = read_braced_arg(input, i) {
           if let Some((den, p2)) = read_braced_arg(input, p1) {
                                i = p2;
                                let n = latex_to_unicode(num);
                                let d = latex_to_unicode(den);
                                let n_t = n.trim();
                                let d_t = d.trim();
                                match (n_t, d_t) {
                                    ("1", "2") => out.push('½'),
                                    ("1", "3") => out.push('⅓'),
                                    ("2", "3") => out.push('⅔'),
                                    ("1", "4") => out.push('¼'),
                                    ("3", "4") => out.push('¾'),
                                    _ => {
                                        let wrap_n = n_t.contains(' ') || n_t.contains('+') || n_t.contains('−');
                                        let wrap_d = d_t.contains(' ') || d_t.contains('+') || d_t.contains('−');
                                        if wrap_n { out.push('('); }
                                        out.push_str(n_t);
                                        if wrap_n { out.push(')'); }
                                        out.push('/');
                                        if wrap_d { out.push('('); }
                                        out.push_str(d_t);
                                        if wrap_d { out.push(')'); }
                                    }
                                }
                                continue;
                            }
                        }
                    }
                    "sqrt" => {
                        let mut root_idx: Option<String> = None;
                        let mut p = i;
                        while p < len && bytes[p].is_ascii_whitespace() { p += 1; }
                        if p < len && bytes[p] == b'[' {
                            if let Some(close) = input[p..].find(']') {
                                root_idx = Some(to_superscript(&latex_to_unicode(&input[p + 1..p + close])));
                                p += close + 1;
                            }
                        }
                        if let Some((arg, p2)) = read_braced_arg(input, p) {
                            i = p2;
                            if let Some(r) = root_idx {
                                out.push_str(&r);
                            }
                            let inner = latex_to_unicode(arg);
                            let inner_t = inner.trim();
                            out.push('√');
                            if inner_t.chars().count() <= 2 && !inner_t.contains(' ') {
                                out.push_str(inner_t);
                            } else {
                                out.push('(');
                                out.push_str(inner_t);
                                out.push(')');
                            }
                            continue;
                        }
                        out.push('√');
                    }
                    "binom" | "dbinom" | "tbinom" => {
                        if let Some((n, p1)) = read_braced_arg(input, i) {
                            if let Some((k, p2)) = read_braced_arg(input, p1) {
                                i = p2;
                                out.push_str("C(");
                                out.push_str(latex_to_unicode(n).trim());
                                out.push_str(", ");
                                out.push_str(latex_to_unicode(k).trim());
                                out.push(')');
                                continue;
                            }
                        }
                    }
                    "mathbb" => {
                        if let Some((arg, p2)) = read_braced_arg(input, i) {
                            i = p2;
                            for c in arg.chars() {
                                out.push(blackboard_char(c));
                            }
                            continue;
                        }
                    }
                    "text" | "textrm" | "mathrm" | "mathbf" | "boldsymbol" | "mathit" | "mathcal"
                    | "mathsf" | "mathtt" | "operatorname" | "displaystyle" | "textstyle" => {
                        if let Some((arg, p2)) = read_braced_arg(input, i) {
                            i = p2;
                            if cmd == "text" || cmd == "textrm" {
                                out.push_str(arg);
                            } else {
                                out.push_str(&latex_to_unicode(arg));
                            }
                            continue;
                        }
                    }
                    "hat" | "widehat" | "bar" | "overline" | "vec" | "tilde" | "widetilde" | "dot" | "ddot" => {
                        if let Some((arg, p2)) = read_braced_arg(input, i) {
                            i = p2;
                            let inner = latex_to_unicode(arg);
                            let comb = match cmd {
                                "hat" | "widehat" => '\u{0302}',
                                "bar" | "overline" => '\u{0304}',
                                "vec" => '\u{20D7}',
                                "tilde" | "widetilde" => '\u{0303}',
                                "dot" => '\u{0307}',
                                "ddot" => '\u{0308}',
                                _ => '\u{0302}',
                            };
                            let trimmed = inner.trim();
                            if let Some(first) = trimmed.chars().next() {
                                out.push(first);
                                out.push(comb);
                                out.push_str(&trimmed[first.len_utf8()..]);
                            }
                            continue;
                        }
                    }
                    "left" | "right" | "big" | "Big" | "bigg" | "Bigg" | "bigl" | "bigr" | "Bigl" | "Bigr" => {
                        while i < len && bytes[i].is_ascii_whitespace() { i += 1; }
                        if i < len && bytes[i] == b'.' {
                            i += 1;
                        }
                    }
                    "quad" => out.push_str("  "),
                    "qquad" => out.push_str("    "),
                    "sin" | "cos" | "tan" | "cot" | "sec" | "csc" | "arcsin" | "arccos" | "arctan"
                    | "sinh" | "cosh" | "tanh" | "log" | "ln" | "exp" | "lim" | "limsup" | "liminf"
                    | "max" | "min" | "sup" | "inf" | "arg" | "argmax" | "argmin" | "det" | "dim"
                    | "ker" | "deg" | "gcd" | "lcm" | "Pr" | "mod" | "bmod" | "pmod" => {
                        out.push_str(cmd);
                    }
                    other => {
                        if let Some(sym) = latex_symbol(other) {
                            out.push_str(sym);
                        } else {
                            out.push_str(other);
                        }
                    }
                }
            }
            b'^' => {
                i += 1;
                if let Some((arg, p2)) = read_script_arg(input, i) {
                    i = p2;
                    let rendered = latex_to_unicode(arg);
                    out.push_str(&to_superscript(rendered.trim()));
                } else {
                    out.push('^');
                }
            }
            b'_' => {
                i += 1;
                if let Some((arg, p2)) = read_script_arg(input, i) {
                    i = p2;
                    let rendered = latex_to_unicode(arg);
                    out.push_str(&to_subscript(rendered.trim()));
                } else {
                    out.push('_');
                }
            }
            b'{' | b'}' => {
                i += 1;
            }
            b'~' => {
                out.push(' ');
                i += 1;
            }
            b'-' => {
                out.push('−');
                i += 1;
            }
            _ => {
                let ch = input[i..].chars().next().unwrap();
                out.push(ch);
                i += ch.len_utf8();
            }
        }
    }

    let mut normalized = String::with_capacity(out.len());
    let mut prev_space = false;
    for ch in out.chars() {
        if ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r' {
            if !prev_space {
                normalized.push(' ');
                prev_space = true;
            }
        } else {
            normalized.push(ch);
            prev_space = false;
        }
    }
    normalized.trim().to_string()
}

fn read_script_arg(s: &str, mut pos: usize) -> Option<(&str, usize)> {
    let bytes = s.as_bytes();
    while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
        pos += 1;
    }
    if pos >= bytes.len() {
        return None;
    }
    if bytes[pos] == b'{' {
        return read_braced_arg(s, pos);
    }
    if bytes[pos] == b'\\' {
        let mut end = pos + 1;
        while end < bytes.len() && bytes[end].is_ascii_alphabetic() {
            end += 1;
        }
        return Some((&s[pos..end], end));
    }
    let ch = s[pos..].chars().next()?;
    Some((&s[pos..pos + ch.len_utf8()], pos + ch.len_utf8()))
}

fn blackboard_char(c: char) -> char {
    match c {
        'R' => 'ℝ', 'N' => 'ℕ', 'Z' => 'ℤ', 'Q' => 'ℚ', 'C' => 'ℂ',
        'E' => '𝔼', 'P' => 'ℙ', 'F' => '𝔽', 'H' => 'ℍ', 'I' => '𝕀', '1' => '𝟙',
        _ => c,
    }
}

fn latex_symbol(cmd: &str) -> Option<&'static str> {
    Some(match cmd {
        "alpha" => "α", "beta" => "β", "gamma" => "γ", "delta" => "δ",
        "epsilon" => "ϵ", "varepsilon" => "ε", "zeta" => "ζ", "eta" => "η",
        "theta" => "θ", "vartheta" => "ϑ", "iota" => "ι", "kappa" => "κ",
        "lambda" => "λ", "mu" => "μ", "nu" => "ν", "xi" => "ξ",
        "pi" => "π", "varpi" => "ϖ", "rho" => "ρ", "varrho" => "ϱ",
        "sigma" => "σ", "varsigma" => "ς", "tau" => "τ", "upsilon" => "υ",
        "phi" => "ϕ", "varphi" => "φ", "chi" => "χ", "psi" => "ψ", "omega" => "ω",
        "Gamma" => "Γ", "Delta" => "Δ", "Theta" => "Θ", "Lambda" => "Λ",
        "Xi" => "Ξ", "Pi" => "Π", "Sigma" => "Σ", "Upsilon" => "Υ",
        "Phi" => "Φ", "Psi" => "Ψ", "Omega" => "Ω",
        "times" => "×", "cdot" => "·", "cdots" => "⋯", "ldots" => "…", "dots" => "…",
        "vdots" => "⋮", "ddots" => "⋱", "pm" => "±", "mp" => "∓", "div" => "÷",
        "ast" => "∗", "star" => "⋆", "circ" => "∘", "bullet" => "•",
        "oplus" => "⊕", "otimes" => "⊗", "ominus" => "⊖", "odot" => "⊙",
        "dagger" => "†", "ddagger" => "‡", "setminus" => "∖",
        "le" | "leq" | "leqslant" => "≤", "ge" | "geq" | "geqslant" => "≥",
        "ne" | "neq" => "≠", "approx" => "≈", "equiv" => "≡", "sim" => "∼",
        "simeq" => "≃", "cong" => "≅", "propto" => "∝", "ll" => "≪", "gg" => "≫",
        "perp" => "⊥", "parallel" => "∥", "mid" => "∣", "nmid" => "∤",
        "prec" => "≺", "succ" => "≻", "preceq" => "≼", "succeq" => "≽",
        "to" | "rightarrow" => "→", "leftarrow" | "gets" => "←",
        "leftrightarrow" => "↔", "Rightarrow" | "implies" => "⇒",
        "Leftarrow" => "⇐", "Leftrightarrow" | "iff" => "⇔",
        "mapsto" => "↦", "uparrow" => "↑", "downarrow" => "↓",
        "longrightarrow" => "⟶", "longleftarrow" => "⟵",
        "in" => "∈", "notin" => "∉", "ni" => "∋",
        "subset" => "⊂", "subseteq" => "⊆", "supset" => "⊃", "supseteq" => "⊇",
        "cup" => "∪", "cap" => "∩", "bigcup" => "⋃", "bigcap" => "⋂",
        "emptyset" | "varnothing" => "∅",
        "forall" => "∀", "exists" => "∃", "nexists" => "∄",
        "neg" | "lnot" => "¬", "land" | "wedge" => "∧", "lor" | "vee" => "∨",
        "top" => "⊤", "bot" => "⊥", "vdash" => "⊢", "models" => "⊨", "therefore" => "∴", "because" => "∵",
        "infty" => "∞", "partial" => "∂", "nabla" => "∇",
        "sum" => "∑", "prod" => "∏", "coprod" => "∐",
        "int" => "∫", "iint" => "∬", "iiint" => "∭", "oint" => "∮",
        "angle" => "∠", "triangle" => "△", "square" => "□", "diamond" => "◇",
        "prime" => "′", "hbar" => "ℏ", "ell" => "ℓ", "Re" => "ℜ", "Im" => "ℑ",
        "aleph" => "ℵ", "wp" => "℘", "degree" => "°",
        "langle" => "⟨", "rangle" => "⟩", "lceil" => "⌈", "rceil" => "⌉",
        "lfloor" => "⌊", "rfloor" => "⌋", "lvert" | "rvert" => "|", "lVert" | "rVert" | "Vert" => "‖",
        _ => return None,
    })
}

fn to_superscript(s: &str) -> String {
    let mut mapped = String::with_capacity(s.len());
    for c in s.chars() {
        if let Some(sup) = sup_char(c) {
            mapped.push(sup);
        } else {
            return if s.chars().count() == 1 { format!("^{s}") } else { format!("^({s})") };
        }
    }
    mapped
}

fn to_subscript(s: &str) -> String {
    let mut mapped = String::with_capacity(s.len());
    for c in s.chars() {
        if let Some(sub) = sub_char(c) {
            mapped.push(sub);
        } else {
            return if s.chars().count() == 1 { format!("_{s}") } else { format!("_({s})") };
        }
    }
    mapped
}

fn sup_char(c: char) -> Option<char> {
    Some(match c {
        '0' => '⁰', '1' => '¹', '2' => '²', '3' => '³', '4' => '⁴',
        '5' => '⁵', '6' => '⁶', '7' => '⁷', '8' => '⁸', '9' => '⁹',
        '+' => '⁺', '-' | '−' => '⁻', '=' => '⁼', '(' => '⁽', ')' => '⁾',
        'n' => 'ⁿ', 'i' => 'ⁱ', 'a' => 'ᵃ', 'b' => 'ᵇ', 'c' => 'ᶜ', 'd' => 'ᵈ',
        'e' => 'ᵉ', 'f' => 'ᶠ', 'g' => 'ᵍ', 'h' => 'ʰ', 'j' => 'ʲ', 'k' => 'ᵏ',
        'l' => 'ˡ', 'm' => 'ᵐ', 'o' => 'ᵒ', 'p' => 'ᵖ', 'r' => 'ʳ', 's' => 'ˢ',
    't' => 'ᵗ', 'u' => 'ᵘ', 'v' => 'ᵛ', 'w' => 'ʷ', 'x' => 'ˣ', 'y' => 'ʸ', 'z' => 'ᶻ',
        'T' => 'ᵀ', '*' => '∗', ' ' => ' ',
        _ => return None,
    })
}

fn sub_char(c: char) -> Option<char> {
    Some(match c {
        '0' => '₀', '1' => '₁', '2' => '₂', '3' => '₃', '4' => '₄',
        '5' => '₅', '6' => '₆', '7' => '₇', '8' => '₈', '9' => '₉',
        '+' => '₊', '-' | '−' => '₋', '=' => '₌', '(' => '₍', ')' => '₎',
        'a' => 'ₐ', 'e' => 'ₑ', 'h' => 'ₕ', 'i' => 'ᵢ', 'j' => 'ⱼ', 'k' => 'ₖ',
        'l' => 'ₗ', 'm' => 'ₘ', 'n' => 'ₙ', 'o' => 'ₒ', 'p' => 'ₚ', 'r' => 'ᵣ',
        's' => 'ₛ', 't' => 'ₜ', 'u' => 'ᵤ', 'v' => 'ᵥ', 'x' => 'ₓ', ' ' => ' ',
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inline_latex_typesets_and_preserves_code() {
        let src = "Compute \\(x^2 + \\alpha_i \\le \\infty\\) and keep \x60\\(x^2\\)\x60 verbatim.";
        let segs = split_and_format(src);
        assert_eq!(segs.len(), 1);
        let Segment::Markdown(out) = &segs[0] else { panic!("expected markdown") };
        assert!(out.contains("x² + αᵢ ≤ ∞"), "got: {out}");
        assert!(out.contains("\x60\\(x^2\\)\x60"), "code span should be untouched: {out}");
    }

    #[test]
    fn display_math_splits_out_and_keeps_currency() {
        let src = "Price is $50 per seat.\n\n\\[ E = \\frac{mc^2}{\\sqrt{1 - v^2/c^2}} \\]\n\nDone.";
        let segs = split_and_format(src);
        assert_eq!(segs.len(), 3);
        assert!(matches!(&segs[0], Segment::Markdown(s) if s.contains("$50 per seat")));
        assert!(matches!(&segs[1], Segment::DisplayMath(s) if s.contains("\\frac{mc^2}")));
        assert!(matches!(&segs[2], Segment::Markdown(s) if s.contains("Done.")));
    }
}

