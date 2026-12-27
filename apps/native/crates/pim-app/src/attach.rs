//! Files attached to a message, as Pim Web's composer does them (`web/src/components/chat/composer.tsx`): each file
//! picked (in the Finder, or a phone's document or photo picker) is saved to `/workspace/uploads/` under its own name, linked from the message by its path, and,
//! when it is a picture, also sent inline so a model that sees pictures gets it. All reading, decoding and uploading
//! happens off the UI thread.

use std::collections::HashSet;
use std::io::{Cursor, Read as _};
use std::num::NonZeroUsize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError};

use base64::Engine as _;
use image::{DynamicImage, ImageDecoder as _, ImageFormat};
use pim_client::model::ModelRef;
use pim_client::{Client, Error};
use rune::{FileDialogOptions, FileHandle, PhotoPickerOptions, Tx};

use crate::state::{MAX_PASTED_IMAGES, Pim};

/// Where attachments are saved, and how many and how large, as the server allows uploads.
pub const UPLOADS: &str = "/workspace/uploads";
pub const MAX_FILES: usize = 10;
pub const MAX_FILE_BYTES: u64 = 25_000_000;
/// Longest side, and size, a picture is sent inline at.
const MAX_EDGE: u32 = 1568;
const MAX_SENT_BYTES: usize = 1_000_000;
/// The most memory a picture may take to decode.
const MAX_DECODED_BYTES: u64 = 256 * 1024 * 1024;

/// Asks the person for files (the Finder's open panel in production, a stand-in in tests). Called off the UI thread.
pub type FilePicker = Arc<dyn Fn() -> Vec<PathBuf> + Send + Sync>;

/// Which prompt a file is attached to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttachTarget {
    Composer,
    NewTab,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AttachStatus {
    Uploading,
    /// Saved at this workspace path.
    Saved(String),
    Failed,
}

/// A file attached to a draft.
#[derive(Clone)]
pub struct Attachment {
    pub id: u64,
    /// The file on this device, read again if its upload is retried.
    pub local: FileHandle,
    /// The file's own name, and once saved the name it was saved under.
    pub name: String,
    pub status: AttachStatus,
    /// `(base64, mime type)` of a picture to send inline.
    pub image: Option<(String, String)>,
}

impl std::fmt::Debug for Attachment {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Attachment").field("name", &self.name).field("status", &self.status).field("image", &self.image.is_some()).finish()
    }
}

#[derive(Default)]
pub struct UploadState {
    next_id: u64,
    /// Moves on at sign-out, so that nothing from the account before is applied to the next.
    epoch: u64,
    /// Whether the file panel is open.
    picking: bool,
    /// One upload chooses its name and writes at a time, so two files of one name do not choose the same.
    lock: Arc<Mutex<()>>,
}

impl Pim {
    #[cfg(test)]
    pub(crate) fn picking_files(&self) -> bool {
        self.uploads.picking
    }

    pub fn attachments(&self, target: AttachTarget) -> &[Attachment] {
        match target {
            AttachTarget::Composer => &self.composer_files,
            AttachTarget::NewTab => &self.new_tab.files,
        }
    }

    fn attachments_mut(&mut self, target: AttachTarget) -> &mut Vec<Attachment> {
        match target {
            AttachTarget::Composer => &mut self.composer_files,
            AttachTarget::NewTab => &mut self.new_tab.files,
        }
    }

    fn attachment_mut(&mut self, id: u64) -> Option<&mut Attachment> {
        self.composer_files.iter_mut().chain(self.new_tab.files.iter_mut()).find(|a| a.id == id)
    }

    pub fn uploading(&self, target: AttachTarget) -> bool {
        self.attachments(target).iter().any(|a| a.status == AttachStatus::Uploading)
    }

    /// Opens the file panel and attaches what is chosen. Cancelling it changes nothing.
    pub fn pick_attachments(&mut self, target: AttachTarget, tx: &mut Tx) {
        if self.conn.is_none() || self.uploads.picking {
            return;
        }
        let epoch = self.uploads.epoch;
        // A phone's picker hands over documents, not paths: Rune shows it and answers on the UI thread.
        if self.mobile {
            self.uploads.picking = true;
            self.menu = None;
            tx.pick_files(FileDialogOptions::default(), move |s: &mut Pim, picked, _| match picked {
                Ok(files) => s.attach_picked(target, epoch, files.unwrap_or_default()),
                Err(e) => s.picker_failed(e.to_string()),
            });
            return;
        }
        let Some(handle) = self.handle.clone() else { return };
        self.uploads.picking = true;
        self.menu = None;
        let picker = self.file_picker.clone();
        // Off the UI thread: the panel is modal, and must not run inside the event handler that asked for it.
        std::thread::spawn(move || {
            let files: Vec<(FileHandle, std::io::Result<u64>)> = picker()
                .into_iter()
                .map(|path| {
                    let size = std::fs::metadata(&path).and_then(|m| if m.is_file() { Ok(m.len()) } else { Err(std::io::Error::other("not a file")) });
                    (FileHandle::from_path(path), size)
                })
                .collect();
            handle.update(move |s, _| {
                s.uploads.picking = false;
                if s.uploads.epoch == epoch && s.conn.is_some() {
                    s.attach_files(target, files);
                }
            });
        });
    }

