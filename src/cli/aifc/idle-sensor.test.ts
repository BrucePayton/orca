import { describe, expect, it } from 'vitest'
import {
  AifcIdleSensor,
  isTimeInActiveWindow,
  parseActiveWindow,
  parseIoregHidIdleSec
} from './idle-sensor'

function localTime(hour: number, minute: number): Date {
  return new Date(2026, 11, 22, hour, minute, 0, 0)
}

describe('AifcIdleSensor', () => {
  it('parses macOS ioreg HIDIdleTime nanoseconds and handles malformed output', () => {
    const sampleOutput = [
      '+-o IOHIDSystem  <class IOHIDSystem, id 0x1000002a1, registered, matched, active>',
      '  {',
      '    "HIDIdleTime" = 245987654321',
      '  }'
    ].join('\n')
    expect(parseIoregHidIdleSec(sampleOutput)).toBe(245)
    expect(parseIoregHidIdleSec('"HIDIdleTime" = 0x37e11d600')).toBe(15)
    expect(parseIoregHidIdleSec('no hid idle property here')).toBeNull()
  })

  it('evaluates same-day and cross-midnight active windows and rejects invalid ranges', () => {
    const daytime = parseActiveWindow('09:00-18:00')
    expect(isTimeInActiveWindow(daytime, localTime(8, 59))).toBe(false)
    expect(isTimeInActiveWindow(daytime, localTime(9, 0))).toBe(true)
    expect(isTimeInActiveWindow(daytime, localTime(17, 59))).toBe(true)
    expect(isTimeInActiveWindow(daytime, localTime(18, 0))).toBe(false)

    const overnight = parseActiveWindow('22:00-08:00')
    expect(isTimeInActiveWindow(overnight, localTime(21, 59))).toBe(false)
    expect(isTimeInActiveWindow(overnight, localTime(22, 0))).toBe(true)
    expect(isTimeInActiveWindow(overnight, localTime(23, 45))).toBe(true)
    expect(isTimeInActiveWindow(overnight, localTime(0, 15))).toBe(true)
    expect(isTimeInActiveWindow(overnight, localTime(7, 59))).toBe(true)
    expect(isTimeInActiveWindow(overnight, localTime(8, 0))).toBe(false)
    expect(isTimeInActiveWindow(overnight, localTime(14, 30))).toBe(false)

    expect(() => parseActiveWindow('25:00-08:00')).toThrow(/Out-of-range/)
    expect(() => parseActiveWindow('9am-6pm')).toThrow(/Invalid --active-window/)
  })

  it('computes availability states, non-macOS fallback, and user-return preemption trigger', async () => {
    let hidSec: number | null = 240
    let now = localTime(23, 30)
    const sensor = new AifcIdleSensor({
      idleThresholdSec: 180,
      activeWindow: '22:00-08:00',
      preemptOnUserActive: true,
      platform: 'darwin',
      sampleHidIdleSec: () => hidSec,
      sampleSystemMetrics: () => ({ cpuLoad1m: 1.25, memoryFreePct: 64 }),
      now: () => now
    })

    const ready = await sensor.sample({ activeSlots: 1, maxSlots: 4 })
    expect(ready.availability).toBe('idle_ready')
    expect(ready.shouldPreemptIdleTasks).toBe(false)
    expect(ready.telemetry).toEqual({
      hidIdleSec: 240,
      cpuLoad1m: 1.25,
      memoryFreePct: 64,
      userActive: false,
      inAllowedWindow: true,
      preemptCount: 0
    })

    const full = await sensor.sample({ activeSlots: 4, maxSlots: 4 })
    expect(full.availability).toBe('slot_full')

    const draining = await sensor.sample({ activeSlots: 0, maxSlots: 4, draining: true })
    expect(draining.availability).toBe('draining')

    now = localTime(13, 0)
    const outside = await sensor.sample({ activeSlots: 0, maxSlots: 4 })
    expect(outside.availability).toBe('outside_window')
    expect(outside.telemetry.inAllowedWindow).toBe(false)

    now = localTime(1, 0)
    hidSec = 60
    const warming = await sensor.sample({ activeSlots: 0, maxSlots: 4 })
    expect(warming.availability).toBe('user_active_busy')
    expect(warming.telemetry.userActive).toBe(false)
    expect(warming.shouldPreemptIdleTasks).toBe(false)

    hidSec = 7
    const returned = await sensor.sample({ activeSlots: 1, maxSlots: 4 })
    expect(returned.availability).toBe('user_active_busy')
    expect(returned.telemetry.userActive).toBe(true)
    expect(returned.shouldPreemptIdleTasks).toBe(true)

    sensor.recordPreemption()
    const afterPreempt = await sensor.sample({ activeSlots: 0, maxSlots: 4 })
    expect(afterPreempt.telemetry.preemptCount).toBe(1)

    const nonPreemptSensor = new AifcIdleSensor({
      idleThresholdSec: 180,
      preemptOnUserActive: false,
      sampleHidIdleSec: () => 3,
      sampleSystemMetrics: () => ({ cpuLoad1m: 0.5, memoryFreePct: 80 })
    })
    const noPreemptSnap = await nonPreemptSensor.sample({ activeSlots: 1, maxSlots: 4 })
    expect(noPreemptSnap.telemetry.userActive).toBe(true)
    expect(noPreemptSnap.shouldPreemptIdleTasks).toBe(false)

    const linuxSensor = new AifcIdleSensor({
      idleThresholdSec: 180,
      platform: 'linux',
      sampleSystemMetrics: () => ({ cpuLoad1m: 0.4, memoryFreePct: 75 })
    })
    const linuxSnap = await linuxSensor.sample({ activeSlots: 0, maxSlots: 2 })
    expect(linuxSnap.availability).toBe('idle_ready')
    expect(linuxSnap.telemetry.userActive).toBe(false)
    expect(linuxSnap.telemetry.hidIdleSec).toBe(180)
  })
})
