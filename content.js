// YouTube Volume Boost - content script
// settings.js（DEFAULTS, MAX_GAIN, clamp, sanitizeSettings, loadSettings）の後に読み込まれる
(() => {
  const TARGET_DB = -18;         // 自動モードの目標音量 (RMS, dBFS)
  const GATE_DB = -55;           // これより小さい音は無音とみなし測定しない
  const HEADROOM_DB = 3;         // 自動モードで、直近の音量が目標をこれ以上超えないよう倍率を抑える
  const AVG_N = 100;             // 自動モードの音量の平均に使う測定の数（TICK_MS ごとに 1 つ。約10秒）
  const START_N = 10;            // 自動モードで、増幅を始めるのに必要な測定の数（約1秒）
  const TRUST_N = 50;            // 自動モードで、測定がこの数（約5秒）たまるまでは増幅を控えめにする
  const LIMIT_THRESHOLD_DB = -2; // リミッターが効き始める音量 (dBFS)
  const LIMIT_RATIO = 20;
  const TICK_MS = 100;

  // ---- 設定（倍率など。全タブ共通）----
  let settings = { ...DEFAULTS };
  loadSettings().then((s) => { settings = s; });
  // 一部の値の変更を今の設定に重ねる（消えた値や壊れた値は初期値に戻る）
  const applyPatch = (patch) => { settings = sanitizeSettings({ ...settings, ...patch }); };
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    applyPatch(Object.fromEntries(Object.entries(changes).map(([k, c]) => [k, c.newValue])));
  });

  // ---- オン/オフ（タブごと。このタブの中だけで持つ）----
  // ツールバーのアイコンはバックグラウンドに知らせて、このタブの分だけ切り替えてもらう
  let enabled = true;
  function reportEnabled() {
    if (extensionAlive()) chrome.runtime.sendMessage({ type: 'enabled', enabled }).catch(() => {});
  }
  function setEnabled(v) {
    enabled = v;
    renderToggle();
    reportEnabled();
  }
  reportEnabled();
  // 戻る/進むでページがキャッシュから戻ったときはアイコンを合わせ直す
  window.addEventListener('pageshow', (e) => { if (e.persisted) reportEnabled(); });

  // ---- 音声のつなぎ込み ----
  // video → source ─┬→ boost(倍率) → wet ─→ limiter → trim → ceiling ─→ 出口
  //                 ├→ dry ──────────────────────────────────────────→ 出口
  //                 └→ analyser（自動モードの音量測定）
  // 増幅するときは wet、しないとき（オフ・広告中など）は dry を通して元の音のまま出す
  let ctx = null;
  let limiter = null;
  let resuming = false;
  // createMediaElementSource で一度つないだ video は、その後ずっと Web Audio を通してしか音が出ず、
  // 二度つなぐこともできない。そのため、ページから外れてもチェーンは捨てずに取っておき、戻ったら使い回す
  const chainOf = new WeakMap();  // video → チェーン
  const chains = new Set();       // 作ったチェーン全部（拡張が止まったときに素通しへ戻すため）
  const unusable = new WeakSet(); // つなげなかった video（他の拡張が先につないでいる等）
  const videos = document.getElementsByTagName('video'); // ページの video（自動で最新になる）
  let live = [];                  // いまページにある、つないだ video の { video, ch }
  let blockedVideo = false;       // つなげない video がページにあるか

  // YouTube の動画 (blob:) か。クロスオリジンの動画をつなぐと無音になるので、これ以外は増幅しない
  const isYouTubeMedia = (video) => video.currentSrc.startsWith('blob:');

  function getCtx() {
    if (!ctx) {
      ctx = new AudioContext({ latencyHint: 'playback' });
      // 音割れ防止のリミッター（増幅する経路の共通の出口）
      limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = LIMIT_THRESHOLD_DB;
      limiter.knee.value = 0;
      limiter.ratio.value = LIMIT_RATIO;
      limiter.attack.value = 0.002;
      limiter.release.value = 0.15;
      // DynamicsCompressor は自動で音を持ち上げる（メイクアップゲイン）。Web Audio の仕様では、
      // knee が 0 のとき 0.6 ×（0dBFS の音を抑える量）dB。同じ分だけ下げて打ち消し、出力を 0dBFS 未満に保つ
      const makeupDb = 0.6 * -LIMIT_THRESHOLD_DB * (1 - 1 / LIMIT_RATIO);
      const trim = ctx.createGain();
      trim.gain.value = Math.pow(10, -makeupDb / 20);
      // リミッターが間に合わない速い立ち上がりも、ここで 0dBFS 未満に収める
      const ceiling = ctx.createWaveShaper();
      ceiling.curve = ceilingCurve();
      limiter.connect(trim).connect(ceiling).connect(ctx.destination);
    }
    return ctx;
  }

  // 振幅 0.9（約 -0.9dBFS）までは何もせず、そこから上は 1.0 に届かないようになめらかに抑えるカーブ
  function ceilingCurve() {
    const n = 4097;
    const knee = 0.9;
    const curve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * 2 - 1;
      const a = Math.abs(x);
      const y = a <= knee ? a : knee + (1 - knee) * Math.tanh((a - knee) / (1 - knee));
      curve[i] = Math.sign(x) * y;
    }
    return curve;
  }

  // ユーザー操作があったら AudioContext を起動（拡張が止まった後も、素通しの音を流すため残す）
  const wake = () => { if (ctx && ctx.state !== 'running') ctx.resume(); };
  document.addEventListener('pointerdown', wake, true);
  document.addEventListener('keydown', wake, true);

  // AudioParam を value へなめらかに動かす（tc は時定数・秒）
  function glide(param, value, tc) {
    const now = ctx.currentTime;
    param.cancelScheduledValues(now);
    param.setTargetAtTime(value, now, tc);
  }

  // 増幅する経路（wet）と、元の音のまま流す経路（dry）を切り替える
  function route(ch, boosting) {
    glide(ch.wet.gain, boosting ? 1 : 0, 0.02);
    glide(ch.dry.gain, boosting ? 0 : 1, 0.02);
  }

  function attach(video) {
    const known = chainOf.get(video);
    if (known) return known;
    if (unusable.has(video) || !isYouTubeMedia(video)) return null;
    const c = getCtx();
    // AudioContext が動いていない状態でつなぐと無音になるので待つ。
    // 起動を試すのは、すでにページが操作された後だけ（操作前に試すと警告が出続けるため）
    if (c.state !== 'running') {
      if (navigator.userActivation.hasBeenActive && !resuming) {
        resuming = true;
        c.resume().finally(() => { resuming = false; });
      }
      return null;
    }

    let source;
    try {
      source = c.createMediaElementSource(video);
    } catch {
      unusable.add(video); // 他の拡張などが先につないでいる
      return null;
    }
    const boost = c.createGain();
    const wet = c.createGain();
    const dry = c.createGain();
    const analyser = c.createAnalyser();
    analyser.fftSize = 4096;
    wet.gain.value = 0;
    source.connect(boost).connect(wet).connect(limiter);
    source.connect(dry).connect(c.destination);
    source.connect(analyser);

    const ch = {
      boost, wet, dry, analyser,
      buf: new Float32Array(analyser.fftSize),
      loud: { energy: 0, recent: 0, n: 0 }, // いま読み込んでいる動画の音量の測定値
      target: 1, boosting: false, isAd: false, supported: true,
      loadedSinceV: false,       // URL の動画 ID が最後に変わってから、新しい読み込みがあったか
    };
    // 同じ video で次の動画の読み込みが始まったら、前の動画の倍率と測定を引き継がない
    video.addEventListener('loadstart', () => {
      ch.loadedSinceV = true;
      newMedia(ch);
    });
    chainOf.set(video, ch);
    chains.add(ch);
    return ch;
  }

  // 新しい動画になったので、倍率をすぐ 100% に戻して測定をやり直す
  function newMedia(ch) {
    ch.loud = { energy: 0, recent: 0, n: 0 };
    ch.target = 1;
    glide(ch.boost.gain, 1, 0.02);
  }

  function autoGain(video, ch) {
    const m = ch.loud;
    if (!video.paused && !video.muted && video.volume > 0.01) {
      ch.analyser.getFloatTimeDomainData(ch.buf);
      let sum = 0;
      for (let i = 0; i < ch.buf.length; i++) sum += ch.buf[i] * ch.buf[i];
      // YouTube側の音量（音量スライダー・音量の均一化）を除いた元の音量
      const power = sum / ch.buf.length / (video.volume * video.volume);
      const db = 10 * Math.log10(power + 1e-12);
      if (db > GATE_DB) {
        const a = Math.max(1 / (m.n + 1), 1 / AVG_N); // 最初は速く、その後は約10秒の平均
        m.energy = m.n === 0 ? power : m.energy * (1 - a) + power * a;
        // 直近の音量。大きくなったらすぐ（約0.15秒）、小さくなったらゆっくり（約0.5秒）追う
        m.recent += (power - m.recent) * (power > m.recent ? 0.5 : 0.2);
        m.n++;
      }
    }
    // 測定が足りない間は増幅しない（前の動画の倍率を持ち越して大音量にならないように）
    if (m.n < START_N) return 1;

    // 倍率は長い平均の音量から決める。ただし静かな前置き・フェードイン・静かな場面の後に大きい音が来ると、
    // 平均が追いつくまでの数秒間は増幅しすぎるので、直近の音量が目標 + 余裕を超えない倍率までに抑える。
    // 余裕は、平均がまだ短い最初の約10秒は 0 から少しずつ広げ、後で落ち着く音量より大きくならないようにする
    const headroomDb = HEADROOM_DB * Math.min(m.n / AVG_N, 1);
    const loudDb = 10 * Math.log10(m.energy + 1e-12);
    const recentDb = 10 * Math.log10(m.recent + 1e-12);
    const gainDb = Math.min(TARGET_DB - loudDb, TARGET_DB + headroomDb - recentDb);
    const g = clamp(Math.pow(10, gainDb / 20), 1, settings.maxGain); // 小さくはしない

    // 最初の数秒だけでは、小さい動画なのか、静かな出だし（フェードインなど）の後に大きくなる動画なのか
    // 分からない。そのため増幅量（dB）は、測定がたまるにつれて少しずつ（約5秒かけて）全部まで許す
    return Math.pow(g, Math.min((m.n - START_N) / (TRUST_N - START_N), 1));
  }

  function update(video, ch) {
    const player = video.closest('.html5-video-player');
    ch.isAd = !!player && player.classList.contains('ad-showing');
    ch.supported = !video.currentSrc || isYouTubeMedia(video); // 読み込み前（src なし）は問題なし
    const boosting = enabled && !ch.isAd && ch.supported;
    let target = 1;
    if (boosting) target = settings.mode === 'manual' ? settings.gain : autoGain(video, ch);

    // 増幅をやめるとき（オフ・広告中など）は即座に、それ以外はなめらかに変えてノイズを防ぐ。
    // 自動モードでは、下げるとき（大きすぎる音を抑えるとき）は速く、上げるときはゆっくり
    if (Math.abs(target - ch.target) > 0.001) {
      const tc = !boosting ? 0.02
        : settings.mode === 'manual' ? 0.08
        : target < ch.boost.gain.value ? 0.1 : 0.8;
      glide(ch.boost.gain, target, tc);
      ch.target = target;
    }
    // 増幅しないときは、リミッターを通さず元の音のまま出す
    if (boosting !== ch.boosting) {
      route(ch, boosting);
      ch.boosting = boosting;
    }
  }

  let lastV = null;
  function tick() {
    if (!extensionAlive()) {
      shutdown();
      return;
    }
    const next = [];
    let blocked = false;
    for (const video of videos) {
      const ch = attach(video);
      if (ch) next.push({ video, ch });
      else if (unusable.has(video)) blocked = true;
    }
    live = next;
    blockedVideo = blocked;

    // 保険: URL の動画 ID が変わったのに新しい読み込み（loadstart）がなかったら、
    // 同じ読み込みのまま次の動画に切り替わったとみなして測定をやり直す
    const v = new URLSearchParams(location.search).get('v');
    if (v && v !== lastV) {
      for (const { ch } of live) {
        if (lastV && !ch.loadedSinceV) newMedia(ch);
        ch.loadedSinceV = false;
      }
      lastV = v;
    }

    for (const { video, ch } of live) update(video, ch);
    placeMeter();
  }
  const timer = setInterval(tick, TICK_MS);

  // 再生中の動画を優先して、表示対象を選ぶ
  function mainEntry() {
    let main = null;
    for (const entry of live) {
      if (!main || !entry.video.paused) main = entry;
    }
    return main;
  }

  // ポップアップに出す、このタブの状態
  function pageState() {
    const main = mainEntry();
    if (!enabled) return 'off';
    if (main ? !main.ch.supported : blockedVideo) return 'blocked';
    if (!main || ctx.state !== 'running') return 'waiting';
    return main.ch.isAd ? 'ad' : 'boosting';
  }

  // ---- 拡張が無効化・削除・更新されたとき ----
  function extensionAlive() {
    try {
      return !!chrome.runtime?.id;
    } catch {
      return false;
    }
  }

  // 増幅をやめて元の音のまま流す。つないだ video の音は Web Audio を通してしか出せないので、
  // AudioContext は閉じずに dry の経路で素通しにする
  function shutdown() {
    clearInterval(timer);
    cancelAnimationFrame(rafId);
    window.removeEventListener('resize', placeMeter);
    document.removeEventListener('visibilitychange', placeMeter);
    meter.remove();
    for (const ch of chains) route(ch, false);
  }

  // ---- 右上のユーザーアイコンの上のメーター（左: 増幅量 / 右: リミッターで抑えた量）----
  const ON_COLOR = '#4caf50';
  const BOOST_RANGE_DB = 20 * Math.log10(MAX_GAIN); // 増幅メーターの振り切れ（最大倍率）
  const REDUCTION_RANGE_DB = 12;                    // リミッターメーターの振り切れ
  // メーターを置く目印（ユーザーアイコン。ログインしていなければ右上のボタン群）
  const ANCHORS = location.hostname === 'music.youtube.com'
    ? ['ytmusic-settings-button']
    : ['#avatar-btn', 'ytd-masthead #end'];

  const meter = document.createElement('div');
  meter.style.cssText =
    'position:fixed;z-index:10000;display:flex;align-items:center;gap:3px;' +
    'padding:1px 2px;background:rgba(0,0,0,.5);border-radius:2px;pointer-events:none;';

  // オン/オフ切り替えスイッチ。<button> だとクリック後にフォーカスが残り、
  // スペースキーが YouTube の再生/停止ではなくこのスイッチに効いてしまうので div で作る
  const toggle = document.createElement('div');
  toggle.style.cssText =
    'position:relative;width:14px;height:8px;border-radius:4px;cursor:pointer;pointer-events:auto;';
  const knob = document.createElement('div');
  knob.style.cssText =
    'position:absolute;top:1px;width:6px;height:6px;border-radius:50%;background:#fff;';
  toggle.appendChild(knob);
  toggle.addEventListener('click', (e) => {
    e.stopPropagation();
    setEnabled(!enabled);
  });
  meter.appendChild(toggle);

  const bars = [];
  function makeBar() {
    const bar = document.createElement('div');
    bar.style.cssText = 'width:40px;height:4px;background:rgba(255,255,255,.2);overflow:hidden;';
    const fill = document.createElement('div');
    fill.style.cssText =
      `width:100%;height:100%;background:${ON_COLOR};transform:scaleX(0);transform-origin:left;`;
    bar.appendChild(fill);
    meter.appendChild(bar);
    bars.push(bar);
    return fill;
  }
  const boostFill = makeBar();
  const reductionFill = makeBar();

  function renderToggle() {
    toggle.style.background = enabled ? ON_COLOR : '#777';
    knob.style.left = enabled ? '7px' : '1px';
    toggle.title = enabled ? '増幅をオフにする' : '増幅をオンにする';
    for (const bar of bars) bar.style.opacity = enabled ? '1' : '.35';
  }
  renderToggle();

  let meterW = 0;
  let meterH = 0;
  let rafId = 0;
  let shownBoost = 0;     // いまバーに表示している長さ（0〜1）
  let shownReduction = 0;

  function findAnchor() {
    for (const sel of ANCHORS) {
      const el = document.querySelector(sel);
      if (el && el.getClientRects().length) return el;
    }
    return null;
  }

  // 表示するかどうかと位置は、tick ごと（0.1 秒ごと）と画面サイズの変更時に決める。
  // 毎フレームやるとページのレイアウト計算を強制して重くなるため。見えていないタブでは何もしない
  function placeMeter() {
    if (document.hidden) return;
    // オフのときもスイッチを押せるよう表示は続ける
    const anchor = ctx && ctx.state === 'running' && mainEntry() ? findAnchor() : null;
    if (!anchor) {
      meter.remove();
      return;
    }
    if (!meter.isConnected) {
      document.body.appendChild(meter);
      meterW = meter.offsetWidth;
      meterH = meter.offsetHeight;
    }
    // アイコンの真上のすき間に置く（画面の右端からははみ出さない）
    const r = anchor.getBoundingClientRect();
    const maxLeft = document.documentElement.clientWidth - meterW - 2;
    const left = Math.round(clamp(r.left + r.width / 2 - meterW / 2, 2, maxLeft)) + 'px';
    const top = Math.max(Math.round((r.top - meterH) / 2), 0) + 'px';
    if (meter.style.left !== left) meter.style.left = left;
    if (meter.style.top !== top) meter.style.top = top;
    if (!rafId) rafId = requestAnimationFrame(drawMeter);
  }
  window.addEventListener('resize', placeMeter);
  document.addEventListener('visibilitychange', placeMeter);

  // 上がるときは即座に、下がるときはゆっくり戻す（ほぼ届いたらそろえて止める）
  const follow = (shown, v) => (v > shown || shown - v < 1e-3 ? v : shown + (v - shown) * 0.15);

  // 毎フレームはバーの長さだけ変える。動きがなくなったら止め、次の tick（placeMeter）で再開する
  function drawMeter() {
    rafId = 0;
    const main = mainEntry();
    if (!meter.isConnected || !main) return;
    const boostDb = 20 * Math.log10(Math.max(main.ch.boost.gain.value, 1e-6));
    const boost = follow(shownBoost, clamp(boostDb / BOOST_RANGE_DB, 0, 1));
    const reduction = follow(shownReduction, clamp(-limiter.reduction / REDUCTION_RANGE_DB, 0, 1));
    if (boost === shownBoost && reduction === shownReduction) return;
    shownBoost = boost;
    shownReduction = reduction;
    boostFill.style.transform = `scaleX(${boost})`;
    reductionFill.style.transform = `scaleX(${reduction})`;
    rafId = requestAnimationFrame(drawMeter);
  }

  // ---- ポップアップとのやりとり ----
  chrome.runtime.onMessage.addListener((msg, _sender, send) => {
    if (!msg) return;
    if (msg.type === 'setEnabled') {
      setEnabled(!!msg.enabled);
    } else if (msg.type === 'preview') {
      // スライダーを動かしている間の値（保存はポップアップがまとめて行う）
      applyPatch(msg.patch);
    } else if (msg.type === 'status') {
      send({ enabled, state: pageState(), gain: mainEntry()?.ch.target ?? 1 });
    }
  });
})();
