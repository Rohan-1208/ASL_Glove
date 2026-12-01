import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { OutlineEffect } from 'three/examples/jsm/effects/OutlineEffect.js'
import { FRAMES, FRAME_MS, features, predict, isWaving, WAVE_WINDOW_MS, SIGN_FRAMES, SIGN_FRAME_MS, signFeatures, trainSigns, classify, leaveOneOutAccuracy } from './model.js'
const PARAMS = {
  bg: 0x2a1121,
  hand: 0xE7A183,
  shirt: 0x303030,
  vest: 0xE7D55C,
  wrist: 0.1,
  // Starting finger bend: open hand, same as the sliders' start value
  thumb: 0.2,
  index: 0.2,
  middle: 0.2,
  ring: 0.2,
  pinky: 0.2,
  thumbz: -0.15, 
  indexz: -0.3,
  middlez: -0.08,
  ringz: -0.22,
  pinkyz: -0.52
}
// Opened from this laptop (usb_bridge.py): the gloves stream at /right and /left on the same server.
// Opened from a glove over Wi-Fi: each glove is its own server (http://right.local, http://left.local).
// Override when needed (e.g. Android, no mDNS): /?right=192.168.1.20&left=192.168.1.21
const query = new URLSearchParams(location.search)
const onLaptop = ['localhost', '127.0.0.1'].includes(location.hostname)
const gloveUrl = (name) => {
  const host = query.get(name)
  if (!host) return onLaptop ? `${location.origin}/${name}` : `http://${name}.local`
  return host.startsWith('http') ? host : `http://${host}`
}
// mirror: hand.glb is a left hand, so the right glove flips it on X.
// gyroAxis: which glove gyro reading drives each 3D axis (x = tilt front/back, y = turn, z = tilt
// side to side). Measured on the right glove: side to side moves gyroY, front/back moves gyroZ.
// gyroSign: calibration knob if a glove's rotation moves the wrong way (1 or -1).
// pins: which ADC pin each finger's flex sensor is wired to on that glove (36 = VP, 39 = VN).
// bendAt / foldBelow: fixed raw reading at or above / at or below which a finger counts as bent, for sensors with too little range to
// learn automatically. Overrides calibration and the learned range for that finger.
const GLOVES = [
  { name: 'left', url: gloveUrl('left'), x: -1.5, mirror: 1, gyroAxis: { x: 'gyroZ', y: 'gyroX', z: 'gyroY' }, gyroSign: { x: 1, y: 1, z: 1 },
    // Measured on our left glove: its sensors are wired to different pins than the right glove's.
    pins: { thumb: 35, Index: 36, Middle: 34, Ring: 32, Pinky: 39 },
    bendAt: { thumb: 1, Index: 1, Middle: 40, Ring: 119, Pinky: 1 } }, // raw reading at which each finger folds
  { name: 'right', url: gloveUrl('right'), x: 1.5, mirror: -1, gyroAxis: { x: 'gyroZ', y: 'gyroX', z: 'gyroY' }, gyroSign: { x: 1, y: 1, z: 1 },
    pins: { thumb: 35, Index: 32, Middle: 39, Ring: 36, Pinky: 34 },
    foldBelow: { Pinky: 15 }, // this pinky reads ~35+ straight and drops to 0 when bent
    bentOn: { Ring: 0.2 } }, // ring folds at 20% of its learned range instead of BENT_ON
]
window.gloves = GLOVES // inspect live state from the browser console, e.g. gloves[1].latest

const setPrediction = (text) => {
  const el = document.getElementById('prediction')
  el.textContent = text
  el.classList.remove('empty')
  // Everything translated so far, newest last (the last HISTORY_WORDS), as a running sentence
  translated.push(text)
  document.getElementById('history').textContent = translated.slice(-HISTORY_WORDS).join('  →  ')
}
const translated = []
const HISTORY_WORDS = 12
const HINT = 'Hold a sign for a moment to translate it.'
const setHint = (text = HINT) => { document.getElementById('hint').textContent = text }
const soundOn = () => document.getElementById('muteButton').getAttribute('aria-pressed') == 'true'

// Only connected gloves are shown (3D hand, status, finger bars, sliders).
// With none connected, both stay visible so the Practice sliders still work.
const updateVisibility = () => {
  const anyOnline = GLOVES.some((g) => g.online)
  const shown = GLOVES.filter((g) => !anyOnline || g.online)
  for (const g of GLOVES) {
    const visible = shown.includes(g)
    document.getElementById('status-' + g.name).hidden = !visible
    if (g.holder) {
      g.holder.visible = visible
      g.holder.position.x = shown.length == 1 ? 0 : g.x // a single hand sits in the middle
    }
    if (g.simBox) g.simBox.hidden = !visible
    if (fingerBars[g.name]) fingerBars[g.name].box.hidden = !visible
  }
}

for (const glove of GLOVES) {
  const status = document.getElementById('status-' + glove.name)
  glove.source = new EventSource(glove.url + '/events')
  const setOnline = (online) => {
    glove.online = online
    status.classList.toggle('online', online)
    status.querySelector('small').textContent = online ? 'Connected' : 'Not found'
    updateVisibility()
  }
  glove.source.addEventListener('open', () => setOnline(true))
  glove.source.addEventListener('error', () => setOnline(false))
  glove.source.addEventListener('prediction', (e) => {
    const prediction = JSON.parse(e.data).pred
    setPrediction(`${prediction} (${glove.name})`)
    if (soundOn())
      speakText(prediction)
  })
}

// Finger keys as sent in the firmware's JSON
const FINGERS = ['thumb', 'Index', 'Middle', 'Ring', 'Pinky']

const announce = (text, spoken = text) => {
  setPrediction(text)
  if (soundOn()) {
    speechSynthesis.cancel() // say the latest change, not a backlog
    speakText(spoken)
  }
}

