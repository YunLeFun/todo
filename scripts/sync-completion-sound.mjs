import { Buffer } from 'node:buffer'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const sourcePath = path.join(rootDir, 'apps/ios/YunTodo/UI/Feedback/TodoFeedbackEngine.swift')

const TARGETS = [
  'apps/web/src/assets/completion.wav',
  'apps/android/app/src/main/res/raw/completion.wav',
  'apps/windows/YunTodo.App/Assets/completion.wav',
]

function parseNumber(source, pattern, label) {
  const match = source.match(pattern)
  if (!match?.[1])
    throw new Error(`Missing ${label} in ${path.relative(rootDir, sourcePath)}`)
  const value = Number(match[1].replaceAll('_', ''))
  if (!Number.isFinite(value))
    throw new TypeError(`Invalid numeric value for ${label}: ${match[1]}`)
  return value
}

function loadParams() {
  const full = readFileSync(sourcePath, 'utf8')
  const startIdx = full.indexOf('enum CompletionChimeSynthesizer')
  if (startIdx === -1)
    throw new Error(`Missing CompletionChimeSynthesizer in ${path.relative(rootDir, sourcePath)}`)
  const endIdx = full.indexOf('private static func appendLittleEndian', startIdx)
  if (endIdx === -1)
    throw new Error(`Missing end of CompletionChimeSynthesizer in ${path.relative(rootDir, sourcePath)}`)
  const block = full.slice(startIdx, endIdx)

  const note1BlockMatch = block.match(/\/\/ Note 1:[\s\S]*?value \+=\s*([\d.]+)\s*\*\s*env\s*\*\s*wave/)
  const note2BlockMatch = block.match(/\/\/ Note 2:[\s\S]*?value \+=\s*([\d.]+)\s*\*\s*env\s*\*\s*wave/)
  if (!note1BlockMatch || !note2BlockMatch)
    throw new Error(`Missing Note 1 or Note 2 synthesis blocks in ${path.relative(rootDir, sourcePath)}`)

  const note1Block = note1BlockMatch[0]
  const note2Block = note2BlockMatch[0]

  const note1WaveMatch = note1Block.match(
    /sin\(twoPi\s*\*\s*([\d.]+)\s*\*\s*localT\)\s*\+\s*([\d.]+)\s*\*\s*sin\(twoPi\s*\*\s*([\d.]+)\s*\*\s*localT\)\s*\+\s*([\d.]+)\s*\*\s*sin\(twoPi\s*\*\s*([\d.]+)\s*\*\s*localT\)/,
  )
  const note2WaveMatch = note2Block.match(
    /sin\(twoPi\s*\*\s*([\d.]+)\s*\*\s*localT\)\s*\+\s*([\d.]+)\s*\*\s*sin\(twoPi\s*\*\s*([\d.]+)\s*\*\s*localT\)/,
  )
  if (!note1WaveMatch || !note2WaveMatch)
    throw new Error(`Unable to parse Note 1 or Note 2 harmonic terms in ${path.relative(rootDir, sourcePath)}`)

  return {
    sampleRate: parseNumber(block, /static let sampleRate:\s*Int\s*=\s*([\d_]+)/, 'sampleRate'),
    durationSeconds: parseNumber(block, /static let durationSeconds:\s*Double\s*=\s*([\d.]+)/, 'durationSeconds'),
    note1Start: parseNumber(block, /let note1Start\s*=\s*([\d.]+)/, 'note1Start'),
    note1Attack: parseNumber(block, /let note1Attack\s*=\s*([\d.]+)/, 'note1Attack'),
    note1Decay: parseNumber(block, /let note1Decay\s*=\s*([\d.]+)/, 'note1Decay'),
    note1End: parseNumber(block, /let note1End\s*=\s*([\d.]+)/, 'note1End'),
    note1Gain: Number(note1BlockMatch[1]),
    note1Freq1: Number(note1WaveMatch[1]),
    note1Amp2: Number(note1WaveMatch[2]),
    note1Freq2: Number(note1WaveMatch[3]),
    note1Amp3: Number(note1WaveMatch[4]),
    note1Freq3: Number(note1WaveMatch[5]),
    note2Start: parseNumber(block, /let note2Start\s*=\s*([\d.]+)/, 'note2Start'),
    note2Attack: parseNumber(block, /let note2Attack\s*=\s*([\d.]+)/, 'note2Attack'),
    note2Decay: parseNumber(block, /let note2Decay\s*=\s*([\d.]+)/, 'note2Decay'),
    note2Gain: Number(note2BlockMatch[1]),
    note2Freq1: Number(note2WaveMatch[1]),
    note2Amp2: Number(note2WaveMatch[2]),
    note2Freq2: Number(note2WaveMatch[3]),
    fadeDuration: parseNumber(block, /let fadeDuration\s*=\s*([\d.]+)/, 'fadeDuration'),
    targetPeak: parseNumber(block, /let targetPeak\s*=\s*([\d.]+)/, 'targetPeak'),
  }
}

