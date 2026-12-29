/**
 * Noisefield
 * Audio Engine & UI Controller
 *
 * Signal path (built once in initAudio):
 *
 *   noise source ─┐
 *   crackle ──────┴─> EQ0..EQ15 -> tilt (lo/hi shelf) -> high-pass -> main
 *   filter (LP/BP/HP + Q) -> mid/side width -> merger ─┬─> dry ──┐
 *                                                      └─> reverb ┴─> limiter
 *   (or bypass) -> master volume -> swell LFO gain -> fade -> analyser -> out
 *
 *   binaural tone L/R -> tone level -> master volume (joins post-width so
 *   the two ears stay separate)
 */

// --- Audio Context & Nodes ---
let audioCtx;
let sourceNode;
let filterNode;        // Main sweepable filter (LP / BP / HP)
let hpNode;            // Rumble high-pass
let tiltLowNode;       // Low shelf  (spectral tilt)
let tiltHighNode;      // High shelf (spectral tilt)
let masterVolumeNode;
let swellGainNode;     // Slow LFO amplitude modulation ("ocean swell")
let swellDepthNode;    // LFO depth feeding swellGainNode.gain
let swellLfo;
let fadeGainNode;      // Persistent output fade (click-free start/stop/swap)
let analyserNode;      // Feeds the scope / spectrum display
let eqNodes = [];
const eqBands = [20, 31, 50, 80, 125, 200, 315, 500, 800, 1200, 2000, 3150, 5000, 8000, 12500, 20000];

// Stereo width matrix
let splitter, merger, midGain, sideGain;

// Reverb ("space")
let convolverNode, dryGain, wetGain;

// Limiter with a parallel bypass so it can be switched transparently
let limiterNode, limiterIn, limiterOut, limiterSend, limiterBypass;

// Crackle texture (sparse filtered impulses looped alongside the noise)
let crackleSource, crackleGain;

// Binaural tone layer
let toneOscL, toneOscR, toneLevelNode;

let isPlaying = false;
let currentWidth = 1.0;
let currentNoiseType = 'white';

let buffers = { white: null, pink: null, brown: null, blue: null, violet: null, grey: null, ocean: null, storm: null };

// Field-recording sample types (fetched + decoded rather than generated).
// MP3 decodes everywhere including Safari, unlike Ogg Vorbis.
// Credits: ocean — "Oceanwavescrushing" by Luftrum (CC BY 3.0, Wikimedia
// Commons); storm — "Thunderstorm after hot summer day" by stephan
// (public domain, Wikimedia Commons).
const SAMPLE_URLS = { ocean: 'samples/ocean.mp3', storm: 'samples/storm.mp3' };

// Per-type loop end (seconds) for sample buffers — the crossfaded tail region
// is excluded from the loop, so playback wraps into the blended head
const sampleLoopEnd = {};

// --- DOM Elements ---
const playBtn = document.getElementById('play-btn');
const playText = document.getElementById('play-text');
const pauseText = document.getElementById('pause-text');
const statusText = document.getElementById('status-text');
const statusIndicator = document.querySelector('.status-indicator');

const freqSlider = document.getElementById('freq-slider');
const freqDisplay = document.getElementById('freq-display');

const widthRadios = document.querySelectorAll('input[name="width"]');
const typeRadios = document.querySelectorAll('input[name="noise-type"]');
const sleepRadios = document.querySelectorAll('input[name="sleep"]');
const sleepDisplay = document.getElementById('sleep-display');
const swellToggle = document.getElementById('swell-toggle');
const presetBtns = document.querySelectorAll('.preset-btn');
const backdropRadios = document.querySelectorAll('input[name="backdrop"]');

const filterModeRadios = document.querySelectorAll('input[name="filter-mode"]');
const toneToggle = document.getElementById('tone-toggle');
const limiterToggle = document.getElementById('limiter-toggle');
const scopeModeRadios = document.querySelectorAll('input[name="scope-mode"]');
const advancedDetails = document.getElementById('advanced');

const slotBtns = document.querySelectorAll('.slot-btn');
const copyLinkBtn = document.getElementById('copy-link-btn');
const resetAllBtn = document.getElementById('reset-all-btn');

const eqBoard = document.getElementById('eq-board');
const eqResetBtn = document.getElementById('eq-reset-btn');

const volSlider = document.getElementById('vol-slider');
const volDisplay = document.getElementById('vol-display');

const scopeCanvas = document.getElementById('scope');
const scopeCtx = scopeCanvas.getContext('2d');

// --- Math & Mappings ---
const MIN_FREQ = 60;
const MAX_FREQ = 20000; // fully open ≈ bypass — nothing audible above this

function calculateFrequency(linearValue) {
    const minLog = Math.log(MIN_FREQ);
    const maxLog = Math.log(MAX_FREQ);
    return Math.exp(minLog + ((maxLog - minLog) / 100) * linearValue);
}

// Rumble high-pass: 0 → 20 Hz (effectively off) … 100 → 500 Hz, log scale
function hpFrequency(v) {
    return 20 * Math.pow(25, v / 100);
}

function beatBand(hz) {
    if (hz < 4) return 'delta';
    if (hz < 8) return 'theta';
    if (hz < 13) return 'alpha';
    if (hz < 30) return 'beta';
    return 'gamma';
}

