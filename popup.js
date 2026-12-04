// settings.js（DEFAULTS, MAX_GAIN, sanitizeSettings, loadSettings）の後に読み込まれる
const $ = (id) => document.getElementById(id);
const SLIDERS = ['gain', 'maxGain'];
const pct = (x) => Math.round(x * 100) + '%';
// content.js が返す状態ごとの表示（boosting のときは倍率を出す）
const MESSAGES = {
  off: 'このタブでは増幅オフ',
  blocked:
    'この動画は増幅できません。ページを再読み込みすると直ることがあります（ほかの音声系の拡張とは同時に使えません）',
  waiting: 'ページを一度クリックすると増幅が始まります',
  ad: '広告中：増幅停止（100%）',
};

let settings = { ...DEFAULTS };
let tabId = null; // 開いている YouTube タブ（拡張のスクリプトが応答したとき）

// スライダーの範囲は倍率の上限から決める（値を入れる前に決めないと、古い範囲で値が切られる）
for (const id of SLIDERS) {
  $(id).min = 100;
  $(id).max = MAX_GAIN * 100;
}

function render(s) {
  document.querySelector(`input[name=mode][value=${s.mode}]`).checked = true;
  for (const id of SLIDERS) {
    $(id).value = Math.round(s[id] * 100);
    $(id + 'Val').textContent = pct(s[id]);
  }
  $('autoBox').classList.toggle('hidden', s.mode !== 'auto');
  $('manualBox').classList.toggle('hidden', s.mode !== 'manual');
}

// ---- 設定（全タブ共通）----
// 変えたら画面と開いているタブにはすぐ反映し、保存はまとめて行う
function change(patch) {
  Object.assign(settings, patch);
  render(settings);
  if (tabId !== null) chrome.tabs.sendMessage(tabId, { type: 'preview', patch }).catch(() => {});
  save(patch);
}

// storage.sync は 1 分に 120 回までしか書き込めないので、まとめて 1 秒に 1 回までにする
let pendingPatch = null;
let saveTimer = null;
let lastSave = 0;
function save(patch) {
  pendingPatch = { ...pendingPatch, ...patch };
  if (!saveTimer) saveTimer = setTimeout(flushSave, Math.max(0, lastSave + 1000 - Date.now()));
}
function flushSave() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!pendingPatch) return;
  const patch = pendingPatch;
  pendingPatch = null;
  lastSave = Date.now();
  chrome.storage.sync.set(patch).catch((e) => console.error('設定を保存できませんでした', e));
}
// ポップアップを閉じるときに、まだ書き込んでいない分を保存する
window.addEventListener('pagehide', flushSave);

loadSettings().then((s) => {
  settings = s;
  render(settings);
  document.querySelectorAll('input[name=mode]').forEach((r) =>
    r.addEventListener('input', () => change({ mode: r.value })));
  for (const id of SLIDERS) $(id).addEventListener('input', () => change({ [id]: $(id).value / 100 }));
});

// ---- このタブのオン/オフ ----
let statusSeq = 0; // 送った状態の問い合わせの通し番号
let staleUpTo = 0; // この番号までの問い合わせの応答は、切り替え前の古い状態なので使わない
$('enabled').disabled = true;
$('enabled').addEventListener('change', (e) => {
  if (tabId === null) return;
  staleUpTo = statusSeq;
  chrome.tabs.sendMessage(tabId, { type: 'setEnabled', enabled: e.target.checked }).catch(() => {});
});

async function updateStatus() {
  const el = $('status');
  const seq = ++statusSeq;
  let tab;
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const st = await chrome.tabs.sendMessage(tab.id, { type: 'status' });
    tabId = tab.id;
    $('enabled').disabled = false;
    if (seq <= staleUpTo) return;
    $('enabled').checked = st.enabled;
    el.textContent = MESSAGES[st.state] ?? `現在の倍率：${pct(st.gain)}`;
  } catch {
    tabId = null;
    $('enabled').disabled = true;
    // "tabs" 権限を持たないので、URL が読めるのはこの拡張が動くサイト（YouTube）のタブだけ。
    // そこで応答がないのは、拡張を入れる・更新する前から開いていて、まだスクリプトが入っていないタブ
    el.textContent = tab?.url
      ? 'このページを再読み込みしてください（拡張を入れた・更新した後は再読み込みが必要です）'
      : 'YouTube のタブで開いてください';
  }
}
updateStatus();
setInterval(updateStatus, 500);
