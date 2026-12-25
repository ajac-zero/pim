// Sprig, Pim's mascot for a coding thread: a teal egg-shaped sprite with a cream face, a bulb on an antenna,
// two floating mitten hands and two round feet, raymarched into an effect slot on a transparent ground.

struct Slot {
    rect: vec4<f32>,      // x, y, width, height in the pass target's pixels
    viewport: vec2<f32>,  // the pass target's size
    time: f32,
    state: f32,           // 0 calm, 1 working, 2 waiting for you, 3 failed
    seed: f32,
    encoded: f32,         // 1 when the target takes sRGB-encoded values
}

@group(0) @binding(0) var<uniform> slot: Slot;

struct Out {
    @builtin(position) position: vec4<f32>,
    @location(0) uv: vec2<f32>,
}

@vertex
fn vs(@builtin(vertex_index) i: u32) -> Out {
    let corner = vec2<f32>(f32(i & 1u), f32(i >> 1u));
    let at = (slot.rect.xy + corner * slot.rect.zw) / slot.viewport * 2.0 - 1.0;
    return Out(vec4<f32>(at.x, -at.y, 0.0, 1.0), corner);
}

const BODY: f32 = 1.0;
const HAND: f32 = 2.0;
const FOOT: f32 = 3.0;
const STALK: f32 = 4.0;
const BULB: f32 = 5.0;
const EYE: f32 = 6.0;

struct Pose {
    lift: f32,
    pitch: f32,
    roll: f32,
    yaw: f32,
    breathe: f32,
    eye_open: f32,
    left_hand: vec3<f32>,
    right_hand: vec3<f32>,
    left_foot: vec3<f32>,
    right_foot: vec3<f32>,
    antenna: vec3<f32>,
}

var<private> pose: Pose;

fn posed() -> Pose {
    let t = slot.time;
    var p = Pose(0.0, 0.0, 0.0, 0.0, 1.0, 1.0,
        vec3<f32>(-4.7, 4.8, 0.6), vec3<f32>(4.7, 4.8, 0.6),
        vec3<f32>(-1.8, 1.0, 0.5), vec3<f32>(1.8, 1.0, 0.5),
        vec3<f32>(0.3, 11.6, 0.0));
    let blink = fract((t + slot.seed * 7.0) / (3.6 + slot.seed * 1.4));
    if blink > 0.95 { p.eye_open = 0.12; }
    if slot.state > 2.5 {
        // Slumped: tipped forward, hands and antenna hanging, a slow shake of the head.
        p.pitch = 0.3;
        p.lift = -0.45;
        p.yaw = 0.2 * sin(t * 1.7);
        p.eye_open = 0.3;
        p.left_hand = vec3<f32>(-4.5, 3.2, 1.0);
        p.right_hand = vec3<f32>(4.5, 3.2, 1.0);
        p.antenna = vec3<f32>(1.9, 10.3, 0.6);
    } else if slot.state > 1.5 {
        // Waiting: a raised waving hand, a curious tilt, a little bounce.
        p.lift = 0.35 * abs(sin(t * 3.2));
        p.roll = 0.14 + 0.04 * sin(t * 2.1);
        p.right_hand = vec3<f32>(4.9 + 0.8 * sin(t * 8.0), 9.0 + 0.2 * cos(t * 16.0), 0.9);
        p.antenna = vec3<f32>(0.3 + 0.3 * sin(t * 3.2), 11.6, 0.0);
    } else if slot.state > 0.5 {
        // Working: feet scuttling in turn, a bouncing body and swinging hands.
        let step = sin(t * 11.0);
        p.lift = 0.55 * abs(step);
        p.roll = 0.06 * step;
        p.left_foot += vec3<f32>(0.0, 0.9 * max(step, 0.0), 0.7 * step);
        p.right_foot += vec3<f32>(0.0, 0.9 * max(-step, 0.0), -0.7 * step);
        p.left_hand += vec3<f32>(0.0, 0.5 * -step, 1.1 * -step);
        p.right_hand += vec3<f32>(0.0, 0.5 * step, 1.1 * step);
        p.antenna = vec3<f32>(0.3 - 0.7 * step, 11.5, -0.4 * abs(step));
    } else {
        p.breathe = 1.0 + 0.025 * sin(t * 1.8 + slot.seed * 6.28);
        p.left_hand.y += 0.2 * sin(t * 1.8 + slot.seed * 6.28);
        p.right_hand.y += 0.2 * sin(t * 1.8 + slot.seed * 6.28);
    }
    return p;
}