// One glove: translate automatically. Hold a hand shape for HOLD_MS and its word (SIGNS table) is
// shown and spoken once; it speaks again only after the shape changes. The first shape after the
// page opens isn't spoken (that's usually your hand at rest). Trained signs only apply to the right
// glove (they were recorded on it); the left glove alone uses SIGNS. Both gloves: every combination
// is its own sentence, a LEFT_SENTENCES sentence said to a RIGHT_AUDIENCE person.
const HOLD_MS = 800 // calibration knob: how long a shape must be held
const WAVE_GRACE_MS = 1000 // calibration knob: after waving stops, finger shapes are ignored this long
const shapeOf = (glove) => FINGERS.map((f) => ((+(glove.shown ?? glove.latest)[f] || 0) / FULL_BEND >= SHAPE_BENT ? 0 : 1)).join('')
const handShape = (glove, now) => (now - (glove.lastWave ?? 0) < WAVE_GRACE_MS ? 'wave' : shapeOf(glove))
const wordOf = (shape) => (shape == 'wave' ? 'Bye' : SIGNS[shape])
const pairState = {} // hold/said timing for the two-hand combination
setInterval(() => {
  const online = GLOVES.filter((g) => g.online)
  if (busy) return
  const now = Date.now()
  if (online.length == 2) return translatePair(now)
  // One glove: that one. None: the Practice sliders.
  const glove = online[0] ?? signGlove
  let shape
  if (signModel && glove == signGlove && glove.online) {
    // Your trained signs: the last 2 s of finger bends + motion. "Rest" and unsure results say nothing.
    if ((glove.frames?.length ?? 0) < SIGN_FRAMES) return
    const r = classify(signModel, signFeatures(glove.frames))
    shape = r.confidence >= SIGN_MIN_CONFIDENCE ? `sign:${r.label}` : 'unsure'
  } else {
    // Built-in words. Waving is its own sign: "Bye". Shaking the hand jostles the finger sensors, so
    // while waving (and for WAVE_GRACE_MS after) the finger shape is ignored instead of read as stray words.
    shape = handShape(glove, now)
  }
  if (shape != glove.shape) {
    glove.shape = shape
    glove.shapeSince = now
    return
  }
  if (now - glove.shapeSince < HOLD_MS || shape == glove.saidShape) return
  const first = glove.saidShape == null
  glove.saidShape = shape
  const trained = shape.startsWith('sign:') ? shape.slice(5) : null
  const word = trained ? (trained == 'Rest' ? null : trained) : wordOf(shape)
  if (first || !word) return
  announce(word)
  setHint(trained ? 'Recognised with your trained signs.'
    : shape == 'wave' ? 'Read an open hand, waving.'
    : `Read thumb to pinky as ${shape} (1 = straight, 0 = bent). Change your hand for the next word.`)
}, 100)

// Both gloves: same hold-then-speak-once rule, on the left and right shapes together.
const translatePair = (now) => {
  const [left, right] = ['left', 'right'].map((n) => handShape(GLOVES.find((g) => g.name == n), now))
  const shape = `${left}|${right}`
  if (shape != pairState.shape) return Object.assign(pairState, { shape, since: now })
  if (now - pairState.since < HOLD_MS || shape == pairState.said) return
  const first = pairState.said == null
  pairState.said = shape
  if (first) return
  announce(PAIRS[shape] ?? pairPhrase(left, right))
  setHint(`Read left ${left}, right ${right} (thumb to pinky, 1 = straight, 0 = bent).`)
}

// BINARY_FINGERS = true: real gloves show each finger as 0 (straight) or 1 (bent), nothing in
// between. Hysteresis keeps a finger near the line from flickering: it turns bent above BENT_ON and
// straight again below BENT_OFF of its normalised range. Off: fingers bend smoothly 0..1.
const BINARY_FINGERS = true
const BENT_ON = 0.3
const BENT_OFF = 0.15
const STRONGEST_MIN = 0.3 // smooth mode: below this no finger counts as moving
// Strongest finger (the one whose normalised change is largest) is only reported in the terminal log.

const onReading = (glove, reading) => {
  glove.latest = reading // full values, kept for the sign model
  if (reading.raw) { // recent motion, for waving
    const now = Date.now()
    glove.motion = (glove.motion ?? []).filter((m) => now - m.t < WAVE_WINDOW_MS)
    glove.motion.push({ t: now, ...Object.fromEntries(['accX', 'accY', 'accZ', 'gyroX', 'gyroY', 'gyroZ'].map((k) => [k, +reading[k] || 0])) })
    if (isWaving(glove.motion, now)) glove.lastWave = now
  }
  if (!reading.raw) { // sliders: show as is
    glove.shown = reading
    glove.apply?.(reading)
    return
  }
  const bend = FINGERS.map((f) => (+reading[f] || 0) / FULL_BEND)
  const byChange = [...FINGERS].sort((a, b) => bend[FINGERS.indexOf(b)] - bend[FINGERS.indexOf(a)])
  let value // finger -> what the 3D hand shows
  if (BINARY_FINGERS) {
    glove.isBent ??= {}
    FINGERS.forEach((f, i) => {
      const on = glove.bentOn?.[f] ?? BENT_ON // per-finger knob; straight again at the same ratio below
      if (bend[i] >= on) glove.isBent[f] = true
      else if (bend[i] <= on * (BENT_OFF / BENT_ON)) glove.isBent[f] = false
    })
    glove.strongest = byChange.find((f) => glove.isBent[f]) ?? null
    value = (f) => (glove.isBent[f] ? FULL_BEND : 0)
  } else {
    glove.isBent = null
    glove.strongest = bend[FINGERS.indexOf(byChange[0])] >= STRONGEST_MIN ? byChange[0] : null
    value = (f) => reading[f]
  }
  glove.shown = { ...reading, ...Object.fromEntries(FINGERS.map((f) => [f, value(f)])) }
  glove.apply?.(glove.shown)
}

