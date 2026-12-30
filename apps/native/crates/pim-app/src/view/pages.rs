//! Full-width Apple macOS Sequoia tool pages: Outpost, Files, and Settings.

use pim_client::live::LiveStatus;
use pim_client::model::{FileKind, Outpost};
use rune::{Color, El, ScrollSpec, col, el, row, spacer, text, text_input};

use crate::hub::Creating;
use crate::state::{Loadable, Pim};
use crate::theme::{Appearance, Tokens};
#[cfg(not(mobile))]
use crate::view::outpost;
use crate::widgets::*;

/// A page's calm Apple frame below the unified icon-only toolbar.
pub(super) fn page(_s: &Pim, t: &Tokens, title: &str, trailing: Option<El>, body: El) -> El {
    // The compact app bar carries no title, so a phone's page heads itself large.
    let pad = if t.phone { 16.0 } else { 24.0 };
    let heading = text(title.to_string()).font(t.title_font(if t.phone { 700.0 } else { 600.0 })).color(t.foreground);
    // A long title, such as a coding thread's task, is cut to the phone's width.
    let heading = if t.phone { heading.truncate().shrink() } else { heading };
    let mut head = row().w_full().h(if t.phone { 60.0 } else { 48.0 }).px(pad).gap(10.0).center_y().child(heading).child(spacer());
    if let Some(trailing) = trailing {
        head = head.child(trailing);
    }
    col()
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .child(row().w_full().justify_center().child(col().w_full().max_w(720.0).pb(32.0).child(head).child(col().w_full().px(pad).gap(12.0).child(body))))
}

pub(super) fn row_card(t: &Tokens) -> El {
    row().w_full().px(16.0).py(12.0).radius(12.0).continuous_corners().gap(12.0).center_y().fill(t.surface).border(1.0, t.border)
}

pub(super) fn note(loadable_error: &Option<String>, t: &Tokens) -> El {
    match loadable_error {
        Some(e) => text(e.clone()).font(t.meta_font(400.0)).color(t.destructive).wrap(),
        None => el().size(0.0, 0.0),
    }
}

pub fn outposts(s: &Pim, t: &Tokens) -> El {
    let refresh = ghost("outposts-refresh", "Refresh", t, |s| s.load_outposts());
    let mine = s.this_outpost_id().map(str::to_string);
    let mut body = col().w_full().gap(12.0);
    #[cfg(not(mobile))]
    if !s.mobile {
        body = body
            .child(
                meta(
                    "A computer you enable here can be used by your agents to run commands, work with files and browse. Nothing runs unless it is on.",
                    t.muted_foreground,
                )
                .wrap(),
            )
            .child(outpost::this_computer(s, t))
            .child(el().h(4.0));
    }
    body = body.child(meta(if s.mobile { "Your computers" } else { "Your other computers" }, t.muted_foreground));
    body = body.child(note(&s.outposts.error, t));
    let others: Vec<&Outpost> = s.outposts.data.iter().flatten().filter(|o| Some(&o.id) != mine.as_ref()).collect();
    match &s.outposts {
        Loadable { data: None, loading: true, .. } => body = body.child(meta("Loading…", t.muted_foreground)),
        Loadable { data: Some(_), .. } if others.is_empty() => body = body.child(meta("No other computers paired", t.muted_foreground)),
        Loadable { data: Some(_), .. } => {
            for o in others {
                body = body.child(outpost_row(o, s.now(), t));
            }
        }
        _ => {}
    }
    page(s, t, "Outpost", Some(refresh), body)
}

fn outpost_row(o: &Outpost, now: i64, t: &Tokens) -> El {
    let seen = match (o.online, o.last_seen_at) {
        (true, _) => "Online".to_string(),
        (false, Some(at)) => format!("Seen {} ago", ago(now, at)),
        (false, None) => "Never connected".to_string(),
    };
    row_card(t).key(format!("outpost-{}", o.id)).child(dot(8.0, if o.online { t.success } else { t.muted_foreground })).child(
        col()
            .grow(1.0)
            .min_w(0.0)
            .gap(2.0)
            .child(text(o.name.clone()).font(t.body_font(500.0)).color(t.foreground).truncate().shrink())
            .child(meta(&format!("{} · {seen}", o.machine.clone().unwrap_or_else(|| "unknown machine".into())), t.muted_foreground)),
    )
}

