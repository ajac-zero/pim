//! Sprig, the live 3D mascot a Claude Code thread is shown with in place of its harness name. A view places
//! [`mascot_el`], an effect slot; [`Mascots`], the app's compositor, raymarches `mascot.wgsl` into each slot inside
//! Rune's own render pass.
//!
//! A working or waiting mascot animates every frame. Calm and failed ones tick at [`CALM_FRAME`] through [`pace`], so an
//! idle thread in the sidebar does not keep the window drawing at the display's rate. With reduced motion they hold
//! still.

use std::collections::HashMap;
use std::time::Duration;

use rune::compose::{Compositor, DeviceKey, Frame};
use rune::render::EffectSite;
use rune::{El, el, wgpu};

use crate::state::Pim;

/// The effect slots' mark.
pub const MASCOT_SLOT: u32 = 0x5052_4947;
/// How often calm mascots are redrawn.
pub const CALM_FRAME: f64 = 1.0 / 15.0;

/// Bytes between one slot's uniforms and the next: the largest offset alignment a device may ask for.
const STRIDE: u64 = 256;
/// The most slots drawn in one frame.
const CAPACITY: u32 = 256;

/// What a mascot is doing, from its thread's state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mood {
    Calm = 0,
    Working = 1,
    Waiting = 2,
    Failed = 3,
}

impl Mood {
    pub fn of(state: &str) -> Mood {
        match state {
            "running" | "starting" | "provisioning" | "queued" => Mood::Working,
            "waiting_input" | "pending" => Mood::Waiting,
            "failed" => Mood::Failed,
            _ => Mood::Calm,
        }
    }

    /// Whether a slot's payload is a mood that moves every frame.
    fn lively(payload: f32) -> bool {
        payload == Mood::Working as u8 as f32 || payload == Mood::Waiting as u8 as f32
    }
}

/// Whether threads of this harness are shown with a mascot.
pub fn is_claude_code(harness: Option<&str>) -> bool {
    harness == Some("claude-code")
}

/// Where in `0..1` a thread's mascot starts its blinking and breathing, so a list of them is not in step.
fn seed(id: &str) -> f32 {
    let hash = id.bytes().fold(0x811c_9dc5_u32, |h, b| (h ^ u32::from(b)).wrapping_mul(0x0100_0193));
    (hash >> 16) as f32 / 65_536.0
}

/// A square mascot `size` points wide for the thread `id` in `state`. A renderer with no GPU paints a teal disc.
pub fn mascot_el(id: &str, state: &str, size: f32) -> El {
    el().key(format!("mascot-{id}"))
        .size(size, size)
        .radius(size / 2.0)
        .role("image")
        .label("Claude Code")
        .effect(MASCOT_SLOT)
        .effect_data([Mood::of(state) as u8 as f32, seed(id), size, 0.0])
        .effect_fallback(rune::oklch(0.70, 0.11, 185.0))
}

/// The app's per-frame share of the pacing: whether calm mascots are due to be drawn again, and how long to sleep.
/// `None` when none are on screen.
pub fn pace(s: &mut Pim, now: f64) -> Option<(bool, Duration)> {
    if !s.mascots_calm {
        return None;
    }
    let due = now - s.mascots_drawn_at >= CALM_FRAME;
    if due {
        s.mascots_drawn_at = now;
    }
    let wait = (s.mascots_drawn_at + CALM_FRAME - now).clamp(0.001, CALM_FRAME);
    Some((due, Duration::from_secs_f64(wait)))
}

struct Gpu {
    key: DeviceKey,
    module: wgpu::ShaderModule,
    layout: wgpu::PipelineLayout,
    uniforms: wgpu::Buffer,
    group: wgpu::BindGroup,
    /// By the pass's format: an isolated layer's can differ from the window's.
    pipelines: HashMap<wgpu::TextureFormat, wgpu::RenderPipeline>,
}

impl Gpu {
    fn new(device: &wgpu::Device, key: DeviceKey) -> Gpu {
        let module = device
            .create_shader_module(wgpu::ShaderModuleDescriptor { label: Some("mascot"), source: wgpu::ShaderSource::Wgsl(include_str!("mascot.wgsl").into()) });
        let group_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("mascot"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                ty: wgpu::BindingType::Buffer { ty: wgpu::BufferBindingType::Uniform, has_dynamic_offset: true, min_binding_size: None },
                count: None,
            }],
        });
        let layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("mascot"),
            bind_group_layouts: &[Some(&group_layout)],
            immediate_size: 0,
        });
        let uniforms = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("mascot"),
            size: STRIDE * u64::from(CAPACITY),
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let group = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("mascot"),
            layout: &group_layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding { buffer: &uniforms, offset: 0, size: wgpu::BufferSize::new(48) }),
            }],
        });
        Gpu { key, module, layout, uniforms, group, pipelines: HashMap::new() }
    }

    fn draw(&mut self, device: &wgpu::Device, queue: &wgpu::Queue, pass: &mut wgpu::RenderPass<'_>, site: &EffectSite<'_>, index: u32, time: f32) {
        let [x, y, w, h] = site.instance.rect;
        let [mood, seed, _, _] = site.data;
        let values = [
            x - site.origin[0],
            y - site.origin[1],
            w,
            h,
            site.size[0] as f32,
            site.size[1] as f32,
            time,
            mood,
            seed,
            if site.srgb_blend { 1.0 } else { 0.0 },
            0.0,
            0.0,
        ];
        let mut bytes = [0u8; 48];
        for (chunk, value) in bytes.as_chunks_mut::<4>().0.iter_mut().zip(values) {
            *chunk = value.to_le_bytes();
        }
        let offset = STRIDE * u64::from(index);
        queue.write_buffer(&self.uniforms, offset, &bytes);
        let pipeline = self.pipelines.entry(site.format).or_insert_with(|| {
            device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("mascot"),
                layout: Some(&self.layout),
                vertex: wgpu::VertexState { module: &self.module, entry_point: Some("vs"), compilation_options: Default::default(), buffers: &[] },
                fragment: Some(wgpu::FragmentState {
                    module: &self.module,
                    entry_point: Some("fs"),
                    compilation_options: Default::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: site.format,
                        blend: Some(wgpu::BlendState::PREMULTIPLIED_ALPHA_BLENDING),
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                primitive: wgpu::PrimitiveState { topology: wgpu::PrimitiveTopology::TriangleStrip, ..Default::default() },
                depth_stencil: None,
                multisample: Default::default(),
                multiview_mask: None,
                cache: None,
            })
        });
        pass.set_pipeline(pipeline);
        pass.set_bind_group(0, &self.group, &[offset as u32]);
        pass.draw(0..4, 0..1);
    }
}