// --- Advanced parameters -------------------------------------------------
// Each entry builds its own slider row (see buildAdvancedUI) and is pushed to
// the audio graph by applyAdv(key). Values live in `adv`.
const ADV = {
    q:          { label: 'Resonance',    min: 0.3,  max: 12,  step: 0.1,   def: 0.5,  fmt: v => `Q ${v.toFixed(1)}` },
    hp:         { label: 'High-Pass',    min: 0,    max: 100, step: 1,     def: 0,    fmt: v => v === 0 ? 'OFF' : `${Math.round(hpFrequency(v))} Hz` },
    tilt:       { label: 'Spectral Tilt', min: -12, max: 12,  step: 0.5,   def: 0,    fmt: v => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB` },
    rate:       { label: 'Speed',        min: 0.25, max: 2,   step: 0.01,  def: 1,    fmt: v => `${v.toFixed(2)}×` },
    crackle:    { label: 'Crackle',      min: 0,    max: 100, step: 1,     def: 0,    fmt: v => v === 0 ? 'OFF' : `${v}%` },
    rvSize:     { label: 'Space Size',   min: 0.3,  max: 6,   step: 0.1,   def: 2,    fmt: v => `${v.toFixed(1)} s` },
    rvMix:      { label: 'Space Mix',    min: 0,    max: 100, step: 1,     def: 0,    fmt: v => v === 0 ? 'DRY' : `${v}%` },
    swellRate:  { label: 'Swell Rate',   min: 0.02, max: 0.3, step: 0.005, def: 0.07, fmt: v => `${(1 / v).toFixed(0)} s cycle` },
    swellDepth: { label: 'Swell Depth',  min: 0,    max: 70,  step: 1,     def: 35,   fmt: v => `${v}%` },
    toneCarrier:{ label: 'Carrier',      min: 80,   max: 500, step: 1,     def: 200,  fmt: v => `${v} Hz` },
    toneBeat:   { label: 'Beat',         min: 0.5,  max: 40,  step: 0.5,   def: 6,    fmt: v => `${v.toFixed(1)} Hz · ${beatBand(v)}` },
    toneLevel:  { label: 'Tone Level',   min: 0,    max: 100, step: 1,     def: 20,   fmt: v => `${v}%` }
};

const adv = {};
Object.keys(ADV).forEach(k => { adv[k] = ADV[k].def; });

let filterMode = 'lowpass';
let toneOn = false;
let limiterOn = false;
let scopeMode = 'scope';

const FLAT_EQ = new Array(eqBands.length).fill(0);

// Honour reduced-motion by default; a saved choice overrides it
const REDUCED_MOTION = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
let currentBackdrop = REDUCED_MOTION ? 'off' : 'stars';

const DEFAULTS = Object.freeze({
    type: 'white', width: 1.0, vol: 50, freq: 50, eq: FLAT_EQ, swell: false,
    bg: currentBackdrop, filterMode: 'lowpass', toneOn: false, limiter: false, scopeMode: 'scope',
    ...Object.fromEntries(Object.keys(ADV).map(k => [k, ADV[k].def]))
});

// --- Settings Persistence ---
// Storage keys keep the original app name so settings saved before the
// rename to Noisefield are still found
const STORAGE_KEY = 'dt-noise-gen-settings';
const SLOTS_KEY = 'dt-noise-gen-slots';
const ADV_OPEN_KEY = 'dt-noise-gen-advanced-open';

function collectSettings() {
    return {
        type: currentNoiseType,
        width: currentWidth,
        vol: parseInt(volSlider.value, 10),
        freq: parseInt(freqSlider.value, 10),
        eq: Array.from(eqBoard.querySelectorAll('.eq-slider'), s => parseFloat(s.value)),
        swell: swellToggle.checked,
        bg: currentBackdrop,
        filterMode,
        toneOn,
        limiter: limiterOn,
        scopeMode,
        ...adv
    };
}

function saveSettings() {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(collectSettings()));
    } catch (e) { /* private browsing / storage full — persistence is best-effort */ }
}

// Applies a settings object to the UI, pushes it to the audio graph, and
// saves. Missing keys are left untouched. Also used by presets and slots.
function applySettings(s) {
    if (s.type) typeRadios.forEach(r => { r.checked = (r.value === s.type); });
    if (s.width != null) widthRadios.forEach(r => { r.checked = (parseFloat(r.value) === s.width); });
    if (s.vol != null) volSlider.value = s.vol;
    if (s.freq != null) freqSlider.value = s.freq;
    if (Array.isArray(s.eq)) {
        eqBoard.querySelectorAll('.eq-slider').forEach((slider, index) => {
            const v = s.eq[index] ?? 0;
            slider.value = v;
            setEqBand(index, v);
        });
    }
    if (s.swell != null) swellToggle.checked = s.swell;
    if (s.bg) backdropRadios.forEach(r => { r.checked = (r.value === s.bg); });
    if (s.filterMode) filterModeRadios.forEach(r => { r.checked = (r.value === s.filterMode); });
    if (s.toneOn != null) toneToggle.checked = s.toneOn;
    if (s.limiter != null) limiterToggle.checked = s.limiter;
    if (s.scopeMode) scopeModeRadios.forEach(r => { r.checked = (r.value === s.scopeMode); });

    Object.keys(ADV).forEach(key => {
        if (s[key] == null || typeof s[key] !== 'number') return;
        const spec = ADV[key];
        adv[key] = Math.min(spec.max, Math.max(spec.min, s[key]));
        const slider = document.getElementById(`adv-${key}`);
        if (slider) slider.value = adv[key];
        renderAdvValue(key);
        applyAdv(key);
    });

    updateVolume();
    updateFrequency();
    updateFilterMode();
    updateStereoWidth();
    updateSwell();
    updateTone();
    updateLimiter();
    updateScopeMode();
    updateBackdrop();
    updateNoiseType(); // restarts playback only if the type actually changed
    saveSettings();
}

function loadSettings() {
    let s = null;
    try {
        s = JSON.parse(localStorage.getItem(STORAGE_KEY));
    } catch (e) { /* corrupt entry — fall back to defaults */ }
    // Merge over defaults so settings saved by an older version pick up sane
    // values for controls that did not exist yet
    applySettings({ ...DEFAULTS, ...(s && typeof s === 'object' ? s : {}) });
}

// --- Presets ---
// freq is the main slider position (0-100 on the 60 Hz – 20 kHz log scale)
const PRESETS = {
    sleep: { ...DEFAULTS, type: 'brown', width: 0.5, vol: 40, freq: 16, swell: true, tilt: -3, rvSize: 3, rvMix: 15 },   // ~150 Hz cutoff, distant
    focus: { ...DEFAULTS, type: 'pink',  width: 1.0, vol: 55, freq: 60 },                                                 // ~2 kHz cutoff
    // Pink noise keeps the high-frequency "patter" that reads as rainfall; the
    // low-mid bump adds body, the ~1.2 kHz cutoff tames the hiss and a little
    // crackle gives individual drops
    rain:  { ...DEFAULTS, type: 'pink',  width: 1.5, vol: 60, freq: 52, eq: [0, 0, 1, 2, 3, 3, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0], crackle: 30, rvMix: 10 },
    fire:  { ...DEFAULTS, type: 'brown', width: 1.0, vol: 55, freq: 45, crackle: 75, rate: 0.8, tilt: -2 },               // slowed brown + heavy crackle
    wake:  { ...DEFAULTS, type: 'blue',  width: 1.0, vol: 55, freq: 100, tilt: 3 }                                       // bright, fully open
};

presetBtns.forEach(btn => {
    btn.addEventListener('click', () => {
        applySettings(PRESETS[btn.dataset.preset]);
        // A preset is a request to hear something — start playback if stopped
        if (!isPlaying) setPlaying(true);
    });
});

// --- UI Builders ---
function formatEqLabel(freq) {
    if (freq >= 1000) return (freq / 1000).toFixed(1).replace('.0', '') + 'k';
    return freq.toString();
}

// Single path for pushing a band's gain to its EQ node
function setEqBand(index, value, timeConstant = 0.05) {
    if (eqNodes[index] && audioCtx) {
        eqNodes[index].gain.setTargetAtTime(value, audioCtx.currentTime, timeConstant);
    }
}

function buildEqUI() {
    eqBoard.innerHTML = '';
    eqBands.forEach((freq, index) => {
        const bandDiv = document.createElement('div');
        bandDiv.className = 'eq-band';

        const sliderContainer = document.createElement('div');
        sliderContainer.className = 'eq-slider-container';

        const slider = document.createElement('input');
        slider.type = 'range';
        slider.className = 'eq-slider';
        slider.min = '-15';
        slider.max = '15';
        slider.value = '0';
        slider.step = '1';
        slider.addEventListener('input', (e) => {
            setEqBand(index, parseFloat(e.target.value));
            saveSettings();
        });

        const label = document.createElement('span');
        label.className = 'eq-label';
        label.textContent = formatEqLabel(freq);

        sliderContainer.appendChild(slider);
        bandDiv.appendChild(sliderContainer);
        bandDiv.appendChild(label);
        eqBoard.appendChild(bandDiv);
    });
}

function renderAdvValue(key) {
    const el = document.getElementById(`adv-val-${key}`);
    if (el) el.textContent = ADV[key].fmt(adv[key]);
}

// Fills every <div class="adv-sliders" data-keys="a,b,c"> with slider rows
function buildAdvancedUI() {
    document.querySelectorAll('.adv-sliders').forEach(container => {
        container.dataset.keys.split(',').forEach(key => {
            const spec = ADV[key];
            if (!spec) return;

            const group = document.createElement('div');
            group.className = 'control-group';

            const header = document.createElement('div');
            header.className = 'control-header';
            const label = document.createElement('label');
            label.htmlFor = `adv-${key}`;
            label.textContent = spec.label;
            const value = document.createElement('span');
            value.className = 'value-display';
            value.id = `adv-val-${key}`;
            header.appendChild(label);
            header.appendChild(value);

            const slider = document.createElement('input');
            slider.type = 'range';
            slider.className = 'custom-slider';
            slider.id = `adv-${key}`;
            slider.min = spec.min;
            slider.max = spec.max;
            slider.step = spec.step;
            slider.value = adv[key];
            slider.addEventListener('input', () => {
                adv[key] = parseFloat(slider.value);
                renderAdvValue(key);
                applyAdv(key);
                saveSettings();
            });

            group.appendChild(header);
            group.appendChild(slider);
            container.appendChild(group);
            renderAdvValue(key);
        });
    });
}

buildEqUI();
buildAdvancedUI();

eqResetBtn.addEventListener('click', () => {
    eqBoard.querySelectorAll('.eq-slider').forEach((slider, index) => {
        slider.value = '0';
        setEqBand(index, 0);
    });
    saveSettings();
});

function updateVolume() {
    const val = volSlider.value;
    volDisplay.textContent = `${val}%`;
    if (masterVolumeNode && audioCtx) {
        masterVolumeNode.gain.setTargetAtTime(val / 100, audioCtx.currentTime, 0.05);
    }
}

volSlider.addEventListener('input', () => {
    updateVolume();
    saveSettings();
});

// --- Audio Algorithms ---

// ~46 ms of extra generated signal crossfaded into the buffer head so that
// looping from the last sample back to sample 0 stays continuous (otherwise
// filter state resets at the seam produce an audible pop every 5 s).
const SEAM_FADE_SAMPLES = 2048;

function blendLoopSeam(out, extra) {
    const F = extra.length;
    for (let i = 0; i < F; i++) {
        const w = i / F;
        out[i] = extra[i] * (1 - w) + out[i] * w;
    }
}

// Returns a per-sample generator for a noise color. Each call to the returned
// function produces the next sample, carrying filter state across calls.
function createNoiseGenerator(type) {
    // Pink noise filter state (Paul Kellet's method)
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    // Brown noise integrator state
    let lastOut = 0;
    // One-sample memories for differentiated colors
    let prevWhite = 0;
    let prevPink = 0;

    const pink = () => {
        const white = Math.random() * 2 - 1;
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.96900 * b2 + white * 0.1538520;
        b3 = 0.86650 * b3 + white * 0.3104856;
        b4 = 0.55000 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.0168980;
        const v = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11; // gain compensation
        b6 = white * 0.115926;
        return v;
    };

    const brown = () => {
        const white = Math.random() * 2 - 1;
        lastOut = (lastOut + (0.02 * white)) / 1.02;
        return lastOut * 3.5; // gain compensation
    };

    const violet = () => {
        // Differentiated white: +6 dB/oct
        const white = Math.random() * 2 - 1;
        const v = (white - prevWhite) * 0.5;
        prevWhite = white;
        return v;
    };

    switch (type) {
        case 'white':
            return () => Math.random() * 2 - 1;
        case 'pink':
            return pink;
        case 'brown':
            return brown;
        case 'violet':
            return violet;
        case 'blue':
            // Differentiated pink: pink's -3 dB/oct plus +6 dB/oct = +3 dB/oct
            return () => {
                const p = pink();
                const v = (p - prevPink) * 3.0; // gain compensation
                prevPink = p;
                return v;
            };
        case 'grey':
            // Psychoacoustic approximation: deep lows + bright highs, scooped
            // mids — perceived as roughly equal loudness across the spectrum
            return () => 0.55 * brown() + 0.45 * violet();
    }
}

// Field recordings are typically far quieter than full-scale generated noise,
// so boost them to a comparable loudness. RMS-targeted with a peak cap:
// quiet rain gets lifted until the loudest transient (a thunder clap)
// approaches full scale, never past it.
const SAMPLE_TARGET_RMS = 0.15;

function normalizeSampleBuffer(buffer) {
    let sumSquares = 0;
    let peak = 0;
    let count = 0;
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const data = buffer.getChannelData(channel);
        for (let i = 0; i < data.length; i++) {
            const v = data[i];
            sumSquares += v * v;
            const a = Math.abs(v);
            if (a > peak) peak = a;
        }
        count += data.length;
    }
    const rms = Math.sqrt(sumSquares / count);
    if (!rms || !peak) return;

    const scale = Math.min(SAMPLE_TARGET_RMS / rms, 0.95 / peak);
    if (scale <= 1) return; // already loud enough — never attenuate

    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const data = buffer.getChannelData(channel);
        for (let i = 0; i < data.length; i++) data[i] *= scale;
    }
}

// For decoded samples we can't generate a continuation past the end, so
// instead the head is crossfaded with the tail and the loop region shortened
// to end where the borrowed tail begins — the wrap lands exactly on the
// blended head, so it stays continuous.
function prepareSampleLoop(type, buffer) {
    const F = Math.min(SEAM_FADE_SAMPLES * 4, Math.floor(buffer.length / 8)); // ~0.2 s blend
    const N = buffer.length;
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const data = buffer.getChannelData(channel);
        for (let i = 0; i < F; i++) {
            const w = i / F;
            data[i] = data[i] * w + data[N - F + i] * (1 - w);
        }
    }
    sampleLoopEnd[type] = (N - F) / buffer.sampleRate;
    buffers[type] = buffer;
}

// A mono buffer entering the mid/side matrix collapses to the left channel
// (mid and side cancel on the right at width 1), so duplicate it to stereo
function upmixToStereo(buffer) {
    if (buffer.numberOfChannels >= 2) return buffer;
    const stereo = audioCtx.createBuffer(2, buffer.length, buffer.sampleRate);
    const src = buffer.getChannelData(0);
    stereo.getChannelData(0).set(src);
    stereo.getChannelData(1).set(src);
    return stereo;
}

async function loadSampleBuffer(type) {
    const resp = await fetch(SAMPLE_URLS[type]);
    if (!resp.ok) throw new Error(`sample fetch failed: ${resp.status}`);
    const data = await resp.arrayBuffer();
    const decoded = upmixToStereo(await audioCtx.decodeAudioData(data));
    normalizeSampleBuffer(decoded);
    prepareSampleLoop(type, decoded);
}

function generateNoiseBuffer(type) {
    const bufferSize = audioCtx.sampleRate * 5; // 5 seconds
    const buffer = audioCtx.createBuffer(2, bufferSize, audioCtx.sampleRate);

    for (let channel = 0; channel < 2; channel++) {
        const out = buffer.getChannelData(channel);
        const next = createNoiseGenerator(type);
        for (let i = 0; i < bufferSize; i++) out[i] = next();

        if (type !== 'white') {
            // Filtered colors carry state across samples, so the loop seam
            // needs smoothing (white is uncorrelated — nothing to smooth)
            const extra = new Float32Array(SEAM_FADE_SAMPLES);
            for (let i = 0; i < SEAM_FADE_SAMPLES; i++) extra[i] = next();
            blendLoopSeam(out, extra);
        }
    }
    buffers[type] = buffer;
}

// Crackle: sparse random impulses with a 1–4 ms exponential tail, ~30 per
// second per channel, independent L/R. Low-passed in the graph so it reads
// as embers / droplets rather than digital clicks.
function generateCrackleBuffer() {
    const seconds = 6;
    const sr = audioCtx.sampleRate;
    const N = sr * seconds;
    const buffer = audioCtx.createBuffer(2, N, sr);
    for (let channel = 0; channel < 2; channel++) {
        const d = buffer.getChannelData(channel);
        const count = 30 * seconds;
        for (let n = 0; n < count; n++) {
            const pos = Math.floor(Math.random() * N);
            const amp = Math.pow(Math.random(), 2) * (Math.random() < 0.5 ? -1 : 1);
            const tail = Math.floor(sr * (0.001 + Math.random() * 0.003));
            for (let i = 0; i < tail && pos + i < N; i++) {
                d[pos + i] += amp * Math.exp(-5 * i / tail) * (Math.random() * 0.6 + 0.4);
            }
        }
    }
    return buffer;
}

// Reverb impulse: decaying noise, −60 dB by the end, one-pole darkened so the
// tail reads as a room rather than a hiss. Stereo channels are independent.
function buildReverbImpulse(seconds) {
    const sr = audioCtx.sampleRate;
    const N = Math.max(sr * 0.1, Math.floor(sr * seconds));
    const ir = audioCtx.createBuffer(2, N, sr);
    for (let channel = 0; channel < 2; channel++) {
        const d = ir.getChannelData(channel);
        let lp = 0;
        for (let i = 0; i < N; i++) {
            lp = lp * 0.72 + (Math.random() * 2 - 1) * 0.28;
            d[i] = lp * Math.exp(-6.9 * i / N);
        }
    }
    return ir;
}

let reverbRebuildTimer = 0;
function scheduleReverbRebuild() {
    if (!audioCtx) return;
    clearTimeout(reverbRebuildTimer);
    reverbRebuildTimer = setTimeout(() => {
        convolverNode.buffer = buildReverbImpulse(adv.rvSize);
    }, 150);
}

// --- Audio Initialization ---
function initAudio() {
    if (audioCtx) return;

    audioCtx = new (window.AudioContext || window.webkitAudioContext)();

    // 1. EQ
    eqNodes = eqBands.map((freq) => {
        const node = audioCtx.createBiquadFilter();
        node.type = 'peaking';
        node.frequency.value = freq;
        node.Q.value = 1.4; // roughly 1 octave bandwidth
        node.gain.value = 0;
        return node;
    });
    eqBoard.querySelectorAll('.eq-slider').forEach((slider, index) => {
        eqNodes[index].gain.value = parseFloat(slider.value);
    });

    // 2. Spectral tilt: a low shelf and a high shelf pulled in opposite
    //    directions around ~1 kHz
    tiltLowNode = audioCtx.createBiquadFilter();
    tiltLowNode.type = 'lowshelf';
    tiltLowNode.frequency.value = 500;
    tiltHighNode = audioCtx.createBiquadFilter();
    tiltHighNode.type = 'highshelf';
    tiltHighNode.frequency.value = 2000;

    // 3. Rumble high-pass and the main sweepable filter
    hpNode = audioCtx.createBiquadFilter();
    hpNode.type = 'highpass';
    hpNode.Q.value = 0.7;
    filterNode = audioCtx.createBiquadFilter();
    filterNode.type = filterMode;
    filterNode.Q.value = adv.q;

    // 4. Stereo width matrix
    setupMidSideRouting();

    // 5. Reverb with an equal-power dry/wet crossfade
    convolverNode = audioCtx.createConvolver();
    convolverNode.buffer = buildReverbImpulse(adv.rvSize);
    dryGain = audioCtx.createGain();
    wetGain = audioCtx.createGain();

    // 6. Limiter with parallel bypass
    limiterIn = audioCtx.createGain();
    limiterOut = audioCtx.createGain();
    limiterSend = audioCtx.createGain();
    limiterBypass = audioCtx.createGain();
    limiterNode = audioCtx.createDynamicsCompressor();
    limiterNode.threshold.value = -8;
    limiterNode.knee.value = 4;
    limiterNode.ratio.value = 12;
    limiterNode.attack.value = 0.003;
    limiterNode.release.value = 0.25;
    limiterIn.connect(limiterSend);
    limiterSend.connect(limiterNode);
    limiterNode.connect(limiterOut);
    limiterIn.connect(limiterBypass);
    limiterBypass.connect(limiterOut);

    // 7. Master volume
    masterVolumeNode = audioCtx.createGain();
    masterVolumeNode.gain.value = volSlider.value / 100;

    // 8. Ocean swell: a sub-audio sine LFO modulating a gain stage.
    //    Depth 0 = off; when on, gain oscillates within [1 - 2d, 1] so the
    //    swell never pushes the signal above unity.
    swellGainNode = audioCtx.createGain();
    swellGainNode.gain.value = 1;
    swellDepthNode = audioCtx.createGain();
    swellDepthNode.gain.value = 0;
    swellLfo = audioCtx.createOscillator();
    swellLfo.type = 'sine';
    swellLfo.frequency.value = adv.swellRate;
    swellLfo.connect(swellDepthNode);
    swellDepthNode.connect(swellGainNode.gain);
    swellLfo.start();

    // 9. Output fade and analyser
    fadeGainNode = audioCtx.createGain();
    fadeGainNode.gain.value = 0;
    analyserNode = audioCtx.createAnalyser();
    analyserNode.fftSize = 4096;
    analyserNode.smoothingTimeConstant = 0.78;

    // 10. Crackle texture, looping from init; silent until mixed in
    crackleSource = audioCtx.createBufferSource();
    crackleSource.buffer = generateCrackleBuffer();
    crackleSource.loop = true;
    const crackleLP = audioCtx.createBiquadFilter();
    crackleLP.type = 'lowpass';
    crackleLP.frequency.value = 3200;
    crackleGain = audioCtx.createGain();
    crackleGain.gain.value = 0;
    crackleSource.connect(crackleLP);
    crackleLP.connect(crackleGain);
    crackleGain.connect(eqNodes[0]);
    crackleSource.start();

    // 11. Binaural tone: two sines, one per ear, joining after the width
    //     matrix so they are never summed together
    toneOscL = audioCtx.createOscillator();
    toneOscR = audioCtx.createOscillator();
    toneOscL.type = 'sine';
    toneOscR.type = 'sine';
    const toneMerger = audioCtx.createChannelMerger(2);
    toneOscL.connect(toneMerger, 0, 0);
    toneOscR.connect(toneMerger, 0, 1);
    toneLevelNode = audioCtx.createGain();
    toneLevelNode.gain.value = 0;
    toneMerger.connect(toneLevelNode);
    toneLevelNode.connect(masterVolumeNode);
    toneOscL.start();
    toneOscR.start();

    // 12. Wire the static graph ONCE. startSound() only attaches a source.
    for (let i = 0; i < eqNodes.length - 1; i++) eqNodes[i].connect(eqNodes[i + 1]);
    eqNodes[eqNodes.length - 1].connect(tiltLowNode);
    tiltLowNode.connect(tiltHighNode);
    tiltHighNode.connect(hpNode);
    hpNode.connect(filterNode);
    filterNode.connect(splitter);
    merger.connect(dryGain);
    merger.connect(convolverNode);
    convolverNode.connect(wetGain);
    dryGain.connect(limiterIn);
    wetGain.connect(limiterIn);
    limiterOut.connect(masterVolumeNode);
    masterVolumeNode.connect(swellGainNode);
    swellGainNode.connect(fadeGainNode);
    fadeGainNode.connect(analyserNode);
    analyserNode.connect(audioCtx.destination);

    // Push every current setting into the fresh graph
    Object.keys(ADV).forEach(applyAdv);
    updateFrequency();
    updateFilterMode();
    updateStereoWidth();
    updateVolume();
    updateSwell();
    updateTone();
    updateLimiter();
}

function setupMidSideRouting() {
    splitter = audioCtx.createChannelSplitter(2);

    const midMix = audioCtx.createGain();
    midMix.gain.value = 0.5;
    const sPos = audioCtx.createGain(); sPos.gain.value = 0.5;
    const sNeg = audioCtx.createGain(); sNeg.gain.value = -0.5;

    splitter.connect(midMix, 0);
    splitter.connect(midMix, 1);
    splitter.connect(sPos, 0);
    splitter.connect(sNeg, 1);

    const sideMix = audioCtx.createGain();
    sPos.connect(sideMix);
    sNeg.connect(sideMix);

    // midGain doubles as headroom compensation — see updateStereoWidth()
    midGain = audioCtx.createGain(); midGain.gain.value = 1.0;
    sideGain = audioCtx.createGain(); sideGain.gain.value = currentWidth;
    midMix.connect(midGain);
    sideMix.connect(sideGain);

    const outL = audioCtx.createGain();
    const outR = audioCtx.createGain();
    const sideInvert = audioCtx.createGain(); sideInvert.gain.value = -1.0;
    midGain.connect(outL);
    midGain.connect(outR);
    sideGain.connect(outL);
    sideGain.connect(sideInvert);
    sideInvert.connect(outR);

    merger = audioCtx.createChannelMerger(2);
    outL.connect(merger, 0, 0);
    outR.connect(merger, 0, 1);
}

// Pushes one advanced parameter to the graph (no-op before initAudio)
function applyAdv(key) {
    if (!audioCtx) return;
    const now = audioCtx.currentTime;
    const v = adv[key];
    switch (key) {
        case 'q':
            filterNode.Q.setTargetAtTime(v, now, 0.05);
            break;
        case 'hp':
            hpNode.frequency.setTargetAtTime(hpFrequency(v), now, 0.05);
            break;
        case 'tilt':
            tiltLowNode.gain.setTargetAtTime(-v / 2, now, 0.05);
            tiltHighNode.gain.setTargetAtTime(v / 2, now, 0.05);
            break;
        case 'rate':
            if (sourceNode) sourceNode.playbackRate.setTargetAtTime(v, now, 0.1);
            break;
        case 'crackle':
            crackleGain.gain.setTargetAtTime(Math.pow(v / 100, 1.5) * 0.9, now, 0.05);
            break;
        case 'rvSize':
            scheduleReverbRebuild();
            break;
        case 'rvMix': {
            const m = (v / 100) * Math.PI / 2;
            dryGain.gain.setTargetAtTime(Math.cos(m), now, 0.05);
            wetGain.gain.setTargetAtTime(Math.sin(m), now, 0.05);
            break;
        }
        case 'swellRate':
            swellLfo.frequency.setTargetAtTime(v, now, 0.5);
            break;
        case 'swellDepth':
            updateSwell();
            break;
        case 'toneCarrier':
        case 'toneBeat':
            toneOscL.frequency.setTargetAtTime(adv.toneCarrier, now, 0.05);
            toneOscR.frequency.setTargetAtTime(adv.toneCarrier + adv.toneBeat, now, 0.05);
            break;
        case 'toneLevel':
            updateTone();
            break;
    }
}

const FADE_TIME = 0.06; // seconds — click-free start/stop/swap ramp

// Guards against a slow sample download finishing after the user has already
// switched to something else or pressed stop
let startToken = 0;

async function startSound() {
    if (!audioCtx) initAudio();
    // 'interrupted' (iOS after a call/Siri) and 'suspended' both need a resume
    if (audioCtx.state !== 'running') audioCtx.resume().catch(() => {});

    const type = currentNoiseType;
    const token = ++startToken;

    if (!buffers[type]) {
        if (SAMPLE_URLS[type]) {
            statusText.textContent = 'LOADING';
            try {
                await loadSampleBuffer(type);
            } catch (e) {
                if (token === startToken) statusText.textContent = 'ERROR';
                return;
            }
        } else {
            generateNoiseBuffer(type);
        }
    }

    // Superseded while loading (new selection, or user pressed stop)
    if (token !== startToken || !isPlaying) return;
    statusText.textContent = 'ONLINE';

    const now = audioCtx.currentTime;
    let startAt = now;

    fadeGainNode.gain.cancelScheduledValues(now);

    if (sourceNode) {
        // Fade the current source out, then bring the new one in — no clicks
        const old = sourceNode;
        fadeGainNode.gain.setValueAtTime(fadeGainNode.gain.value, now);
        fadeGainNode.gain.linearRampToValueAtTime(0, now + FADE_TIME);
        old.stop(now + FADE_TIME + 0.01);
        old.onended = () => old.disconnect();
        startAt = now + FADE_TIME;
    } else {
        fadeGainNode.gain.setValueAtTime(0, now);
    }

    sourceNode = audioCtx.createBufferSource();
    sourceNode.buffer = buffers[type];
    sourceNode.loop = true;
    sourceNode.playbackRate.value = adv.rate;
    if (sampleLoopEnd[type]) sourceNode.loopEnd = sampleLoopEnd[type];
    sourceNode.connect(eqNodes[0]);
    sourceNode.start(startAt);

    fadeGainNode.gain.linearRampToValueAtTime(1, startAt + FADE_TIME);
}

function stopSound(fadeSeconds = FADE_TIME) {
    if (sourceNode && audioCtx) {
        const now = audioCtx.currentTime;
        const old = sourceNode;

        // Ramp down before stopping so pausing never pops
        fadeGainNode.gain.cancelScheduledValues(now);
        fadeGainNode.gain.setValueAtTime(fadeGainNode.gain.value, now);
        fadeGainNode.gain.linearRampToValueAtTime(0, now + fadeSeconds);
        old.stop(now + fadeSeconds + 0.01);
        old.onended = () => old.disconnect();

        sourceNode = null;
    }
}

// --- Playback State ---

// Single entry point for every play/stop path: button, keys, sleep timer
function setPlaying(playing, fadeSeconds = FADE_TIME) {
    isPlaying = playing;

    if (playing) {
        startSound();
        playBtn.classList.add('playing');
        statusIndicator.classList.add('playing');
        playText.classList.add('hidden');
        pauseText.classList.remove('hidden');
        statusText.textContent = 'ONLINE';
    } else {
        stopSound(fadeSeconds);
        playBtn.classList.remove('playing');
        statusIndicator.classList.remove('playing');
        playText.classList.remove('hidden');
        pauseText.classList.add('hidden');
        statusText.textContent = 'OFFLINE';
    }

    Backdrop.setPlaying(playing);
    setScopeRunning(playing, fadeSeconds);
    updateMediaSession();
}

playBtn.addEventListener('click', () => setPlaying(!isPlaying));

// Keyboard: Space toggles playback, 1–8 pick a noise type
document.addEventListener('keydown', (e) => {
    if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = e.target.tagName;
    if (e.code === 'Space') {
        // Let buttons, links and the Advanced summary keep their own Space handling
        if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY' || tag === 'INPUT') return;
        e.preventDefault();
        setPlaying(!isPlaying);
    } else if (/^Digit[1-8]$/.test(e.code) && tag !== 'INPUT') {
        const radio = typeRadios[parseInt(e.code.slice(5), 10) - 1];
        if (radio) {
            radio.checked = true;
            updateNoiseType();
            saveSettings();
        }
    }
});

// --- Scope / Spectrum display ---
let scopeRunning = false;
let scopeStopAt = 0;
let scopeW = 0, scopeH = 0;

function resizeScope() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    scopeW = scopeCanvas.clientWidth;
    scopeH = scopeCanvas.clientHeight;
    scopeCanvas.width = Math.round(scopeW * dpr);
    scopeCanvas.height = Math.round(scopeH * dpr);
    scopeCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (!scopeRunning) drawScopeIdle();
}

function drawScopeGrid() {
    scopeCtx.clearRect(0, 0, scopeW, scopeH);
    scopeCtx.strokeStyle = 'rgba(148, 181, 215, 0.08)';
    scopeCtx.lineWidth = 1;
    scopeCtx.beginPath();
    for (let i = 1; i < 4; i++) {
        const y = Math.round(scopeH * i / 4) + 0.5;
        scopeCtx.moveTo(0, y);
        scopeCtx.lineTo(scopeW, y);
    }
    for (let i = 1; i < 8; i++) {
        const x = Math.round(scopeW * i / 8) + 0.5;
        scopeCtx.moveTo(x, 0);
        scopeCtx.lineTo(x, scopeH);
    }
    scopeCtx.stroke();
}

function drawScopeIdle() {
    drawScopeGrid();
    scopeCtx.strokeStyle = 'rgba(110, 231, 216, 0.35)';
    scopeCtx.lineWidth = 1.5;
    scopeCtx.beginPath();
    scopeCtx.moveTo(0, scopeH / 2 + 0.5);
    scopeCtx.lineTo(scopeW, scopeH / 2 + 0.5);
    scopeCtx.stroke();
}

let timeData, freqData;

function drawScopeFrame() {
    drawScopeGrid();
    if (!analyserNode) return;

    if (scopeMode === 'spectrum') {
        if (!freqData) freqData = new Uint8Array(analyserNode.frequencyBinCount);
        analyserNode.getByteFrequencyData(freqData);

        const nyquist = audioCtx.sampleRate / 2;
        const bins = freqData.length;
        const fill = scopeCtx.createLinearGradient(0, 0, 0, scopeH);
        fill.addColorStop(0, 'rgba(110, 231, 216, 0.45)');
        fill.addColorStop(1, 'rgba(110, 231, 216, 0.02)');

        scopeCtx.beginPath();
        scopeCtx.moveTo(0, scopeH);
        // Log frequency axis, 20 Hz – 20 kHz, peak-held across each pixel's bin span
        let prevBin = 0;
        for (let x = 0; x <= scopeW; x++) {
            const f = 20 * Math.pow(1000, x / scopeW);
            const bin = Math.min(bins - 1, Math.floor(f / nyquist * bins));
            let v = freqData[bin];
            for (let b = prevBin; b < bin; b++) if (freqData[b] > v) v = freqData[b];
            prevBin = bin;
            scopeCtx.lineTo(x, scopeH - (v / 255) * (scopeH - 4));
        }
        scopeCtx.lineTo(scopeW, scopeH);
        scopeCtx.closePath();
        scopeCtx.fillStyle = fill;
        scopeCtx.fill();
        scopeCtx.strokeStyle = 'rgba(110, 231, 216, 0.9)';
        scopeCtx.lineWidth = 1.5;
        scopeCtx.stroke();
    } else {
        if (!timeData) timeData = new Float32Array(analyserNode.fftSize);
        analyserNode.getFloatTimeDomainData(timeData);

        // Show ~one quarter of the window so individual grains stay visible
        const samples = timeData.length >> 2;
        scopeCtx.strokeStyle = 'rgba(110, 231, 216, 0.9)';
        scopeCtx.lineWidth = 1.5;
        scopeCtx.shadowColor = 'rgba(110, 231, 216, 0.5)';
        scopeCtx.shadowBlur = 6;
        scopeCtx.beginPath();
        for (let x = 0; x <= scopeW; x++) {
            const i = Math.floor(x / scopeW * (samples - 1));
            const y = scopeH / 2 - timeData[i] * (scopeH / 2 - 2);
            if (x === 0) scopeCtx.moveTo(x, y); else scopeCtx.lineTo(x, y);
        }
        scopeCtx.stroke();
        scopeCtx.shadowBlur = 0;
    }
}

function scopeLoop() {
    drawScopeFrame();
    if (isPlaying || performance.now() < scopeStopAt) {
        requestAnimationFrame(scopeLoop);
    } else {
        scopeRunning = false;
        drawScopeIdle();
    }
}

// Keeps drawing through the stop fade so the trace visibly dies away
function setScopeRunning(playing, fadeSeconds) {
    if (playing) {
        if (!scopeRunning) {
            scopeRunning = true;
            requestAnimationFrame(scopeLoop);
        }
    } else {
        scopeStopAt = performance.now() + (fadeSeconds + 0.3) * 1000;
    }
}

function updateScopeMode() {
    scopeModeRadios.forEach(r => { if (r.checked) scopeMode = r.value; });
    if (!scopeRunning) drawScopeIdle();
}

scopeModeRadios.forEach(r => r.addEventListener('change', () => {
    updateScopeMode();
    saveSettings();
}));

window.addEventListener('resize', resizeScope);

// --- Media Session (hardware media keys / lock-screen controls) ---
function updateMediaSession() {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({
        title: 'Noisefield',
        artist: SAMPLE_URLS[currentNoiseType] ? currentNoiseType : `${currentNoiseType} noise`
    });
    navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
}

if ('mediaSession' in navigator) {
    navigator.mediaSession.setActionHandler('play', () => { if (!isPlaying) setPlaying(true); });
    navigator.mediaSession.setActionHandler('pause', () => { if (isPlaying) setPlaying(false); });
    navigator.mediaSession.setActionHandler('stop', () => { if (isPlaying) setPlaying(false); });
}

// --- Sleep Timer ---
const SLEEP_FADE = 30; // seconds — slow enough not to register if you're drifting off
let sleepRemainingMs = 0;

function renderSleepDisplay() {
    if (sleepRemainingMs > 0) {
        const totalSec = Math.round(sleepRemainingMs / 1000);
        const m = Math.floor(totalSec / 60);
        const s = String(totalSec % 60).padStart(2, '0');
        sleepDisplay.textContent = `${m}:${s}`;
    } else {
        sleepDisplay.textContent = 'OFF';
    }
}

sleepRadios.forEach(radio => {
    radio.addEventListener('change', () => {
        sleepRemainingMs = parseInt(radio.value, 10) * 60000;
        renderSleepDisplay();
    });
});

// Counts down only while playing, so pausing also pauses the timer
setInterval(() => {
    if (sleepRemainingMs > 0 && isPlaying) {
        sleepRemainingMs -= 1000;
        if (sleepRemainingMs <= 0) {
            sleepRemainingMs = 0;
            sleepRadios.forEach(r => { r.checked = (r.value === '0'); });
            setPlaying(false, SLEEP_FADE);
        }
        renderSleepDisplay();
    }
}, 1000);

// --- Main controls ---

function updateFrequency() {
    const freq = calculateFrequency(freqSlider.value);
    freqDisplay.textContent = `${Math.round(freq)} Hz`;
    if (filterNode && audioCtx) {
        filterNode.frequency.setTargetAtTime(freq, audioCtx.currentTime, 0.05);
    }
}

freqSlider.addEventListener('input', () => {
    updateFrequency();
    saveSettings();
});

function updateFilterMode() {
    filterModeRadios.forEach(r => { if (r.checked) filterMode = r.value; });
    if (filterNode) filterNode.type = filterMode;
}

filterModeRadios.forEach(r => r.addEventListener('change', () => {
    updateFilterMode();
    saveSettings();
}));

function updateStereoWidth() {
    let widthVal = 1.0;
    widthRadios.forEach(radio => { if (radio.checked) widthVal = parseFloat(radio.value); });
    currentWidth = widthVal;

    if (midGain && sideGain && audioCtx) {
        // The mid/side matrix peaks at max(1, width) per channel — scale both
        // paths down so WIDE can't push full-scale noise past the DAC ceiling
        const comp = 1 / Math.max(1, currentWidth);
        midGain.gain.setTargetAtTime(comp, audioCtx.currentTime, 0.1);
        sideGain.gain.setTargetAtTime(currentWidth * comp, audioCtx.currentTime, 0.1);
    }
}

widthRadios.forEach(radio => radio.addEventListener('change', () => {
    updateStereoWidth();
    saveSettings();
}));

function updateNoiseType() {
    let type = currentNoiseType;
    typeRadios.forEach(radio => { if (radio.checked) type = radio.value; });

    const changed = type !== currentNoiseType;
    currentNoiseType = type;

    if (changed && isPlaying && audioCtx) startSound(); // seamless buffer swap
    updateMediaSession();
}

typeRadios.forEach(radio => radio.addEventListener('change', () => {
    updateNoiseType();
    saveSettings();
}));

function updateSwell() {
    if (swellGainNode && audioCtx) {
        const depth = swellToggle.checked ? adv.swellDepth / 100 : 0;
        const now = audioCtx.currentTime;
        // Keep the modulation range at [1 - 2d, 1] so peaks stay at unity
        swellGainNode.gain.setTargetAtTime(1 - depth, now, 0.5);
        swellDepthNode.gain.setTargetAtTime(depth, now, 0.5);
    }
}

swellToggle.addEventListener('change', () => {
    updateSwell();
    saveSettings();
});

function updateTone() {
    toneOn = toneToggle.checked;
    if (toneLevelNode && audioCtx) {
        // A sine needs far less gain than full-scale noise to sit alongside it
        const level = toneOn ? Math.pow(adv.toneLevel / 100, 2) * 0.3 : 0;
        toneLevelNode.gain.setTargetAtTime(level, audioCtx.currentTime, 0.3);
    }
}

toneToggle.addEventListener('change', () => {
    updateTone();
    saveSettings();
});

function updateLimiter() {
    limiterOn = limiterToggle.checked;
    if (limiterSend && audioCtx) {
        const now = audioCtx.currentTime;
        limiterSend.gain.setTargetAtTime(limiterOn ? 1 : 0, now, 0.05);
        limiterBypass.gain.setTargetAtTime(limiterOn ? 0 : 1, now, 0.05);
    }
}

limiterToggle.addEventListener('change', () => {
    updateLimiter();
    saveSettings();
});

function updateBackdrop() {
    backdropRadios.forEach(radio => { if (radio.checked) currentBackdrop = radio.value; });
    Backdrop.set(currentBackdrop);
}

backdropRadios.forEach(radio => radio.addEventListener('change', () => {
    updateBackdrop();
    saveSettings();
}));

// --- Memory: user slots, share link, reset ---------------------------------
// Slots: tap to recall, hold ~0.6 s to store (hardware-sampler style)
const SLOT_HOLD_MS = 600;

function loadSlots() {
    try {
        return JSON.parse(localStorage.getItem(SLOTS_KEY)) || {};
    } catch (e) { return {}; }
}

function renderSlots() {
    const slots = loadSlots();
    slotBtns.forEach(btn => btn.classList.toggle('filled', !!slots[btn.dataset.slot]));
}

function flashButton(btn, text, ms = 1100) {
    const original = btn.dataset.label || btn.textContent;
    btn.dataset.label = original;
    btn.textContent = text;
    btn.classList.add('flash');
    clearTimeout(btn._flashTimer);
    btn._flashTimer = setTimeout(() => {
        btn.textContent = original;
        btn.classList.remove('flash');
    }, ms);
}

slotBtns.forEach(btn => {
    let holdTimer = 0;
    let stored = false;

    const cancelHold = () => clearTimeout(holdTimer);

    btn.addEventListener('pointerdown', () => {
        stored = false;
        btn.classList.add('holding');
        holdTimer = setTimeout(() => {
            stored = true;
            const slots = loadSlots();
            slots[btn.dataset.slot] = collectSettings();
            try { localStorage.setItem(SLOTS_KEY, JSON.stringify(slots)); } catch (e) { /* best-effort */ }
            renderSlots();
            flashButton(btn, 'SAVED');
        }, SLOT_HOLD_MS);
    });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => btn.addEventListener(ev, () => {
        cancelHold();
        btn.classList.remove('holding');
    }));
    btn.addEventListener('contextmenu', e => e.preventDefault()); // long-press on mobile
    btn.addEventListener('click', () => {
        if (stored) { stored = false; return; }
        const slot = loadSlots()[btn.dataset.slot];
        if (slot) {
            applySettings({ ...DEFAULTS, ...slot });
            flashButton(btn, 'LOADED');
        } else {
            flashButton(btn, 'EMPTY');
        }
    });
});

// Share link: settings packed into the URL hash as base64url JSON
function encodeSettings(s) {
    const json = JSON.stringify(s);
    const b64 = btoa(unescape(encodeURIComponent(json)));
    return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeSettings(str) {
    const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(decodeURIComponent(escape(atob(b64))));
}

copyLinkBtn.addEventListener('click', async () => {
    const url = `${location.origin}${location.pathname}#s=${encodeSettings(collectSettings())}`;
    try {
        await navigator.clipboard.writeText(url);
        flashButton(copyLinkBtn, 'COPIED');
    } catch (e) {
        window.prompt('Copy this link:', url);
    }
});

resetAllBtn.addEventListener('click', () => {
    applySettings(DEFAULTS);
    flashButton(resetAllBtn, 'RESET');
});

// Settings arriving via a shared link win over the stored ones
function applyLinkSettings() {
    const m = location.hash.match(/[#&]s=([A-Za-z0-9_-]+)/);
    if (!m) return false;
    try {
        const s = decodeSettings(m[1]);
        if (s && typeof s === 'object') {
            applySettings({ ...DEFAULTS, ...s });
            history.replaceState(null, '', location.pathname + location.search);
            return true;
        }
    } catch (e) { /* malformed link — ignore */ }
    return false;
}

// Remember whether the Advanced drawer was open
advancedDetails.addEventListener('toggle', () => {
    try { localStorage.setItem(ADV_OPEN_KEY, advancedDetails.open ? '1' : '0'); } catch (e) { /* best-effort */ }
});
try {
    if (localStorage.getItem(ADV_OPEN_KEY) === '1') advancedDetails.open = true;
} catch (e) { /* best-effort */ }

// --- Init ---
backdropRadios.forEach(r => { r.checked = (r.value === currentBackdrop); });
loadSettings();
applyLinkSettings();
renderSlots();
resizeScope();
renderSleepDisplay();