// Sliders: bend the 3D fingers without hardware. Same path as real glove data.
for (const glove of GLOVES) {
  glove.sim = { gyroX: 0, gyroY: 0, gyroZ: 0, accX: 0, accY: 0, accZ: 0 }
  glove.latest = glove.sim
  const box = document.createElement('fieldset')
  box.innerHTML = `<legend>${glove.name == 'left' ? 'Left' : 'Right'} hand</legend>`
  for (const f of FINGERS) {
    glove.sim[f] = 0.2
    const label = document.createElement('label')
    label.innerHTML = `<span>${f[0].toUpperCase() + f.slice(1).toLowerCase()}</span><input type="range" min="0" max="1.5" step="0.05" value="0.2">`
    label.querySelector('input').addEventListener('input', (e) => {
      glove.sim[f] = +e.target.value
      onReading(glove, glove.sim)
    })
    box.append(label)
  }
  document.getElementById('sim').append(box)
  glove.simBox = box
}

// ---- Finger calibration: map each glove's raw ADC from "hand flat" to "fist" onto 0..1.2 ----
// Flex sensors with 1 kΩ dividers only move a few dozen ADC steps, too little for the 3D hand or the model.
const pinOf = (glove, f) => glove.pins[f] // each glove's own wiring, set in GLOVES above
const FULL_BEND = 1.2 // same range as the recorded training data
const CAL_STORE = 'glove-calibration-v7' // bump when pins are remapped: older calibrations no longer apply
let calibrations = {}
try { calibrations = JSON.parse(localStorage.getItem(CAL_STORE)) || {} } catch {}
const CAL_MIN_CHANGE = 12 // ADC steps a finger must move between flat and fist to be calibrated
// Drop saved fingers that never changed (e.g. calibrated while a glove's sensors had no power)
for (const [name, cal] of Object.entries(calibrations)) {
  for (const [f, c] of Object.entries(cal)) if (Math.abs(c.bent - c.straight) < CAL_MIN_CHANGE) delete cal[f]
  if (!Object.keys(cal).length) delete calibrations[name]
}

// Without a calibration, each finger learns from its own readings: the first 2 s (hand still and
// straight) give its straight value and its noise level; the furthest it has moved since is
// "fully bent". Thresholds scale with each finger's own noise. Calibration knobs:
const AUTO_SETTLE = 40 // readings (about 2 s) used for straight + noise
const NOISE_DEAD = 2 // changes under 2x the finger's noise count as straight
const NOISE_MIN_RANGE = 4 // a finger must move 4x its noise before it bends the 3D hand
const MIN_NOISE = 2 // ADC steps; floor so a very quiet sensor isn't over-sensitive

const autoRange = (glove, f, raw) => {
  glove.auto ??= {}
  const a = (glove.auto[f] ??= { n: 0, sum: 0, sumSq: 0, smooth: raw, maxDev: 0 })
  a.smooth = a.smooth * 0.7 + raw * 0.3 // smooth out ADC jitter
  if (a.n < AUTO_SETTLE) {
    a.n++
    a.sum += a.smooth
    a.sumSq += a.smooth * a.smooth
    a.base = a.sum / a.n
    a.noise = Math.max(Math.sqrt(Math.max(a.sumSq / a.n - a.base * a.base, 0)), MIN_NOISE)
    return 0
  }
  const dev = Math.abs(a.smooth - a.base)
  a.maxDev = Math.max(a.maxDev, dev)
  if (a.maxDev < NOISE_MIN_RANGE * a.noise || dev < NOISE_DEAD * a.noise) return 0
  return Math.min(dev / a.maxDev, 1)
}

// Median of the last few raw readings per finger: drops single spikes (e.g. a loose wire reading 0)
const MEDIAN_OF = 5 // calibration knob: higher = steadier but slower to follow a bend
const despike = (glove, f, raw) => {
  glove.hist ??= {}
  const h = (glove.hist[f] ??= [])
  h.push(raw)
  if (h.length > MEDIAN_OF) h.shift()
  return [...h].sort((a, b) => a - b)[h.length >> 1]
}

const calibrate = (glove, reading) => {
  if (!reading.raw) return reading
  const cal = calibrations[glove.name]
  for (const f of FINGERS) {
    const raw = despike(glove, f, reading.raw[pinOf(glove, f)])
    const c = cal?.[f]
    const at = glove.bendAt?.[f]
    const below = glove.foldBelow?.[f]
    // bendAt: raw at or above it = bent. foldBelow: for sensors that drop when bent, raw at or below it = bent.
    const t = at != null ? (raw >= at ? 1 : 0)
      : below != null ? (raw <= below ? 1 : 0)
      : c && c.bent != c.straight ? (raw - c.straight) / (c.bent - c.straight)
      : autoRange(glove, f, raw)
    reading[f] = Math.min(Math.max(t, 0), 1) * FULL_BEND
  }
  return reading
}

const showCalibration = () => {
  const names = Object.keys(calibrations)
  document.getElementById('calStatus').textContent = names.length
    ? `Calibrated: ${names.join(' and ')} glove.`
    : 'Not calibrated: fingers use their learned range.'
}
showCalibration()

window.clearCalibration = () => {
  calibrations = {}
  GLOVES.forEach((g) => { g.auto = {} })
  try { localStorage.removeItem(CAL_STORE) } catch {}
  showCalibration()
  setHint('Calibration cleared. Hold your hand flat for a second so each finger relearns straight.')
}

// Average each connected glove's raw pins over 2 s
const averageRaw = async () => {
  const sums = {}
  for (let i = 0; i < 20; i++) {
    for (const g of GLOVES) {
      if (!g.latest.raw) continue
      sums[g.name] ??= { n: 0 }
      sums[g.name].n++
      for (const f of FINGERS) sums[g.name][f] = (sums[g.name][f] || 0) + g.latest.raw[pinOf(g, f)]
    }
    await sleep(100)
  }
  for (const s of Object.values(sums)) for (const f of FINGERS) s[f] /= s.n
  return sums
}

