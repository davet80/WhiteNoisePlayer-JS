/**
 * Backdrop — animated canvas scenes behind the panel.
 *
 * Scenes: stars (classic starfield), tunnel (wireframe tube flythrough),
 * terrain (wireframe landscape flyover), hex (fine hexagonal lattice with
 * travelling brightness waves), moire (drifting concentric-ring interference),
 * off (static; the body gradient shows through).
 *
 * All motion is dt-scaled so speed is frame-rate independent. Every scene
 * reads `playing` and runs faster (or, for stars, reverses) during playback.
 */
const Backdrop = (() => {
    const canvas = document.getElementById('backdrop');
    const ctx = canvas.getContext('2d');

    let W = 0, H = 0, DPR = 1;
    let playing = false;
    let current = null;
    let rafId = 0;
    let lastT = 0;

    // Palette as "r, g, b" so scenes can build rgba() strings cheaply
    const MINT = '110, 231, 216';
    const ICE = '170, 200, 228';
    const WHITE = '230, 237, 245';
    const BLUE = '122, 165, 255';
    const BG = '#07090d';

    const TAU = Math.PI * 2;

    // ------------------------------------------------------------------
    // Stars — the original starfield. Drifts outward at rest, inward while
    // playing. Needs an opaque trail fill, so it owns its own clear.
    // ------------------------------------------------------------------
    const stars = {
        N: 800,
        FOV: 300,
        list: [],
        init() {
            this.list = [];
            for (let i = 0; i < this.N; i++) this.list.push(this.spawn());
            ctx.fillStyle = BG;
            ctx.fillRect(0, 0, W, H);
        },
        spawn() {
            const colors = ['143, 211, 199', ICE, WHITE, '255, 255, 255'];
            return {
                x: (Math.random() - 0.5) * W * 2,
                y: (Math.random() - 0.5) * H * 2,
                z: Math.random() * W,
                pz: 0,
                rgb: colors[Math.floor(Math.random() * colors.length)]
            };
        },
        render(dt) {
            ctx.fillStyle = 'rgba(7, 9, 13, 0.45)'; // trail
            ctx.fillRect(0, 0, W, H);

            const speed = (playing ? -2 : 2) * (dt / 16.7);
            const cx = W / 2, cy = H / 2, fov = this.FOV;

            for (const s of this.list) {
                s.pz = s.z;
                s.z -= speed;

                if (s.z < 1) {
                    s.z = W;
                    s.x = (Math.random() - 0.5) * W * 2;
                    s.y = (Math.random() - 0.5) * H * 2;
                    s.pz = s.z;
                } else if (s.z > W) {
                    s.z = 1 + Math.random() * 4;
                    s.x = (Math.random() - 0.5) * W * (s.z / fov);
                    s.y = (Math.random() - 0.5) * H * (s.z / fov);
                    s.pz = s.z;
                }

                const sx = (s.x / s.z) * fov + cx;
                const sy = (s.y / s.z) * fov + cy;
                const px = (s.x / s.pz) * fov + cx;
                const py = (s.y / s.pz) * fov + cy;

                const b = Math.max(0.1, 1 - s.z / W);
                ctx.beginPath();
                ctx.moveTo(px, py);
                ctx.lineTo(sx, sy);
                ctx.strokeStyle = `rgba(${s.rgb}, ${b})`;
                ctx.lineWidth = b * 3;
                ctx.stroke();
            }
        }
    };

    // ------------------------------------------------------------------
    // Tunnel — fly through a twisting wireframe tube. Rings sit at fixed
    // world depths; the camera advances and follows the tube's centre line.
    // ------------------------------------------------------------------
    const tunnel = {
        RINGS: 44,
        DZ: 64,
        SIDES: 14,
        R: 240,
        FOV: 320,
        cam: 0,
        init() { this.cam = 0; },
        centre(z) {
            return [
                Math.sin(z * 0.0021) * 420 + Math.sin(z * 0.0007) * 200,
                Math.cos(z * 0.0017) * 260
            ];
        },
        render(dt) {
            ctx.clearRect(0, 0, W, H);

            this.cam += (playing ? 0.32 : 0.11) * dt;
            const total = this.RINGS * this.DZ;
            const cx = W / 2, cy = H / 2;
            const [camX, camY] = this.centre(this.cam - 120); // slight lag smooths the ride
            const first = Math.floor(this.cam / this.DZ) + 1;

            let prev = null;
            for (let i = this.RINGS; i >= 1; i--) { // far to near
                const wz = (first + i - 1) * this.DZ;
                const depth = wz - this.cam;
                const [ox, oy] = this.centre(wz);
                const scale = this.FOV / depth;
                const twist = wz * 0.0015;
                const fade = 1 - depth / total;

                const pts = new Array(this.SIDES);
                for (let k = 0; k < this.SIDES; k++) {
                    const a = twist + (k / this.SIDES) * TAU;
                    pts[k] = [
                        cx + (ox - camX + Math.cos(a) * this.R) * scale,
                        cy + (oy - camY + Math.sin(a) * this.R) * scale
                    ];
                }

                const alpha = 0.05 + 0.6 * Math.pow(fade, 1.6);
                ctx.lineWidth = 0.6 + 1.1 * fade;

                // Ring
                ctx.strokeStyle = `rgba(${MINT}, ${alpha})`;
                ctx.beginPath();
                ctx.moveTo(pts[0][0], pts[0][1]);
                for (let k = 1; k < this.SIDES; k++) ctx.lineTo(pts[k][0], pts[k][1]);
                ctx.closePath();
                ctx.stroke();

                // Longitudinal struts to the ring behind
                if (prev) {
                    ctx.strokeStyle = `rgba(${ICE}, ${alpha * 0.7})`;
                    ctx.beginPath();
                    for (let k = 0; k < this.SIDES; k++) {
                        ctx.moveTo(prev[k][0], prev[k][1]);
                        ctx.lineTo(pts[k][0], pts[k][1]);
                    }
                    ctx.stroke();
                }
                prev = pts;
            }
        }
    };

    // ------------------------------------------------------------------
    // Terrain — wireframe landscape flyover with a carved valley under the
    // camera path. Rows are fixed world depths; columns converge on the
    // vanishing point at the horizon.
    // ------------------------------------------------------------------
    const terrain = {
        COLS: 72,
        ROWS: 36,
        DX: 110,
        DZ: 70,
        FOV: 300,
        CAMH: 170,
        cam: 0,
        init() { this.cam = 0; },
        height(x, z) {
            let h = 70 * Math.sin(x * 0.004 + z * 0.003)
                + 45 * Math.sin(x * 0.013 - z * 0.006 + 1.7)
                + 35 * Math.sin(z * 0.011 + x * 0.007)
                + 18 * Math.sin(x * 0.031 + z * 0.019);
            const u = x / 650;
            h -= 110 * Math.exp(-u * u); // valley
            return h;
        },
        render(dt) {
            ctx.clearRect(0, 0, W, H);

            this.cam += (playing ? 0.3 : 0.1) * dt;
            const total = this.ROWS * this.DZ;
            const cx = W / 2, cy = H * 0.46;
            const first = Math.floor(this.cam / this.DZ) + 1;
            const half = this.COLS / 2;

            // Horizon glow
            const g = ctx.createLinearGradient(0, cy - 40, 0, cy + 60);
            g.addColorStop(0, 'rgba(110, 231, 216, 0)');
            g.addColorStop(0.5, 'rgba(110, 231, 216, 0.10)');
            g.addColorStop(1, 'rgba(110, 231, 216, 0)');
            ctx.fillStyle = g;
            ctx.fillRect(0, cy - 40, W, 100);

            let prev = null;
            for (let i = this.ROWS; i >= 1; i--) { // far to near
                const wz = (first + i - 1) * this.DZ;
                const depth = wz - this.cam;
                const scale = this.FOV / depth;
                const fade = 1 - depth / total;

                const pts = new Array(this.COLS + 1);
                for (let j = 0; j <= this.COLS; j++) {
                    const x = (j - half) * this.DX;
                    const h = this.height(x, wz);
                    pts[j] = [cx + x * scale, cy + (this.CAMH - h) * scale];
                }

                const alpha = 0.04 + 0.55 * Math.pow(fade, 1.4);
                ctx.lineWidth = 0.6 + 0.9 * fade;

                // Row
                ctx.strokeStyle = `rgba(${MINT}, ${alpha})`;
                ctx.beginPath();
                let drawing = false;
                for (let j = 0; j <= this.COLS; j++) {
                    const [px, py] = pts[j];
                    const onscreen = px > -60 && px < W + 60;
                    if (onscreen && !drawing) { ctx.moveTo(px, py); drawing = true; }
                    else if (onscreen) ctx.lineTo(px, py);
                    else drawing = false;
                }
                ctx.stroke();

                // Columns to the row behind
                if (prev) {
                    ctx.strokeStyle = `rgba(${ICE}, ${alpha * 0.6})`;
                    ctx.beginPath();
                    for (let j = 0; j <= this.COLS; j++) {
                        const [px, py] = pts[j];
                        if (px < -60 || px > W + 60) continue;
                        ctx.moveTo(prev[j][0], prev[j][1]);
                        ctx.lineTo(px, py);
                    }
                    ctx.stroke();
                }
                prev = pts;
            }
        }
    };

    // ------------------------------------------------------------------
    // Hex — a fine pointy-top hexagonal lattice. Two wandering wave sources
    // modulate cell brightness; cells are batched by brightness level so the
    // whole field is ~12 stroke calls.
    // ------------------------------------------------------------------
    const hex = {
        S: 13,
        LEVELS: 12,
        phase: 0,
        init() { this.phase = 0; },
        render(dt) {
            ctx.clearRect(0, 0, W, H);

            this.phase += dt * 0.001 * (playing ? 1.5 : 0.55);
            const t = this.phase;
            const s = this.S;
            const w = Math.sqrt(3) * s;
            const h = 1.5 * s;
            const cols = Math.ceil(W / w) + 2;
            const rows = Math.ceil(H / h) + 2;

            const c1x = W * 0.35 + Math.sin(t * 0.13) * W * 0.25;
            const c1y = H * 0.4 + Math.cos(t * 0.11) * H * 0.25;
            const c2x = W * 0.65 - Math.sin(t * 0.09) * W * 0.25;
            const c2y = H * 0.6 - Math.cos(t * 0.15) * H * 0.25;

            const paths = [];
            for (let l = 0; l < this.LEVELS; l++) paths.push(new Path2D());

            // Unit hexagon offsets (pointy top)
            const ox = new Array(6), oy = new Array(6);
            for (let k = 0; k < 6; k++) {
                const a = Math.PI / 6 + (k / 6) * TAU;
                ox[k] = Math.cos(a) * s;
                oy[k] = Math.sin(a) * s;
            }

            for (let r = -1; r < rows; r++) {
                const cy = r * h;
                const shift = (r & 1) ? w / 2 : 0;
                for (let c = -1; c < cols; c++) {
                    const cx = c * w + shift;
                    const d1 = Math.hypot(cx - c1x, cy - c1y);
                    const d2 = Math.hypot(cx - c2x, cy - c2y);
                    const v = 0.5 + 0.25 * Math.sin(d1 / 46 - t * 2.1) + 0.25 * Math.sin(d2 / 61 + t * 1.4);
                    let lvl = Math.floor(v * this.LEVELS);
                    if (lvl < 0) lvl = 0; else if (lvl >= this.LEVELS) lvl = this.LEVELS - 1;
                    const p = paths[lvl];
                    p.moveTo(cx + ox[0], cy + oy[0]);
                    for (let k = 1; k < 6; k++) p.lineTo(cx + ox[k], cy + oy[k]);
                    p.closePath();
                }
            }

            ctx.lineWidth = 1;
            for (let l = 0; l < this.LEVELS; l++) {
                const u = l / (this.LEVELS - 1);
                const alpha = 0.025 + 0.4 * Math.pow(u, 2.2);
                // Cool-to-mint ramp
                const rgb = u > 0.66 ? MINT : (u > 0.33 ? ICE : BLUE);
                ctx.strokeStyle = `rgba(${rgb}, ${alpha})`;
                ctx.stroke(paths[l]);
            }
        }
    };

    // ------------------------------------------------------------------
    // Moiré — three sets of concentric rings with slightly different spacing
    // and slowly drifting centres. The interference is the picture.
    // ------------------------------------------------------------------
    const moire = {
        phase: 0,
        init() { this.phase = 0; },
        render(dt) {
            ctx.clearRect(0, 0, W, H);

            this.phase += dt * 0.001 * (playing ? 1.3 : 0.45);
            const p = this.phase;
            const maxR = Math.hypot(W, H) * 0.75;
            const cx = W / 2, cy = H / 2;

            const sets = [
                { x: cx + Math.sin(p * 0.21) * W * 0.12, y: cy + Math.cos(p * 0.17) * H * 0.12, gap: 9.0, rgb: MINT, a: 0.22, drift: p * 7 },
                { x: cx - Math.sin(p * 0.15) * W * 0.12, y: cy - Math.cos(p * 0.23) * H * 0.10, gap: 9.7, rgb: ICE, a: 0.20, drift: -p * 5 },
                { x: cx + Math.cos(p * 0.09) * W * 0.06, y: cy + Math.sin(p * 0.12) * H * 0.06, gap: 10.6, rgb: BLUE, a: 0.14, drift: p * 3 }
            ];

            ctx.lineWidth = 1;
            for (const s of sets) {
                let r = ((s.drift % s.gap) + s.gap) % s.gap;
                ctx.strokeStyle = `rgba(${s.rgb}, ${s.a})`;
                ctx.beginPath();
                for (; r < maxR; r += s.gap) {
                    ctx.moveTo(s.x + r, s.y);
                    ctx.arc(s.x, s.y, r, 0, TAU);
                }
                ctx.stroke();
            }
        }
    };

    const off = {
        init() { ctx.clearRect(0, 0, W, H); },
        render() { /* static */ }
    };

    const scenes = { stars, tunnel, terrain, hex, moire, off };

    // ------------------------------------------------------------------
    // Engine
    // ------------------------------------------------------------------
    function resize() {
        DPR = Math.min(window.devicePixelRatio || 1, 2);
        W = window.innerWidth;
        H = window.innerHeight;
        canvas.width = Math.round(W * DPR);
        canvas.height = Math.round(H * DPR);
        canvas.style.width = W + 'px';
        canvas.style.height = H + 'px';
        ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
        if (current) scenes[current].init();
    }

    function frame(t) {
        rafId = 0;
        const dt = lastT ? Math.min(t - lastT, 50) : 16.7; // clamp after tab sleep
        lastT = t;
        scenes[current].render(dt);
        if (current !== 'off') rafId = requestAnimationFrame(frame);
    }

    function set(name) {
        if (!scenes[name]) name = 'stars';
        if (name === current) return;
        current = name;
        scenes[name].init();
        lastT = 0;
        if (!rafId && name !== 'off') rafId = requestAnimationFrame(frame);
    }

    window.addEventListener('resize', resize);
    resize();

    return {
        set,
        get: () => current,
        setPlaying: (v) => { playing = !!v; },
        names: Object.keys(scenes)
    };
})();