function roundHalfAwayFromZero(value) {
  return value >= 0
    ? Math.floor(value + 0.5)
    : -Math.floor(-value + 0.5)
}

function synthesizeWav(params) {
  const totalSamples = roundHalfAwayFromZero(params.sampleRate * params.durationSeconds)
  const floatSamples = new Float64Array(totalSamples)
  const twoPi = 2.0 * Math.PI
  let peak = 0.0

  for (let i = 0; i < totalSamples; i++) {
    const t = i / params.sampleRate
    let value = 0.0

    if (t >= params.note1Start && t <= params.note1End) {
      const localT = t - params.note1Start
      const attackEnv = localT < params.note1Attack
        ? 0.5 - 0.5 * Math.cos(Math.PI * localT / params.note1Attack)
        : 1.0
      const decayEnv = Math.exp(-localT / params.note1Decay)
      const env = attackEnv * decayEnv
      const wave = Math.sin(twoPi * params.note1Freq1 * localT)
        + params.note1Amp2 * Math.sin(twoPi * params.note1Freq2 * localT)
        + params.note1Amp3 * Math.sin(twoPi * params.note1Freq3 * localT)
      value += params.note1Gain * env * wave
    }

    if (t >= params.note2Start) {
      const localT = t - params.note2Start
      const attackEnv = localT < params.note2Attack
        ? 0.5 - 0.5 * Math.cos(Math.PI * localT / params.note2Attack)
        : 1.0
      const decayEnv = Math.exp(-localT / params.note2Decay)
      const env = attackEnv * decayEnv
      const wave = Math.sin(twoPi * params.note2Freq1 * localT)
        + params.note2Amp2 * Math.sin(twoPi * params.note2Freq2 * localT)
      value += params.note2Gain * env * wave
    }

    const remaining = params.durationSeconds - t
    if (remaining < params.fadeDuration) {
      const u = Math.max(0.0, Math.min(1.0, remaining / params.fadeDuration))
      const tailEnv = 0.5 - 0.5 * Math.cos(Math.PI * u)
      value *= tailEnv
    }

    floatSamples[i] = value
    peak = Math.max(peak, Math.abs(value))
  }

  const scale = peak > params.targetPeak
    ? params.targetPeak / peak
    : 1.0
  const dataSize = totalSamples * 2
  const byteRate = params.sampleRate * 2
  const buffer = Buffer.alloc(44 + dataSize)

  buffer.write('RIFF', 0, 'ascii')
  buffer.writeUInt32LE(36 + dataSize, 4)
  buffer.write('WAVE', 8, 'ascii')
  buffer.write('fmt ', 12, 'ascii')
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(1, 22)
  buffer.writeUInt32LE(params.sampleRate, 24)
  buffer.writeUInt32LE(byteRate, 28)
  buffer.writeUInt16LE(2, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36, 'ascii')
  buffer.writeUInt32LE(dataSize, 40)

  for (let i = 0; i < totalSamples; i++) {
    const clamped = Math.max(-1.0, Math.min(1.0, floatSamples[i] * scale))
    const pcm = roundHalfAwayFromZero(clamped * 32767)
    buffer.writeInt16LE(pcm, 44 + i * 2)
  }

  return buffer
}

const args = process.argv.slice(2)
const mode = args.includes('--write')
  ? 'write'
  : 'check'
if (args.some(arg => arg !== '--write' && arg !== '--check')) {
  console.error('Usage: node scripts/sync-completion-sound.mjs [--check | --write]')
  process.exit(1)
}

const params = loadParams()
const expected = synthesizeWav(params)
const outOfSync = []

for (const target of TARGETS) {
  const absPath = path.join(rootDir, target)
  const current = readFileSync(absPath)
  if (!current.equals(expected)) {
    if (mode === 'write') {
      writeFileSync(absPath, expected)
      process.stdout.write(`Updated ${target}\n`)
    }
    else {
      outOfSync.push(target)
    }
  }
}

if (mode === 'check' && outOfSync.length > 0) {
  console.error('Completion sound WAV assets are out of sync with CompletionChimeSynthesizer:')
  for (const file of outOfSync)
    console.error(`  - ${file}`)
  console.error('Run: node scripts/sync-completion-sound.mjs --write')
  process.exit(1)
}

if (mode === 'check')
  process.stdout.write(`Verified completion sound WAV parity across ${TARGETS.length} targets (${expected.length} bytes, ${params.sampleRate} Hz).\n`)
