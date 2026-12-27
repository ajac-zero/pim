//! Native Rune renderer for Pim OpenUI v3 catalog (packages/ui-lang/src/catalog.ts).
//!
//! Uses openui-lang schema-driven parser/evaluator (openui_rune::Controller loaded with
//! pim_v3_library.json) for $state, reactive expressions, Query/Mutation, and @ actions,
//! and draws all 22 Pim v3 components directly in Rune matching Pim Web layout and styling.

use std::collections::HashMap;

use openui_lang::{Element, Plan, Value};
use openui_rune::{HostState, OpenUiState};
use rune::{Color, El, col, el as rune_el, row, text, text_input};
use rune_kit::{Kit, Slider as KitSlider};

use crate::state::Pim;
use crate::theme::Tokens;
use crate::widgets::{BODY, font};

/// Optional metadata parsed from leading @key: value comment pragmas in .openui files.
#[derive(Clone, Default, Debug)]
pub struct OpenUiMeta {
    pub title: Option<String>,
    pub subtitle: Option<String>,
    pub author: Option<String>,
    pub theme: Option<String>,
    pub banner: Option<String>,
}

pub fn parse_meta(source: &str) -> OpenUiMeta {
    let mut m = OpenUiMeta::default();
    for line in source.lines().take(24) {
        let trimmed = line.trim();
        let rest = trimmed
            .strip_prefix("//")
            .or_else(|| trimmed.strip_prefix('#'))
            .map(str::trim);
        let Some(rest) = rest else {
            if !trimmed.is_empty() {
                break;
            }
            continue;
        };
        if let Some((k, v)) = rest.strip_prefix('@').and_then(|r| r.split_once(':')) {
            let val = v.trim().to_string();
            if val.is_empty() {
                continue;
            }
            match k.trim().to_ascii_lowercase().as_str() {
                "title" => m.title = Some(val),
                "subtitle" | "description" => m.subtitle = Some(val),
                "author" | "agent" => m.author = Some(val),
                "theme" | "accent" => m.theme = Some(val.to_ascii_lowercase()),
                "banner" | "image" => m.banner = Some(val),
                _ => {}
            }
        }
    }
    m
}

pub fn theme_accent(theme: Option<&str>, fallback: Color) -> Color {
    match theme {
        Some("emerald") | Some("green") => Color::srgba(0x24C986FF),
        Some("amber") | Some("gold") | Some("orange") => Color::srgba(0xF2A62EFF),
        Some("violet") | Some("purple") | Some("indigo") => Color::srgba(0x9B74F5FF),
        Some("cyan") | Some("sky") | Some("teal") => Color::srgba(0x2ABCE0FF),
        Some("rose") | Some("pink") | Some("coral") => Color::srgba(0xEB5C85FF),
        _ => fallback,
    }
}

/// Render the live Pim v3 OpenUI document tree into a Rune El.
pub fn render(s: &Pim, max_w: f32, t: &Tokens, k: &Kit) -> El {
    let ui = s.openui_ref();
    let Some(root) = ui.controller.tree() else {
        return rune_el().size(1.0, 1.0);
    };
    let meta = s
        .canvas
        .file
        .as_ref()
        .map(|f| parse_meta(&f.saved))
        .unwrap_or_default();
    let accent = theme_accent(meta.theme.as_deref(), t.primary);
    let accent_fg = if matches!(meta.theme.as_deref(), Some("amber" | "gold" | "orange" | "emerald" | "green" | "cyan" | "sky")) {
        Color::srgba(0x0B0F14FF)
    } else {
        t.primary_foreground
    };
    let card_border = if meta.theme.is_some() {
        accent.alpha(0.24)
    } else {
        t.border
    };
    let mut ctx = Ctx { max_w, t, k, accent, accent_fg, card_border, form: None };
    let tree = render_node(root, ui, "root", &mut ctx);
    if let Some(banner_path) = meta.banner.as_deref() {
        let banner_h = 116.0f32;
        let banner_el = match s.images.get(banner_path.trim()) {
            Some(crate::images::Slot::Ready { pixels, .. }) => rune_el().pixels_fit(pixels, rune::SurfaceFit::Fill)
                .key(format!("openui-banner-{banner_path}"))
                .w_full()
                .h(banner_h)
                .radius(14.0)
                .border(1.0, accent.alpha(0.35)),
            _ => row()
                .key(format!("openui-banner-ph-{banner_path}"))
                .w_full()
                .h(banner_h)
                .radius(14.0)
                .fill(accent.alpha(0.10))
                .border(1.0, accent.alpha(0.25)),
        };
        return col().w_full().min_w(0.0).gap(14.0).child(banner_el).child(tree);
    }
    tree
}

struct Ctx<'a> {
    max_w: f32,
    t: &'a Tokens,
    k: &'a Kit,
    accent: Color,
    accent_fg: Color,
    card_border: Color,
    form: Option<String>,
}

fn gap_px(el: &Element, default: f32) -> f32 {
    match prop_str(el, "gap").as_str() {
        "none" => 0.0,
        "sm" => 8.0,
        "md" => 14.0,
        "lg" => 22.0,
        _ => default,
    }
}

fn eval_value(ui: &OpenUiState, v: &Value) -> Value {
    match v {
        Value::Bind(b) => ui.controller.state_value(b),
        other => other.clone(),
    }
}

fn val_to_string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::Bool(b) => if *b { "true".into() } else { "false".into() },
        Value::Num(n) => format_num(*n),
        Value::Str(s) => s.clone(),
        Value::List(xs) => xs.iter().map(val_to_string).collect::<Vec<_>>().join(", "),
        _ => String::new(),
    }
}