fn turn(v: vec2<f32>, a: f32) -> vec2<f32> {
    let c = cos(a);
    let s = sin(a);
    return vec2<f32>(c * v.x - s * v.y, s * v.x + c * v.y);
}

// A world point in the body's own frame, which pivots above the feet.
fn in_body(world: vec3<f32>) -> vec3<f32> {
    let pivot = vec3<f32>(0.0, 2.5, 0.0);
    var p = world - pivot - vec3<f32>(0.0, pose.lift, 0.0);
    let yz = turn(p.yz, -pose.pitch);
    p = vec3<f32>(p.x, yz.x, yz.y);
    let xy = turn(p.xy, pose.roll);
    p = vec3<f32>(xy.x, xy.y, p.z);
    let xz = turn(p.xz, pose.yaw);
    return vec3<f32>(xz.x, p.y, xz.y) + pivot;
}

fn ellipsoid(p: vec3<f32>, r: vec3<f32>) -> f32 {
    let k0 = length(p / r);
    let k1 = length(p / (r * r));
    return k0 * (k0 - 1.0) / max(k1, 0.0001);
}

fn capsule(p: vec3<f32>, a: vec3<f32>, b: vec3<f32>, r: f32) -> f32 {
    let pa = p - a;
    let ba = b - a;
    let h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
    return length(pa - ba * h) - r;
}

fn nearer(a: vec2<f32>, d: f32, id: f32) -> vec2<f32> {
    if d < a.x { return vec2<f32>(d, id); }
    return a;
}

// The distance to Sprig and which part is nearest.
fn map(world: vec3<f32>) -> vec2<f32> {
    let p = in_body(world);
    // An egg: narrower towards the top.
    let q = p - vec3<f32>(0.0, 6.0, 0.0);
    let taper = 1.0 + 0.045 * clamp(q.y, -4.0, 4.0);
    let egg = vec3<f32>(q.x * taper, q.y / pose.breathe, q.z * taper);
    var hit = vec2<f32>(ellipsoid(egg, vec3<f32>(3.8, 4.1, 3.3)) * 0.85, BODY);
    hit = nearer(hit, capsule(p, vec3<f32>(0.0, 9.7, 0.0), pose.antenna, 0.28), STALK);
    hit = nearer(hit, length(p - pose.antenna) - 0.85, BULB);
    let eye = vec3<f32>(abs(p.x) - 1.25, p.y - 6.6, p.z - 3.05);
    hit = nearer(hit, ellipsoid(eye, vec3<f32>(0.62, 0.85 * pose.eye_open, 0.5)), EYE);
    hit = nearer(hit, ellipsoid(p - pose.left_hand, vec3<f32>(0.95, 1.15, 0.9)), HAND);
    hit = nearer(hit, ellipsoid(p - pose.right_hand, vec3<f32>(0.95, 1.15, 0.9)), HAND);
    hit = nearer(hit, ellipsoid(world - pose.left_foot, vec3<f32>(1.35, 0.85, 1.75)), FOOT);
    hit = nearer(hit, ellipsoid(world - pose.right_foot, vec3<f32>(1.35, 0.85, 1.75)), FOOT);
    return hit;
}

fn normal(p: vec3<f32>) -> vec3<f32> {
    let e = vec2<f32>(1.0, -1.0) * 0.02;
    return normalize(
        e.xyy * map(p + e.xyy).x + e.yyx * map(p + e.yyx).x + e.yxy * map(p + e.yxy).x + e.xxx * map(p + e.xxx).x);
}

fn occlusion(p: vec3<f32>, n: vec3<f32>) -> f32 {
    var shade = 0.0;
    for (var i = 1; i <= 3; i++) {
        let h = 0.35 * f32(i);
        shade += max(h - map(p + n * h).x, 0.0) / f32(i);
    }
    return clamp(1.0 - 0.45 * shade, 0.45, 1.0);
}

fn linear(c: vec3<f32>) -> vec3<f32> {
    return pow(c, vec3<f32>(2.2));
}

