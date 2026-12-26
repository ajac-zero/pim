//! `Cmd+V` with a prompt field focused: a picture on the clipboard is attached, text is pasted as ever.

use super::*;

fn png() -> Vec<u8> {
    let mut out = std::io::Cursor::new(Vec::new());
    image::RgbaImage::from_pixel(3, 2, image::Rgba([200, 40, 40, 255])).write_to(&mut out, image::ImageFormat::Png).unwrap();
    out.into_inner()
}

/// Puts `text` on the runtime's own clipboard, then pastes into the focused `field` with and without a picture.
fn pastes(h: &mut Harness, field: &str, text: fn(&Pim) -> &str, images: fn(&Pim) -> usize) {
    h.rt.use_clipboard(&rune::clipboard::memory());
    h.click(field);
    h.type_text("hi");
    h.chord('a');
    h.chord('c');
    h.press(Key::Right);

    h.chord('v');
    assert_eq!(text(&h.rt.state), "hihi", "with no picture the text is pasted");
    assert_eq!(images(&h.rt.state), 0);

    h.rt.state.clipboard_image = Arc::new(|| Some(png()));
    h.chord('v');
    assert_eq!(images(&h.rt.state), 1);
    assert_eq!(text(&h.rt.state), "hihi", "a paste that attached a picture types nothing");

    // With no room for another picture the paste is the field's again.
    for _ in 0..4 {
        h.chord('v');
    }
    assert_eq!(images(&h.rt.state), 4);
    assert_eq!(text(&h.rt.state), "hihihi");
}

#[test]
fn cmd_v_in_the_composer_attaches_a_picture_or_pastes_text() {
    let mut h = Harness::boot(|s| scenes::open_chat(s, false));
    pastes(&mut h, "composer-input", |s| &s.composer.text, |s| s.pasted_images.len());
}

#[test]
fn cmd_v_in_the_new_tab_prompt_attaches_a_picture_or_pastes_text() {
    let mut h = Harness::boot(scenes::signed_in);
    pastes(&mut h, "new-tab-input", |s| &s.new_tab.input.text, |s| s.new_tab.pasted_images.len());
}