window.calibrateFingers = async () => {
  if (busy) return
  if (!GLOVES.some((g) => g.latest.raw)) return setHint('Connect a glove first. Calibration needs live readings.')
  busy = true
  try {
    announce('Hold your hand flat')
    await sleep(1500)
    const flat = await averageRaw()
    announce('Now make a tight fist')
    await sleep(1500)
    const fist = await averageRaw()
    for (const name of Object.keys(flat)) {
      const cal = {}
      for (const f of FINGERS) {
        const straight = Math.round(flat[name][f])
        const bent = Math.round(fist[name]?.[f] ?? flat[name][f])
        const ok = Math.abs(bent - straight) >= CAL_MIN_CHANGE
        if (ok) cal[f] = { straight, bent } // fingers that barely changed keep their learned range
        termWrite(`calibrate ${name} ${f.toLowerCase()} (pin ${pinOf(GLOVES.find((g) => g.name == name), f)}): flat ${straight} -> fist ${bent}${ok ? '' : '  <- barely changed, not saved: check this sensor'}`)
      }
      if (Object.keys(cal).length) calibrations[name] = cal
      else {
        delete calibrations[name]
        setHint(`Calibration not saved for the ${name} glove: no finger changed. Check its sensors have power.`)
      }
    }
    try { localStorage.setItem(CAL_STORE, JSON.stringify(calibrations)) } catch {}
    showCalibration()
    announce('Calibration done')
  } finally { busy = false }
}

// ---- Terminal: raw pins per glove, readings and glove serial messages ----
const pinNames = (glove) => Object.fromEntries(Object.entries(glove.pins).map(([f, p]) => [p, f.toLowerCase()]))
const termLog = document.getElementById('termlog')
let termPaused = false
const termWrite = (text) => {
  if (termPaused) return
  const atBottom = termLog.scrollTop + termLog.clientHeight >= termLog.scrollHeight - 8
  termLog.append(text + '\n')
  while (termLog.childNodes.length > 300) termLog.firstChild.remove()
  if (atBottom) termLog.scrollTop = termLog.scrollHeight
}
const lastLogged = {}
// Per-finger log: raw ADC, its straight value, normalised bend (0..1), and the strongest finger
const terminalReading = (glove, reading) => {
  const now = Date.now()
  if (!reading.raw || now - (lastLogged[glove.name] || 0) < 500) return // 2 lines/s per glove stays readable
  lastLogged[glove.name] = now
  const fingers = FINGERS.map((f) => {
    const straight = calibrations[glove.name]?.[f]?.straight ?? glove.auto?.[f]?.base
    const bend = ((+reading[f] || 0) / FULL_BEND).toFixed(2)
    const noise = calibrations[glove.name] ? '' : ` ±${Math.round(glove.auto?.[f]?.noise ?? 0)}`
    return `${f.toLowerCase()} ${reading.raw[pinOf(glove, f)]} (straight ${straight == null ? '?' : Math.round(straight)}${noise}) ${bend}${glove.isBent ? ` -> ${glove.isBent[f] ? 1 : 0}` : ""}`
  })
  termWrite(`${glove.name}  ${fingers.join(' | ')}  => strongest: ${glove.strongest?.toLowerCase() ?? 'none'}${now - (glove.lastWave ?? 0) < 300 ? '  WAVING' : ''}`)
}
// Live tab: one bar per finger (bend) with its raw ADC value, plus every pin's raw value
const fingerBars = {}
for (const g of GLOVES) {
  const box = document.createElement('div')
  box.className = 'finger-glove'
  box.innerHTML = `<h3>${g.name == 'left' ? 'Left' : 'Right'} glove <small></small></h3>` +
    FINGERS.map((f) => `<div class="finger-row"><b>${f[0].toUpperCase() + f.slice(1).toLowerCase()}</b><div class="track"><span></span></div><output></output></div>`).join('')
  document.getElementById('fingers').append(box)
  fingerBars[g.name] = { box, state: box.querySelector('small'), rows: [...box.querySelectorAll('.finger-row')] }
}
setInterval(() => {
  if (document.getElementById('tab-live').hidden) return
  for (const g of GLOVES) {
    const raw = g.latest.raw
    const bars = fingerBars[g.name]
    const settling = !calibrations[g.name] && (g.auto?.thumb?.n ?? 0) < AUTO_SETTLE
    bars.state.textContent = !raw ? 'sliders' : calibrations[g.name] ? 'calibrated' : settling ? 'hold hand still…' : 'learned range'
    FINGERS.forEach((f, i) => {
      bars.rows[i].querySelector('span').style.width = `${Math.min((+(g.shown ?? g.latest)[f] || 0) / FULL_BEND, 1) * 100}%`
      bars.rows[i].querySelector('output').textContent = raw ? raw[pinOf(g, f)] : '–'
    })
  }
  document.getElementById('pins').textContent = GLOVES.filter((g) => !fingerBars[g.name].box.hidden).map((g) => {
    const raw = g.latest.raw
    if (!raw) return `${g.name}: no glove`
    const names = pinNames(g)
    return `${g.name}: ` + Object.keys(raw).filter((p) => names[p]).map((p) => `${p} ${names[p]}=${raw[p]}`).join('  ')
  }).join('\n')
}, 100)

window.showTab = (tab) => {
  for (const t of document.querySelectorAll('[role=tab]')) {
    const selected = t == tab
    t.setAttribute('aria-selected', selected)
    document.getElementById(t.getAttribute('aria-controls')).hidden = !selected
  }
}
window.pauseTerminal = (btn) => {
  termPaused = !termPaused
  btn.textContent = termPaused ? 'Resume' : 'Pause'
}
window.clearTerminal = () => { termLog.textContent = '' }
// Glove boot/debug messages, only when the page is served by usb_bridge.py
const logSource = new EventSource('/log')
let logOpened = false
logSource.addEventListener('open', () => { logOpened = true })
logSource.addEventListener('log', (e) => termWrite(JSON.parse(e.data)))
logSource.addEventListener('error', () => { if (!logOpened) logSource.close() })