fn format_num(n: f64) -> String {
    if !n.is_finite() {
        return "0".into();
    }
    if (n - n.round()).abs() < 1e-6 {
        format!("{}", n.round() as i64)
    } else {
        let s = format!("{n:.2}");
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

fn prop_str(el: &Element, key: &str) -> String {
    el.props.get(key).map(val_to_string).unwrap_or_default()
}

fn prop_eval_str(ui: &OpenUiState, el: &Element, key: &str) -> String {
    el.props.get(key).map(|v| val_to_string(&eval_value(ui, v))).unwrap_or_default()
}

fn prop_num(ui: &OpenUiState, el: &Element, key: &str) -> Option<f64> {
    let v = el.props.get(key)?;
    match eval_value(ui, v) {
        Value::Num(n) if n.is_finite() => Some(n),
        Value::Str(s) => s.trim().parse::<f64>().ok().filter(|n| n.is_finite()),
        _ => None,
    }
}

fn prop_bool(ui: &OpenUiState, el: &Element, key: &str) -> Option<bool> {
    let v = el.props.get(key)?;
    match eval_value(ui, v) {
        Value::Bool(b) => Some(b),
        _ => None,
    }
}

fn prop_bind(el: &Element, key: &str) -> Option<String> {
    match el.props.get(key) {
        Some(Value::Bind(b)) => Some(b.clone()),
        _ => None,
    }
}

fn prop_plan(el: &Element, key: &str) -> Option<Plan> {
    match el.props.get(key) {
        Some(Value::Plan(p)) => Some(p.clone()),
        _ => None,
    }
}

fn prop_children<'a>(el: &'a Element, key: &str) -> Vec<&'a Element> {
    match el.props.get(key) {
        Some(Value::List(xs)) => xs
            .iter()
            .filter_map(|v| match v {
                Value::Element(e) => Some(e.as_ref()),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn prop_str_list(el: &Element, key: &str) -> Vec<String> {
    match el.props.get(key) {
        Some(Value::List(xs)) => xs.iter().map(val_to_string).collect(),
        _ => Vec::new(),
    }
}

fn sibling_keys(prefix: &str, kids: &[&Element]) -> Vec<String> {
    let mut occs: HashMap<&str, usize> = HashMap::new();
    kids.iter()
        .enumerate()
        .map(|(i, el)| match el.statement.as_deref() {
            Some(st) => {
                let n = occs.entry(st).or_insert(0);
                let k = format!("{prefix}/{}@{st}#{}", el.name, *n);
                *n += 1;
                k
            }
            None => format!("{prefix}/{}#{i}", el.name),
        })
        .collect()
}

fn tone_colors(tone: &str, t: &Tokens) -> (Color, Color, Color) {
    match tone {
        "good" => (t.success.alpha(0.14), t.success.alpha(0.45), t.success),
        "bad" => (t.destructive.alpha(0.14), t.destructive.alpha(0.45), t.destructive),
        "warn" => (t.warning.alpha(0.14), t.warning.alpha(0.45), t.warning),
        "muted" => (t.surface, t.border, t.muted_foreground),
        _ => (t.primary.alpha(0.14), t.primary.alpha(0.40), t.foreground),
    }
}

fn render_node(el: &Element, ui: &OpenUiState, key: &str, ctx: &mut Ctx) -> El {
    match el.name.as_str() {
        "Stack" => render_stack(el, ui, key, ctx),
        "Row" => render_row(el, ui, key, ctx),
        "Card" => render_card(el, ui, key, ctx),
        "Tabs" => render_tabs(el, ui, key, ctx),
        "TabItem" => render_tab_item(el, ui, key, ctx),
        "Title" => render_title(el, ctx),
        "Text" => render_text(el, ui, ctx),
        "Badge" => render_badge(el, ctx),
        "Callout" => render_callout(el, ctx),
        "Table" => render_table(el, ui, key, ctx),
        "TableRow" => render_standalone_row(el, ui, key, ctx),
        "BarChart" => render_bar_chart(el, ui, key, ctx),
        "LineChart" => render_line_chart(el, ui, key, ctx),
        "PieChart" => render_pie_chart(el, ui, key, ctx),
        "Form" => render_form(el, ui, key, ctx),
        "TextInput" => render_text_input(el, ui, key, ctx, false),
        "NumberInput" => render_text_input(el, ui, key, ctx, true),
        "Select" => render_select(el, ui, key, ctx),
        "Checkbox" => render_checkbox(el, ui, key, ctx),
        "Slider" => render_slider(el, ui, key, ctx),
        "Button" => render_button(el, key, ctx),
        "AudioClip" => render_audio_clip(el, ctx),
        other => col()
            .key(key.to_string())
            .w_full()
            .px(12.0)
            .py(10.0)
            .radius(10.0)
            .fill(ctx.t.surface)
            .border(1.0, ctx.t.border)
            .child(text(format!("Unsupported component: {other}")).font(ctx.t.meta_font(500.0)).color(ctx.t.muted_foreground)),
    }
}

fn render_stack(el: &Element, ui: &OpenUiState, key: &str, ctx: &mut Ctx) -> El {
    let kids = prop_children(el, "children");
    let keys = sibling_keys(key, &kids);
    let mut c = col().key(key.to_string()).w_full().gap(gap_px(el, 16.0));
    let prev_w = ctx.max_w;
    ctx.max_w = (ctx.max_w - 40.0).max(180.0);
    for (child, ck) in kids.into_iter().zip(keys) {
        c = c.child(render_node(child, ui, &ck, ctx));
    }
    ctx.max_w = prev_w;
    c
}

fn is_panel_component(name: &str) -> bool {
    matches!(
        name,
        "Card" | "Stack" | "BarChart" | "LineChart" | "PieChart" | "Table" | "Form" | "Callout" | "Tabs"
    )
}

fn render_row(el: &Element, ui: &OpenUiState, key: &str, ctx: &mut Ctx) -> El {
    let kids = prop_children(el, "children");
    let keys = sibling_keys(key, &kids);
    let gap = gap_px(el, 12.0);
    let has_panels = kids.len() > 1 && kids.iter().any(|c| is_panel_component(&c.name));
    if has_panels && ctx.max_w >= 560.0 {
        let n = kids.len() as f32;
        let col_w = ((ctx.max_w - gap * (n - 1.0)) / n).max(200.0);
        let prev_w = ctx.max_w;
        ctx.max_w = col_w;
        let mut r = row().key(key.to_string()).w_full().items_start().gap(gap);
        for (child, ck) in kids.into_iter().zip(keys) {
            let rendered = render_node(child, ui, &ck, ctx);
            r = r.child(col().grow(1.0).min_w(0.0).child(rendered));
        }
        ctx.max_w = prev_w;
        return r;
    }
    let mut r = row().key(key.to_string()).w_full().wrap().center_y().gap(gap_px(el, 10.0));
    for (child, ck) in kids.into_iter().zip(keys) {
        r = r.child(render_node(child, ui, &ck, ctx));
    }
    r
}

fn render_card(el: &Element, ui: &OpenUiState, key: &str, ctx: &mut Ctx) -> El {
    let title = prop_str(el, "title");
    let kids = prop_children(el, "children");
    let keys = sibling_keys(key, &kids);
    let mut c = col()
        .key(key.to_string())
        .w_full()
        .min_w(0.0)
        .px(20.0)
        .py(18.0)
        .radius(16.0)
        .gap(14.0)
        .fill(ctx.t.surface)
        .border(1.0, ctx.card_border);
    if !title.is_empty() {
        c = c.child(text(title).font(font(15.5, 600.0)).color(ctx.t.foreground).wrap());
    }
    for (child, ck) in kids.into_iter().zip(keys) {
        c = c.child(render_node(child, ui, &ck, ctx));
    }
    c
}

fn render_title(el: &Element, ctx: &Ctx) -> El {
    text(prop_str(el, "text")).font(font(20.0, 600.0)).color(ctx.t.foreground).wrap()
}

fn render_text(el: &Element, ui: &OpenUiState, ctx: &Ctx) -> El {
    let s = prop_eval_str(ui, el, "value");
    text(s).font(ctx.t.body_font(400.0)).color(ctx.t.foreground).wrap()
}

fn render_badge(el: &Element, ctx: &Ctx) -> El {
    let label = prop_str(el, "label");
    let tone = prop_str(el, "tone");
    let (bg, border, fg) = tone_colors(&tone, ctx.t);
    row()
        .px(10.0)
        .py(4.0)
        .radius(999.0)
        .fill(bg)
        .border(1.0, border)
        .child(text(label).font(ctx.t.meta_font(600.0)).color(fg))
}

fn render_callout(el: &Element, ctx: &Ctx) -> El {
    let body = prop_str(el, "text");
    let tone = prop_str(el, "tone");
    let (bg, border, fg) = tone_colors(&tone, ctx.t);
    col()
        .w_full()
        .px(14.0)
        .py(12.0)
        .radius(12.0)
        .fill(bg)
        .border(1.0, border)
        .child(text(body).font(ctx.t.body_font(400.0)).color(fg).wrap())
}

fn render_tabs(el: &Element, ui: &OpenUiState, key: &str, ctx: &mut Ctx) -> El {
    let items = prop_children(el, "tabs");
    if items.is_empty() {
        return rune_el();
    }
    let bind = prop_bind(el, "value");
    let on_change = prop_plan(el, "onChange");
    let active = prop_num(ui, el, "value")
        .or_else(|| ui.tabs.get(key).and_then(|s| s.parse::<f64>().ok()))
        .unwrap_or(0.0)
        .round()
        .clamp(0.0, (items.len() - 1) as f64) as usize;

    let mut bar = row().w_full().gap(6.0).wrap();
    for (idx, item) in items.iter().enumerate() {
        let lbl = prop_str(item, "label");
        let is_active = idx == active;
        let k_tab = key.to_string();
        let bd = bind.clone();
        let plan = on_change.clone();
        let form = ctx.form.clone();
        let lbl_act = lbl.clone();
        let btn = row()
            .key(format!("{key}/tab-{idx}"))
            .px(12.0)
            .py(6.0)
            .radius(999.0)
            .fill(if is_active { ctx.t.primary } else { ctx.t.surface })
            .border(1.0, if is_active { ctx.t.primary } else { ctx.t.border })
            .role("button")
            .on_press(move |st: &mut Pim| {
                st.openui().tabs.insert(k_tab.clone(), idx.to_string());
                if let Some(b) = &bd {
                    st.openui().controller.write(b, Value::Num(idx as f64));
                }
                if let Some(p) = &plan {
                    st.openui().controller.act(&lbl_act, form.as_deref(), Some(p));
                }
            })
            .child(
                text(lbl)
                    .font(ctx.t.meta_font(600.0))
                    .color(if is_active { ctx.t.primary_foreground } else { ctx.t.foreground }),
            );
        bar = bar.child(btn);
    }

    let active_item = items[active];
    let body = render_tab_item(active_item, ui, &format!("{key}/panel-{active}"), ctx);
    col().key(key.to_string()).w_full().gap(12.0).child(bar).child(body)
}

fn render_tab_item(el: &Element, ui: &OpenUiState, key: &str, ctx: &mut Ctx) -> El {
    let kids = prop_children(el, "children");
    let keys = sibling_keys(key, &kids);
    let mut c = col().key(key.to_string()).w_full().gap(12.0);
    for (child, ck) in kids.into_iter().zip(keys) {
        c = c.child(render_node(child, ui, &ck, ctx));
    }
    c
}

fn render_table(el: &Element, ui: &OpenUiState, key: &str, ctx: &mut Ctx) -> El {
    let headers = prop_str_list(el, "headers");
    let rows = prop_children(el, "rows");
    let mut box_el = col()
        .key(key.to_string())
        .w_full()
        .radius(16.0)
        .fill(ctx.t.surface)
        .border(1.0, ctx.t.border);

    let col_count = headers
        .len()
        .max(
            rows.iter()
                .map(|r| match r.props.get("cells") {
                    Some(Value::List(xs)) => xs.len(),
                    _ => 0,
                })
                .max()
                .unwrap_or(0),
        )
        .max(1);

    // Content-aware column weights so long text (Thread/Role) gets room while numbers/badges stay compact.
    let mut weights = vec![1.0f32; col_count];
    for c_idx in 0..col_count {
        let mut max_len = headers.get(c_idx).map(|h| h.chars().count()).unwrap_or(4);
        let mut has_row_actions = false;
        let mut all_badges = !rows.is_empty();
        for r_el in &rows {
            if let Some(Value::List(xs)) = r_el.props.get("cells") {
                match xs.get(c_idx) {
                    Some(Value::Element(child)) => {
                        if child.name == "Row" || child.name == "Button" {
                            has_row_actions = true;
                            all_badges = false;
                        } else if child.name != "Badge" {
                            all_badges = false;
                        }
                    }
                    Some(val) => {
                        all_badges = false;
                        let s = val_to_string(&eval_value(ui, val));
                        max_len = max_len.max(s.chars().count());
                    }
                    None => {}
                }
            }
        }
        weights[c_idx] = if has_row_actions {
            1.45
        } else if all_badges {
            0.95
        } else if max_len > 36 {
            2.6
        } else if max_len > 20 {
            1.7
        } else if max_len <= 10 {
            0.7
        } else {
            1.0
        };
    }

    if !headers.is_empty() {
        let mut hrow = row().w_full().px(18.0).py(11.0).gap(12.0).center_y();
        for (c_idx, h) in headers.iter().enumerate() {
            let w = weights.get(c_idx).copied().unwrap_or(1.0);
            hrow = hrow.child(
                col().grow(w).min_w(0.0).items_start().child(text(h.clone()).font(ctx.t.meta_font(600.0)).color(ctx.t.muted_foreground).wrap()),
            );
        }
        box_el = box_el.child(hrow);
    }

    if rows.is_empty() {
        box_el = box_el.child(
            row()
                .w_full()
                .px(18.0)
                .py(14.0)
                .child(text("No rows").font(ctx.t.meta_font(400.0)).color(ctx.t.muted_foreground)),
        );
        return box_el;
    }

    for (r_idx, r_el) in rows.iter().enumerate() {
        let sep = col().w_full().h(1.0).fill(ctx.t.border);
        if !headers.is_empty() || r_idx > 0 {
            box_el = box_el.child(sep);
        }
        let cells = match r_el.props.get("cells") {
            Some(Value::List(xs)) => xs.as_slice(),
            _ => &[],
        };
        let mut r_view = row().key(format!("{key}/row-{r_idx}")).w_full().px(18.0).py(11.0).gap(12.0).center_y();
        for c_idx in 0..col_count {
            let w = weights.get(c_idx).copied().unwrap_or(1.0);
            let cell_el = match cells.get(c_idx) {
                Some(Value::Element(child)) => render_node(child, ui, &format!("{key}/r{r_idx}c{c_idx}"), ctx),
                Some(val) => {
                    let s = val_to_string(&eval_value(ui, val));
                    text(s).font(ctx.t.body_font(400.0)).color(ctx.t.foreground).wrap()
                }
                None => rune_el(),
            };
            r_view = r_view.child(col().grow(w).min_w(0.0).items_start().child(cell_el));
        }
        box_el = box_el.child(r_view);
    }

    box_el
}

fn render_standalone_row(el: &Element, ui: &OpenUiState, key: &str, ctx: &mut Ctx) -> El {
    let cells = match el.props.get("cells") {
        Some(Value::List(xs)) => xs.as_slice(),
        _ => &[],
    };
    let mut r = row().key(key.to_string()).w_full().gap(12.0).center_y();
    for (i, v) in cells.iter().enumerate() {
        let cell = match v {
            Value::Element(child) => render_node(child, ui, &format!("{key}/c{i}"), ctx),
            other => text(val_to_string(&eval_value(ui, other))).font(ctx.t.body_font(400.0)).color(ctx.t.foreground).wrap(),
        };
        r = r.child(col().grow(1.0).min_w(0.0).child(cell));
    }
    r
}

fn render_slider(el: &Element, ui: &OpenUiState, key: &str, ctx: &Ctx) -> El {
    let name = prop_str(el, "name");
    let label_raw = prop_str(el, "label");
    let label = if label_raw.is_empty() { name.clone() } else { label_raw };
    let min = prop_num(ui, el, "min").unwrap_or(0.0);
    let max = prop_num(ui, el, "max").unwrap_or(min + 10.0).max(min + 1e-6);
    let step = prop_num(ui, el, "step").filter(|s| *s > 0.0).unwrap_or(1.0);
    let unit = prop_str(el, "unit");
    let bind = prop_bind(el, "value");
    let form = ctx.form.clone();

    let cur = if let Some(b) = &bind {
        match ui.controller.state_value(b) {
            Value::Num(n) if n.is_finite() => n,
            _ => prop_num(ui, el, "value").unwrap_or(min),
        }
    } else {
        match ui.controller.field_value(form.as_deref(), &name) {
            Value::Num(n) if n.is_finite() => n,
            _ => prop_num(ui, el, "value").unwrap_or(min),
        }
    }
    .clamp(min, max);

    let val_label = if unit.is_empty() {
        format_num(cur)
    } else {
        format!("{} {}", format_num(cur), unit)
    };

    let nm = name.clone();
    let bd = bind.clone();
    let fm = form.clone();
    let slider = KitSlider::new(format!("{key}/slider"), cur as f32)
        .range(min as f32..=max as f32)
        .step(step as f32)
        .label(label)
        .fill()
        .value_text(val_label)
        .on_change(move |st: &mut Pim, v: f32, _done: bool| {
            let snapped = if step > 0.0 {
                let steps = ((v as f64 - min) / step).round();
                (min + steps * step).clamp(min, max)
            } else {
                (v as f64).clamp(min, max)
            };
            if let Some(b) = &bd {
                st.openui().controller.write(b, Value::Num(snapped));
            }
            st.openui().controller.set_field(fm.as_deref(), "Slider", &nm, Value::Num(snapped));
        })
        .build(ctx.k);

    col().key(key.to_string()).w_full().child(slider)
}

fn render_text_input(el: &Element, ui: &OpenUiState, key: &str, ctx: &Ctx, numeric: bool) -> El {
    let name = prop_str(el, "name");
    let label = prop_str(el, "label");
    let placeholder = prop_str(el, "placeholder");
    let bind = prop_bind(el, "value");
    let form = ctx.form.clone();
    let fkey = format!("{}:{}:{}:{}", form.as_deref().unwrap_or(""), if numeric { "NumberInput" } else { "TextInput" }, name, bind.as_deref().unwrap_or(""));

    let seed = if let Some(b) = &bind {
        val_to_string(&ui.controller.state_value(b))
    } else {
        let fv = ui.controller.field_value(form.as_deref(), &name);
        if !fv.is_null() {
            val_to_string(&fv)
        } else {
            prop_eval_str(ui, el, "value")
        }
    };

    let fallback_edit = rune::TextEdit::new(&seed);
    let edit_ref = ui.edits.get(&fkey).unwrap_or(&fallback_edit);
    let fk = fkey.clone();
    let nm = name.clone();
    let bd = bind.clone();
    let fm = form.clone();
    let comp = if numeric { "NumberInput" } else { "TextInput" };

    let ph = if placeholder.is_empty() {
        if numeric { "0".to_string() } else { String::new() }
    } else {
        placeholder
    };
    let seed_edit = seed.clone();
    let fk_sub = fk.clone();
    let input = text_input(edit_ref, font(BODY, 400.0))
        .key(key.to_string())
        .label(if label.is_empty() { name.clone() } else { label.clone() })
        .placeholder(ph, ctx.t.muted_foreground)
        .color(ctx.t.foreground)
        .w_full()
        .on_edit(move |st: &mut Pim| {
            st.openui().edits.entry(fk.clone()).or_insert_with(|| rune::TextEdit::new(&seed_edit))
        })
        .on_submit(move |st: &mut Pim, _| {
            let txt = st.openui().edits.get(&fk_sub).map(|e| e.text.clone()).unwrap_or_default();
            let val = if numeric {
                txt.trim().parse::<f64>().map(Value::Num).unwrap_or_else(|_| Value::Str(txt.clone()))
            } else {
                Value::Str(txt.clone())
            };
            if let Some(b) = &bd {
                st.openui().controller.write(b, val.clone());
            }
            st.openui().controller.set_field(fm.as_deref(), comp, &nm, val);
        });

    let mut c = col().key(format!("{key}/wrap")).w_full().min_w(0.0).gap(6.0);
    if !label.is_empty() {
        c = c.child(text(label).font(ctx.t.meta_font(500.0)).color(ctx.t.muted_foreground).wrap());
    }
    c.child(
        row()
            .w_full()
            .px(12.0)
            .py(if ctx.t.phone { 11.0 } else { 8.0 })
            .radius(10.0)
            .fill(ctx.t.background)
            .border(1.0, ctx.t.border)
            .child(input.grow(1.0)),
    )
}

fn render_select(el: &Element, ui: &OpenUiState, key: &str, ctx: &Ctx) -> El {
    let name = prop_str(el, "name");
    let label = prop_str(el, "label");
    let options = prop_str_list(el, "options");
    let bind = prop_bind(el, "value");
    let form = ctx.form.clone();

    let cur = if let Some(b) = &bind {
        val_to_string(&ui.controller.state_value(b))
    } else {
        let fv = ui.controller.field_value(form.as_deref(), &name);
        if !fv.is_null() {
            val_to_string(&fv)
        } else {
            prop_eval_str(ui, el, "value")
        }
    };

    let long_options = options.iter().any(|o| o.chars().count() > 22);
    let options_el = if long_options {
        let mut list = col().w_full().min_w(0.0).gap(6.0);
        for (idx, opt) in options.iter().enumerate() {
            let selected = opt == &cur;
            let opt_val = opt.clone();
            let nm = name.clone();
            let bd = bind.clone();
            let fm = form.clone();
            let radio = rune::el()
                .size(14.0, 14.0)
                .radius(7.0)
                .shrink()
                .fill(if selected { ctx.accent_fg } else { Color::TRANSPARENT })
                .border(1.5, if selected { ctx.accent_fg } else { ctx.t.muted_foreground.alpha(0.6) });
            list = list.child(
                row()
                    .key(format!("{key}/opt-{idx}"))
                    .w_full()
                    .min_w(0.0)
                    .px(12.0)
                    .py(if ctx.t.phone { 12.0 } else { 8.0 })
                    .gap(10.0)
                    .radius(10.0)
                    .center_y()
                    .fill(if selected { ctx.accent } else { ctx.t.background })
                    .border(1.0, if selected { ctx.accent } else { ctx.t.border })
                    .role("button")
                    .on_press(move |st: &mut Pim| {
                        let v = Value::Str(opt_val.clone());
                        if let Some(b) = &bd {
                            st.openui().controller.write(b, v.clone());
                        }
                        st.openui().controller.set_field(fm.as_deref(), "Select", &nm, v);
                    })
                    .child(radio)
                    .child(
                        col().grow(1.0).min_w(0.0).child(
                            text(opt.clone())
                                .font(ctx.t.meta_font(500.0))
                                .color(if selected { ctx.accent_fg } else { ctx.t.foreground })
                                .wrap(),
                        ),
                    ),
            );
        }
        list
    } else {
        let avail_w = (ctx.max_w - 8.0).max(180.0);
        let mut rows_col = col().w_full().min_w(0.0).gap(8.0);
        let mut cur_row = row().w_full().min_w(0.0).gap(8.0);
        let mut cur_w = 0.0f32;
        let mut in_row = 0usize;
        for (idx, opt) in options.iter().enumerate() {
            let est_w = opt.chars().count() as f32 * 8.2 + 26.0;
            if in_row > 0 && cur_w + 8.0 + est_w > avail_w {
                rows_col = rows_col.child(cur_row);
                cur_row = row().w_full().min_w(0.0).gap(8.0);
                cur_w = 0.0;
                in_row = 0;
            }
            let selected = opt == &cur;
            let opt_val = opt.clone();
            let nm = name.clone();
            let bd = bind.clone();
            let fm = form.clone();
            cur_row = cur_row.child(
                row()
                    .key(format!("{key}/opt-{idx}"))
                    .px(if ctx.t.phone { 16.0 } else { 11.0 })
                    .py(if ctx.t.phone { 11.0 } else { 6.5 })
                    .radius(9.0)
                    .fill(if selected { ctx.accent } else { ctx.t.background })
                    .border(1.0, if selected { ctx.accent } else { ctx.t.border })
                    .role("button")
                    .on_press(move |st: &mut Pim| {
                        let v = Value::Str(opt_val.clone());
                        if let Some(b) = &bd {
                            st.openui().controller.write(b, v.clone());
                        }
                        st.openui().controller.set_field(fm.as_deref(), "Select", &nm, v);
                    })
                    .child(
                        text(opt.clone())
                            .font(ctx.t.meta_font(500.0))
                            .color(if selected { ctx.accent_fg } else { ctx.t.foreground }),
                    ),
            );
            cur_w += if in_row == 0 { est_w } else { 8.0 + est_w };
            in_row += 1;
        }
        if in_row > 0 {
            rows_col = rows_col.child(cur_row);
        }
        rows_col
    };

    let mut c = col().key(format!("{key}/wrap")).w_full().min_w(0.0).gap(6.0);
    if !label.is_empty() {
        c = c.child(text(label).font(ctx.t.meta_font(500.0)).color(ctx.t.muted_foreground).wrap());
    }
    c.child(options_el)
}

fn render_checkbox(el: &Element, ui: &OpenUiState, key: &str, ctx: &Ctx) -> El {
    let name = prop_str(el, "name");
    let label_raw = prop_str(el, "label");
    let label = if label_raw.is_empty() { name.clone() } else { label_raw };
    let bind = prop_bind(el, "checked");
    let form = ctx.form.clone();

    let checked = if let Some(b) = &bind {
        matches!(ui.controller.state_value(b), Value::Bool(true))
    } else {
        match ui.controller.field_value(form.as_deref(), &name) {
            Value::Bool(b) => b,
            _ => prop_bool(ui, el, "checked").unwrap_or(false),
        }
    };

    let nm = name.clone();
    let bd = bind.clone();
    let fm = form.clone();
    let box_ui = row()
        .size(18.0, 18.0)
        
        .radius(5.0)
        .center()
        .fill(if checked { ctx.accent } else { ctx.t.background })
        .border(1.5, if checked { ctx.accent } else { ctx.t.border })
        .child(if checked {
            text("\u{2713}").font(font(12.0, 700.0)).color(ctx.accent_fg)
        } else {
            rune_el()
        });

    row()
        .key(key.to_string())
        .w_full()
        .min_w(0.0)
        .gap(10.0)
        .items_start()
        .role("checkbox")
        .on_press(move |st: &mut Pim| {
            let next = Value::Bool(!checked);
            if let Some(b) = &bd {
                st.openui().controller.write(b, next.clone());
            }
            st.openui().controller.set_field(fm.as_deref(), "Checkbox", &nm, next);
        })
        .child(col().py(2.0).child(box_ui))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .child(text(label).font(ctx.t.body_font(400.0)).color(ctx.t.foreground).wrap()),
        )
}

fn render_form(el: &Element, ui: &OpenUiState, key: &str, ctx: &mut Ctx) -> El {
    let id = prop_str(el, "id");
    let title = prop_str(el, "title");
    let submit_raw = prop_str(el, "submitLabel");
    let submit_label = if submit_raw.is_empty() { "Submit".into() } else { submit_raw };
    let on_submit = prop_plan(el, "onSubmit");
    let kids = prop_children(el, "children");
    let keys = sibling_keys(key, &kids);

    let prev_form = ctx.form.replace(id.clone());
    let prev_w = ctx.max_w;
    ctx.max_w = (ctx.max_w - 40.0).max(180.0);
    let mut c = col()
        .key(key.to_string())
        .w_full()
        .min_w(0.0)
        .px(20.0)
        .py(18.0)
        .radius(16.0)
        .gap(14.0)
        .fill(ctx.t.surface)
        .border(1.0, ctx.card_border);
    if !title.is_empty() {
        c = c.child(text(title).font(font(16.0, 600.0)).color(ctx.t.foreground).wrap());
    }
    for (child, ck) in kids.into_iter().zip(keys) {
        c = c.child(render_node(child, ui, &ck, ctx));
    }
    ctx.form = prev_form;
    ctx.max_w = prev_w;

    let lbl_act = submit_label.clone();
    let form_id = id.clone();
    let submit_btn = row()
        .key(format!("{key}/submit"))
        .w_full()
        .py(if ctx.t.phone { 12.0 } else { 10.0 })
        .px(16.0)
        .radius(999.0)
        .center()
        .fill(ctx.accent)
        .role("button")
        .label(submit_label.clone())
        .on_press(move |st: &mut Pim| {
            sync_drafts(st.openui());
            st.openui().controller.act(&lbl_act, Some(&form_id), on_submit.as_ref());
        })
        .child(text(submit_label).font(ctx.t.body_font(600.0)).color(ctx.accent_fg));

    c.child(submit_btn)
}


fn sync_drafts(ui: &mut OpenUiState) {
    let entries: Vec<(String, String)> = ui.edits.iter().map(|(k, e)| (k.clone(), e.text.clone())).collect();
    for (k, txt) in entries {
        let mut parts = k.splitn(4, ':');
        let form = parts.next().unwrap_or("");
        let comp = parts.next().unwrap_or("");
        let name = parts.next().unwrap_or("");
        let bind = parts.next().unwrap_or("");
        if name.is_empty() || comp.is_empty() {
            continue;
        }
        let val = if comp == "NumberInput" {
            txt.trim().parse::<f64>().map(Value::Num).unwrap_or_else(|_| Value::Str(txt.clone()))
        } else {
            Value::Str(txt.clone())
        };
        if !bind.is_empty() {
            ui.controller.write(bind, val.clone());
        }
        let form_opt = if form.is_empty() { None } else { Some(form) };
        ui.controller.set_field(form_opt, comp, name, val);
    }
}

fn render_button(el: &Element, key: &str, ctx: &Ctx) -> El {
    let label = prop_str(el, "label");
    let variant = prop_str(el, "variant");
    let on_click = prop_plan(el, "onClick");
    let form = ctx.form.clone();

    let (fill, border, fg) = match variant.as_str() {
        "secondary" => (ctx.t.surface, ctx.t.border, ctx.t.foreground),
        "ghost" => (Color::TRANSPARENT, Color::TRANSPARENT, ctx.t.foreground),
        "destructive" => (ctx.t.destructive, ctx.t.destructive, Color::WHITE),
        _ => (ctx.accent, ctx.accent, ctx.accent_fg),
    };

    let lbl_act = label.clone();
    let lbl_a11y = label.clone();
    row()
        .key(key.to_string())
        .py(if ctx.t.phone { 11.0 } else { 6.5 })
        .px(if ctx.t.phone { 16.0 } else { 13.0 })
        .radius(9.0)
        .continuous_corners()
        .center()
        .fill(fill)
        .border(1.0, border)
        .role("button")
        .label(lbl_a11y)
        .on_press(move |st: &mut Pim| {
            sync_drafts(st.openui());
            st.openui().controller.act(&lbl_act, form.as_deref(), on_click.as_ref());
        })
        .child(text(label).font(ctx.t.meta_font(600.0)).color(fg))
}

fn extract_chart_points(el: &Element, ui: &OpenUiState) -> Vec<(String, f64)> {
    let x_key = prop_str(el, "x");
    let y_key = prop_str(el, "y");
    let Some(Value::List(items)) = el.props.get("data") else {
        return Vec::new();
    };
    items
        .iter()
        .enumerate()
        .filter_map(|(i, v)| match eval_value(ui, v) {
            Value::Num(n) if n.is_finite() => Some((format!("{}", i + 1), n)),
            Value::Map(m) => {
                let lbl = if !x_key.is_empty() {
                    m.get(&x_key).map(val_to_string).unwrap_or_else(|| format!("{}", i + 1))
                } else {
                    m.get("label")
                        .or_else(|| m.get("name"))
                        .or_else(|| m.get("x"))
                        .map(val_to_string)
                        .unwrap_or_else(|| format!("{}", i + 1))
                };
                let val = if !y_key.is_empty() {
                    m.get(&y_key)
                } else {
                    m.get("value").or_else(|| m.get("y"))
                };
                let num = match val {
                    Some(Value::Num(n)) if n.is_finite() => *n,
                    _ => 0.0,
                };
                Some((lbl, num))
            }
            _ => None,
        })
        .collect()
}

fn render_bar_chart(el: &Element, ui: &OpenUiState, key: &str, ctx: &Ctx) -> El {
    let title = prop_str(el, "title");
    let pts = extract_chart_points(el, ui);
    let max_v = pts.iter().map(|(_, v)| v.abs()).fold(0.0_f64, f64::max).max(1e-6);
    let bar_max_w = (ctx.max_w - 180.0).clamp(120.0, 520.0);

    let mut c = col()
        .key(key.to_string())
        .w_full()
        .min_w(0.0)
        .px(18.0)
        .py(16.0)
        .radius(14.0)
        .gap(10.0)
        .fill(ctx.t.surface)
        .border(1.0, ctx.card_border);
    if !title.is_empty() {
        c = c.child(text(title).font(font(14.5, 600.0)).color(ctx.t.foreground));
    }
    let palette = [
        ctx.t.primary,
        Color::srgba(0x28B87DFF),
        Color::srgba(0xF2A62EFF),
        Color::srgba(0x9E75F5FF),
        Color::srgba(0x2EBDD9FF),
        Color::srgba(0xEB5C85FF),
    ];
    for (idx, (lbl, val)) in pts.into_iter().enumerate() {
        let w = ((val.abs() / max_v) as f32 * bar_max_w).max(4.0);
        let fill = palette[idx % palette.len()];
        c = c.child(
            row()
                .w_full()
                .gap(10.0)
                .center_y()
                .child(col().w(96.0).child(text(lbl).font(ctx.t.meta_font(500.0)).color(ctx.t.muted_foreground).truncate()))
                .child(row().grow(1.0).child(col().h(16.0).w(w).radius(6.0).fill(fill)))
                .child(text(format_num(val)).font(ctx.t.meta_font(600.0)).color(ctx.t.foreground)),
        );
    }
    c
}

fn render_line_chart(el: &Element, ui: &OpenUiState, key: &str, ctx: &Ctx) -> El {
    let title = prop_str(el, "title");
    let pts = extract_chart_points(el, ui);
    let min_v = pts.iter().map(|(_, v)| *v).fold(f64::INFINITY, f64::min);
    let max_v = pts.iter().map(|(_, v)| *v).fold(f64::NEG_INFINITY, f64::max);
    let span = (max_v - min_v).abs().max(1e-6);
    let first = pts.first().map(|(_, v)| *v).unwrap_or(0.0);
    let last = pts.last().map(|(_, v)| *v).unwrap_or(0.0);
    let up = last >= first;
    let trend_color = if up { Color::srgba(0x28C280FF) } else { Color::srgba(0xEB5C6BFF) };
    let area_color = trend_color.alpha(0.24);
    let chart_h = 132.0f32;

    let mut hdr = row().w_full().center_y().gap(8.0);
    if !title.is_empty() {
        hdr = hdr.child(text(title).font(font(14.5, 600.0)).color(ctx.t.foreground).truncate().shrink());
    }
    hdr = hdr.child(rune::spacer());
    if !pts.is_empty() {
        let pct = if first.abs() > 1e-6 { (last - first) / first * 100.0 } else { 0.0 };
        hdr = hdr.child(
            row()
                .px(8.0)
                .py(3.0)
                .radius(999.0)
                .fill(trend_color.alpha(0.14))
                .border(1.0, trend_color.alpha(0.35))
                .child(text(format!("{}{:.1}%", if pct >= 0.0 { "+" } else { "" }, pct)).font(ctx.t.meta_font(600.0)).color(trend_color)),
        );
    }

    let mut cols = row().w_full().h(chart_h + 24.0).gap(6.0).items_end();
    for (lbl, val) in &pts {
        let norm = ((*val - min_v) / span) as f32;
        let bar_h = (norm * (chart_h - 18.0) + 18.0).clamp(10.0, chart_h);
        cols = cols.child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .items_center()
                .gap(5.0)
                .child(
                    col()
                        .w_full()
                        .h(bar_h)
                        .radius(5.0)
                        .fill(area_color)
                        .border_sides([3.0, 0.0, 0.0, 0.0], trend_color),
                )
                .child(text(lbl.clone()).font(font(10.5, 500.0)).color(ctx.t.muted_foreground).truncate()),
        );
    }

    let range_line = if !pts.is_empty() {
        row()
            .w_full()
            .child(text(format!("Low {}", format_num(min_v))).font(ctx.t.meta_font(500.0)).color(ctx.t.muted_foreground))
            .child(rune::spacer())
            .child(text(format!("Latest {}", format_num(last))).font(ctx.t.meta_font(600.0)).color(ctx.t.foreground))
            .child(rune::spacer())
            .child(text(format!("High {}", format_num(max_v))).font(ctx.t.meta_font(500.0)).color(ctx.t.muted_foreground))
    } else {
        row()
    };

    col()
        .key(key.to_string())
        .w_full()
        .px(18.0)
        .py(16.0)
        .radius(14.0)
        .gap(12.0)
        .fill(ctx.t.surface)
        .border(1.0, ctx.t.border)
        .child(hdr)
        .child(cols)
        .child(range_line)
}

fn render_pie_chart(el: &Element, ui: &OpenUiState, key: &str, ctx: &Ctx) -> El {
    let title = prop_str(el, "title");
    let pts = extract_chart_points(el, ui);
    let total: f64 = pts.iter().map(|(_, v)| v.max(0.0)).sum::<f64>().max(1e-6);
    let palette = [
        ctx.accent,
        Color::srgba(0x28B87DFF),
        Color::srgba(0xF2A62EFF),
        Color::srgba(0x9E75F5FF),
        Color::srgba(0x2EBDD9FF),
        Color::srgba(0xEB5C85FF),
    ];
    let mut c = col()
        .key(key.to_string())
        .w_full()
        .min_w(0.0)
        .px(18.0)
        .py(16.0)
        .radius(14.0)
        .gap(10.0)
        .fill(ctx.t.surface)
        .border(1.0, ctx.card_border);
    if !title.is_empty() {
        c = c.child(text(title).font(font(14.5, 600.0)).color(ctx.t.foreground));
    }
    let mut seg_bar = row().w_full().h(12.0).gap(3.0);
    for (idx, (_, val)) in pts.iter().enumerate() {
        let w = (*val).max(0.0) as f32;
        if w <= 0.0 {
            continue;
        }
        let col_c = palette[idx % palette.len()];
        seg_bar = seg_bar.child(col().grow(w).min_w(4.0).h(12.0).radius(6.0).fill(col_c));
    }
    c = c.child(seg_bar);
    for (idx, (lbl, val)) in pts.into_iter().enumerate() {
        let pct = (val.max(0.0) / total) * 100.0;
        let col_c = palette[idx % palette.len()];
        c = c.child(
            row()
                .w_full()
                .center_y()
                .gap(8.0)
                .child(col().size(9.0, 9.0).radius(5.0).fill(col_c))
                .child(text(lbl).font(ctx.t.body_font(400.0)).color(ctx.t.foreground).truncate().shrink())
                .child(rune::spacer())
                .child(text(format!("{} ({:.0}%)", format_num(val), pct)).font(ctx.t.meta_font(600.0)).color(ctx.t.muted_foreground)),
        );
    }
    c
}

fn render_audio_clip(el: &Element, ctx: &Ctx) -> El {
    let src = prop_str(el, "src");
    let label = prop_str(el, "label");
    row()
        .w_full()
        .px(14.0)
        .py(10.0)
        .radius(12.0)
        .gap(10.0)
        .center_y()
        .fill(ctx.t.surface)
        .border(1.0, ctx.t.border)
        .child(text("\u{25B6}").font(ctx.t.meta_font(600.0)).color(ctx.t.primary))
        .child(text(if label.is_empty() { src } else { label }).font(ctx.t.body_font(500.0)).color(ctx.t.foreground).wrap())
}

