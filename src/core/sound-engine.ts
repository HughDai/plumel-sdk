import { BRUSH_MODE, PAPER_TEXTURE } from '../shared/constants'
import { PAPER_PROFILES } from './paper-texture'
import { clamp } from '../shared/utils'

interface BrushAcousticProfile {
  bodyFreq: number // Warm paper body bandpass center (Hz)
  gritFreq: number // Crisp nib-on-fiber bandpass center (Hz)
  freqSpan: number // Pitch lift with speed (Hz)
  bodyQ: number
  gritMix: number // 0..1 relative crispness
  gainScale: number
}

const BRUSH_ACOUSTICS: Record<BRUSH_MODE, BrushAcousticProfile> = {
  [BRUSH_MODE.Circle]: { bodyFreq: 1300, gritFreq: 3600, freqSpan: 900, bodyQ: 0.95, gritMix: 0.45, gainScale: 0.8 },
  [BRUSH_MODE.FlexNib]: { bodyFreq: 1650, gritFreq: 4600, freqSpan: 1200, bodyQ: 1.25, gritMix: 0.75, gainScale: 0.9 },
  [BRUSH_MODE.Calligraphy]: { bodyFreq: 1500, gritFreq: 4100, freqSpan: 1000, bodyQ: 1.1, gritMix: 0.65, gainScale: 0.88 },
  [BRUSH_MODE.ChineseBrush]: { bodyFreq: 680, gritFreq: 2100, freqSpan: 550, bodyQ: 0.75, gritMix: 0.3, gainScale: 0.95 },
  [BRUSH_MODE.Pencil]: { bodyFreq: 1900, gritFreq: 4800, freqSpan: 1400, bodyQ: 0.9, gritMix: 0.85, gainScale: 1.1 },
  [BRUSH_MODE.Chalk]: { bodyFreq: 1550, gritFreq: 3900, freqSpan: 1300, bodyQ: 0.8, gritMix: 0.8, gainScale: 1.15 },
  [BRUSH_MODE.Square]: { bodyFreq: 1050, gritFreq: 2800, freqSpan: 750, bodyQ: 0.95, gritMix: 0.4, gainScale: 0.82 },
  [BRUSH_MODE.Highlighter]: { bodyFreq: 850, gritFreq: 2200, freqSpan: 500, bodyQ: 0.85, gritMix: 0.25, gainScale: 0.7 },
  [BRUSH_MODE.BrushPen]: { bodyFreq: 980, gritFreq: 2700, freqSpan: 700, bodyQ: 0.9, gritMix: 0.35, gainScale: 0.82 },
  [BRUSH_MODE.Crayon]: { bodyFreq: 1380, gritFreq: 3550, freqSpan: 1150, bodyQ: 0.82, gritMix: 0.72, gainScale: 1.05 },
  [BRUSH_MODE.Watercolor]: { bodyFreq: 560, gritFreq: 1750, freqSpan: 420, bodyQ: 0.7, gritMix: 0.18, gainScale: 0.72 }
}

/**
 * Zero-asset procedural Web Audio API writing sound synthesizer.
 * Uses dual-band filtered noise (warm paper scrape + crisp nib grit) dynamically
 * modulated by stroke speed, stylus pressure, brush profile, and paper roughness.
 */
export class WritingSoundEngine {
  private ctx: AudioContext | null = null
  private bodyFilter: BiquadFilterNode | null = null
  private gritFilter: BiquadFilterNode | null = null
  private gritGain: GainNode | null = null
  private masterGain: GainNode | null = null
  private source: AudioBufferSourceNode | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private suspendTimer: ReturnType<typeof setTimeout> | null = null
  private enabled = false
  private volume = 0.5

  setEnabled (enabled: boolean, playConfirm = false): void {
    this.enabled = enabled
    if (!enabled) {
      this.stop(true)
      return
    }
    // Only unlock AudioContext on explicit user toggle; hydration waits for the first pointerdown gesture
    if (playConfirm) {
      this.unlock()
      this.playPreviewStroke()
    }
  }

  setVolume (volumePercent: number): void {
    this.volume = clamp(volumePercent, 0, 100) / 100
    if (this.volume <= 0) this.stop()
  }