/// The folder being browsed: search, make a file or a folder, path crumbs, and entries.
pub fn file_list(s: &Pim, t: &Tokens) -> El {
    let dir = &s.canvas.dir;
    let searching = !s.files_ui.search.text.trim().is_empty();
    let mut list = col().w_full().gap(4.0).child(file_tools(s, t));
    let mut crumbs = row().w_full().h(30.0).gap(4.0).center_y().child(text(dir.clone()).font(t.meta_font(400.0)).color(t.muted_foreground).truncate().shrink());
    if dir != pim_client::model::FILES_ROOT {
        let parent =
            dir.rsplit_once('/').map(|(p, _)| if p.is_empty() { "/workspace".to_string() } else { p.to_string() }).unwrap_or_else(|| "/workspace".into());
        crumbs = crumbs.child(spacer()).child(ghost("files-up", "Up", t, move |s| s.open_dir(&parent)));
    }
    list = list.child(crumbs);
    if searching {
        let results = &s.files_ui.results;
        list = list.child(note(&results.error, t));
        match results {
            Loadable { data: None, error: None, .. } => list = list.child(meta("Searching…", t.muted_foreground)),
            Loadable { data: Some(found), .. } if found.is_empty() => list = list.child(meta("Nothing found", t.muted_foreground)),
            Loadable { data: Some(found), .. } => {
                for entry in found {
                    list = list.child(file_row(s, entry, t, true));
                }
            }
            _ => {}
        }
        return list;
    }
    list = list.child(note(&s.canvas.entries.error, t));
    match &s.canvas.entries {
        Loadable { data: None, loading: true, .. } => list = list.child(meta("Loading…", t.muted_foreground)),
        Loadable { data: Some(entries), .. } if entries.iter().all(|e| e.name == pim_client::api::KEEP_FILE) => {
            list = list.child(meta("No files here", t.muted_foreground))
        }
        Loadable { data: Some(entries), .. } => {
            let mut sorted: Vec<_> = entries.iter().filter(|e| e.name != pim_client::api::KEEP_FILE).collect();
            sorted.sort_by(|a, b| (a.kind == FileKind::File).cmp(&(b.kind == FileKind::File)).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
            for entry in sorted {
                list = list.child(file_row(s, entry, t, false));
            }
        }
        _ => {}
    }
    list
}

fn file_tools(s: &Pim, t: &Tokens) -> El {
    let search = text_input(&s.files_ui.search, t.body_font(400.0))
        .key("files-search")
        .label("Search files")
        .placeholder("Search files", t.muted_foreground)
        .color(t.foreground)
        .grow(1.0)
        .on_edit(|s: &mut Pim| &mut s.files_ui.search);
    let mut tools = col().w_full().gap(8.0).pb(4.0).child(
        row()
            .w_full()
            .h(if t.phone { 46.0 } else { 36.0 })
            .px(if t.phone { 16.0 } else { 12.0 })
            .radius(if t.phone { 23.0 } else { 10.0 })
            .continuous_corners()
            .gap(8.0)
            .center_y()
            .fill(t.surface)
            .border(1.0, t.input)
            .child(icon_el(LucideIcon::Search, 14.5, t.muted_foreground))
            .child(search),
    );
    match s.files_ui.creating {
        None => {
            tools = tools.child(row().w_full().gap(8.0).child(pill("files-new-file", "New file", t, |s| s.begin_create(Creating::File))).child(pill(
                "files-new-folder",
                "New folder",
                t,
                |s| s.begin_create(Creating::Folder),
            )))
        }
        Some(what) => {
            let name = text_input(&s.files_ui.name, t.body_font(400.0))
                .key("files-name")
                .label(if what == Creating::File { "File name" } else { "Folder name" })
                .placeholder(if what == Creating::File { "notes.md" } else { "Folder name" }, t.muted_foreground)
                .color(t.foreground)
                .grow(1.0)
                .on_edit(|s: &mut Pim| &mut s.files_ui.name)
                .on_submit(|s: &mut Pim, _| s.finish_create());
            tools = tools.child(
                row()
                    .w_full()
                    .gap(6.0)
                    .center_y()
                    .child(row().grow(1.0).h(t.control(34.0)).px(10.0).radius(10.0).center_y().fill(t.surface).border(1.0, t.input).child(name))
                    .child(pill("files-create", "Create", t, |s| s.finish_create()))
                    .child(pill("files-create-cancel", "Cancel", t, |s| s.files_ui.creating = None)),
            );
        }
    }
    tools
}

fn file_row(s: &Pim, entry: &pim_client::model::FileEntry, t: &Tokens, show_path: bool) -> El {
    let path = entry.path.clone();
    let is_dir = entry.kind == FileKind::Directory;
    let confirming = s.files_ui.confirm_delete.as_deref() == Some(entry.path.as_str());
    let mut sub = col().grow(1.0).min_w(0.0).child(text(entry.name.clone()).font(t.body_font(400.0)).color(t.foreground).truncate().shrink());
    if show_path {
        sub = sub.child(meta(&entry.path, t.muted_foreground).truncate().shrink());
    }
    let open = row()
        .key(format!("file-{}", entry.path))
        .grow(1.0)
        .min_w(0.0)
        .h(if t.phone {
            54.0
        } else if show_path {
            46.0
        } else {
            38.0
        })
        .px(if t.phone { 14.0 } else { 12.0 })
        .radius(if t.phone { 14.0 } else { 10.0 })
        .continuous_corners()
        .gap(10.0)
        .center_y()
        .role("button")
        // A button's label is all a screen reader is given of it, so it says what the row shows.
        .label(match (is_dir, show_path) {
            (true, false) => format!("{}, folder", entry.name),
            (true, true) => format!("{}, folder, {}", entry.name, entry.path),
            (false, false) => format!("{}, {}", entry.name, human_size(entry.size)),
            (false, true) => format!("{}, {}, {}", entry.name, human_size(entry.size), entry.path),
        })
        .focusable(true)
        .fill(t.surface)
        .border(1.0, t.border)
        .hover_fill(t.muted)
        .child(icon_el(if is_dir { LucideIcon::Folder } else { LucideIcon::FileText }, 16.0, if is_dir { t.primary } else { t.muted_foreground }))
        .child(sub)
        .child(if is_dir { el().size(0.0, 0.0) } else { meta(&human_size(entry.size), t.muted_foreground) })
        .on_press({
            let path = path.clone();
            move |s: &mut Pim| if is_dir { s.open_dir(&path) } else { s.open_file(&path) }
        });
    let actions: El = if confirming {
        let delete = path.clone();
        row().gap(4.0).child(ghost(&format!("file-delete-cancel-{path}"), "Keep", t, |s| s.files_ui.confirm_delete = None)).child(ghost(
            &format!("file-delete-confirm-{path}"),
            "Delete",
            t,
            move |s| s.delete_path(&delete),
        ))
    } else {
        let ask = path.clone();
        // A bare × by every row reads as "close" under a thumb; the bin says what it does.
        let icon = if t.phone { LucideIcon::Trash2 } else { LucideIcon::X };
        icon_button(&format!("file-delete-{path}"), icon, &format!("Delete {}", entry.name), t, move |s| s.files_ui.confirm_delete = Some(ask.clone()))
    };
    row().w_full().gap(4.0).center_y().child(open).child(actions)
}

fn human_size(bytes: u64) -> String {
    match bytes {
        0..=999 => format!("{bytes} B"),
        1000..=999_999 => format!("{:.1} KB", bytes as f64 / 1000.0),
        _ => format!("{:.1} MB", bytes as f64 / 1_000_000.0),
    }
}

pub fn files(s: &Pim, t: &Tokens) -> El {
    let refresh = ghost("files-refresh", "Refresh", t, |s| s.load_files());
    page(
        s,
        t,
        "Files",
        Some(refresh),
        col()
            .w_full()
            .gap(8.0)
            .child(meta("Your Pim files, which you and your agents share. Open any file to view or edit it full-bleed.", t.muted_foreground).wrap())
            .child(file_list(s, t)),
    )
}

fn card(title: &str, t: &Tokens, rows: Vec<El>) -> El {
    let mut card = col()
        .w_full()
        .radius(if t.phone { 18.0 } else { 14.0 })
        .continuous_corners()
        .fill(t.surface)
        .border(1.0, t.border)
        .child(row().w_full().px(16.0).h(if t.phone { 40.0 } else { 36.0 }).center_y().child(meta(title, t.muted_foreground)));
    for r in rows {
        card = card.child(hairline_h(t)).child(r);
    }
    card
}

fn setting_row(label: &str, value: El, t: &Tokens) -> El {
    // A value too wide for a phone goes under its label.
    row()
        .w_full()
        .flex_wrap()
        .min_h(if t.phone { 56.0 } else { 48.0 })
        .px(16.0)
        .py(8.0)
        .gap(12.0)
        .center_y()
        .child(text(label.to_string()).font(t.body_font(400.0)).color(t.foreground))
        .child(spacer())
        .child(value)
}

pub fn settings(s: &Pim, t: &Tokens) -> El {
    let choice = |key: &str, label: &str, appearance: Appearance| {
        let selected = s.prefs.appearance == appearance;
        let segment = row()
            .key(key.to_string())
            .h(t.control(30.0))
            .px(14.0)
            .radius(t.control(30.0) / 2.0)
            .center();
        // On a phone the two share the card's width.
        let segment = if t.phone { segment.w(0.0).grow(1.0) } else { segment };
        segment
            .role("radio")
            .label(label.to_string())
            .checked(selected)
            .focusable(true)
            .fill(if selected { t.primary.alpha(if t.dark { 0.22 } else { 0.14 }) } else { Color::TRANSPARENT })
            .border(1.0, if selected { t.primary } else { t.border })
            .hover_fill(t.muted)
            .child(text(label.to_string()).font(t.meta_font(500.0)).color(if selected { t.primary } else { t.muted_foreground }))
            .on_press(move |s: &mut Pim| s.set_global_appearance(appearance))
    };
    let themes = |row: El| {
        row.gap(8.0)
            .child(choice("theme-light", if t.phone { "Light" } else { Appearance::Light.label() }, Appearance::Light))
            .child(choice("theme-dark", if t.phone { "Dark" } else { Appearance::Dark.label() }, Appearance::Dark))
    };
    let theme_row = if t.phone { themes(row().w_full().padding(12.0)) } else { setting_row("Theme", themes(row().flex_wrap()), t) };
    let appearance = card("Appearance", t, vec![theme_row]);
    let status = match s.status {
        LiveStatus::Live => "Connected",
        LiveStatus::Syncing => "Syncing",
        LiveStatus::Offline => "Offline",
    };
    let signout: El = if s.confirm_sign_out {
        row().gap(8.0).child(pill("signout-cancel", "Cancel", t, |s| s.confirm_sign_out = false)).child(pill("signout-confirm", "Disconnect", t, |s| {
            s.confirm_sign_out = false;
            s.sign_out(None);
        }))
    } else {
        pill("signout", "Disconnect", t, |s| s.confirm_sign_out = true)
    };
    let account = card(
        "Account",
        t,
        vec![
            setting_row("Signed in as", meta(&s.account.as_ref().map(|a| a.display_name()).unwrap_or_else(|| "…".into()), t.muted_foreground), t),
            setting_row("Server", meta(s.prefs.server.as_deref().unwrap_or(""), t.muted_foreground), t),
            setting_row("Connection", meta(status, t.muted_foreground), t),
            setting_row(if s.mobile { "Disconnect this phone" } else { "Disconnect this computer" }, signout, t),
        ],
    );
    let toggle = |key: &str, label: &str, on: bool, f: fn(&mut Pim)| {
        row()
            .key(key.to_string())
            .h(30.0)
            .px(14.0)
            .radius(15.0)
            .center()
            .role("switch")
            .label(label.to_string())
            .checked(on)
            .focusable(true)
            .fill(if on { t.primary.alpha(if t.dark { 0.22 } else { 0.14 }) } else { Color::TRANSPARENT })
            .border(1.0, if on { t.primary } else { t.border })
            .hover_fill(t.muted)
            .child(text(crate::hub::on_off(on).to_string()).font(t.meta_font(500.0)).color(if on { t.primary } else { t.muted_foreground }))
            .on_press(move |s: &mut Pim| f(s))
    };
    let mut desktop_rows = vec![setting_row(
        "Keep running in background when window closes",
        toggle("setting-keep-outpost", "Keep running in background when window closes", s.prefs.keep_outpost_running, |s| {
            s.set_keep_outpost_running(!s.prefs.keep_outpost_running)
        }),
        t,
    )];
    if cfg!(target_os = "macos") {
        desktop_rows.push(setting_row(
            "Start in background at login",
            toggle("setting-launch-at-login", "Start in background at login", s.launch_at_login, |s| s.set_launch_at_login(!s.launch_at_login)),
            t,
        ));
    }
    desktop_rows.push(setting_row(
        "Desktop notifications",
        row().items_center().gap(8.0).child(ghost("setting-test-notification", "Send test", t, |s| s.send_test_notification())).child(toggle(
            "setting-notifications",
            "Desktop notifications",
            s.prefs.notifications,
            |s| s.set_notifications(!s.prefs.notifications),
        )),
        t,
    ));
    let desktop = card("Desktop", t, desktop_rows);
    let keys = card(
        "Keyboard shortcuts",
        t,
        [("Toggle sidebar", shortcut("B")), ("New chat", shortcut("N")), ("Command palette", shortcut("K")), ("Settings", shortcut(","))]
            .iter()
            .map(|(what, key)| setting_row(what, meta(key, t.muted_foreground), t))
            .collect(),
    );
    // A phone keeps nothing running in the background, posts no notifications yet and has no shortcuts.
    let mut cards = col().w_full().gap(16.0).child(appearance);
    if !s.mobile {
        cards = cards.child(desktop);
    }
    cards = cards.child(account);
    if !s.mobile {
        cards = cards.child(keys);
    }
    page(s, t, "Settings", None, cards)
}
