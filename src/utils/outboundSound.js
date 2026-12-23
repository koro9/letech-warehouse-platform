// 扫码枪模拟键盘。Enter 时先启用音频，附加码查完接口后仍可出声。
let audio
export function enableScanSound() {
  try {
    const Audio = window.AudioContext || window.webkitAudioContext
    if (!Audio) return
    audio ??= new Audio()
    if (audio.state === 'suspended') audio.resume().catch(() => {})
  } catch { /* 禁止音频的设备仍可用页面提示 */ }
}

export function scanSound(ok) {
  if (!audio) return
  try {
    const start = audio.currentTime
    const level = ok ? 0.14 : 0.32
    // 正常一声短高音，拒收两声较长的下降音。
    const tones = ok ? [[1100, 0, 0.065]] : [[550, 0, 0.15], [330, 0.21, 0.23]]
    for (const [hz, delay, duration] of tones) {
      const at = start + delay
      const osc = audio.createOscillator()
      const gain = audio.createGain()
      osc.type = ok ? 'sine' : 'triangle'
      osc.frequency.value = hz
      gain.gain.setValueAtTime(0, at)
      gain.gain.linearRampToValueAtTime(level, at + 0.008)
      gain.gain.setValueAtTime(level, at + duration - 0.02)
      gain.gain.linearRampToValueAtTime(0, at + duration)
      osc.connect(gain).connect(audio.destination)
      osc.start(at)
      osc.stop(at + duration)
    }
  } catch { /* 音效失败不能打断计数、列印或出库 */ }
}
