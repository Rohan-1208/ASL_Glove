// Sign model trained by train_model.py (data/model.json). Inputs match the firmware's KNN layout,
// so the recorded glove data in SensorData.csv and live readings line up.

// 12 frames, 250 ms apart = 3 seconds (firmware prediction mode)
export const FRAMES = 12
export const FRAME_MS = 250

// Firmware queue order: flex pins 36, 39, 34, 35, 32 = pinky, ring, middle, index, thumb
const FLEX = ['Pinky', 'Ring', 'Middle', 'Index', 'thumb']
// Same min-max scaling as normalize() in src/main.cpp
const scale = (v, min, max) => ((v - min) / (max - min)) * 1.5

// frames: one glove's readings, oldest first -> 132 numbers (channel by channel, 12 frames each)
export function features(frames) {
  const channels = [
    ...FLEX.map((f) => (r) => +r[f] || 0),
    ...['gyroX', 'gyroY', 'gyroZ'].map((g) => (r) => scale(+r[g] || 0, -250, 250)),
    ...['accX', 'accY', 'accZ'].map((a) => (r) => scale(+r[a] || 0, -16, 16)),
  ]
  return channels.flatMap((read) => frames.map(read))
}

// Waving: within the last WAVE_WINDOW_MS, some accelerometer axis swings back and forth around its
// average at least WAVE_MIN_TURNS times, by at least WAVE_MIN_SWING m/s^2 peak to peak. Measured on
// the right glove: a wave swings acceleration about +-10 m/s^2 every ~0.4 s; a still hand barely moves.
// The gyro (accumulated rotation, the same values that turn the 3D hand) counts too: a wave twists
// the wrist back and forth by at least GYRO_MIN_SWING.
// samples: [{ t (ms), accX, accY, accZ, gyroX, gyroY, gyroZ }], oldest first. Calibration knobs:
export const WAVE_WINDOW_MS = 1500
const WAVE_MIN_SWING = 8
const GYRO_MIN_SWING = 0.15
const WAVE_MIN_TURNS = 3
const WAVE_AXES = { accX: WAVE_MIN_SWING, accY: WAVE_MIN_SWING, accZ: WAVE_MIN_SWING, gyroX: GYRO_MIN_SWING, gyroY: GYRO_MIN_SWING, gyroZ: GYRO_MIN_SWING }

export function isWaving(samples, now) {
  const recent = samples.filter((s) => now - s.t < WAVE_WINDOW_MS)
  if (recent.length < 8) return false
  return Object.entries(WAVE_AXES).some(([axis, minSwing]) => {
    const v = recent.map((s) => s[axis] ?? 0)
    if (Math.max(...v) - Math.min(...v) < minSwing) return false
    const mean = v.reduce((a, b) => a + b, 0) / v.length
    let turns = 0
    let side = 0
    for (const x of v) {
      if (Math.abs(x - mean) < minSwing / 4) continue // ignore small wobbles around the middle
      const s = Math.sign(x - mean)
      if (side && s != side) turns++
      side = s
    }
    return turns >= WAVE_MIN_TURNS
  })
}

// Standardize, linear scores, softmax -> { label, confidence }
export function predict(model, x) {
  const z = x.map((v, i) => (v - model.mean[i]) / model.scale[i])
  const scores = model.coef.map((w, c) => w.reduce((sum, wi, i) => sum + wi * z[i], model.intercept[c]))
  const top = Math.max(...scores)
  const exp = scores.map((s) => Math.exp(s - top))
  const total = exp.reduce((a, b) => a + b, 0)
  const best = exp.indexOf(1)
  return { label: model.labels[best], confidence: exp[best] / total }
}

// ---- Trainable sign model (Train tab): finger bends + hand motion over 2 s, nearest neighbours ----
// ponytail: k-nearest neighbours on the raw 2 s sequence; fine for ~10 signs x ~10 recordings. If it
// confuses signs that differ only in timing, add time-shift-tolerant features or a small classifier.
export const SIGN_FRAMES = 20
export const SIGN_FRAME_MS = 100

// frames: [{ bend: [thumb..pinky, 0 straight..1 bent], gyro: [x, y, z], acc: [x, y, z] }], oldest first.
// Rotation is taken relative to the first frame (absolute angles drift); acceleration in g.
export function signFeatures(frames) {
  const g0 = frames[0].gyro
  return frames.flatMap((f) => [...f.bend, ...f.gyro.map((v, i) => v - g0[i]), ...f.acc.map((v) => v / 9.8)])
}

// Each feature is weighted by 1 / its spread across the recordings, so fingers, rotation and
// acceleration count equally. The floor stops a feature that never varies from dominating.
const SPREAD_FLOOR = 0.05
export function trainSigns(samples) {
  const n = samples.length
  const d = samples[0].x.length
  const mean = Array(d).fill(0)
  const spread = Array(d).fill(0)
  for (const s of samples) s.x.forEach((v, i) => { mean[i] += v / n })
  for (const s of samples) s.x.forEach((v, i) => { spread[i] += (v - mean[i]) ** 2 / n })
  return { spread: spread.map((v) => Math.max(Math.sqrt(v), SPREAD_FLOOR)), samples }
}

const distance = (model, a, b) => a.reduce((sum, v, i) => sum + ((v - b[i]) / model.spread[i]) ** 2, 0)

// -> { label, confidence (share of the k nearest recordings that agree) }. skip: leave one recording out.
export function classify(model, x, k = 3, skip = -1) {
  const nearest = model.samples
    .map((s, i) => ({ label: s.label, d: i == skip ? Infinity : distance(model, s.x, x) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, Math.min(k, model.samples.length - (skip >= 0 ? 1 : 0)))
  const votes = {}
  for (const n of nearest) votes[n.label] = (votes[n.label] || 0) + 1
  const [label, count] = Object.entries(votes).sort((a, b) => b[1] - a[1])[0] // ties: closest first
  return { label, confidence: count / nearest.length }
}

// Share of recordings recognised correctly by a model trained on all the others
export function leaveOneOutAccuracy(model) {
  const ok = model.samples.filter((s, i) => classify(model, s.x, 3, i).label == s.label).length
  return ok / model.samples.length
}
