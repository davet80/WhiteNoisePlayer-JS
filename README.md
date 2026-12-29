# DT Noise Gen

A no-build, vanilla-JS ambient noise generator built on the Web Audio API, with a choice of animated wireframe and geometric backdrops.

**Live:** <https://davet80.github.io/WhiteNoisePlayer-JS/>

![status](https://img.shields.io/badge/dependencies-none-6ee7d8)

## Features

- **Six noise colors** — white, pink (Paul Kellet filter), brown (leaky integrator), blue, violet, and grey (psychoacoustic approximation), all generated in-browser as seamless 5-second loops with seam crossfading
- **Two field recordings** — ocean waves and a rain/thunder storm, loaded lazily and looped with a crossfaded seam; every stage below shapes them just like the generated colors
- **Live output display** — oscilloscope or log-frequency spectrum, fed from an analyser at the very end of the chain
- **16-band graphic EQ** (20 Hz – 20 kHz peaking filters)
- **Sweepable main filter** (60 Hz – 20 kHz, log scale) with selectable low-pass / band-pass / high-pass mode and resonance
- **Mid/side stereo width** control (mono → wide) with headroom compensation
- **Presets** — Sleep, Focus, Rain, Fire and Wake one-tap configurations
- **Sleep timer** — 15/30/60/90 min with a slow 30-second fade to silence; pausing pauses the countdown
- **Ocean swell** — slow LFO amplitude modulation with adjustable rate and depth
- **Advanced drawer**
  - Rumble high-pass (20 – 500 Hz) and a spectral tilt control (±12 dB between a low and a high shelf)
  - Speed: plays the source 0.25× – 2× for darker/slower or brighter textures (slows the ocean nicely)
  - Crackle: sparse low-passed impulses mixed in before the EQ — embers with brown noise, droplets with pink
  - Space: generated-impulse convolution reverb with size and equal-power wet/dry mix
  - Binaural tone layer: a sine in each ear with an adjustable carrier and beat (delta → gamma), joining after the width matrix so the ears stay separate
  - Limiter: a switchable compressor-as-limiter on a parallel bypass so toggling is transparent
- **Memory** — three user slots (tap to recall, hold to store), a copy-link button that packs the whole state into the URL hash, and reset
- **Backdrop scenes** — six selectable canvas backgrounds: starfield, wireframe tunnel flythrough, wireframe terrain flyover, hexagonal lattice, moiré rings, or off; all react to playback and respect `prefers-reduced-motion` by defaulting to off
- **Settings persistence** — everything survives a reload via localStorage (no cookies: nothing is sent to the server)
- **Keyboard** — Space toggles playback, 1–8 pick a noise type
- **Media keys** — play/pause from hardware keys or the lock screen (Media Session API)
- Click-free start/stop/switch via a persistent fade gain and crossfaded source swaps

## Running

It's a static page — serve the folder any way you like:

```bash
python3 -m http.server 8734
```

then open <http://localhost:8734>.

No dependencies, no build step. The `?v=N` query strings on the CSS/JS links are cache-busters — bump them if you edit those files.

- `script.js` — audio engine and UI controller
- `backdrop.js` — background scene engine (`Backdrop.set(name)`, `Backdrop.setPlaying(bool)`); add a scene by giving it `init()` and `render(dt)` and registering it in `scenes`

## Audio sample credits

- `samples/ocean.mp3` — ["Oceanwavescrushing"](https://commons.wikimedia.org/wiki/File:Oceanwavescrushing.ogg) by Luftrum, [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/), via Wikimedia Commons (re-encoded to MP3)
- `samples/storm.mp3` — ["Thunderstorm after hot summer day (part 3 of 4)"](https://commons.wikimedia.org/wiki/File:Thunderstorm_after_hot_summer_day_17_minutes_03_of_04.ogg) by stephan, public domain, via Wikimedia Commons (re-encoded to MP3)
