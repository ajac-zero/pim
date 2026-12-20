//! The parts of driving a desktop that do not need the operating system: key names and chords, how the pixels of a screenshot map to
//! points on the screen, how an accessibility tree becomes numbered text an agent can read, and how a screenshot becomes a PNG. The
//! macOS desktop (`platform::macos`) is these plus thin calls into the system, so all of this is tested on every platform.

use serde_json::Value;

use crate::error::{CallError, CallResult};

// ---- keys ----

/// A modifier key, with the virtual key code the system gives it and the flag it sets while held.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Modifier {
    Command,
    Shift,
    Option,
    Control,
}

impl Modifier {
    pub fn key_code(self) -> u16 {
        match self {
            Modifier::Command => 55,
            Modifier::Shift => 56,
            Modifier::Option => 58,
            Modifier::Control => 59,
        }
    }

    /// The `CGEventFlags` bit.
    pub fn flag(self) -> u64 {
        match self {
            Modifier::Shift => 0x0002_0000,
            Modifier::Control => 0x0004_0000,
            Modifier::Option => 0x0008_0000,
            Modifier::Command => 0x0010_0000,
        }
    }

    fn named(name: &str) -> Option<Modifier> {
        Some(match name {
            "cmd" | "command" | "meta" | "super" => Modifier::Command,
            "ctrl" | "control" => Modifier::Control,
            "alt" | "option" => Modifier::Option,
            "shift" => Modifier::Shift,
            _ => return None,
        })
    }
}