fn shade(p: vec3<f32>, part: f32, view: vec3<f32>) -> vec3<f32> {
    let n = normal(p);
    let local = in_body(p);
    var base = linear(vec3<f32>(0.12, 0.71, 0.66));
    var gloss = 0.12;
    var shine = 18.0;
    if part == BODY {
        let face = length((local.xy - vec2<f32>(0.0, 6.2)) / vec2<f32>(2.85, 2.25));
        if local.z > 0.0 {
            base = mix(linear(vec3<f32>(1.0, 0.95, 0.86)), base, smoothstep(0.96, 1.04, face));
        }
    } else if part == FOOT || part == STALK {
        base = linear(vec3<f32>(0.07, 0.48, 0.47));
    } else if part == BULB {
        base = linear(vec3<f32>(1.0, 0.71, 0.15));
    } else if part == EYE {
        base = linear(vec3<f32>(0.08, 0.09, 0.11));
        gloss = 0.9;
        shine = 40.0;
    }

    let key = normalize(vec3<f32>(-0.55, 0.75, 0.65));
    let fill = normalize(vec3<f32>(0.8, 0.1, 0.5));
    let ao = occlusion(p, n);
    var light = vec3<f32>(1.0, 0.93, 0.83) * 0.82 * max(dot(n, key), 0.0)
        + vec3<f32>(0.62, 0.74, 1.0) * 0.28 * max(dot(n, fill), 0.0)
        + vec3<f32>(0.30, 0.31, 0.34) * (0.75 + 0.25 * n.y);
    var color = base * light * ao;
    let half_way = normalize(key - view);
    color += vec3<f32>(gloss) * pow(max(dot(n, half_way), 0.0), shine);

    let edge = pow(1.0 - clamp(dot(n, -view), 0.0, 1.0), 2.5);
    var rim = vec3<f32>(0.35, 0.85, 0.80) * 0.45;
    if slot.state > 0.5 && slot.state < 2.5 {
        rim = vec3<f32>(1.0, 0.62, 0.22) * (0.75 + 0.25 * sin(slot.time * 5.0));
    }
    color += rim * edge;

    if part == BULB {
        var glow = 0.25;
        if slot.state > 0.5 && slot.state < 2.5 { glow = 0.55 + 0.35 * sin(slot.time * 6.0); }
        color += base * glow;
    }
    if slot.state > 2.5 {
        let grey = dot(color, vec3<f32>(0.2126, 0.7152, 0.0722));
        color = mix(color, vec3<f32>(grey), 0.7) * 0.75;
    }
    return clamp(color, vec3<f32>(0.0), vec3<f32>(1.0));
}

// One ray through the slot: premultiplied colour, clear where it misses.
fn trace(uv: vec2<f32>) -> vec4<f32> {
    // A three-quarter view from a little above, with no perspective so small sizes stay crisp.
    let yaw = 0.314;
    let pitch = 0.209;
    let back = vec3<f32>(sin(yaw) * cos(pitch), sin(pitch), cos(yaw) * cos(pitch));
    let right = vec3<f32>(cos(yaw), 0.0, -sin(yaw));
    let up = cross(back, right);
    let at = (uv - 0.5) * vec2<f32>(13.6, -13.6);
    let origin = vec3<f32>(0.0, 6.3, 0.0) + right * at.x + up * at.y + back * 20.0;
    var travelled = 10.0;
    for (var i = 0; i < 56; i++) {
        let p = origin - back * travelled;
        let hit = map(p);
        if hit.x < 0.01 { return vec4<f32>(shade(p, hit.y, -back), 1.0); }
        travelled += hit.x;
        if travelled > 30.0 { break; }
    }
    return vec4<f32>(0.0);
}

@fragment
fn fs(in: Out) -> @location(0) vec4<f32> {
    pose = posed();
    // Four rays a pixel smooth the silhouette and the edges between parts.
    let pixel = 1.0 / slot.rect.zw;
    var sum = vec4<f32>(0.0);
    sum += trace(in.uv + pixel * vec2<f32>(-0.125, -0.375));
    sum += trace(in.uv + pixel * vec2<f32>(0.375, -0.125));
    sum += trace(in.uv + pixel * vec2<f32>(0.125, 0.375));
    sum += trace(in.uv + pixel * vec2<f32>(-0.375, 0.125));
    sum *= 0.25;
    if sum.a <= 0.0 { discard; }
    var color = sum.rgb / sum.a;
    if slot.encoded > 0.5 { color = pow(color, vec3<f32>(1.0 / 2.2)); }
    return vec4<f32>(color * sum.a, sum.a);
}