// ---- Trained sign model (train_model.py -> model.json) ----
// The recorded training data is from a right-hand glove, so the model reads the right glove.
const signGlove = GLOVES.find((g) => g.name == 'right')
const MIN_CONFIDENCE = 0.6 // calibration knob: below this the page says "Not sure"

let model = null
fetch('model.json')
  .then((r) => r.json())
  .then((m) => { model = m })
  .catch(() => setHint('Model not found. Run python train_model.py, then reload.'))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let busy = false

// 1 s to get ready, then 3 s of the right glove's readings (sentence model, two gloves)
const capture = async () => {
  setHint('Get ready…')
  await sleep(1000)
  setHint('Sign now')
  document.body.classList.add('capturing')
  const frames = []
  for (let i = 0; i < FRAMES; i++) {
    frames.push({ ...signGlove.latest })
    await sleep(FRAME_MS)
  }
  document.body.classList.remove('capturing')
  setHint()
  return features(frames)
}

// ---- Your signs (Train tab): record finger bends + hand motion, trained right here in the browser ----
const SIGN_STORE = 'glove-asl-signs'
const BASIC_ASL = ['Rest', 'Hello', 'Bye', 'Thank you', 'Please', 'Sorry', 'Yes', 'No', 'Help', 'I love you']
const SIGN_MIN_CONFIDENCE = 0.67 // 2 of the 3 nearest recordings must agree
const SIGN_FEATURES = SIGN_FRAMES * 11
let signSamples = []
try { signSamples = (JSON.parse(localStorage.getItem(SIGN_STORE)) || []).filter((s) => s.x?.length == SIGN_FEATURES) } catch {}
let signModel = null

// One frame of a glove: finger bends 0..1, rotation, acceleration
const frameOf = (glove) => ({
  bend: FINGERS.map((f) => Math.min((+glove.latest[f] || 0) / FULL_BEND, 1)),
  gyro: ['gyroX', 'gyroY', 'gyroZ'].map((k) => +glove.latest[k] || 0),
  acc: ['accX', 'accY', 'accZ'].map((k) => +glove.latest[k] || 0),
})
// The last 2 s of frames per glove, for live recognition
setInterval(() => {
  for (const g of GLOVES) g.frames = [...(g.frames ?? []), frameOf(g)].slice(-SIGN_FRAMES)
}, SIGN_FRAME_MS)

const phraseInput = document.getElementById('phrase')
document.getElementById('phrases').innerHTML = BASIC_ASL.map((l) => `<option value="${l}">`).join('')
phraseInput.value = BASIC_ASL[0]

// Retrain after every change, save, and show how well it does on recordings it didn't learn from
const retrain = () => {
  try { localStorage.setItem(SIGN_STORE, JSON.stringify(signSamples)) } catch (e) { console.error(e) }
  const labels = [...new Set(signSamples.map((s) => s.label))]
  signModel = labels.length >= 2 ? trainSigns(signSamples) : null
  const label = phraseInput.value.trim()
  document.getElementById('count').textContent = `${signSamples.filter((s) => s.label == label).length} recorded for “${label}”`
  document.getElementById('signList').textContent = labels.length
    ? labels.map((l) => `${l} ${signSamples.filter((s) => s.label == l).length}`).join(' · ')
    : 'No recordings yet.'
  document.getElementById('modelStatus').textContent = signModel
    ? `Trained on ${signSamples.length} recordings of ${labels.length} signs. Recognises ${Math.round(leaveOneOutAccuracy(signModel) * 100)}% of them when each is held out.`
    : 'Not trained yet. Record at least two signs, including Rest.'
}
phraseInput.addEventListener('input', retrain)
retrain()

window.recordSign = async () => {
  const label = phraseInput.value.trim()
  const glove = GLOVES.find((g) => g.online)
  if (!label || busy) return
  if (!glove) return setHint('Connect a glove first: recordings need live readings.')
  busy = true
  try {
    setHint('Get ready…')
    await sleep(1000)
    setHint(`Sign “${label}” now`)
    document.body.classList.add('capturing', 'short-capture')
    const frames = []
    for (let i = 0; i < SIGN_FRAMES; i++) {
      frames.push(frameOf(glove))
      await sleep(SIGN_FRAME_MS)
    }
    document.body.classList.remove('capturing', 'short-capture')
    signSamples.push({ label, x: signFeatures(frames) })
    retrain()
    setHint(`Saved “${label}”. Record it again, or pick the next sign.`)
  } finally { busy = false }
}

window.undoSign = () => {
  const last = signSamples.pop()
  retrain()
  if (last) setHint(`Removed the last “${last.label}” recording.`)
}

window.clearSign = () => {
  const label = phraseInput.value.trim()
  const n = signSamples.filter((s) => s.label == label).length
  if (!n || !confirm(`Delete all ${n} recordings of “${label}”?`)) return
  signSamples = signSamples.filter((s) => s.label != label)
  retrain()
  setHint(`Deleted the “${label}” recordings.`)
}

window.exportSigns = () => {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([JSON.stringify(signSamples)], { type: 'application/json' }))
  a.download = 'glove-asl-signs.json'
  a.click()
}

document.getElementById('importFile').addEventListener('change', async (e) => {
  try {
    const rows = JSON.parse(await e.target.files[0].text())
    const valid = rows.filter((s) => typeof s.label == 'string' && Array.isArray(s.x) && s.x.length == SIGN_FEATURES && s.x.every(Number.isFinite))
    signSamples.push(...valid)
    retrain()
    setHint(`Imported ${valid.length} of ${rows.length} recordings.`)
  } catch (err) {
    setHint('Import failed. Choose a glove-asl-signs.json file made with Export.')
  }
  e.target.value = ''
})

