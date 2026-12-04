// YouTube Volume Boost - service worker
// オン/オフはタブごと。YouTube のタブから知らせを受けて、そのタブのアイコンだけ切り替える

// 32x32 の座標で描き、size に合わせて縮小する
function drawIcon(size, on) {
  const canvas = new OffscreenCanvas(size, size);
  const c = canvas.getContext('2d');
  c.scale(size / 32, size / 32);

  // 背景（オン: オレンジ / オフ: グレー）
  c.fillStyle = on ? '#e64a19' : '#808080';
  c.beginPath();
  c.roundRect(0, 0, 32, 32, 7);
  c.fill();

  // スピーカー
  c.fillStyle = '#fff';
  c.beginPath();
  c.moveTo(5, 12);
  c.lineTo(10, 12);
  c.lineTo(16, 6);
  c.lineTo(16, 26);
  c.lineTo(10, 20);
  c.lineTo(5, 20);
  c.closePath();
  c.fill();

  c.strokeStyle = '#fff';
  c.lineWidth = 2.6;
  c.lineCap = 'round';
  c.beginPath();
  if (on) {
    // 音の波
    c.arc(16, 16, 5.5, -Math.PI / 4, Math.PI / 4);
    c.moveTo(16 + 10.5 * Math.cos(-Math.PI / 4), 16 + 10.5 * Math.sin(-Math.PI / 4));
    c.arc(16, 16, 10.5, -Math.PI / 4, Math.PI / 4);
  } else {
    // ×
    c.moveTo(20.5, 12); c.lineTo(27.5, 20);
    c.moveTo(27.5, 12); c.lineTo(20.5, 20);
  }
  c.stroke();

  return c.getImageData(0, 0, size, size);
}

// 描いた画像は使い回す（オン用とオフ用の 2 組だけ）
const icons = {};
const iconFor = (on) => (icons[on] ??= { 16: drawIcon(16, on), 32: drawIcon(32, on) });

// ふだんのアイコン（YouTube 以外のタブや、まだ知らせのないタブ）
function setDefaultIcon() {
  chrome.action.setIcon({ imageData: iconFor(true) });
}

chrome.runtime.onInstalled.addListener(setDefaultIcon);
chrome.runtime.onStartup.addListener(setDefaultIcon);
setDefaultIcon();

// YouTube のタブからオン/オフの知らせを受けたら、そのタブのアイコンと説明だけ変える
// （タブごとの設定は、そのタブを閉じたり別のページを読み込んだりすると自動で消える）
chrome.runtime.onMessage.addListener((msg, sender) => {
  const tabId = sender.tab && sender.tab.id;
  if (!msg || msg.type !== 'enabled' || tabId === undefined) return;
  chrome.action.setIcon({ tabId, imageData: iconFor(msg.enabled) }).catch(() => {});
  chrome.action.setTitle({
    tabId,
    title: `YouTube Volume Boost（このタブ: ${msg.enabled ? 'オン' : 'オフ'}）`,
  }).catch(() => {});
});
