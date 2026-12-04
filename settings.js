// 設定の初期値と、保存された値の読み込み・検査（content.js と popup.js で共通）
const DEFAULTS = { mode: 'auto', gain: 2, maxGain: 4 };
const MAX_GAIN = 6; // 倍率の上限（600%）。ポップアップのスライダーの範囲もここから決まる

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

// 値が消えたり壊れたりしていても動き続けるよう、型と範囲をそろえる
function sanitizeSettings(s) {
  const gain = (v, d) => (Number.isFinite(v) ? clamp(v, 1, MAX_GAIN) : d);
  return {
    mode: s.mode === 'manual' ? 'manual' : 'auto',
    gain: gain(s.gain, DEFAULTS.gain),
    maxGain: gain(s.maxGain, DEFAULTS.maxGain),
  };
}

function loadSettings() {
  return chrome.storage.sync.get(DEFAULTS).then(sanitizeSettings);
}
