//! The Coding page: the list of threads, and a workspace for the one that is open: its state, branch and pull request,
//! what it said and did, what it changed, how its checks went, and the controls to steer it, stop it or start another.

use pim_client::model::{CodingDetail, CodingThread, FileChange};
use pim_client::transcript::{Item, build_transcript};
use rune::{El, col, el, row, spacer, text, text_input};
use rune_kit::{ControlSize, Kit, Markdown, Select, SelectOption};

use crate::hub::{StartForm, ThreadAction};
use crate::mascot::{is_claude_code, mascot_el};
use crate::state::{Loadable, Menu, Pim};
use crate::theme::Tokens;
use crate::view::chat::markdown_style;
use crate::view::pages::{note, page, row_card};
use crate::view::subscriptions::{delta_line, quota_bars, subscriptions};
use crate::widgets::*;

/// How many of a thread's latest lines the page draws.
const TRANSCRIPT_LINES: usize = 40;

pub fn coding(s: &Pim, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    if let Some(form) = &s.coding_ui.form {
        return start_form(s, form, t, k, layer);
    }
    if s.coding_ui.selected.is_some() {
        return workspace(s, t, k);
    }
    let trailing = row()
        .gap(6.0)
        .child(ghost("coding-refresh", "Refresh", t, |s| {
            s.load_coding();
            s.load_vault();
        }))
        .child(pill("coding-new", "New thread", t, |s| s.new_thread_form()));
    let archived = s.coding_archived;
    let list = if archived { &s.coding_archive } else { &s.coding };
    let threads_header = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(meta("Threads", t.muted_foreground))
        .child(spacer())
        .child(filter("coding-filter-active", "Active", !archived, t, |s| s.show_archived_threads(false)))
        .child(filter("coding-filter-archived", "Archived", archived, t, |s| s.show_archived_threads(true)));
    let mut body = col().w_full().gap(10.0).child(subscriptions(s, t)).child(threads_header).child(note(&list.error, t));
    match list {
        Loadable { data: None, loading: true, .. } => body = body.child(meta("Loading…", t.muted_foreground)),
        Loadable { data: Some(list), .. } if list.is_empty() => {
            body = body.child(meta(if archived { "No archived threads" } else { "No coding threads yet" }, t.muted_foreground))
        }
        Loadable { data: Some(list), .. } => {
            for thread in list {
                body = body.child(thread_row(thread, t));
            }
        }
        _ => {}
    }
    page(s, t, "Coding", Some(trailing), body)
}

fn filter(key: &str, label: &str, on: bool, t: &Tokens, on_press: impl Fn(&mut Pim) + 'static) -> El {
    row()
        .key(key.to_string())
        .h(26.0)
        .px(10.0)
        .radius(13.0)
        .center()
        .role("button")
        .label(label.to_string())
        .checked(on)
        .focusable(true)
        .fill(if on { t.secondary } else { rune::Color::TRANSPARENT })
        .hover_fill(t.secondary)
        .child(text(label.to_string()).font(font(META, 500.0)).color(if on { t.foreground } else { t.muted_foreground }))
        .on_press(on_press)
}

fn thread_row(c: &CodingThread, t: &Tokens) -> El {
    let id = c.id.clone();
    let claude = is_claude_code(c.harness.as_deref());
    let mut row = row_card(t)
        .key(format!("thread-{}", c.id))
        .role("button")
        .label(c.task.clone())
        .focusable(true)
        .hover_fill(t.secondary)
        .child(if claude {
            mascot_el(&c.id, &c.state, 34.0)
        } else {
            dot(
                8.0,
                if c.has_unread() {
                    t.link
                } else if c.is_working() {
                    t.success
                } else {
                    t.muted_foreground
                },
            )
        })
        .child(
            col().grow(1.0).min_w(0.0).gap(2.0).child(text(c.task.clone()).font(font(BODY, 400.0)).color(t.foreground).truncate().shrink()).child(
                meta(&format!("{} · {} · {}", c.repo_name(), if c.branch.is_empty() { "no branch" } else { &c.branch }, c.state), t.muted_foreground)
                    .truncate()
                    .shrink(),
            ),
        );
    if claude {
        // The mascot shows what the thread is doing, not whether it has been read.
        row = row.help(format!("Claude Code: {}", c.title()));
        if c.has_unread() {
            row = row.child(dot(8.0, t.link).key(format!("thread-unread-{}", c.id)));
        }
    } else if let Some(h) = &c.harness {
        row = row.child(tag(h, t));
    }
    row.on_press(move |s: &mut Pim| s.open_thread(&id))
}