const predictSign = async () => {
  if (busy) return
  if (!model) return setHint('Model not loaded yet. Run python train_model.py, then reload.')
  busy = true
  try {
    const result = predict(model, await capture())
    if (result.confidence < MIN_CONFIDENCE) announce('Not sure, try again')
    else if (result.label == 'At rest') setPrediction('At rest')
    else announce(result.label)
  } finally { busy = false }
}

// ---- One glove: words from the hand shape (which fingers are straight or bent) ----
// Key: thumb, index, middle, ring, pinky; 1 = straight, 0 = bent. Add or rename words here.
// Every hand shape (thumb, index, middle, ring, pinky; 1 = straight, 0 = bent) says something.
const SIGNS = {
  '00000': 'Yes',
  '00001': 'I',
  '00010': 'Please',
  '00011': 'Thank you',
  '00100': 'Sorry',
  '00101': 'Help',
  '00110': 'Stop',
  '00111': 'OK',
  '01000': 'One',
  '01001': 'Awesome',
  '01010': 'Wait',
  '01011': 'Eat',
  '01100': 'Peace',
  '01101': 'Drink',
  '01110': 'Water',
  '01111': 'Four',
  '10000': 'Good',
  '10001': 'Call me',
  '10010': 'Home',
  '10011': 'Friend',
  '10100': 'Where?',
  '10101': 'What?',
  '10110': 'Go',
  '10111': 'Perfect',
  '11000': 'L',
  '11001': 'I love you',
  '11010': 'Come here',
  '11011': 'Love',
  '11100': 'Three',
  '11101': 'See you later',
  '11110': 'Good morning',
  '11111': 'Hello',
}
// Both gloves: the left hand picks the sentence, the right hand who it's said to, so all 32 x 32
// combinations are different sentences you can say to an audience ("Thank you for coming,
// respected judges."). Right hand open = the sentence on its own. Waving either hand says "Bye".
const LEFT_SENTENCES = {
  '00000': 'Thank you', '00001': 'I agree', '00010': 'I disagree', '00011': 'Thank you for coming',
  '00100': 'Please be patient', '00101': 'Please listen', '00110': 'Please sit down', '00111': 'Wait a moment',
  '01000': 'Let me introduce myself', '01001': 'This is our project', '01010': 'This glove speaks for me', '01011': 'Sign language is beautiful',
  '01100': 'Everyone can communicate', '01101': 'Let us begin', '01110': 'I am ready', '01111': 'I am happy to be here',
  '10000': 'Good job', '10001': 'Nice to meet you', '10010': 'How are you?', '10011': 'Can you help me?',
  '10100': 'I need help', '10101': 'I understand', '10110': 'I do not understand', '10111': 'Please repeat that',
  '11000': 'Do you have any questions?', '11001': 'Please ask me anything', '11010': 'That is all', '11011': 'See you soon',
  '11100': 'Have a nice day', '11101': 'Good morning', '11110': 'Welcome', '11111': 'Hello',
}
const RIGHT_AUDIENCE = {
  '00000': 'everyone', '00001': 'my friends', '00010': 'ladies and gentlemen', '00011': 'dear guests',
  '00100': 'respected judges', '00101': 'respected teachers', '00110': 'dear audience', '00111': 'my classmates',
  '01000': 'my team', '01001': 'professor', '01010': 'sir', '01011': 'madam',
  '01100': 'my friend', '01101': 'all of you', '01110': 'everybody here', '01111': 'dear visitors',
  '10000': 'my family', '10001': 'my parents', '10010': 'mom', '10011': 'dad',
  '10100': 'brother', '10101': 'sister', '10110': 'doctor', '10111': 'teacher',
  '11000': 'students', '11001': 'my mentor', '11010': 'respected guests', '11011': 'my dear friend',
  '11100': 'class', '11101': 'sir and madam', '11110': 'respected principal', '11111': '',
}
const pairPhrase = (left, right) => {
  if (left == 'wave' || right == 'wave') return 'Bye'
  const sentence = LEFT_SENTENCES[left]
  const question = sentence.endsWith('?')
  const to = RIGHT_AUDIENCE[right]
  return (question ? sentence.slice(0, -1) : sentence) + (to ? `, ${to}` : '') + (question ? '?' : '.')
}
// Combinations with a sentence of their own ('left|right'), used instead of the above.
const PAIRS = {
  'wave|wave': 'Goodbye, everyone.',
}
const SHAPE_BENT = 0.3 // calibration knob: a finger bent past 30% of its range counts as bent

// 1.5 s to get ready, then the hand shape averaged over half a second
const predictShape = async (glove) => {
  if (busy) return
  busy = true
  try {
    setHint('Get ready…')
    await sleep(1500)
    setHint('Hold the sign')
    const sums = Object.fromEntries(FINGERS.map((f) => [f, 0]))
    for (let i = 0; i < 5; i++) {
      FINGERS.forEach((f) => { sums[f] += (+glove.latest[f] || 0) / FULL_BEND })
      await sleep(100)
    }
    const shape = FINGERS.map((f) => (sums[f] / 5 >= SHAPE_BENT ? 0 : 1)).join('')
    announce(SIGNS[shape] ?? 'Unknown sign')
    setHint(`Read thumb to pinky as ${shape} (1 = straight, 0 = bent).`)
  } finally { busy = false }
}

// Canvas
const canvas = document.querySelector('canvas.webgl')

// Scene
const scene = new THREE.Scene()
const bgColor = new THREE.Color(PARAMS.bg)
scene.background = bgColor


const gltfLoader = new GLTFLoader()