    /// Opens a phone's photo picker and attaches what is chosen.
    pub fn pick_photos(&mut self, target: AttachTarget, tx: &mut Tx) {
        let Some(room) = NonZeroUsize::new(MAX_FILES.saturating_sub(self.attachments(target).len())) else {
            self.say(format!("A message can carry at most {MAX_FILES} files."));
            return;
        };
        if self.conn.is_none() || self.uploads.picking {
            return;
        }
        self.uploads.picking = true;
        self.menu = None;
        let epoch = self.uploads.epoch;
        tx.pick_photos(PhotoPickerOptions { selection_limit: Some(room), ..Default::default() }, move |s: &mut Pim, picked, _| match picked {
            Ok(files) => s.attach_picked(target, epoch, files.unwrap_or_default()),
            Err(e) => s.picker_failed(e.to_string()),
        });
    }

    fn attach_picked(&mut self, target: AttachTarget, epoch: u64, files: Vec<FileHandle>) {
        self.uploads.picking = false;
        if self.uploads.epoch == epoch && self.conn.is_some() {
            // A size the provider does not know is checked again as the file is read.
            let files = files.into_iter().map(|f| (f.clone(), Ok(f.size().unwrap_or(0)))).collect();
            self.attach_files(target, files);
        }
    }

    fn picker_failed(&mut self, why: String) {
        self.uploads.picking = false;
        self.say(format!("Could not open the picker: {why}"));
    }

    fn attach_files(&mut self, target: AttachTarget, files: Vec<(FileHandle, std::io::Result<u64>)>) {
        if files.is_empty() {
            return;
        }
        let mut problems = Vec::new();
        let mut too_many = false;
        for (local, size) in files {
            let name = if local.name().is_empty() { "file".to_string() } else { local.name().to_string() };
            match size {
                Err(e) => problems.push(format!("Could not read {name}: {e}")),
                Ok(size) if size > MAX_FILE_BYTES => problems.push(format!("{name} is too large: at most 25 MB.")),
                Ok(_) if self.attachments(target).len() >= MAX_FILES => too_many = true,
                Ok(_) => {
                    self.uploads.next_id += 1;
                    let id = self.uploads.next_id;
                    self.attachments_mut(target).push(Attachment { id, local, name, status: AttachStatus::Uploading, image: None });
                    self.upload(id);
                }
            }
        }
        if too_many {
            problems.push(format!("A message can carry at most {MAX_FILES} files."));
        }
        if !problems.is_empty() {
            self.say(problems.join(" "));
        }
        if target == AttachTarget::Composer {
            self.composer.focused = true;
        }
    }

    fn upload(&mut self, id: u64) {
        let Some(attachment) = self.attachment_mut(id) else { return };
        attachment.status = AttachStatus::Uploading;
        let (local, name) = (attachment.local.clone(), attachment.name.clone());
        let (lock, epoch) = (self.uploads.lock.clone(), self.uploads.epoch);
        let file_name = name.clone();
        self.run_with(
            move |client| save_upload(&client, &lock, &local, &file_name),
            move |s, (path, image), _| {
                if s.uploads.epoch != epoch {
                    return;
                }
                match s.attachment_mut(id) {
                    Some(a) => {
                        a.name = path.rsplit('/').next().unwrap_or_default().to_string();
                        a.status = AttachStatus::Saved(path);
                        a.image = image;
                    }
                    // Removed while it was on its way.
                    None => s.delete_upload(path),
                }
            },
            move |s, error, _| {
                if s.uploads.epoch != epoch {
                    return;
                }
                if error.is_unauthorized() {
                    s.fail(error);
                } else if let Some(a) = s.attachment_mut(id) {
                    a.status = AttachStatus::Failed;
                    s.say(format!("Could not upload {name}: {}", error.message()));
                }
            },
        );
    }

    fn delete_upload(&self, path: String) {
        self.run(move |c| c.delete_file(&path), |_, _, _| {});
    }

    /// Takes a file off the draft, and out of the workspace if it was saved there.
    pub fn remove_attachment(&mut self, target: AttachTarget, id: u64) {
        let files = self.attachments_mut(target);
        let Some(index) = files.iter().position(|a| a.id == id) else { return };
        if let AttachStatus::Saved(path) = files.remove(index).status {
            self.delete_upload(path);
        }
    }