fn workspace(s: &Pim, t: &Tokens, k: &Kit) -> El {
    let ui = &s.coding_ui;
    let mut body = col().key("coding-workspace").w_full().gap(14.0).child(note(&ui.detail.error, t));
    match &ui.detail {
        Loadable { data: None, loading: true, .. } => body = body.child(meta("Loading…", t.muted_foreground)),
        Loadable { data: Some(detail), .. } => {
            body = body.child(summary(s, detail, t));
            body = body.child(changes(s, t)).child(checks(s, t)).child(transcript(s, t, k));
            if detail.can_steer() {
                body = body.child(steer_box(s, detail, t));
            }
        }
        _ => {}
    }
    let trailing = row().gap(6.0).child(ghost("coding-reload", "Refresh", t, |s| s.reload_thread()));
    let title = ui.detail.data.as_ref().map(|d| pim_client::transcript::truncate(&d.task, 40)).unwrap_or_else(|| "Coding thread".into());
    page_with_back(s, t, &title, Some(trailing), body)
}

/// The page frame with a button back to the list.
fn page_with_back(s: &Pim, t: &Tokens, title: &str, trailing: Option<El>, body: El) -> El {
    let back = row().w_full().h(30.0).child(ghost("coding-back", "← All threads", t, |s| s.close_thread()));
    page(s, t, title, trailing, col().w_full().gap(8.0).child(back).child(body))
}