for (const glove of GLOVES) {
  gltfLoader.load('hand.glb', (gltf) => {
    const model = gltf.scene
    model.scale.set(glove.mirror, 1, 1)
    model.traverse((child) => {
      if (child.isMesh) {
        child.material.side = THREE.DoubleSide; // Handle flipped normals
      }
    });
    const holder = new THREE.Group()
    holder.position.x = glove.x
    holder.add(model)
    scene.add(holder)
    glove.holder = holder
    updateVisibility()

    setMaterials(model)
    setBones(model, glove)

    // Wave pivot at the bottom of the sleeve, so the waving animation swings from the forearm
    const bottom = new THREE.Box3().setFromObject(model).min.y - holder.position.y
    const pivot = new THREE.Group()
    pivot.position.y = bottom
    model.position.y -= bottom
    holder.add(pivot)
    pivot.add(model)
    glove.pivot = pivot
  })
}

// Waving animation: while a glove is waving, its 3D hand swings side to side; it fades in and out
// smoothly instead of following the jittery motion sensor. Calibration knobs:
const WAVE_ANGLE = 0.45 // radians each side
const WAVE_HZ = 1.6 // swings per second
const waveHands = (elapsed, delta) => {
  for (const g of GLOVES) {
    if (!g.pivot) continue
    const target = Date.now() - (g.lastWave ?? 0) < 400 ? 1 : 0
    g.waveAmp = (g.waveAmp ?? 0) + (target - (g.waveAmp ?? 0)) * Math.min(1, delta * 5)
    g.pivot.rotation.z = g.waveAmp * WAVE_ANGLE * Math.sin(elapsed * 2 * Math.PI * WAVE_HZ)
  }
}

// Materials
const handMaterial = new THREE.MeshToonMaterial()
const shirtMaterial = new THREE.MeshToonMaterial()
const vestMaterial = new THREE.MeshToonMaterial()
const gradientTexture = new THREE.TextureLoader().load('3.jpg')
gradientTexture.minFilter = THREE.NearestFilter
gradientTexture.magFilter = THREE.NearestFilter
gradientTexture.generateMipmaps = false

const setMaterials = (model) => {
  handMaterial.color = new THREE.Color(PARAMS.hand)
  handMaterial.gradientMap = gradientTexture
  handMaterial.roughness = 0.7
  handMaterial.emissive = new THREE.Color(PARAMS.hand)
  handMaterial.emissiveIntensity = 0.2
  model.getObjectByName('Hand').material = handMaterial

  shirtMaterial.color = new THREE.Color(PARAMS.shirt)
  shirtMaterial.gradientMap = gradientTexture
  model.getObjectByName('Shirt').material = shirtMaterial

  vestMaterial.color = new THREE.Color(PARAMS.vest)
  vestMaterial.gradientMap = gradientTexture
  model.getObjectByName('Vest').material = vestMaterial

}

const setBones = (model, glove) => {
  const hand = model.getObjectByName('Hand'); // Get the entire Hand object
  const bones = hand.skeleton.bones

  hand.parent.rotation.x = Math.PI / 2; // Rotate around x-axis Math.PI / 2=90deg
  hand.parent.rotation.y = 0; // Rotate around y-axis
  hand.parent.rotation.z = Math.PI ; // Rotate around z-axis
  const wrist = bones[0]
  const wrist1 = bones[1]
  const wrist2 = bones[2]
  const wrist3 = bones[6]
  const wrist4 = bones[10]
  const wrist5 = bones[14]
  const wrist6 = bones[18]
  wrist1.scale.set(1, 1.1,1)
  wrist1.rotation.x = PARAMS.wrist
  wrist2.rotation.x = PARAMS.wrist
  wrist3.rotation.x = PARAMS.wrist
  wrist4.rotation.x = PARAMS.wrist
  wrist5.rotation.x = PARAMS.wrist
  wrist6.rotation.x = PARAMS.wrist

  const thumb1 = bones[3]
  const thumb2 = bones[4]
  const thumb3 = bones[5]
  thumb1.scale.set(0.9, 1.3, 0.9)
  thumb1.rotation.x = PARAMS.thumb
  thumb2.rotation.x = PARAMS.thumb
  thumb3.rotation.x = PARAMS.thumb
  thumb1.rotation.z = PARAMS.thumbz
  thumb2.rotation.z = PARAMS.thumbz
  thumb3.rotation.z = PARAMS.thumbz

  const index1 = bones[7]
  const index2 = bones[8]
  const index3 = bones[9]
  index1.scale.set(0.9, 1.3, 0.9)
  index1.rotation.x = PARAMS.index
  index2.rotation.x = PARAMS.index
  index3.rotation.x = PARAMS.index

  const middle1 = bones[11]
  const middle2 = bones[12]
  const middle3 = bones[13]
  middle1.scale.set(0.9, 1.3, 0.9)
  middle1.rotation.x = PARAMS.middle
  middle2.rotation.x = PARAMS.middle
  middle3.rotation.x = PARAMS.middle

  const ring1 = bones[15]
  const ring2 = bones[16]
  const ring3 = bones[17]
  ring1.scale.set(0.9, 1.3, 0.9)
  ring1.rotation.x = PARAMS.ring
  ring2.rotation.x = PARAMS.ring
  ring3.rotation.x = PARAMS.ring

  const pinky1 = bones[19]
  const pinky2 = bones[20]
  const pinky3 = bones[21]
  pinky1.scale.set(0.9, 1.3, 0.9)
  pinky1.rotation.x = PARAMS.pinky
  pinky2.rotation.x = PARAMS.pinky
  pinky3.rotation.x = PARAMS.pinky

  const wristRotation = [wrist.rotation, wrist1.rotation, wrist2.rotation, wrist3.rotation, wrist4.rotation, wrist5.rotation, wrist6.rotation]
  const thumbRotation = [thumb1.rotation, thumb2.rotation, thumb3.rotation]
  const indexRotation = [index1.rotation, index2.rotation, index3.rotation]
  const middleRotation = [middle1.rotation, middle2.rotation, middle3.rotation]
  const ringRotation = [ring1.rotation, ring2.rotation, ring3.rotation]
  const pinkyRotation = [pinky1.rotation, pinky2.rotation, pinky3.rotation]

  

 
  
    glove.apply = function(obj) {
      let thumb = obj.thumb;
      let Index = obj.Index;
      let Middle = obj.Middle;
      let Ring = obj.Ring;
      let Pinky = obj.Pinky;
     
      let Xrotation=+obj[glove.gyroAxis.x] || 0;
      let Yrotation=+obj[glove.gyroAxis.y] || 0;
      let Zrotation=+obj[glove.gyroAxis.z] || 0;
    
   
      
      // Change cube rotation after receiving the readinds
      
      const HandMotion = gsap.timeline()
     
      hand.parent.rotation.x 
    
      HandMotion
      .to(hand.parent.rotation, {
        duration: 0.5,
        x: -Xrotation * glove.gyroSign.x,
        y: -Yrotation * glove.gyroSign.y,
        z: Zrotation * glove.gyroSign.z
      }, 'same')
        .to(wristRotation, { duration: 0.5, x: 0 }, 'same')
        .to(wristRotation, { duration: 0.5, x: 0 }, 'same')
        .to(thumbRotation, { duration: 0.5, x: thumb }, 'same')
        .to(indexRotation, { duration: 0.5, x: Index}, 'same')
        .to(middleRotation, { duration: 0.5, x: Middle }, 'same')
        .to(ringRotation, { duration: 0.5, x: Ring }, 'same')
        .to(pinkyRotation, { duration: 0.5, x: Pinky }, 'same')
        .to(thumbRotation, { duration: 0.5, z: -0.15 }, 'same')
        .to(indexRotation[0], { duration: 0.5, z: -0.30 }, 'same')
        .to(middleRotation[0], { duration: 0.5, z: -0.08 }, 'same')
        .to(ringRotation[0], { duration: 0.5, z: 0.22 }, 'same')
        .to(pinkyRotation[0], { duration: 0.5, z: 0.52 }, 'same')
        
        .play()
      };
    hand.parent.rotation.set(0, 0, 0) // start upright, like after the first reading
    glove.source.addEventListener('flex_sensor', (e) => {
      const reading = JSON.parse(e.data)
      onReading(glove, calibrate(glove, reading))
      terminalReading(glove, reading)
    })
      
}