/// The app's compositor: Rune draws the interface, and this paints a mascot at each of their slots, in painter order.
#[derive(Default)]
pub struct Mascots {
    gpu: Option<Gpu>,
    time: f64,
    /// Whether the last frame drew any mascot, and any that moves every frame.
    drew: bool,
    lively: bool,
}

impl Compositor<Pim> for Mascots {
    fn render(&mut self, f: &mut Frame<'_, Pim>) {
        let still = f.rt.reduced_motion();
        if !still {
            self.time = (self.time + f.dt.clamp(0.0, 0.1)) % 3600.0;
        }
        let (mut drawn, mut lively) = (0, false);
        if f.paint_frame().effect_slot(MASCOT_SLOT).is_none() {
            f.draw_ui();
        } else {
            let key = f.device_key();
            if self.gpu.as_ref().is_none_or(|gpu| gpu.key != key) {
                self.gpu = Some(Gpu::new(f.device, key));
            }
            let (device, queue, clear) = (f.device, f.queue, f.rt.clear_color());
            let time = if still { 0.0 } else { self.time as f32 };
            let gpu = &mut self.gpu;
            f.prepare_ui();
            // Rune calls this only for slots that reach the screen.
            f.ui.draw_with(f.encoder, f.target, clear, &mut |pass, site| {
                if site.mark != MASCOT_SLOT || drawn >= CAPACITY {
                    return;
                }
                if let Some(gpu) = gpu.as_mut() {
                    gpu.draw(device, queue, pass, site, drawn, time);
                    lively |= Mood::lively(site.data[0]);
                    drawn += 1;
                }
            });
        }
        self.drew = drawn > 0;
        self.lively = lively && !still;
        let calm = self.drew && !lively && !still;
        // The first calm frame asks for one more, so the app's poll runs and starts their slower clock.
        if calm && !f.rt.state.mascots_calm {
            f.request_redraw();
        }
        f.rt.state.mascots_calm = calm;
    }

    fn release_gpu(&mut self) {
        self.gpu = None;
    }

    fn animating(&self) -> bool {
        self.lively
    }

    fn draws_own(&self) -> bool {
        self.drew
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thread_states_map_to_moods() {
        for state in ["running", "provisioning", "queued", "starting"] {
            assert_eq!(Mood::of(state), Mood::Working, "{state}");
        }
        assert_eq!(Mood::of("waiting_input"), Mood::Waiting);
        assert_eq!(Mood::of("pending"), Mood::Waiting);
        assert_eq!(Mood::of("failed"), Mood::Failed);
        for state in ["idle", "ready", "completed", "done", "archived", ""] {
            assert_eq!(Mood::of(state), Mood::Calm, "{state}");
        }
    }

    #[test]
    fn only_claude_code_has_a_mascot() {
        assert!(is_claude_code(Some("claude-code")));
        for other in [Some("codex"), Some("pi"), Some("amp"), None] {
            assert!(!is_claude_code(other), "{other:?}");
        }
    }

    #[test]
    fn seeds_differ_and_stay_in_range() {
        assert_ne!(seed("t1"), seed("t2"));
        for id in ["", "t1", "a-much-longer-thread-id"] {
            assert!((0.0..1.0).contains(&seed(id)), "{id}");
        }
    }

    #[test]
    fn calm_mascots_tick_slowly_and_stop_when_none_are_on_screen() {
        let dir = tempfile::tempdir().unwrap();
        let mut s = Pim::new(dir.path().into(), std::sync::Arc::new(pim_client::credentials::MemoryStore::new()));
        assert_eq!(pace(&mut s, 10.0), None);
        s.mascots_calm = true;
        assert!(pace(&mut s, 10.0).unwrap().0);
        assert!(!pace(&mut s, 10.0 + CALM_FRAME / 2.0).unwrap().0);
        assert!(pace(&mut s, 10.0 + CALM_FRAME * 1.5).unwrap().0);
        s.mascots_calm = false;
        assert_eq!(pace(&mut s, 20.0), None);
    }

    #[test]
    fn the_shader_is_valid_wgsl() {
        let module = wgpu::naga::front::wgsl::parse_str(include_str!("mascot.wgsl")).expect("parses");
        wgpu::naga::valid::Validator::new(wgpu::naga::valid::ValidationFlags::all(), wgpu::naga::valid::Capabilities::empty())
            .validate(&module)
            .expect("validates");
    }
}