fn summary(s: &Pim, d: &CodingDetail, t: &Tokens) -> El {
    let state_color = match d.state.as_str() {
        "running" | "provisioning" | "queued" => t.success,
        "failed" => t.destructive,
        "waiting_input" => t.agent(Some("amber")),
        _ => t.muted_foreground,
    };
    let mut card = col().key("coding-summary").w_full().px(16.0).py(14.0).gap(8.0).radius(12.0).border(1.0, t.border);
    let claude = is_claude_code(d.harness.as_deref());
    let task = text(d.task.clone()).font(font(BODY, 500.0)).color(t.foreground).wrap().selectable(true);
    let mut line = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(dot(8.0, state_color))
        .child(text(d.state_label().to_string()).key("coding-state").font(font(META, 500.0)).color(state_color));
    if let Some(h) = d.harness.as_ref().filter(|_| !claude) {
        line = line.child(tag(h, t));
    }
    if let Some(q) = &d.queue {
        line = line.child(meta(&format!("Place {} in the queue", q.position), t.muted_foreground));
    }
    card = if claude {
        let hero = mascot_el(&d.id, &d.state, 52.0).help("Claude Code");
        card.child(row().w_full().gap(12.0).center_y().child(hero).child(col().grow(1.0).min_w(0.0).gap(6.0).child(task).child(line)))
    } else {
        card.child(task).child(line)
    };
    card = card.child(
        meta(&format!("{} · {}", d.repo_name(), if d.repo.branch.is_empty() { "no branch yet" } else { &d.repo.branch }), t.muted_foreground)
            .key("coding-branch"),
    );
    if let Some(detail) = &d.state_detail {
        card = card.child(text(detail.clone()).font(font(META, 400.0)).color(t.destructive).wrap());
    }
    if let Some(pr) = &d.pull_request {
        let url = pr.url.clone();
        let safe = crate::ui_host::safe_https_url(&url).is_some();
        let label = format!("Pull request #{}", pr.number);
        let button = row()
            .key("coding-pr")
            .h(30.0)
            .px(12.0)
            .radius(15.0)
            .gap(6.0)
            .center_y()
            .role("link")
            .label(label.clone())
            .help(url.clone())
            .fill(t.secondary)
            .child(icon_el(LucideIcon::Code2, 14.5, t.link))
            .child(text(label).font(font(META, 500.0)).color(t.link));
        card = card.child(row().child(if safe {
            button.focusable(true).hover_fill(t.muted).on_press(move |s: &mut Pim| s.pending_open = Some(url.clone()))
        } else {
            button
        }));
    } else if let Some(c) = &d.checkpoint {
        card = card.child(meta(
            &format!("Unpushed commit {}: {}", c.sha.chars().take(7).collect::<String>(), pim_client::transcript::truncate(&c.message, 60)),
            t.muted_foreground,
        ));
    }
    if let Some(spent) = d.spent_usd.filter(|c| *c > 0.0) {
        let budget = d.budget_usd.map(|b| format!(" of ${b:.2}")).unwrap_or_default();
        card = card.child(meta(&format!("Spent ${spent:.2}{budget}"), t.muted_foreground));
    }
    if let Some(quota) = d.quota.as_ref().filter(|q| !q.buckets.is_empty()) {
        card = card.child(quota_bars(s, "thread", quota, t));
    }
    if let Some(line) = d.last_quota_delta.as_ref().and_then(|delta| delta_line(delta, d.quota.as_ref())) {
        card = card.child(meta(&line, t.muted_foreground).wrap().key("coding-quota-delta"));
    }
    card.child(controls(s, d, t))
}

/// Stop, cancel, archive and discard, each where the thread's state allows it. The last three ask first.
fn controls(s: &Pim, d: &CodingDetail, t: &Tokens) -> El {
    let mut out = row().gap(8.0).center_y();
    if d.is_active() {
        out = out.child(pill("coding-stop", if s.coding_ui.acting { "Stopping…" } else { "Stop" }, t, |s| s.interrupt_thread()));
    }
    let ask = |key: &str, label: &str, sure: &str, action: ThreadAction, row_: El| {
        let pressed = s.coding_ui.confirm == Some(action);
        row_.child(pill(key, if pressed { sure } else { label }, t, move |s| s.end_thread(action)))
    };
    if d.state == "queued" {
        out = ask("coding-cancel", "Cancel", "Really cancel?", ThreadAction::Cancel, out);
    }
    if d.state != "archived" {
        out = ask("coding-archive", "Archive", "Really archive?", ThreadAction::Archive, out);
    }
    if d.workspace_retained() {
        out = ask("coding-discard", "Discard workspace", "Delete its files?", ThreadAction::Discard, out);
    }
    out
}

fn section(key: &str, title: &str, t: &Tokens, rows: Vec<El>) -> El {
    let mut out = col().key(key.to_string()).w_full().gap(4.0).child(meta(title, t.muted_foreground));
    for r in rows {
        out = out.child(r);
    }
    out
}

fn changes(s: &Pim, t: &Tokens) -> El {
    let rows: Vec<El> = match &s.coding_ui.diff {
        Loadable { data: None, loading: true, .. } => vec![meta("Loading…", t.muted_foreground)],
        Loadable { data: Some(diff), .. } => {
            let files: Vec<FileChange> = diff.files();
            if files.is_empty() {
                vec![meta("No changes yet", t.muted_foreground)]
            } else {
                let mut rows: Vec<El> = files.iter().enumerate().map(|(n, f)| file_change(n, f, t)).collect();
                let (added, removed): (usize, usize) = files.iter().fold((0, 0), |a, f| (a.0 + f.added, a.1 + f.removed));
                rows.push(
                    meta(
                        &format!(
                            "{} file{} · +{added} −{removed}{}",
                            files.len(),
                            if files.len() == 1 { "" } else { "s" },
                            if diff.truncated { " · diff cut short" } else { "" }
                        ),
                        t.muted_foreground,
                    )
                    .key("coding-diff-total"),
                );
                rows
            }
        }
        _ => vec![],
    };
    section("coding-changes", "Changes", t, rows)
}

