import { describe, expect, it } from 'vitest'
import { playSound, setSoundsEnabled, soundsEnabled, suppressToastSoundOnce } from '../sounds'

describe('kayan sounds', () => {
  it('defaults on and never crashes without audio hardware', () => {
    expect(soundsEnabled()).toBe(true)
    for (const name of ['tap','nav','key','toggle','add','remove','barcode','scanError','success','error','warning','cash','print','notify'] as const) {
      expect(() => playSound(name, 'حفظ')).not.toThrow()
    }
    expect(() => suppressToastSoundOnce()).not.toThrow()
  })
  it('toggle persists choice', () => {
    setSoundsEnabled(false)
    expect(soundsEnabled()).toBe(false)
    setSoundsEnabled(true)
    expect(soundsEnabled()).toBe(true)
  })
})