/**
 * Lights
 */
const ambientLight = new THREE.AmbientLight(0xffffff, 0.3)
scene.add(ambientLight)

const directionalLight = new THREE.DirectionalLight(0xffffff, 2)
directionalLight.position.set(-5, 5, 5)
directionalLight.scale.set(0.5, 0.5, 0.5)
scene.add(directionalLight)

/**
 * Sizes
 */
// The canvas fills the stage between the top bar and the bottom sheet
const stage = document.querySelector('.content')
const sizes = {
  width: stage.clientWidth,
  height: stage.clientHeight
}

new ResizeObserver(() =>
{
  // Update sizes
  sizes.width = stage.clientWidth
  sizes.height = stage.clientHeight

  // Update camera
  camera.aspect = sizes.width / sizes.height
  camera.updateProjectionMatrix()

  // Update renderer
  outlineEffect.setSize(sizes.width, sizes.height)
  outlineEffect.setPixelRatio(Math.min(window.devicePixelRatio, 2))
}).observe(stage)

function resetPosition(element){
  GLOVES.forEach((g) => fetch(g.url + '/' + element.id).catch(console.error))
}
window.resetPosition = resetPosition;

// Both gloves connected: the trained sentence model. One glove (or none, using the Practice
// sliders): a word from that hand's shape.
function getPrediction(element) {
  const online = GLOVES.filter((g) => g.online)
  if (online.length == 2) predictSign()
  else predictShape(online[0] ?? signGlove)
}
window.getPrediction = getPrediction;

function speakText(text) {
  
  var utterance = new SpeechSynthesisUtterance(text);

  // Set the language directly to English (US)
  utterance.lang = 'en-US';

  // Optional: Set pitch, rate, and volume for clearer speech
  utterance.pitch = 1.2;  // Slightly higher pitch
  utterance.rate = 1;     // Normal speed
  utterance.volume = 1;   // Maximum volume

  // Speak the text
  speechSynthesis.speak(utterance);
}
window.speakText = speakText;

function muteChange(element){
  const on = element.getAttribute('aria-pressed') != 'true'
  element.setAttribute('aria-pressed', on)
  element.textContent = on ? 'Sound on' : 'Sound off'
  if (!on) speechSynthesis.cancel()
}
window.muteChange = muteChange;


/**
 * Camera
 */
const camera = new THREE.PerspectiveCamera(75, sizes.width / sizes.height, 0.1, 100)
camera.position.set(0, 0, 5)
scene.add(camera)

// Controls
const controls = new OrbitControls(camera, canvas)
controls.target.set(0, 0, 0)
controls.enableDamping = true
controls.maxPolarAngle = Math.PI / 2
controls.minDistance = 3
controls.maxDistance = 10

/**
 * Renderer
 */
const renderer = new THREE.WebGLRenderer({
  canvas: canvas,
  alpha: true,
})
renderer.shadowMap.enabled = true
renderer.shadowMap.type = THREE.PCFSoftShadowMap
renderer.setSize(sizes.width, sizes.height)
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))

const outlineEffect = new OutlineEffect(renderer, {
  defaultThickness: 0.0035,
  defaultColor: [ 0, 0, 0 ],
  defaultAlpha: 0.8,
  defaultKeepAlive: true
})


/**
 * Animate
 */
const clock = new THREE.Clock()
let previousTime = 0

const tick = () =>
{
    const elapsedTime = clock.getElapsedTime()
    const deltaTime = elapsedTime - previousTime
    previousTime = elapsedTime

    // Update controls
    controls.update()
    waveHands(elapsedTime, deltaTime)

    // Render
    outlineEffect.render(scene, camera)

    // Call tick again on the next frame
    window.requestAnimationFrame(tick)
}


tick()