fn file_change(n: usize, f: &FileChange, t: &Tokens) -> El {
    row()
        .key(format!("coding-file-{n}"))
        .w_full()
        .h(26.0)
        .gap(8.0)
        .center_y()
        .child(icon_el(LucideIcon::FileText, 14.5, t.muted_foreground))
        .child(text(f.path.clone()).font(font(META, 400.0).mono()).color(t.foreground).truncate().shrink())
        .child(spacer())
        .child(text(format!("+{}", f.added)).font(font(META, 400.0)).color(t.success))
        .child(text(format!("−{}", f.removed)).font(font(META, 400.0)).color(t.destructive))
}

fn checks(s: &Pim, t: &Tokens) -> El {
    let rows: Vec<El> = match &s.coding_ui.checks {
        Loadable { data: None, loading: true, .. } => vec![meta("Loading…", t.muted_foreground)],
        Loadable { data: Some(runs), .. } if runs.is_empty() => vec![meta("No checks run yet", t.muted_foreground)],
        Loadable { data: Some(runs), .. } => runs
            .iter()
            .enumerate()
            .map(|(n, c)| {
                row()
                    .key(format!("coding-check-{n}"))
                    .w_full()
                    .h(26.0)
                    .gap(8.0)
                    .center_y()
                    .child(dot(8.0, if c.passed() { t.success } else { t.destructive }))
                    .child(text(c.command.clone()).font(font(META, 400.0).mono()).color(t.foreground).truncate().shrink())
                    .child(spacer())
                    .child(meta(
                        if c.passed() {
                            "Passed"
                        } else if c.timed_out {
                            "Timed out"
                        } else {
                            "Failed"
                        },
                        t.muted_foreground,
                    ))
            })
            .collect(),
        _ => vec![],
    };
    section("coding-checks", "Checks", t, rows)
}

fn transcript(s: &Pim, t: &Tokens, k: &Kit) -> El {
    let style = markdown_style(t, k);
    let mut rows: Vec<El> = Vec::new();
    match &s.coding_ui.transcript {
        Loadable { data: None, loading: true, .. } => rows.push(meta("Loading…", t.muted_foreground)),
        Loadable { data: Some(messages), .. } => {
            let items = build_transcript(messages, None, &[], false);
            let skip = items.len().saturating_sub(TRANSCRIPT_LINES);
            if skip > 0 {
                rows.push(meta(&format!("{skip} earlier lines not shown"), t.muted_foreground));
            }
            for item in items.iter().skip(skip) {
                rows.push(match item {
                    Item::User { id, text: body, .. } => col()
                        .key(format!("coding-user-{id}"))
                        .w_full()
                        .px(12.0)
                        .py(8.0)
                        .radius(12.0)
                        .fill(t.bubble)
                        .child(text(body.clone()).font(font(BODY, 400.0)).color(t.bubble_foreground).wrap().selectable(true)),
                    Item::Assistant { id, text: body, .. } => Markdown::new(body.clone()).key(format!("coding-agent-{id}")).selectable(true).render(&style),
                    Item::Activity { id, steps, .. } => {
                        meta(&format!("Used {} step{}", steps.len(), if steps.len() == 1 { "" } else { "s" }), t.muted_foreground).key(format!("coding-{id}"))
                    }
                    Item::System { id, text: line, .. } => meta(line, t.muted_foreground).wrap().key(format!("coding-system-{id}")),
                    Item::Queued { .. } => continue,
                });
            }
            if items.is_empty() {
                rows.push(meta("Nothing said yet", t.muted_foreground));
            }
        }
        _ => {}
    }
    let mut out = section("coding-transcript", "Conversation", t, vec![]);
    out = out.child(col().w_full().gap(10.0).children(rows));
    out
}