    pub(crate) fn forget_attachments(&mut self) {
        self.uploads.epoch += 1;
        self.composer_files.clear();
        self.new_tab.files.clear();
    }

    /// Whether every file of a draft is saved, so that it can be sent. A failed upload is tried again, and the draft is
    /// kept either way.
    pub(crate) fn attachments_ready(&mut self, target: AttachTarget) -> bool {
        let failed: Vec<u64> = self.attachments(target).iter().filter(|a| a.status == AttachStatus::Failed).map(|a| a.id).collect();
        if !failed.is_empty() {
            self.say("An attachment did not upload. Trying again; send once it is saved, or remove it.");
            for id in failed {
                self.upload(id);
            }
            return false;
        }
        if self.uploading(target) {
            self.say("Wait for the attachments to finish uploading.");
            return false;
        }
        true
    }

    /// The text and inline pictures of a message: what was typed, then a link to each saved file.
    pub(crate) fn message_with_attachments(&self, target: AttachTarget, typed: String) -> (String, Vec<(String, String)>) {
        let pasted = match target {
            AttachTarget::Composer => &self.pasted_images,
            AttachTarget::NewTab => &self.new_tab.pasted_images,
        };
        let mut images: Vec<(String, String)> = pasted.iter().map(|i| (i.base64.clone(), i.mime_type.clone())).collect();
        let mut links = Vec::new();
        let mut left_out = false;
        let sees_images = self.draft_model_sees_images(target);
        for attachment in self.attachments(target) {
            let AttachStatus::Saved(path) = &attachment.status else { continue };
            links.push(format!("[{}](<{path}>)", attachment.name));
            if let Some(image) = attachment.image.as_ref().filter(|_| sees_images) {
                if images.len() < MAX_PASTED_IMAGES {
                    images.push(image.clone());
                } else {
                    left_out = true;
                }
            }
        }
        let mut parts = Vec::new();
        if !typed.is_empty() {
            parts.push(typed);
        }
        if !links.is_empty() {
            parts.push(links.join("\n"));
        }
        if left_out {
            parts.push(format!("Only the first {MAX_PASTED_IMAGES} images are attached; open the others with file_read."));
        }
        (parts.join("\n\n"), images)
    }

    fn draft_model_sees_images(&self, target: AttachTarget) -> bool {
        let find = |m: &ModelRef| self.models.iter().find(|c| c.provider == m.provider && c.id == m.id).cloned();
        let model = match target {
            AttachTarget::Composer => self.effective_model(),
            AttachTarget::NewTab => self
                .pending_model
                .as_ref()
                .and_then(find)
                .or_else(|| self.new_tab_agent().and_then(|a| a.model.as_ref()).and_then(find))
                .or_else(|| self.effective_model()),
        };
        // Until the models are known, send the picture: Pim has the last word on what a model takes.
        model.is_none_or(|m| m.images)
    }
}

/// Reads a file, saves it under a free name in [`UPLOADS`], and gives its path and, for a picture, its inline form.
fn save_upload(client: &Client, lock: &Mutex<()>, local: &FileHandle, name: &str) -> Result<(String, Option<(String, String)>), Error> {
    let mut bytes = Vec::new();
    local.reader().and_then(|r| r.take(MAX_FILE_BYTES + 1).read_to_end(&mut bytes)).map_err(|e| Error::Store(format!("the file could not be read: {e}")))?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(Error::Store("it is too large: at most 25 MB.".into()));
    }
    let image = inline_image(&bytes);
    let _one_at_a_time = lock.lock().unwrap_or_else(PoisonError::into_inner);
    let mut taken: HashSet<String> = match client.list_files(UPLOADS) {
        Ok(listing) => listing.entries.into_iter().map(|e| e.name).collect(),
        Err(Error::Status { status: 404, .. }) => HashSet::new(),
        Err(e) => return Err(e),
    };
    let name = sanitize(name);
    let mut attempts = 0;
    loop {
        let free = free_name(&name, &taken);
        let path = format!("{UPLOADS}/{free}");
        match client.write_file_bytes(&path, &bytes, None, true) {
            Ok(_) => return Ok((path, image)),
            // Written by someone else since the listing: nothing is replaced, the next name is tried.
            Err(Error::Conflict { .. }) if attempts < 20 => {
                attempts += 1;
                taken.insert(free);
            }
            Err(e) => return Err(e),
        }
    }
}

/// Characters that would end a Markdown link, or no name at all, give way.
fn sanitize(name: &str) -> String {
    let name: String = name.chars().map(|c| if c.is_control() || matches!(c, '<' | '>' | '[' | ']' | '\\') { '_' } else { c }).collect();
    if name.chars().all(|c| c == '.') { "file".into() } else { name }
}