  /**
   * Must be invoked inside a trusted user gesture (click / pointerdown) so browsers unlock AudioContext.
   */
  unlock (): boolean {
    if (!this.enabled || typeof window === 'undefined') return false
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return false

    if (!this.ctx) {
      this.ctx = new AudioCtx()
      // Build 2s full-scale textured noise buffer for natural paper friction
      const length = this.ctx.sampleRate * 2
      const buffer = this.ctx.createBuffer(1, length, this.ctx.sampleRate)
      const data = buffer.getChannelData(0)
      let prev = 0
      for (let i = 0; i < length; i++) {
        const white = Math.random() * 2 - 1
        // Gentle pink/brown tilt mixed with crisp white grit
        prev = prev * 0.72 + white * 0.28
        data[i] = clamp(prev * 0.9 + white * 0.65, -1, 1)
      }

      const source = this.ctx.createBufferSource()
      source.buffer = buffer
      source.loop = true

      const bodyFilter = this.ctx.createBiquadFilter()
      bodyFilter.type = 'bandpass'
      bodyFilter.frequency.value = 1400
      bodyFilter.Q.value = 0.9

      const gritFilter = this.ctx.createBiquadFilter()
      gritFilter.type = 'bandpass'
      gritFilter.frequency.value = 3800
      gritFilter.Q.value = 1.2

      const gritGain = this.ctx.createGain()
      gritGain.gain.value = 0.5

      const masterGain = this.ctx.createGain()
      masterGain.gain.value = 0

      source.connect(bodyFilter)
      source.connect(gritFilter)
      bodyFilter.connect(masterGain)
      gritFilter.connect(gritGain)
      gritGain.connect(masterGain)
      masterGain.connect(this.ctx.destination)
      source.start()

      this.source = source
      this.bodyFilter = bodyFilter
      this.gritFilter = gritFilter
      this.gritGain = gritGain
      this.masterGain = masterGain
    }

    if (this.suspendTimer !== null) {
      clearTimeout(this.suspendTimer)
      this.suspendTimer = null
    }

    if (this.ctx.state === 'suspended') {
      void this.ctx.resume()
    }
    return true
  }

  /** Plays a brief gentle paper-brush swish when user toggles sound ON as immediate feedback. */
  private playPreviewStroke (): void {
    if (!this.ctx || !this.masterGain || this.volume <= 0.01) return
    const now = this.ctx.currentTime
    const peak = clamp(this.volume * 0.28, 0.04, 0.35)
    this.masterGain.gain.cancelScheduledValues(now)
    this.masterGain.gain.setTargetAtTime(peak, now, 0.015)
    this.masterGain.gain.setTargetAtTime(0, now + 0.06, 0.03)
  }

  /**
   * Modulates paper-friction sound in real time during active strokes.
   * @param speedPxPerMs stylus speed in px/ms
   * @param pressure 0..1
   */
  update (
    speedPxPerMs: number,
    pressure: number,
    brushMode: BRUSH_MODE,
    paperTexture: PAPER_TEXTURE
  ): void {
    if (!this.enabled || this.volume <= 0.005) return
    if (!this.unlock() || !this.ctx || !this.bodyFilter || !this.gritFilter || !this.gritGain || !this.masterGain) {
      return
    }
    if (speedPxPerMs < 0.015) {
      this.stop()
      return
    }

    const now = this.ctx.currentTime
    const acoustic = BRUSH_ACOUSTICS[brushMode] ?? BRUSH_ACOUSTICS[BRUSH_MODE.Circle]
    const roughness = PAPER_PROFILES[paperTexture].roughness

    // Square-root speed curve makes normal handwriting speeds (0.15-0.6 px/ms) clearly audible
    const speedNorm = clamp(Math.sqrt(speedPxPerMs / 0.85), 0, 1)
    const pNorm = clamp(pressure, 0.08, 1)

    const bodyFreq = acoustic.bodyFreq + speedNorm * acoustic.freqSpan * (0.65 + roughness * 0.45)
    const gritFreq = acoustic.gritFreq + speedNorm * acoustic.freqSpan * 0.8
    const targetGain =
      speedNorm *
      (0.45 + pNorm * 0.55) *
      (0.45 + roughness * 0.65) *
      acoustic.gainScale *
      this.volume *
      0.85

    this.bodyFilter.Q.setTargetAtTime(acoustic.bodyQ, now, 0.025)
    this.bodyFilter.frequency.setTargetAtTime(clamp(bodyFreq, 260, 6000), now, 0.02)
    this.gritFilter.frequency.setTargetAtTime(clamp(gritFreq, 1200, 9000), now, 0.02)
    this.gritGain.gain.setTargetAtTime(acoustic.gritMix * (0.6 + roughness * 0.6), now, 0.025)
    this.masterGain.gain.setTargetAtTime(clamp(targetGain, 0, 0.9), now, 0.018)

    if (this.idleTimer !== null) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => this.stop(), 80)
  }

  stop (suspendSoon = false): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (this.ctx && this.masterGain) {
      this.masterGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.025)
      if (this.suspendTimer !== null) {
        clearTimeout(this.suspendTimer)
      }
      const delayMs = suspendSoon ? 150 : 2500
      this.suspendTimer = setTimeout(() => {
        this.suspendTimer = null
        if (this.ctx && this.ctx.state === 'running') {
          void this.ctx.suspend()
        }
      }, delayMs)
    }
  }

  destroy (): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (this.suspendTimer !== null) {
      clearTimeout(this.suspendTimer)
      this.suspendTimer = null
    }
    try {
      this.source?.stop()
      void this.ctx?.close()
    } catch {
      // ignore teardown errors
    }
    this.source = null
    this.bodyFilter = null
    this.gritFilter = null
    this.gritGain = null
    this.masterGain = null
    this.ctx = null
  }
}