fn steer_box(s: &Pim, d: &CodingDetail, t: &Tokens) -> El {
    let ui = &s.coding_ui;
    let ready = !ui.steer.text.trim().is_empty() && !ui.acting;
    let input = text_input(&ui.steer, font(BODY, 400.0))
        .key("coding-steer")
        .label("Tell the thread something")
        .placeholder(if d.is_active() { "Steer the thread while it works" } else { "Give the thread another task" }, t.muted_foreground)
        .color(t.foreground)
        .w_full()
        .min_h(24.0)
        .max_h(160.0)
        .return_inserts_newline(true)
        .on_edit(|s: &mut Pim| &mut s.coding_ui.steer);
    col().key("coding-steer-box").w_full().px(14.0).pt(10.0).pb(8.0).gap(8.0).radius(14.0).border(1.0, t.input).child(input).child(
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(
                row()
                    .key("coding-interrupt-toggle")
                    .h(28.0)
                    .px(10.0)
                    .radius(14.0)
                    .center()
                    .role("switch")
                    .label("Interrupt first")
                    .checked(ui.interrupt)
                    .focusable(true)
                    .fill(if ui.interrupt { t.secondary } else { rune::Color::TRANSPARENT })
                    .border(1.0, t.border)
                    .child(text("Interrupt first".to_string()).font(font(META, 400.0)).color(if ui.interrupt { t.foreground } else { t.muted_foreground }))
                    .on_press(|s: &mut Pim| s.coding_ui.interrupt = !s.coding_ui.interrupt),
            )
            .child(spacer())
            .child(primary("coding-steer-send", if ui.acting { "Sending…" } else { "Send" }, t, ready, |s| s.steer_thread()).h(32.0).px(16.0)),
    )
}