/// `name`, or `name (2)`, `name (3)`… before its extension: the first that is not taken.
fn free_name(name: &str, taken: &HashSet<String>) -> String {
    let (stem, extension) = match name.rfind('.') {
        Some(dot) if dot > 0 => name.split_at(dot),
        _ => (name, ""),
    };
    let mut free = name.to_string();
    let mut n = 2;
    while taken.contains(&free) {
        free = format!("{stem} ({n}){extension}");
        n += 1;
    }
    free
}

/// A PNG, JPEG, WebP or GIF as a model takes it: as it is when small enough, else shrunk and sent as a JPEG. `None` for
/// any other file, and for a picture that cannot be decoded safely.
fn inline_image(bytes: &[u8]) -> Option<(String, String)> {
    let mime = match image::guess_format(bytes).ok()? {
        ImageFormat::Png => "image/png",
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::WebP => "image/webp",
        ImageFormat::Gif => "image/gif",
        _ => return None,
    };
    let mut reader = image::ImageReader::new(Cursor::new(bytes)).with_guessed_format().ok()?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(MAX_DECODED_BYTES);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().ok()?;
    if decoder.total_bytes() > MAX_DECODED_BYTES {
        return None;
    }
    let orientation = decoder.orientation().ok();
    let mut decoded = DynamicImage::from_decoder(decoder).ok()?;
    let longest = decoded.width().max(decoded.height());
    if longest == 0 {
        return None;
    }
    let encode = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
    if longest <= MAX_EDGE && bytes.len() <= MAX_SENT_BYTES {
        return Some((encode(bytes), mime.into()));
    }
    // Re-encoding drops the file's own orientation tag, so it is applied to the pixels.
    if let Some(orientation) = orientation {
        decoded.apply_orientation(orientation);
    }
    let mut scale = (MAX_EDGE as f32 / longest as f32).min(1.0);
    loop {
        let jpeg = jpeg_at(&decoded, scale)?;
        scale *= 0.75;
        if jpeg.len() <= MAX_SENT_BYTES || scale <= 0.05 {
            return Some((encode(&jpeg), "image/jpeg".into()));
        }
    }
}

fn jpeg_at(picture: &DynamicImage, scale: f32) -> Option<Vec<u8>> {
    let side = |v: u32| ((v as f32 * scale).round() as u32).max(1);
    let small = picture.resize_exact(side(picture.width()), side(picture.height()), image::imageops::FilterType::Triangle).to_rgba8();
    // JPEG has no transparency: what was clear becomes white, not black.
    let flat = image::RgbImage::from_fn(small.width(), small.height(), |x, y| {
        let [r, g, b, a] = small.get_pixel(x, y).0;
        let over = |c: u8| ((u32::from(c) * u32::from(a) + 255 * u32::from(255 - a)) / 255) as u8;
        image::Rgb([over(r), over(g), over(b)])
    });
    let mut out = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 85).encode_image(&flat).ok()?;
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_made_safe_for_a_link_and_never_replace_a_file() {
        assert_eq!(sanitize("a<b>[c]\\d\n.pdf"), "a_b__c__d_.pdf");
        assert_eq!(sanitize(".."), "file");
        assert_eq!(sanitize(""), "file");
        let taken: HashSet<String> = ["cv.pdf", "cv (2).pdf", ".env", "notes"].map(String::from).into();
        assert_eq!(free_name("cv.pdf", &taken), "cv (3).pdf");
        assert_eq!(free_name(".env", &taken), ".env (2)");
        assert_eq!(free_name("notes", &taken), "notes (2)");
        assert_eq!(free_name("new.txt", &taken), "new.txt");
    }

    #[test]
    fn a_large_picture_is_shrunk_and_other_files_are_not_pictures() {
        let mut png = Cursor::new(Vec::new());
        image::RgbaImage::from_pixel(4000, 100, image::Rgba([0, 0, 0, 0])).write_to(&mut png, ImageFormat::Png).unwrap();
        let (data, mime) = inline_image(png.get_ref()).unwrap();
        assert_eq!(mime, "image/jpeg");
        let sent = image::load_from_memory(&base64::engine::general_purpose::STANDARD.decode(data).unwrap()).unwrap();
        assert_eq!((sent.width(), sent.height()), (1568, 39));
        assert!(sent.to_rgb8().get_pixel(10, 10).0.iter().all(|c| *c > 250), "clear became white");
        assert_eq!(inline_image(b"%PDF-1.7"), None);
        assert_eq!(inline_image(b"\x89PNG\r\n\x1a\nbroken"), None);
    }
}
