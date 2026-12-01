// Run: node test_model.mjs   (after python train_model.py)
import assert from 'node:assert'
import { readFileSync } from 'node:fs'
import { FRAMES, features, predict, isWaving } from './data/model.js'

const model = JSON.parse(readFileSync('data/model.json', 'utf8'))
const rename = { "Whats you're name?": "What's your name?" }

// The browser's inference must agree with the trained model on every recording it learned from
const rows = readFileSync('data/SensorData.csv', 'utf8').split('\n').map((l) => l.split(','))
let checked = 0
for (const row of rows) {
  if (row.length < 133) continue
  const label = rename[row[132].trim()] ?? row[132].trim()
  if (!model.labels.includes(label)) continue
  const result = predict(model, row.slice(0, 132).map(Number))
  assert.strictEqual(result.label, label)
  assert(result.confidence > 0.5)
  checked++
}
assert(checked >= 40, `only ${checked} rows checked`)

// Live readings map onto the firmware layout: pinky first, gyro/accel scaled like normalize()
const reading = { thumb: 0.5, Index: 0.4, Middle: 0.3, Ring: 0.2, Pinky: 0.1, gyroX: 0, gyroY: 250, gyroZ: -250, accX: 0, accY: 16, accZ: -16 }
const x = features(Array(FRAMES).fill(reading))
assert.strictEqual(x.length, 132)
assert.deepStrictEqual([x[0], x[12], x[48], x[60], x[72], x[84], x[96], x[108], x[120]], [0.1, 0.2, 0.5, 0.75, 1.5, 0, 0.75, 1.5, 0])
// Waving: accZ swinging +-10 every ~0.4 s (as measured on the glove) is a wave; a still or slowly
// tilting hand is not
const at15Hz = (fn) => Array.from({ length: 24 }, (_, i) => ({ t: i * 66, accX: 0, accY: 0, accZ: fn(i * 66) }))
assert(isWaving(at15Hz((t) => 10 * Math.sin((2 * Math.PI * t) / 800)), 24 * 66))
assert(!isWaving(at15Hz((t) => 9.8 + Math.random() * 0.5), 24 * 66))
assert(!isWaving(at15Hz((t) => (t / 1500) * 15), 24 * 66)) // one slow tilt, no back and forth
const gyro15Hz = (fn) => Array.from({ length: 24 }, (_, i) => ({ t: i * 66, accX: 0, accY: 0, accZ: 9.8, gyroX: 0, gyroY: fn(i * 66), gyroZ: 0 }))
assert(isWaving(gyro15Hz((t) => 0.2 * Math.sin((2 * Math.PI * t) / 800)), 24 * 66)) // wrist twisting back and forth
assert(!isWaving(gyro15Hz((t) => 0.02 * Math.sin((2 * Math.PI * t) / 800)), 24 * 66)) // tremor
assert(!isWaving(gyro15Hz((t) => t / 1500), 24 * 66)) // one slow turn
console.log(`model ok (${checked} recordings), waving ok`)

// Trainable signs: still hand, fist, and a wave (acceleration swinging) are told apart
{
  const { signFeatures, trainSigns, classify, leaveOneOutAccuracy, SIGN_FRAMES } = await import('./data/model.js')
  const take = (bend, accZ) => signFeatures(Array.from({ length: SIGN_FRAMES }, (_, i) => ({
    bend: Array(5).fill(bend + (Math.random() - 0.5) * 0.1), gyro: [0, 0, 0], acc: [0, 0, accZ(i)] })))
  const signs = {
    Rest: () => take(0, () => 9.8),
    Yes: () => take(1, () => 9.8),
    Bye: () => take(0, (i) => 9.8 + 10 * Math.sin(i)),
  }
  const samples = Object.entries(signs).flatMap(([label, make]) => Array.from({ length: 5 }, () => ({ label, x: make() })))
  const m = trainSigns(samples)
  for (const [label, make] of Object.entries(signs)) assert.strictEqual(classify(m, make()).label, label)
  assert.strictEqual(leaveOneOutAccuracy(m), 1)
  console.log('trainable signs ok')
}