fn start_form(s: &Pim, form: &StartForm, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let single = |key: &str, label: &str, placeholder: &str, value: &rune::TextEdit, f: fn(&mut Pim) -> &mut rune::TextEdit| {
        text_input(value, font(BODY, 400.0))
            .key(key.to_string())
            .label(label.to_string())
            .placeholder(placeholder.to_string(), t.muted_foreground)
            .color(t.foreground)
            .grow(1.0)
            .on_edit(f)
    };
    let repo =
        single("coding-repo", "Repository", "https://github.com/owner/name", &form.repo, |s| &mut s.coding_ui.form.as_mut().expect("the form is open").repo);
    let task = text_input(&form.task, font(BODY, 400.0))
        .key("coding-task")
        .label("Task")
        .placeholder("What should the thread do?", t.muted_foreground)
        .color(t.foreground)
        .w_full()
        .min_h(80.0)
        .max_h(220.0)
        .return_inserts_newline(true)
        .on_edit(|s: &mut Pim| &mut s.coding_ui.form.as_mut().expect("the form is open").task);
    let harnesses: Vec<SelectOption> =
        pim_client::model::START_HARNESSES.iter().map(|(id, name)| SelectOption::new(id.to_string(), name.to_string())).collect();
    let harness = Select::options("coding-harness", harnesses)
        .current(Some(&form.harness))
        .open(s.menu == Some(Menu::Harness))
        .control_size(ControlSize::Large)
        .on_toggle(|s: &mut Pim| s.toggle_menu(Menu::Harness))
        .on_close(|s: &mut Pim| s.menu = None)
        .on_choose(|s: &mut Pim, id: &str, _| {
            if let Some(form) = s.coding_ui.form.as_mut() {
                form.harness = id.to_string();
            }
            s.menu = None;
        })
        .build(k, layer)
        .label("Harness");
    let model: El = if form.harness == "pi" {
        let options: Vec<SelectOption> = s.models.iter().map(|m| SelectOption::new(format!("{}|{}", m.provider, m.id), m.display_name().to_string())).collect();
        let current = form.pi_model.as_ref().map(|m| format!("{}|{}", m.provider, m.id));
        Select::options("coding-model", options)
            .current(current.as_deref())
            .open(s.menu == Some(Menu::CodingModel))
            .control_size(ControlSize::Large)
            .on_toggle(|s: &mut Pim| s.toggle_menu(Menu::CodingModel))
            .on_close(|s: &mut Pim| s.menu = None)
            .on_choose(|s: &mut Pim, id: &str, _| {
                if let Some(form) = s.coding_ui.form.as_mut() {
                    form.pi_model = id.split_once('|').map(|(provider, id)| pim_client::model::ModelRef { provider: provider.into(), id: id.into() });
                }
                s.menu = None;
            })
            .build(k, layer)
            .label("Model")
    } else {
        let placeholder = if form.harness == "amp" { "provider/model" } else { "default" };
        row().w_full().h(40.0).px(12.0).radius(12.0).center_y().border(1.0, t.input).child(single(
            "coding-model-text",
            "Model",
            placeholder,
            &form.model,
            |s| &mut s.coding_ui.form.as_mut().expect("the form is open").model,
        ))
    };
    // Amp runs in its own orbs, so it has no destination to choose.
    let destination: El = if form.harness == "amp" {
        el().size(0.0, 0.0)
    } else {
        let mut options = vec![SelectOption::new("auto".to_string(), "Auto / Cloud".to_string())];
        options.extend(s.outposts.data.iter().flatten().map(|o| {
            SelectOption::new(o.id.clone(), if o.online { o.name.clone() } else { format!("{} (offline)", o.name) })
        }));
        let select = Select::options("coding-destination", options)
            .current(Some(form.outpost.as_deref().unwrap_or("auto")))
            .open(s.menu == Some(Menu::CodingDestination))
            .control_size(ControlSize::Large)
            .on_toggle(|s: &mut Pim| s.toggle_menu(Menu::CodingDestination))
            .on_close(|s: &mut Pim| s.menu = None)
            .on_choose(|s: &mut Pim, id: &str, _| {
                if let Some(form) = s.coding_ui.form.as_mut() {
                    form.outpost = (id != "auto").then(|| id.to_string());
                }
                s.menu = None;
            })
            .build(k, layer)
            .label("Destination");
        col().w_full().gap(6.0).child(meta("Destination", t.muted_foreground)).child(row().child(select))
    };
    let mut card = col()
        .key("coding-form")
        .w_full()
        .gap(12.0)
        .child(field("Repository", repo, t))
        .child(col().w_full().gap(6.0).child(meta("Harness", t.muted_foreground)).child(row().child(harness)))
        .child(col().w_full().gap(6.0).child(meta("Model", t.muted_foreground)).child(model))
        .child(destination)
        .child(
            col()
                .w_full()
                .gap(6.0)
                .child(meta("Task", t.muted_foreground))
                .child(col().w_full().px(12.0).py(10.0).radius(12.0).fill(t.background).border(1.0, t.input).child(task)),
        );
    if let Some(error) = &form.error {
        card = card.child(text(error.clone()).key("coding-form-error").font(font(META, 400.0)).color(t.destructive).wrap());
    }
    card =
        card.child(
            row()
                .gap(8.0)
                .child(primary("coding-start", if form.busy { "Starting…" } else { "Start thread" }, t, !form.busy, |s| s.start_thread()))
                .child(pill("coding-form-cancel", "Cancel", t, |s| s.coding_ui.form = None)),
        );
    page(s, t, "New coding thread", None, card)
}