/// The virtual key code (ANSI layout) of a key by its name, as Pim's tools name them.
pub fn key_code(name: &str) -> Option<u16> {
    Some(match name {
        "return" | "enter" => 36,
        "tab" => 48,
        "space" | " " => 49,
        "backspace" => 51,
        "delete" | "del" => 117,
        "escape" | "esc" => 53,
        "left" | "arrowleft" => 123,
        "right" | "arrowright" => 124,
        "down" | "arrowdown" => 125,
        "up" | "arrowup" => 126,
        "home" => 115,
        "end" => 119,
        "pageup" | "page_up" => 116,
        "pagedown" | "page_down" => 121,
        "f1" => 122,
        "f2" => 120,
        "f3" => 99,
        "f4" => 118,
        "f5" => 96,
        "f6" => 97,
        "f7" => 98,
        "f8" => 100,
        "f9" => 101,
        "f10" => 109,
        "f11" => 103,
        "f12" => 111,
        "a" => 0,
        "s" => 1,
        "d" => 2,
        "f" => 3,
        "h" => 4,
        "g" => 5,
        "z" => 6,
        "x" => 7,
        "c" => 8,
        "v" => 9,
        "b" => 11,
        "q" => 12,
        "w" => 13,
        "e" => 14,
        "r" => 15,
        "y" => 16,
        "t" => 17,
        "1" => 18,
        "2" => 19,
        "3" => 20,
        "4" => 21,
        "6" => 22,
        "5" => 23,
        "=" => 24,
        "9" => 25,
        "7" => 26,
        "-" => 27,
        "8" => 28,
        "0" => 29,
        "]" => 30,
        "o" => 31,
        "u" => 32,
        "[" => 33,
        "i" => 34,
        "p" => 35,
        "l" => 37,
        "j" => 38,
        "'" => 39,
        "k" => 40,
        ";" => 41,
        "\\" => 42,
        "," => 43,
        "/" => 44,
        "n" => 45,
        "m" => 46,
        "." => 47,
        "`" => 50,
        _ => return None,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chord {
    pub key: u16,
    pub modifiers: Vec<Modifier>,
}

impl Chord {
    pub fn flags(&self) -> u64 {
        self.modifiers.iter().fold(0, |flags, m| flags | m.flag())
    }
}

/// `["cmd", "shift", "p"]` or `"ctrl+c"` as a key and the modifiers held with it. Exactly one key that is not a modifier is needed.
pub fn parse_chord(keys: &[String]) -> CallResult<Chord> {
    let mut modifiers = Vec::new();
    let mut key = None;
    for raw in keys.iter().flat_map(|k| if k.len() > 1 && k.contains('+') { k.split('+').map(str::to_string).collect() } else { vec![k.clone()] }) {
        let name = raw.trim().to_lowercase();
        if name.is_empty() {
            continue;
        }
        if let Some(modifier) = Modifier::named(&name) {
            if !modifiers.contains(&modifier) {
                modifiers.push(modifier);
            }
        } else if let Some(code) = key_code(&name) {
            if key.replace(code).is_some() {
                return Err(CallError::invalid("A shortcut has one key besides its modifiers"));
            }
        } else {
            return Err(CallError::invalid(format!("{raw} is not a key this computer knows")));
        }
    }
    key.map(|key| Chord { key, modifiers }).ok_or_else(|| CallError::invalid("A shortcut needs a key besides its modifiers"))
}

// ---- the screen ----

/// How a screenshot's pixels map to points on the screen: the agent names a place in the picture it was shown, and the system wants a
/// place in points.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ScreenMap {
    pub image_width: u32,
    pub image_height: u32,
    pub origin_x: f64,
    pub origin_y: f64,
    pub points_width: f64,
    pub points_height: f64,
}

impl ScreenMap {
    /// The point on the screen for a pixel of the picture, or `None` when the pixel is not in the picture.
    pub fn to_point(&self, x: f64, y: f64) -> Option<(f64, f64)> {
        if !(x.is_finite() && y.is_finite()) || x < 0.0 || y < 0.0 || x >= self.image_width as f64 || y >= self.image_height as f64 {
            return None;
        }
        Some((self.origin_x + x * self.points_width / self.image_width as f64, self.origin_y + y * self.points_height / self.image_height as f64))
    }
}

/// The whole-number factor that brings the longer side of a picture to at most `max` pixels.
pub fn shrink_factor(width: u32, height: u32, max: u32) -> u32 {
    width.max(height).div_ceil(max.max(1)).max(1)
}

/// BGRA rows (as the display gives them, with their own stride) as opaque RGBA, averaging `factor` × `factor` blocks.
pub fn bgra_to_rgba(bytes: &[u8], width: usize, height: usize, bytes_per_row: usize, factor: usize) -> Option<(Vec<u8>, u32, u32)> {
    let factor = factor.max(1);
    if width == 0 || height == 0 || bytes_per_row < width * 4 || bytes.len() < bytes_per_row * (height - 1) + width * 4 {
        return None;
    }
    let (out_w, out_h) = (width / factor, height / factor);
    if out_w == 0 || out_h == 0 {
        return None;
    }
    let mut out = Vec::with_capacity(out_w * out_h * 4);
    for oy in 0..out_h {
        for ox in 0..out_w {
            let mut sum = [0u32; 3];
            for dy in 0..factor {
                let row = (oy * factor + dy) * bytes_per_row;
                for dx in 0..factor {
                    let at = row + (ox * factor + dx) * 4;
                    sum[0] += bytes[at + 2] as u32;
                    sum[1] += bytes[at + 1] as u32;
                    sum[2] += bytes[at] as u32;
                }
            }
            let n = (factor * factor) as u32;
            out.extend_from_slice(&[(sum[0] / n) as u8, (sum[1] / n) as u8, (sum[2] / n) as u8, 255]);
        }
    }
    Some((out, out_w as u32, out_h as u32))
}

pub fn encode_png(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
        writer.write_image_data(rgba).map_err(|e| e.to_string())?;
    }
    Ok(out)
}

// ---- the accessibility tree ----

/// One element of a window, as the system's accessibility tree gives it.
#[derive(Debug, Clone, PartialEq)]
pub struct Element {
    pub role: String,
    pub title: String,
    pub value: String,
    /// Where it is on the screen, in points: x, y, width, height.
    pub frame: Option<(f64, f64, f64, f64)>,
    pub depth: usize,
}

impl Element {
    pub fn centre(&self) -> Option<(f64, f64)> {
        self.frame.filter(|(_, _, w, h)| *w > 0.0 && *h > 0.0).map(|(x, y, w, h)| (x + w / 2.0, y + h / 2.0))
    }
}

fn clip(text: &str, max: usize) -> String {
    let one_line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if one_line.chars().count() <= max { one_line } else { format!("{}…", one_line.chars().take(max).collect::<String>()) }
}

/// The elements as numbered lines, `[3] AXButton "Save"`, each indented by its depth, with a value after `=` and its place after `@`.
pub fn describe_elements(elements: &[Element], query: Option<&str>) -> String {
    let needle = query.map(str::to_lowercase).filter(|q| !q.is_empty());
    let mut lines = Vec::new();
    for (index, element) in elements.iter().enumerate() {
        let line = format!(
            "{}[{}] {}{}{}{}",
            if needle.is_some() { String::new() } else { "  ".repeat(element.depth.min(12)) },
            index + 1,
            element.role,
            if element.title.is_empty() { String::new() } else { format!(" \"{}\"", clip(&element.title, 80)) },
            if element.value.is_empty() { String::new() } else { format!(" = {}", clip(&element.value, 80)) },
            element.frame.map(|(x, y, w, h)| format!(" @ {:.0},{:.0} {:.0}x{:.0}", x, y, w, h)).unwrap_or_default(),
        );
        if needle.as_ref().is_none_or(|q| line.to_lowercase().contains(q.as_str())) {
            lines.push(line);
        }
    }
    lines.join("\n")
}

pub fn element_token(snapshot: u64, number: usize) -> String {
    format!("{snapshot}:{number}")
}

/// `<snapshot id>:N` read back.
pub fn parse_token(token: &str) -> Option<(u64, usize)> {
    let (snapshot, number) = token.split_once(':')?;
    Some((snapshot.parse().ok()?, number.parse().ok().filter(|n| *n >= 1)?))
}

/// A tool's required number, or why it is missing.
pub fn number(args: &Value, key: &str) -> CallResult<f64> {
    args.get(key).and_then(Value::as_f64).filter(|n| n.is_finite()).ok_or_else(|| CallError::invalid(format!("{key} must be a number")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn a_chord_is_one_key_and_the_modifiers_held_with_it() {
        let chord = parse_chord(&keys(&["Cmd", "shift", "p"])).unwrap();
        assert_eq!((chord.key, chord.modifiers.clone()), (35, vec![Modifier::Command, Modifier::Shift]));
        assert_eq!(chord.flags(), 0x0010_0000 | 0x0002_0000);
        assert_eq!(parse_chord(&keys(&["ctrl+c"])).unwrap(), Chord { key: 8, modifiers: vec![Modifier::Control] });
        assert_eq!(parse_chord(&keys(&["return"])).unwrap(), Chord { key: 36, modifiers: vec![] });
        assert_eq!(parse_chord(&keys(&["+"])).err().map(|e| e.code), Some(Some("EINVAL".into())), "a bare plus is not a key");
        for bad in [vec!["cmd"], vec!["a", "b"], vec!["cmd", "hyper"], vec![]] {
            assert!(parse_chord(&keys(&bad)).is_err(), "{bad:?}");
        }
        // Four modifiers, each once, and a repeated one is not counted twice.
        assert_eq!(parse_chord(&keys(&["cmd", "command", "alt", "ctrl", "shift", "t"])).unwrap().modifiers.len(), 4);
    }

    #[test]
    fn every_modifier_has_its_own_key_and_flag() {
        let all = [Modifier::Command, Modifier::Shift, Modifier::Option, Modifier::Control];
        let mut codes: Vec<u16> = all.iter().map(|m| m.key_code()).collect();
        let mut flags: Vec<u64> = all.iter().map(|m| m.flag()).collect();
        codes.sort();
        flags.sort();
        codes.dedup();
        flags.dedup();
        assert_eq!((codes.len(), flags.len()), (4, 4));
        assert_eq!((key_code("a"), key_code("z"), key_code("space"), key_code("f12"), key_code("nope")), (Some(0), Some(6), Some(49), Some(111), None));
    }

    #[test]
    fn a_pixel_of_the_picture_is_a_point_on_the_screen() {
        // A 2x display shown to the agent at its own pixel size, on a screen whose origin is not 0,0.
        let map = ScreenMap { image_width: 2880, image_height: 1800, origin_x: 100.0, origin_y: 50.0, points_width: 1440.0, points_height: 900.0 };
        assert_eq!(map.to_point(0.0, 0.0), Some((100.0, 50.0)));
        assert_eq!(map.to_point(1440.0, 900.0), Some((100.0 + 720.0, 50.0 + 450.0)));
        assert_eq!(map.to_point(2879.0, 1799.0).map(|(x, _)| x.round()), Some((100.0_f64 + 1439.5).round()));
        // Outside the picture, and not a number: nowhere.
        for (x, y) in [(-1.0, 5.0), (5.0, -0.1), (2880.0, 0.0), (0.0, 1800.0), (f64::NAN, 1.0), (1.0, f64::INFINITY)] {
            assert_eq!(map.to_point(x, y), None, "{x},{y}");
        }
    }

    #[test]
    fn a_big_screen_is_shrunk_by_a_whole_factor_and_the_colours_are_averaged() {
        assert_eq!((shrink_factor(2880, 1800, 1600), shrink_factor(1600, 900, 1600), shrink_factor(5120, 2880, 1600), shrink_factor(10, 10, 0)), (2, 1, 4, 10));
        // Four BGRA pixels of a 2x2 block with padding at the end of each row: blue, green, red, white.
        let bgra: Vec<u8> = vec![255, 0, 0, 255, 0, 255, 0, 255, 9, 9, 9, 9, 0, 0, 255, 255, 255, 255, 255, 255, 9, 9, 9, 9];
        let (one, w, h) = bgra_to_rgba(&bgra, 2, 2, 12, 1).unwrap();
        assert_eq!((w, h), (2, 2));
        assert_eq!(&one[..8], [0, 0, 255, 255, 0, 255, 0, 255], "blue then green, as RGBA");
        assert_eq!(&one[8..], [255, 0, 0, 255, 255, 255, 255, 255]);
        let (avg, w, h) = bgra_to_rgba(&bgra, 2, 2, 12, 2).unwrap();
        assert_eq!((w, h, avg), (1, 1, vec![127, 127, 127, 255]));
        assert!(bgra_to_rgba(&bgra[..10], 2, 2, 12, 1).is_none(), "too few bytes");
        assert!(bgra_to_rgba(&bgra, 2, 2, 7, 1).is_none(), "a stride shorter than a row");
        assert!(bgra_to_rgba(&bgra, 2, 2, 12, 3).is_none(), "a factor that leaves nothing");
    }

    #[test]
    fn a_png_comes_back_the_same() {
        let rgba: Vec<u8> = (0..4 * 3 * 2).map(|i| (i * 7) as u8).collect();
        let bytes = encode_png(&rgba, 3, 2).unwrap();
        assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
        let decoder = png::Decoder::new(std::io::Cursor::new(bytes));
        let mut reader = decoder.read_info().unwrap();
        let mut back = vec![0; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut back).unwrap();
        assert_eq!((info.width, info.height, &back[..info.buffer_size()]), (3, 2, &rgba[..]));
        assert!(encode_png(&rgba[..5], 3, 2).is_err());
    }

    fn tree() -> Vec<Element> {
        vec![
            Element { role: "AXWindow".into(), title: "Notes".into(), value: String::new(), frame: Some((0.0, 0.0, 800.0, 600.0)), depth: 0 },
            Element { role: "AXButton".into(), title: "Save  the\nfile".into(), value: String::new(), frame: Some((10.0, 20.0, 60.0, 30.0)), depth: 1 },
            Element { role: "AXTextArea".into(), title: String::new(), value: "hello".into(), frame: None, depth: 1 },
        ]
    }

    #[test]
    fn the_tree_is_numbered_from_one_and_a_query_keeps_the_numbers() {
        let text = describe_elements(&tree(), None);
        assert_eq!(
            text.lines().collect::<Vec<_>>(),
            ["[1] AXWindow \"Notes\" @ 0,0 800x600", "  [2] AXButton \"Save the file\" @ 10,20 60x30", "  [3] AXTextArea = hello"]
        );
        assert_eq!(describe_elements(&tree(), Some("BUTTON")), "[2] AXButton \"Save the file\" @ 10,20 60x30", "the number is the element's, not the line's");
        assert_eq!(describe_elements(&tree(), Some("nothing here")), "");
        assert_eq!(tree()[1].centre(), Some((40.0, 35.0)));
        assert_eq!(tree()[2].centre(), None);
        assert_eq!(Element { frame: Some((1.0, 1.0, 0.0, 5.0)), ..tree()[0].clone() }.centre(), None, "an element with no area has no centre");
    }

    #[test]
    fn tokens_name_a_snapshot_and_an_element_of_it() {
        assert_eq!(parse_token(&element_token(7, 12)), Some((7, 12)));
        for bad in ["", "7", "7:", ":3", "7:0", "x:1", "7:-1", "7:1:2"] {
            assert_eq!(parse_token(bad), None, "{bad}");
        }
        assert_eq!(number(&serde_json::json!({ "x": 5 }), "x").unwrap(), 5.0);
        assert!(number(&serde_json::json!({ "x": "5" }), "x").is_err());
    }
}
