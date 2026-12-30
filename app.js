// ==============================
// SAPIX社会 デイリーチェック v2
// ==============================

// --- 状態管理 ---
let currentUser = null;
let categoriesList = [];
let currentCategory = null;
let unitsList = [];
let currentUnit = null;
let quizData = null;
let activePages = [];
let currentPageIndex = 0;
let currentRegionIndex = 0;
let sessionResults = {};
let answerRevealed = false;
let imageCache = {};
let currentMode = "all";
let pendingAnswers = {};
let idleTimer = null;
const IDLE_TIMEOUT = 10000;

// 閲覧モード
let readingPages = [];
let readingIndex = 0;
let currentReadingSection = null;

// セクション
let currentSection = null;

// クイズ対象セクション（dailystep=オレンジマスク / kakunin・coreplus=回答らんへ解答移植して小問マスク）
const QUIZ_TYPES = new Set(["dailystep", "kakunin", "coreplus", "coreplus:dc", "coreplus:cp"]);
// セクション表示順: 説明文 → デイリーステップ → 授業の確認問題 → コアプラス＋デイリーチェック
const SECTION_ORDER = ["description", "dailystep", "kakunin", "coreplus"];

const SECTION_META = {
  description: { label: "説明文", icon: "📝" },
  dailystep: { label: "デイリーステップ", icon: "📋" },
  kakunin: { label: "授業の確認問題", icon: "✏️" },
  coreplus: { label: "コアプラス＋デイリーチェック", icon: "🔑" },
  // ★2026-11-25 ユーザー指示: デイリーチェックとコアプラス確認テストを別カードに（旧マスク式の単元・ページの testKind で分ける）。
  //   「coreplus:dc」＝ type coreplus のうち testKind==="dc" のページだけ。正誤キー {ページid}-{番号} は変わらない
  "coreplus:dc": { label: "デイリーチェック", icon: "📒" },
  "coreplus:cp": { label: "コアプラス確認テスト", icon: "📗" },
};
// 旧コードとの互換性
const SECTION_LABELS = Object.fromEntries(
  Object.entries(SECTION_META).map(([k, v]) => [k, v.label])
);

// weekly-sapix の kakunin は紙面どおり「知識の総完成」と表示（他カテゴリは従来ラベル）
function sectionDisplayLabel(sec) {
  if (sec === "kakunin" && currentCategory && currentCategory.id === "weekly-sapix") return "知識の総完成";
  if (sec && sec.includes(":") && quizData) { const p = getSectionPages(sec).find(pg => pg.testLabel); if (p) return p.testLabel; }
  return (SECTION_META[sec] || { label: sec }).label;
}

// Google Sheets バックアップ用（v2は別キーで管理）
let SHEETS_API_URL = localStorage.getItem("shakai-v2-sheets-api-url") || "https://script.google.com/macros/s/AKfycbzMudApjWjGc3OkrRA6iwHCTVclVWe3ht2fxDUd6_1uBcHKwcxDOCcGhEiYTqFfDCqZ/exec";

// --- トラッキングデータ ---
function getTracking() {
  const key = `shakai-tracking-v2-${currentUser}`;
  try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; }
}

function setTracking(data) {
  localStorage.setItem(`shakai-tracking-v2-${currentUser}`, JSON.stringify(data));
}

function getRegionTracking(unitId, pageId, regionIdx) {
  const tracking = getTracking();
  const unitData = tracking[unitId] || {};
  return unitData[`${pageId}-${regionIdx}`] || { attempts: 0, correct: 0 };
}

function recordAnswer(unitId, pageId, regionIdx, isCorrect) {
  const tracking = getTracking();
  if (!tracking[unitId]) tracking[unitId] = {};
  const key = `${pageId}-${regionIdx}`;
  if (!tracking[unitId][key]) tracking[unitId][key] = { attempts: 0, correct: 0 };
  tracking[unitId][key].attempts++;
  if (isCorrect) tracking[unitId][key].correct++;
  setTracking(tracking);
  appendEvent({ unitId, key, date: new Date().toISOString(), correct: isCorrect ? 1 : 0 });
  flushSyncQueue();
}

// --- イベントログ（v1 互換のバックアップ方式）---
function eventsKey() { return `shakai-events-v2-${currentUser}`; }
function cursorKey() { return `shakai-cursor-v2-${currentUser}`; }
function migratedKey() { return `shakai-migrated-v2-${currentUser}`; }

function getEvents() {
  try { return JSON.parse(localStorage.getItem(eventsKey())) || []; } catch { return []; }
}
function setEvents(evs) { localStorage.setItem(eventsKey(), JSON.stringify(evs)); }
function getCursor() { return parseInt(localStorage.getItem(cursorKey()) || "0", 10); }
function setCursor(i) { localStorage.setItem(cursorKey(), String(i)); }

function appendEvent(ev) {
  const evs = getEvents();
  evs.push(ev);
  // 過去500件超は古いものから削除（メモリ保護。GAS側には送信済み）
  if (evs.length > 5000) evs.splice(0, evs.length - 5000);
  setEvents(evs);
}

// 既存 tracking → events 1回限りマイグレーション（既存ユーザーのデータを GAS にバックアップ可能化）
function migrateLegacyTrackingToEvents() {
  if (!currentUser) return;
  if (localStorage.getItem(migratedKey()) === "1") return;
  const tracking = getTracking();
  const synthetic = [];
  let ts = new Date("2026-01-01T00:00:00Z").getTime();
  for (const u in tracking) {
    for (const k in tracking[u]) {
      const t = tracking[u][k] || { attempts: 0, correct: 0 };
      for (let i = 0; i < t.attempts; i++) {
        synthetic.push({
          unitId: u, key: k,
          date: new Date(ts).toISOString(),
          correct: i < t.correct ? 1 : 0,
        });
        ts += 1000;
      }
    }
  }
  if (synthetic.length > 0) {
    const existing = getEvents();
    setEvents([...synthetic, ...existing]);
    setCursor(0);  // 全件未送信扱い
  }
  localStorage.setItem(migratedKey(), "1");
}

// Sheets のセル自動変換対策: "1-1" 等のキーは日付として保存されてしまうため
// 送信時は "k:" を付けてテキスト化し、受信時は旧形式（素のキー／日付に化けた値）も復元する
function encodeSyncKey(k) { return "k:" + k; }
function decodeSyncKey(raw) {
  const s = String(raw);
  if (s.startsWith("k:")) return s.slice(2);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) || /GMT[+-]\d{4}/.test(s)) {
    const d = new Date(s);
    if (!isNaN(d)) {
      const jst = new Date(d.getTime() + 9 * 3600 * 1000);
      return (jst.getUTCMonth() + 1) + "-" + jst.getUTCDate();
    }
  }
  return s;
}

// オフライン時は失敗を無視し cursor を進めない → 次回送信時に未送信分まとめて送る
async function flushSyncQueue() {
  if (!SHEETS_API_URL || !currentUser) return;
  const evs = getEvents();
  const cur = getCursor();
  if (cur >= evs.length) return;
  const batch = evs.slice(cur);
  try {
    const res = await fetch(SHEETS_API_URL, {
      method: "POST",
      mode: "cors",
      headers: { "Content-Type": "text/plain" },  // GAS は preflight 回避のため text/plain で受ける
      body: JSON.stringify({ user: currentUser, entries: batch.map((ev) => ({ ...ev, key: encodeSyncKey(ev.key) })) }),
    });
    // no-cors fallback: レスポンスが opaque な場合は楽観的にカーソル進行
    if (res.type === "opaque" || res.ok) {
      setCursor(evs.length);
    } else {
      const json = await res.json().catch(() => null);
      if (json && json.status === "ok") setCursor(evs.length);
    }
  } catch (e) {
    console.warn("flushSyncQueue failed (will retry):", e.message);
  }
}

// ★2026-10-05 コアプラス（cp-01〜21）の単元の区切りを本の「第N節」に合わせて直した（scripts/coreplus_resplit_shakai.py・問143〜164→cp-04・問359〜369→cp-08）。
//   ○×の記録は tracking[unitId] に入るので、旧い区切りで記録した unitId（GAS に残る・端末の localStorage に残る）を
//   問題番号（xyz-{番号}-…・番号は本全体で一意）で新しい単元へ引き直す。GAS は追記専用なので書き換えず、読むときに直す（理科 2026-10-04 と同じ）
const CP_NUM_UNITS = [[1,60,"cp-01"],[61,94,"cp-02"],[95,129,"cp-03"],[130,164,"cp-04"],[165,223,"cp-05"],[224,268,"cp-06"],[269,309,"cp-07"],[310,369,"cp-08"],[370,419,"cp-09"],[420,486,"cp-10"],[487,546,"cp-11"],[547,566,"cp-12"],[567,580,"cp-13"],[581,600,"cp-14"],[601,625,"cp-15"],[626,645,"cp-16"],[646,660,"cp-17"],[661,680,"cp-18"],[681,700,"cp-19"],[701,710,"cp-20"],[711,720,"cp-21"]];
function cpCanonicalUnit(unitId, key) {
  if (!/^cp-\d\d$/.test(String(unitId))) return unitId;
  const m = /^xyz-(\d+)/.exec(String(key));
  if (!m) return unitId;
  const n = Number(m[1]);
  for (const [lo, hi, u] of CP_NUM_UNITS) if (n >= lo && n <= hi) return u;
  return unitId;
}
function cpResplitMigratedKey() { return `shakai-cp-resplit-20261005-${currentUser}`; }

// ★2026-10-12 歴史人物まとめ cp-jinbutsu: 正誤表を「人物の行」1つ（xyz-PS1-4）から「名前（xyz-PS1-4n）＋出来事の行（xyz-PS1-4e2…）」に分けた
//   （ユーザー指摘: 名前は書けて出来事が書けなくても印が名前側にしか付かない）。旧い行単位の記録は GAS に残るので読むときに捨て、
//   端末の tracking／未送信イベントからも一度だけ消す（記録の中身は正誤の再読み取り分を scripts/confirm_grade_proposals.py で書き直し済み）
function isJinbutsuLegacyKey(unitId, key) { return unitId === "cp-jinbutsu" && /^xyz-PS\d+-\d+$/.test(String(key)); }
function jinbutsuSplitMigratedKey() { return `shakai-jinbutsu-split-20261012-${currentUser}`; }
function migrateJinbutsuSplit() {
  if (!currentUser) return;
  try {
    if (localStorage.getItem(jinbutsuSplitMigratedKey()) === "1") return;
    const tr = getTracking(); let changed = false;
    if (tr["cp-jinbutsu"]) {
      for (const k of Object.keys(tr["cp-jinbutsu"])) if (isJinbutsuLegacyKey("cp-jinbutsu", k)) { delete tr["cp-jinbutsu"][k]; changed = true; }
    }
    if (changed) setTracking(tr);
    const evs = getEvents(), cur = getCursor();
    const keep = evs.filter(ev => !isJinbutsuLegacyKey(ev.unitId, ev.key));
    if (keep.length !== evs.length) {
      const sentKept = evs.slice(0, cur).filter(ev => !isJinbutsuLegacyKey(ev.unitId, ev.key)).length;   // 送信済みの位置を消した分だけ戻す
      setEvents(keep); setCursor(sentKept);
    }
    localStorage.setItem(jinbutsuSplitMigratedKey(), "1");
  } catch (e) { console.warn("migrateJinbutsuSplit failed:", e); }
}
// ★2026-10-15 コアプラス cp-13（第13節 歴史重要史料・567〜580）: 10-05 の青✓スキャン（✓＝×）で76問すべてに✓が付いていたが、
//   本人確認で「まだ解いていない範囲に付けた印」と分かった → その回の記録76件（GAS の date が CP13_RESET_DATE の行）を未解答に戻す。
//   GAS は追記専用なので読むときに捨て（シート events_さと の該当行はユーザーが手で削除）、端末の tracking からも一度だけ消す。
//   消すのは 567〜580 で attempts 1・correct 0 のものだけ（この回以外の記録が GAS に無いことは 2026-10-15 に確認済み）。
const CP13_RESET_DATE = "2026-10-05T04:38:12.032240+00:00";
function isCp13ResetKey(unitId, key) { return unitId === "cp-13" && /^xyz-(56[7-9]|57\d|580)-/.test(String(key)); }
function isCp13ResetRow(unitId, key, date) { return isCp13ResetKey(unitId, key) && String(date) === CP13_RESET_DATE; }
function cp13ResetMigratedKey() { return `shakai-cp13-reset-20261015-${currentUser}`; }
function migrateCp13Reset() {
  if (!currentUser) return;
  try {
    if (localStorage.getItem(cp13ResetMigratedKey()) === "1") return;
    const tr = getTracking(); let changed = false;
    if (tr["cp-13"]) {
      for (const k of Object.keys(tr["cp-13"])) {
        const t = tr["cp-13"][k] || {};
        if (isCp13ResetKey("cp-13", k) && t.attempts === 1 && t.correct === 0) { delete tr["cp-13"][k]; changed = true; }
      }
    }
    if (changed) setTracking(tr);
    localStorage.setItem(cp13ResetMigratedKey(), "1");
  } catch (e) { console.warn("migrateCp13Reset failed:", e); }
}
// 端末に残る tracking／未送信イベントの unitId を一度だけ引き直す（記録の中身は変えない）
function migrateCoreplusResplit() {
  if (!currentUser) return;
  try {
    if (localStorage.getItem(cpResplitMigratedKey()) === "1") return;
    const tr = getTracking(); let changed = false;
    for (const u of Object.keys(tr)) {
      if (!/^cp-\d\d$/.test(u)) continue;
      for (const k of Object.keys(tr[u])) {
        const nu = cpCanonicalUnit(u, k);
        if (nu === u) continue;
        const src = tr[u][k]; const dst = (tr[nu] = tr[nu] || {})[k];
        if (!dst || (src && src.attempts > dst.attempts)) tr[nu][k] = src;   // 同じ小問が両方にあれば attempts の多い方（autoSyncFromSheets と同じ決め方）
        delete tr[u][k]; changed = true;
      }
    }
    if (changed) setTracking(tr);
    const evs = getEvents(); let evChanged = false;
    for (const ev of evs) {
      const nu = cpCanonicalUnit(ev.unitId, ev.key);
      if (nu !== ev.unitId) { ev.unitId = nu; evChanged = true; }
    }
    if (evChanged) setEvents(evs);
    localStorage.setItem(cpResplitMigratedKey(), "1");
  } catch (e) { console.warn("migrateCoreplusResplit failed:", e.message); }
}

// 起動時自動復元: 未送信分を flush → GAS から全件 GET → イベント再構築でカウンタ更新
async function autoSyncFromSheets() {
  if (!SHEETS_API_URL || !currentUser) return;
  await flushSyncQueue();
  try {
    const url = SHEETS_API_URL + "?user=" + encodeURIComponent(currentUser);
    const res = await fetch(url, { method: "GET", mode: "cors" });
    if (!res.ok) return;
    const json = await res.json();
    if (json.status !== "ok" || !Array.isArray(json.entries)) return;
    // リモートイベント → tracking 再構築
    const remote = {};
    for (const e of json.entries) {
      const k = decodeSyncKey(e.key);
      const uid = cpCanonicalUnit(e.unitId, k);   // ★2026-10-05 コアプラスの旧い区切りの unitId を引き直す
      if (isJinbutsuLegacyKey(uid, k)) continue;   // ★2026-10-12 歴史人物まとめの旧い行単位の記録は捨てる
      if (isCp13ResetRow(uid, k, e.date)) continue;   // ★2026-10-15 cp-13 の 10-05 の「全部✓」の回（76件）は捨てる
      if (!remote[uid]) remote[uid] = {};
      if (!remote[uid][k]) remote[uid][k] = { attempts: 0, correct: 0 };
      remote[uid][k].attempts++;
      if (e.correct) remote[uid][k].correct++;
    }
    // マージ: キーごとに attempts の多い方を採用（多端末対応）
    const local = getTracking();
    let changed = false;
    for (const u in remote) {
      if (!local[u]) local[u] = {};
      for (const k in remote[u]) {
        const rem = remote[u][k];
        const loc = local[u][k] || { attempts: 0, correct: 0 };
        if (rem.attempts > loc.attempts) {
          local[u][k] = rem;
          changed = true;
        }
      }
    }
    if (changed) {
      setTracking(local);
      if (currentCategory) renderUnits();
    }
  } catch (e) {
    console.warn("autoSyncFromSheets failed:", e.message);
  }
}

// ネットワーク復帰時の自動再送
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") flushSyncQueue();
});
window.addEventListener("online", () => flushSyncQueue());

function getAccuracy(unitId, pageId, regionIdx) {
  const t = getRegionTracking(unitId, pageId, regionIdx);
  if (t.attempts === 0) return null;
  return t.correct / t.attempts;
}

function getUnitStats(unitId) {
  const tracking = getTracking();
  const unitData = tracking[unitId] || {};
  let totalAttempts = 0, totalCorrect = 0, totalQuestions = 0;
  for (const key in unitData) {
    if (key.startsWith("xyz-")) continue; // 授業の確認問題(X/Y/Z)は専用カードで集計するため除外
    totalQuestions++;
    totalAttempts += unitData[key].attempts;
    totalCorrect += unitData[key].correct;
  }
  return { totalQuestions, totalAttempts, totalCorrect };
}

// 単元カード用: 「解いた問数 / 対象問数」の達成率。
// デイリーチェックは 授業の確認問題(X/Y/Z)＋デイリーステップ のみを分母にし、コアプラスは外す。
// X/Y/Zがある単元では確認問題のマスクregion（X/Y/Zカードに置き換わり解けない分）も分母から外す。
// 対象セクションが無いカテゴリ（Weekly・コアプラス等）は従来通り全問数（totalRegions）。
// 「解いた」= 正誤表に1度でもチェックが入っている（attempts > 0）。
// セクション情報は units.json の sectionRegions / sectionPages / xyzCount（無い単元は全問数へフォールバック）
const GOOD_RATE = 0.5;   // ★単元カードの緑=小問の正答率50%以上（2026-10-05 ユーザー確定 50%に変更（旧0.6=2026-08-23）・全アプリ共通）
function getUnitProgress(unit) {
  // ★2026-08-23〜 正誤表(xyz)を通常単元へ後付け（追加型）: 従来計算(xyz込み)と xyz無視の計算の高い方を表示
  const withXyz = getUnitProgressCore(unit, unit.xyzCount || 0);
  if (!(unit.xyzCount > 0)) return withXyz;
  const legacy = getUnitProgressCore(unit, 0);
  const r1 = withXyz.total ? withXyz.attempted / withXyz.total : 0;
  const r0 = legacy.total ? legacy.attempted / legacy.total : 0;
  return r0 > r1 ? legacy : withXyz;
}

// 記録キーが現行の問題に実在するか。過去の region 再検出（2026-06-03 Vision統合等）や
// 同期キーの日付化け復元で localStorage に残った「孤児キー」を集計から外す。
// 孤児を数えると attempted/good が分母超過 → クランプで「解けば全緑」になり、
// 現行 region だけを走査する単元詳細と緑/黄がずれる（2026-09-05 ユーザー指摘）。
// pageRegionCounts が無い単元（未移行・新規追加直後）は従来通り全キー集計にフォールバック。
function makeLiveKeyCheck(unit) {
  const prc = unit.pageRegionCounts || null;
  const furi = unit.furiganaKeys && unit.furiganaKeys.length ? new Set(unit.furiganaKeys) : null;
  return (key) => {
    if (furi && furi.has(key)) return false;  // ふりがな誤検出分は分母(totalRegions)からも除外済み
    if (!prc) return true;
    const i = key.lastIndexOf("-");
    if (i < 0) return false;
    const idx = Number(key.slice(i + 1));
    return Number.isInteger(idx) && idx >= 0 && idx < prc[key.slice(0, i)];
  };
}

function getUnitProgressCore(unit, xyzN) {
  const sr = unit.sectionRegions || null;
  const filtered = !!(sr && ((sr.dailystep || 0) > 0 || xyzN > 0));
  const total = filtered
    ? (sr.dailystep || 0) + (xyzN > 0 ? xyzN : (sr.kakunin || 0))
    : (unit.totalRegions || 0);
  const pageSections = unit.sectionPages || {};
  const unitData = getTracking()[unit.id] || {};
  let attempted = 0, good = 0;
  const isGood = (t) => t.correct / t.attempts >= GOOD_RATE;
  const isLiveKey = makeLiveKeyCheck(unit);
  for (const key in unitData) {
    const t = unitData[key];
    if (!t || !(t.attempts > 0)) continue;
    if (key.startsWith("xyz-")) {
      // 授業の確認問題(X/Y/Z)。filtered時は分母に入っている場合のみ数える
      if (!filtered) continue; // フォールバック時の分母(totalRegions)はxyzを含まないため除外
      if (xyzN > 0) { attempted++; if (isGood(t)) good++; }
      continue;
    }
    if (!isLiveKey(key)) continue;
    if (filtered) {
      const sec = pageSections[key.slice(0, key.lastIndexOf("-"))];
      if (!(sec === "dailystep" || (xyzN === 0 && sec === "kakunin"))) continue;
    }
    attempted++;
    if (isGood(t)) good++;
  }
  return { total, attempted: Math.min(attempted, total), good };
}

// 正誤表(xyz)のみの単元か（夏期集中志望校錬成特訓・データバンク歴史ステップ等）。
// units.json の totalRegions=0 かつ xyzCount>0 で判定（quiz-data.json を読まずに単元一覧で使う）。
// データバンクの資料ページ付き単元（hasReview かつ pageCount>0 = DB-01〜04）は資料閲覧カードがあるので対象外。
function isXyzOnlyUnit(unit) {
  if (unit.totalRegions > 0 || !(unit.xyzCount > 0)) return false;
  if (unit.hasReview && unit.pageCount > 0) return false;
  return true;
}

// 正誤表(xyz)のみ単元の単元カード用統計
// 戻り値: { total, attempted(解いた), good(正答率50%以上), low(解いたが50%未満), unanswered }
function getXyzUnitStats(unit) {
  if (unit.srcs) return Soshiage.unitStats(unit);   // 総仕上げ問題: 引用元と共通の記録（soshiage.js）
  const total = unit.xyzCount || 0;
  const unitData = getTracking()[unit.id] || {};
  let attempted = 0, good = 0;
  for (const key in unitData) {
    if (!key.startsWith("xyz-")) continue;
    const t = unitData[key];
    if (!t || !(t.attempts > 0)) continue;
    attempted++;
    if (t.correct / t.attempts >= GOOD_RATE) good++;
  }
  attempted = Math.min(attempted, total);
  good = Math.min(good, attempted);
  return { total, attempted, good, low: attempted - good, unanswered: total - attempted };
}

// --- Google Sheets（手動復元ボタン用ラッパ）---
async function restoreFromSheets() {
  if (!SHEETS_API_URL) { alert("URLが設定されていません"); return; }
  if (!confirm("スプレッドシートから最新データを取得してマージしますか？\n（attempts数が多い側を優先）")) return;
  await autoSyncFromSheets();
  alert("復元しました");
  if (currentCategory) renderUnits();
}

function openSettings() {
  document.getElementById("settings-url").value = SHEETS_API_URL;
  showScreen("screen-settings");
}

function saveSettings() {
  const url = document.getElementById("settings-url").value.trim();
  SHEETS_API_URL = url;
  localStorage.setItem("shakai-v2-sheets-api-url", url);
  alert("保存しました");
}

function closeSettings() {
  renderCategories();
  showScreen("screen-categories");
}

// --- 画面切り替え ---
// ==============================
// 戻るボタンで前の画面へ戻るとき、離れたときのスクロール位置に復元する
// （display:none になった要素はスクロール位置が 0 に戻るため、離れる直前に覚えておく。
//   一覧から単元を開くなど「進む」ときは従来どおり最上部から）
// ==============================
const _screenScrollMemo = {};
function _rememberScreenScroll(screenEl) {
  if (!screenEl) return;
  const memo = [];
  if (window.scrollY > 0) memo.push({ win: true, top: window.scrollY });
  if (screenEl.scrollTop > 0) memo.push({ path: [], top: screenEl.scrollTop });
  screenEl.querySelectorAll('*').forEach(el => {
    if (el.scrollTop > 0) {
      const path = [];
      for (let n = el; n !== screenEl; n = n.parentElement) path.unshift(Array.prototype.indexOf.call(n.parentElement.children, n));
      memo.push({ path, top: el.scrollTop });
    }
  });
  _screenScrollMemo[screenEl.id] = memo;
}
function _restoreScreenScroll(screenEl) {
  const memo = screenEl && _screenScrollMemo[screenEl.id];
  if (!memo || !memo.length) return;
  const apply = () => memo.forEach(m => {
    if (m.win) { window.scrollTo(0, m.top); return; }
    let el = screenEl;
    for (const i of m.path) el = el && el.children[i];
    if (el) el.scrollTop = m.top;
  });
  apply();
  requestAnimationFrame(apply);   // 画像の読み込みなどで高さが後から伸びた場合の再適用
}

function _resetScreenScroll(screenEl) {
  // 「進む」ときは最上部から（Chrome は display:none でもスクロール位置を保つため明示的に戻す）
  window.scrollTo(0, 0);
  if (!screenEl) return;
  screenEl.scrollTop = 0;
  screenEl.querySelectorAll('*').forEach(el => { if (el.scrollTop > 0) el.scrollTop = 0; });
}

function showScreen(id, restoreScroll) {
  const _prevScreen = document.querySelector(".screen.active");
  _rememberScreenScroll(_prevScreen);
  document.querySelectorAll(".screen").forEach(s => s.classList.remove("active"));
  document.getElementById(id).classList.add("active");
  if (restoreScroll) _restoreScreenScroll(document.getElementById(id));
  else if (_prevScreen !== document.getElementById(id)) _resetScreenScroll(document.getElementById(id));
}

// ==============================
// ユーザー選択
// ==============================
function selectUser(user) {
  currentUser = user;
  sessionStorage.setItem("shakai-current-user-v2", user);
  try { localStorage.setItem('study-user', user); } catch (e) {}
  document.getElementById("header-user-name").textContent = user;
  migrateLegacyTrackingToEvents();
  migrateCoreplusResplit();   // ★2026-10-05 コアプラスの単元の区切り直し
  migrateJinbutsuSplit();     // ★2026-10-12 歴史人物まとめの正誤表の分割（旧キーを捨てる）
  migrateCp13Reset();         // ★2026-10-15 cp-13 の 10-05 の「全部✓」の回を未解答に戻す
  loadCategories();
  autoSyncFromSheets();  // バックグラウンドで最新データ取得＋マージ
}

// ==============================
// カテゴリ一覧
// ==============================
async function loadCategories() {
  const res = await fetch("categories.json");
  categoriesList = await res.json();
  renderCategories();
  showScreen("screen-categories");
}

function renderCategories() {
  const list = document.getElementById("category-list");
  list.innerHTML = "";
  categoriesList.forEach(cat => {
    const card = document.createElement("div");
    card.className = "unit-card";
    card.innerHTML = `
      <div class="unit-card-info">
        <div class="unit-card-title">${cat.icon} ${cat.name}</div>
        <div class="unit-card-subtitle">${cat.description}</div>
      </div>`;
    card.addEventListener("click", () => openCategory(cat));
    list.appendChild(card);
  });
}

async function openCategory(cat) {
  // 独立ページを持つカテゴリ（重要年代150問など）はそのページへ遷移
  if (cat.url) { location.href = cat.url; return; }
  currentCategory = cat;
  document.getElementById("units-header-title").textContent = cat.name;
  const res = await fetch(`categories/${cat.id}/units.json`, { cache: "no-cache" });
  unitsList = await res.json();
  renderUnits();
  showScreen("screen-units");
  if (cat.id === Soshiage.CAT) Soshiage.pull();   // 過去問・模試の○×（過去問アプリの記録）を取りこむ
}

// ==============================
// 単元一覧
// ==============================
// 単元カード共通: 緑=正答率50%以上 / 黄=50%未満 / 灰=未回答 の棒グラフ＋凡例＋完了%（全アプリ共通デザイン）
function unitBarStats(unit) {
  // ★xyzPrimary（2026-08-24〜 社会DS: 単元カードの進捗＝「授業の確認問題・デイリーステップ」正誤表）
  if (isXyzOnlyUnit(unit) || unit.xyzPrimary) return getXyzUnitStats(unit);
  const p = getUnitProgress(unit);
  const good = Math.min(p.good || 0, p.attempted);
  return { total: p.total, attempted: p.attempted, good, low: p.attempted - good, unanswered: p.total - p.attempted };
}
function unitBarHTML(st) {
  const pct = (n) => st.total > 0 ? (n / st.total * 100) : 0;
  return `
        <div class="unit-card-bar" title="緑=正答率50%以上 / 黄=50%未満 / 灰=未回答">
          <div class="unit-card-bar-good" style="width:${pct(st.good)}%"></div>
          <div class="unit-card-bar-low" style="width:${pct(st.low)}%"></div>
        </div>
        <div class="unit-card-legend">
          <span class="lg-good">○ ${st.good}</span>
          <span class="lg-low">△ ${st.low}</span>
          <span class="lg-none">未 ${st.unanswered}</span>
        </div>`;
}

function renderUnits() {
  const list = document.getElementById("unit-list");
  list.innerHTML = "";
  unitsList.forEach(unit => {
    const card = document.createElement("div");
    card.className = "unit-card";
    // 独立ページへ飛ぶ単元（2027重大ニュースの一問一答カードなど・units.json の url）
    if (unit.url) {
      card.innerHTML = `
      <div class="unit-card-info">
        <div class="unit-card-title">${unit.title}</div>
        <div class="unit-card-subtitle">${unit.subject || ""}</div>
      </div>
      <div class="unit-card-stats"><div class="unit-card-detail">ひらく ›</div></div>`;
      card.addEventListener("click", () => { location.href = unit.url; });
      list.appendChild(card);
      return;
    }
    if (isXyzOnlyUnit(unit)) card.classList.add("unit-card-xyz");   // 正誤表のみ単元（クリックでモード選択へ直行）
    const st = unitBarStats(unit);
    const donePct = st.total > 0 ? Math.round(st.attempted / st.total * 100) + "%" : "---";
    card.innerHTML = `
      <div class="unit-card-info">
        <div class="unit-card-title">${unit.id} ${unit.title}</div>
        <div class="unit-card-subtitle">${unit.subject} ・ 全${st.total}問</div>${unitBarHTML(st)}
      </div>
      <div class="unit-card-stats">
        <div class="unit-card-accuracy">${donePct}</div>
        <div class="unit-card-detail">完了 ${st.attempted}/${st.total}</div>
      </div>`;
    card.addEventListener("click", () => openUnit(unit));
    list.appendChild(card);
  });
}

// ==============================
// 単元詳細
// ==============================
async function openUnit(unit) {
  currentUnit = unit;
  document.getElementById("unit-detail-title").textContent = `${unit.id} ${unit.title}`;
  const res = await fetch(`categories/${currentCategory.id}/units/${unit.id}/quiz-data.json`, { cache: "no-cache" });
  quizData = await res.json();
  // 正誤表(xyz)のみの単元は単元詳細（カード1枚）を飛ばしてモード選択へ直行。
  // 夏期集中志望校錬成特訓は表紙1枚だけの説明文ページを持つが閲覧価値が無いので無視する（ユーザー指示 2026-08-21）
  const hasXyz = quizData.xyz && Array.isArray(quizData.xyz.daimons) && quizData.xyz.daimons.length > 0;
  const pages = quizData.pages || [];
  const coverOnly = (currentCategory.id === "kaki-rensei" || currentCategory.id === "ss-tokkun")
    && pages.every(p => p.type === "description" && !(p.regions && p.regions.length > 0));
  wsmDirect = !!(hasXyz && (pages.length === 0 || coverOnly));
  if (wsmDirect) { openWsMode(); return; }
  renderUnitDetail();
  showScreen("screen-unit-detail");
}

// セクションごとのページ集合（containsSections も考慮）
function getSectionPages(section) {
  if (section && section.includes(":")) {   // ★2026-11-25 "coreplus:dc" ＝ coreplus のうち testKind が dc のページ
    const [base, kind] = section.split(":");
    return getSectionPages(base).filter(p => p.testKind === kind);
  }
  return quizData.pages.filter(p =>
    p.type === section || (p.containsSections && p.containsSections.includes(section)));
}

// セクションの統計情報
// 戻り値: { totalPages, totalRegions, attempted, perfectCount, goodCount(50%以上達成), accuracyAvg }
function getSectionStats(section) {
  const pages = getSectionPages(section);
  let totalRegions = 0, attempted = 0, totalCorrect = 0, totalAttempts = 0;
  let goodCount = 0; // 50%以上（GOOD_RATE）の正答率を達成した問数
  pages.forEach(p => {
    p.regions.forEach((_, ri) => {
      totalRegions++;
      const t = getRegionTracking(currentUnit.id, p.id, ri);
      if (t.attempts > 0) {
        attempted++;
        totalAttempts += t.attempts;
        totalCorrect += t.correct;
        if (t.correct / t.attempts >= GOOD_RATE) goodCount++;
      }
    });
  });
  return { totalPages: pages.length, totalRegions, attempted, goodCount, totalAttempts, totalCorrect };
}

function renderUnitDetail() {
  backupLegacyTrackingOnce();
  const list = document.getElementById("section-card-list");
  list.innerHTML = "";

  const hasXyz = !!(quizData && quizData.xyz && Array.isArray(quizData.xyz.daimons) && quizData.xyz.daimons.length > 0);
  const isWS = !!(currentCategory && currentCategory.id === "weekly-sapix");
  // ★2026-11-25 coreplus のページ全部に testKind（dc／cp）がある単元は、デイリーチェック→コアプラス確認テストの2枚に分ける
  const cpPages = getSectionPages("coreplus");
  const splitTests = cpPages.length > 0 && cpPages.every(p => p.testKind === "dc" || p.testKind === "cp");
  const sectionOrder = SECTION_ORDER.flatMap(sec => (sec === "coreplus" && splitTests) ? ["coreplus:dc", "coreplus:cp"] : [sec]);
  sectionOrder.forEach(sec => {
    // ★2026-09-05 Weekly SapiX「知識の総完成」を reveal式クイズ→wsm方式（問題/解答タブ＋正誤表）へ変更。
    //   ブロックは pages/regions から合成（正誤キーは従来と同一＝過去の○×引き継ぎ）。
    //   WS-20 は入試実戦演習(xyz)カードを後ろに併設
    if (sec === "kakunin" && isWS) {
      const chishiki = buildChishikiWsmBlock();
      if (chishiki) {
        list.appendChild(buildXyzCard(chishiki));
        if (hasXyz) list.appendChild(buildXyzCard(quizData.xyz));
        return;
      }
    }
    // 授業の確認問題: xyzデータがあれば X/Y/Z方式カード（問題/解答タブ + 正誤表）。
    // 無い単元は従来のマスク方式カードのまま（段階移行できるよう両対応）。
    if (sec === "kakunin" && hasXyz && !quizData.xyz.keepQuiz) {
      // ★2026-11-25 ユーザー指示: 640-21〜 の「入試問題演習」と「◯◯のまとめ」は別々に解く → xyz.parts があればカードを分けて並べる
      const parts = buildXyzPartBlocks(quizData.xyz);
      if (parts) { parts.forEach(pb => list.appendChild(buildXyzCard(pb, pb._icon))); return; }
      list.appendChild(buildXyzCard(quizData.xyz));
      return;
    }
    // ★2026-08-24 ユーザー確定: DS単元は「説明文／授業の確認問題・デイリーステップ（正誤表）／コアプラス＋デイリーチェック」の3カード。
    //   デイリーステップ単独カード（旧クイズ方式）は正誤表に含まれるので非表示（データ・旧○×は維持）
    if (sec === "dailystep" && hasXyz) return;
    const pages = getSectionPages(sec);
    if (pages.length === 0) return;
    const meta = SECTION_META[sec];
    const stats = getSectionStats(sec);
    const isQuizable = QUIZ_TYPES.has(sec) && stats.totalRegions > 0;
    const progress = stats.totalRegions > 0
      ? Math.round((stats.goodCount / stats.totalRegions) * 100)
      : 0;

    const card = document.createElement("div");
    card.className = "section-card";
    if (!isQuizable) card.classList.add("section-reading-only");

    const badge = isQuizable
      ? ""
      : `<span class="section-card-badge">閲覧のみ</span>`;
    const statsHTML = isQuizable
      ? `<div class="section-card-stats">
           <div class="section-card-stats-main">${stats.goodCount}/${stats.totalRegions}</div>
           <div class="section-card-stats-sub">50%↑ 達成 (${progress}%)</div>
         </div>`
      : `<div class="section-card-stats">
           <div class="section-card-stats-main" style="color:#86868b">${pages.length}p</div>
           <div class="section-card-stats-sub">ページ</div>
         </div>`;

    card.innerHTML = `
      <div class="section-card-icon">${meta.icon}</div>
      <div class="section-card-body">
        <div class="section-card-title">${sectionDisplayLabel(sec)}${badge}</div>
        <div class="section-card-meta">${pages.length}ページ${isQuizable ? ` ・ 全${stats.totalRegions}問` : ""}</div>
        ${isQuizable ? unitBarHTML({ total: stats.totalRegions, attempted: stats.attempted, good: stats.goodCount, low: stats.attempted - stats.goodCount, unanswered: stats.totalRegions - stats.attempted }) : ""}
      </div>
      ${statsHTML}
    `;

    // ★2026-08-24 算数デイリーサポート方式: カードを選んだ瞬間にページ表示（モードは画面上部の1行）。閲覧のみは閲覧画面へ直行
    card.addEventListener("click", () => {
      if (isQuizable) { currentSection = sec; quizDirect = true; startWithMode("all"); }
      else startReading(sec, true);
    });
    list.appendChild(card);
    // ★2026-11-13 データバンク資料の書き起こし（quiz-data.json の shiryo ブロック・scripts/databank_text/build.py --write）:
    //   説明文（原本スキャン）のすぐ後ろに「資料の空らん」カード。問題タブ=空らん／解答タブ=オレンジの答え・正誤表は空らん1つ=小問1つ（記録キー xyz-S{ページ}-{見出し}-{番号}）。
    //   対象の印は空らんの下線に赤いバー（qpos_shiryo.json markStyle=underline・歴史人物まとめと同じ）。「対象 …」バナーなし（noTargetBanner）
    if (sec === "description" && quizData.shiryo && Array.isArray(quizData.shiryo.daimons) && quizData.shiryo.daimons.length > 0) {
      list.appendChild(buildXyzCard(quizData.shiryo, "🟧"));
    }
    // ★keepQuiz（WS実戦演習など）: 既存クイズカードを残したまま X/Y/Z カードを後ろに併設
    if (sec === "kakunin" && hasXyz && quizData.xyz.keepQuiz) list.appendChild(buildXyzCard(quizData.xyz));
  });

  // ★2026-09-29 授業内テスト（採点済みの デイリーチェック／コアプラス確認テスト）の正誤表カード（640-25〜・理科v2 と同じ dctest/cptest ブロック）。
  //   記録キーは xyz と同じ `xyz-{小問id}`（小問id は DC-1 / CP1-(1) のように接頭辞付きで衝突しない）
  TEST_BLOCK_KEYS.forEach(bk => {
    const b = quizData && quizData[bk];
    if (b && Array.isArray(b.daimons) && b.daimons.length > 0) list.appendChild(buildXyzCard(b, TEST_BLOCK_META[bk].icon));
  });

  // データバンク単元: 復習（問題/解答タブ）カードを説明文の後に出す。
  // xyz(正誤表付き)がある単元は上の kakunin 分岐で X/Y/Z カードが出るため、こちらは出さない
  if (quizData && !quizData.xyz && quizData.review
      && Array.isArray(quizData.review.questionPages) && quizData.review.questionPages.length > 0) {
    list.appendChild(buildReviewCard());
  }
}

function openSection(section) {
  currentSection = section;
  quizDirect = false;
  const meta = SECTION_META[section];
  document.getElementById("section-detail-title").textContent =
    `${meta.icon} ${sectionDisplayLabel(section)}`;
  renderSectionDetail();
  showScreen("screen-section-detail");
}

function renderSectionDetail() {
  // モードボタンの有効/無効
  const isQuizable = QUIZ_TYPES.has(currentSection);
  const pages = getSectionPages(currentSection);
  const stats = getSectionStats(currentSection);

  // モード行の表示: 非クイズ(説明文等)はクイズ系を隠し「順番に読む」だけ表示
  document.querySelectorAll('.mode-row').forEach(row => {
    const m = row.dataset.modeRow;
    row.classList.toggle('hidden', m !== 'reading' && !isQuizable);
  });

  // 「順番に読む」とその印刷は常に有効（ページがあれば）
  const readingOk = pages.length > 0;
  document.querySelector('[data-section-mode="reading"]').disabled = !readingOk;
  document.querySelector('[data-print-mode="reading"]').disabled = !readingOk;

  // クイズ系モード件数
  let countUnanswered = 0, countBelow50 = 0, countBelow50u = 0, countBelow67 = 0, totalAll = 0;
  pages.forEach(page => {
    page.regions.forEach((_, ri) => {
      totalAll++;
      const acc = getAccuracy(currentUnit.id, page.id, ri);
      if (acc === null) countUnanswered++;
      if (acc !== null && acc < 0.5) countBelow50++;
      if (acc === null || acc < 0.5) countBelow50u++;
      if (acc !== null && acc < 0.66) countBelow67++;
    });
  });
  const setBtn = (mode, count) => {
    const btn = document.querySelector(`[data-section-mode="${mode}"]`);
    const pbtn = document.querySelector(`[data-print-mode="${mode}"]`);
    if (btn) {
      const baseLabel = btn.textContent.replace(/\s*\(.*\)$/, "");
      btn.textContent = `${baseLabel} (${count}問)`;
      btn.disabled = !isQuizable || count === 0;
    }
    if (pbtn) pbtn.disabled = !isQuizable || count === 0;
  };
  setBtn("continue", countUnanswered);
  setBtn("all", totalAll);
  setBtn("below50", countBelow50);
  setBtn("below50u", countBelow50u);
  setBtn("below67", countBelow67);
  setBtn("unanswered", countUnanswered);

  // ページ一覧
  const list = document.getElementById("section-page-list");
  list.innerHTML = "";
  pages.forEach((page) => {
    const card = document.createElement("div");
    card.className = "page-card";
    const regionCount = page.regions.length;
    let attempted = 0, correctCount = 0;
    page.regions.forEach((_, ri) => {
      const t = getRegionTracking(currentUnit.id, page.id, ri);
      if (t.attempts > 0) {
        attempted++;
        if (t.correct / t.attempts >= 1) correctCount++;
      }
    });
    let badge = "";
    if (regionCount === 0) {
      badge = `<span class="badge badge-new">閲覧</span>`;
    } else if (attempted === 0) {
      badge = `<span class="badge badge-new">未回答</span>`;
    } else if (correctCount === regionCount) {
      badge = `<span class="badge badge-perfect">全問正解</span>`;
    } else {
      badge = `<span class="badge badge-in-progress">${Math.round(correctCount/regionCount*100)}%</span>`;
    }
    const label = getPageLabel(page);
    const imgPath = unitImagesBase() + (page.imageMasked || page.image);
    card.innerHTML = `
      <div class="page-card-thumb"><img src="${imgPath}" loading="lazy" alt="${label}"></div>
      <div class="page-card-title">${label}</div>
      <div class="page-card-info">${regionCount > 0 ? regionCount + "問" : "閲覧"}</div>
      ${badge}`;
    card.addEventListener("click", () => {
      if (regionCount > 0 && isQuizable) {
        currentMode = "all";
        activePages = pages.filter(p => p.regions.length > 0);
        const idx = activePages.indexOf(page);
        if (idx >= 0) startQuiz(idx);
      } else {
        // 閲覧モード
        readingPages = pages;
        readingIndex = pages.indexOf(page);
        currentReadingSection = currentSection;
        showScreen("screen-reading");
        renderReading();
      }
    });
    list.appendChild(card);
  });

  // 正答率テーブル（クイズ可セクションのみ表示）
  const accWrapper = document.getElementById("section-accuracy-wrapper");
  if (!isQuizable || stats.totalRegions === 0) {
    accWrapper.innerHTML = `<p style="color:#86868b;font-size:13px;">このセクションは閲覧のみです</p>`;
  } else {
    let rows = "";
    let qNum = 0;
    pages.forEach(page => {
      page.regions.forEach((_, ri) => {
        qNum++;
        const t = getRegionTracking(currentUnit.id, page.id, ri);
        let accText, accClass;
        if (t.attempts === 0) { accText = "未回答"; accClass = "acc-none"; }
        else {
          const pct = Math.round((t.correct / t.attempts) * 100);
          accText = `${t.correct}/${t.attempts} (${pct}%)`;
          if (pct === 100) accClass = "acc-perfect";
          else if (pct >= 50) accClass = "acc-good";  // 2026-10-05 67→50（○△の境目を全アプリ50%に統一）
          else if (pct > 0) accClass = "acc-bad";
          else accClass = "acc-zero";
        }
        rows += `<tr><td>${qNum}</td><td>${getPageLabel(page)}</td><td class="${accClass}">${accText}</td></tr>`;
      });
    });
    accWrapper.innerHTML = `<table class="accuracy-table"><thead><tr><th>#</th><th>ページ</th><th>正答率</th></tr></thead><tbody>${rows}</tbody></table>`;
  }
}

function getPageLabel(page) {
  const sec = page.testLabel || SECTION_LABELS[page.type] || page.type;   // ★2026-11-25 testLabel（デイリーチェック／コアプラス確認テストを分けた単元）
  return `${sec} p${page.id}`;
}

// ==============================
// 閲覧モード
// ==============================
let readingDirect = false; // 単元詳細のカードから直接閲覧に入った（戻るは単元詳細へ）
function startReading(section, direct) {
  readingPages = getSectionPages(section);
  if (readingPages.length === 0) return;
  currentReadingSection = section;
  currentSection = section;   // 全ページ印刷（bulkPrint）用
  readingDirect = !!direct;
  readingIndex = 0;
  showScreen("screen-reading");
  renderReading();
}

function renderReading() {
  const page = readingPages[readingIndex];
  document.getElementById("reading-title").textContent =
    `${sectionDisplayLabel(currentReadingSection)} (${currentUnit.id} ${currentUnit.title})`;
  document.getElementById("reading-page-info").textContent = `p${page.id}`;
  document.getElementById("reading-indicator").textContent =
    `${readingIndex + 1} / ${readingPages.length}`;
  document.getElementById("btn-reading-prev").disabled = readingIndex === 0;
  document.getElementById("btn-reading-next").disabled = readingIndex === readingPages.length - 1;
  const img = document.getElementById("reading-image");
  img.src = unitImagesBase() + page.image;
  const hasExpl = Array.isArray(page.explanationImages) && page.explanationImages.length > 0;
  document.getElementById("btn-explain-reading").classList.toggle("hidden", !hasExpl);
}

function openExplanationReading() {
  const page = readingPages[readingIndex];
  if (!page || !Array.isArray(page.explanationImages) || page.explanationImages.length === 0) return;
  explainImages = page.explanationImages;
  explainIndex = 0;
  document.getElementById("explain-overlay").classList.remove("hidden");
  renderExplanation();
}

// ==============================
// クイズモード
// ==============================
function isTargetForMode(pageId, regionIdx, mode) {
  if (mode === "all") return true;
  const acc = getAccuracy(currentUnit.id, pageId, regionIdx);
  if (mode === "continue" || mode === "unanswered") return acc === null;
  if (mode === "below50") return acc !== null && acc < 0.5;
  if (mode === "below50u") return acc === null || acc < 0.5;
  if (mode === "below67") return acc !== null && acc < 0.66;
  return true;
}

function isTargetRegion(pageId, regionIdx) {
  return isTargetForMode(pageId, regionIdx, currentMode);
}

function startWithMode(mode) {
  if (mode === "reading") {
    startReading(currentSection);
    return;
  }
  currentMode = mode;
  // currentSection の pages のうち regions があるもの
  const allPages = getSectionPages(currentSection).filter(p => p.regions.length > 0);
  if (allPages.length === 0) return;
  if (mode === "all") {
    activePages = allPages; sessionResults = {}; startQuiz(0);
  } else if (mode === "continue") {
    activePages = allPages; sessionResults = {};
    let foundPage = 0, foundRegion = 0, found = false;
    for (let pi = 0; pi < activePages.length && !found; pi++) {
      for (let ri = 0; ri < activePages[pi].regions.length; ri++) {
        if (getAccuracy(currentUnit.id, activePages[pi].id, ri) === null) {
          foundPage = pi; foundRegion = ri; found = true; break;
        }
      }
    }
    currentRegionIndex = foundRegion;
    startQuiz(foundPage);
  } else {
    // unanswered / below50 / below50u / below67: 対象regionを1つ以上持つページ
    activePages = allPages.filter(p =>
      p.regions.some((_, ri) => isTargetForMode(p.id, ri, mode)));
    sessionResults = {};
    if (activePages.length > 0) startQuiz(0);
  }
}

let quizDirect = false; // 単元詳細のカードから直接クイズに入った（戻るは単元詳細へ）
const QUIZ_MODE_SHORT = { all: "全ての問題", below50: "正答率50%未満", below50u: "50%未満＆未解答", below67: "正答率66%未満", unanswered: "未解答問題" };
function quizModeCounts() {
  const pages = getSectionPages(currentSection).filter(p => p.regions.length > 0);
  const c = { all: 0, below50: 0, below50u: 0, below67: 0, unanswered: 0 };
  pages.forEach(p => p.regions.forEach((_, ri) => {
    c.all++;
    const acc = getAccuracy(currentUnit.id, p.id, ri);
    if (acc === null) c.unanswered++;
    if (acc !== null && acc < 0.5) c.below50++;
    if (acc === null || acc < 0.5) c.below50u++;
    if (acc !== null && acc < 0.66) c.below67++;
  }));
  return c;
}
function updateQuizModeBar() {
  const bar = document.getElementById("quiz-modebar");
  if (!bar) return;
  const c = quizModeCounts();
  bar.querySelectorAll("[data-quiz-mode]").forEach(btn => {
    const m = btn.dataset.quizMode;
    btn.textContent = `${QUIZ_MODE_SHORT[m]} (${c[m]})`;
    btn.classList.toggle("active", m === currentMode);
    btn.disabled = c[m] === 0 && m !== "all";
  });
}
function setQuizMode(mode) {
  commitAllPending();
  answerRevealed = false;
  currentRegionIndex = 0;
  startWithMode(mode);
}

function startQuiz(pageIdx) {
  currentPageIndex = pageIdx;
  if (currentRegionIndex === undefined || currentRegionIndex === 0) {
    currentRegionIndex = findFirstUnansweredInSession(activePages[pageIdx]);
  }
  answerRevealed = false;
  showScreen("screen-quiz");
  updateQuizModeBar();
  renderQuiz();
}

function isAnswered(key) {
  return sessionResults[key] || pendingAnswers[key];
}

function findFirstUnansweredInSession(page) {
  for (let i = 0; i < page.regions.length; i++) {
    if (!isAnswered(`${page.id}-${i}`) && isTargetRegion(page.id, i)) return i;
  }
  return 0;
}

function findNextUnansweredInSession(page, fromIndex) {
  for (let i = fromIndex + 1; i < page.regions.length; i++) {
    if (!isAnswered(`${page.id}-${i}`) && isTargetRegion(page.id, i)) return i;
  }
  for (let i = 0; i < fromIndex; i++) {
    if (!isAnswered(`${page.id}-${i}`) && isTargetRegion(page.id, i)) return i;
  }
  return -1;
}

async function renderQuiz() {
  const page = activePages[currentPageIndex];
  const canvas = document.getElementById("quiz-canvas");
  const ctx = canvas.getContext("2d");
  document.getElementById("quiz-title").textContent = getPageLabel(page);
  document.getElementById("quiz-page-info").textContent =
    `${currentRegionIndex + 1} / ${page.regions.length}問`;
  document.getElementById("page-indicator").textContent =
    `p${currentPageIndex + 1} / ${activePages.length}ページ`;
  document.getElementById("btn-prev-page").disabled = currentPageIndex === 0;
  document.getElementById("btn-next-page").disabled = currentPageIndex === activePages.length - 1;

  const targetCount = page.regions.filter((_, i) => isTargetRegion(page.id, i)).length;
  const answeredCount = page.regions.filter((_, i) =>
    isAnswered(`${page.id}-${i}`) && isTargetRegion(page.id, i)).length;
  document.getElementById("progress-fill").style.width =
    targetCount > 0 ? `${(answeredCount / targetCount) * 100}%` : "0%";

  const imgBase = unitImagesBase();
  const origImg = await loadImage(imgBase + page.image);
  const maskImg = await loadImage(imgBase + page.imageMasked);

  canvas.width = page.width;
  canvas.height = page.height;
  const wrapper = document.getElementById("canvas-wrapper");
  const scaleW = (wrapper.clientWidth - 8) / page.width;
  const scaleH = (wrapper.clientHeight - 8) / page.height;
  const scale = Math.min(scaleW, scaleH);
  canvas.style.width = Math.floor(page.width * scale) + "px";
  canvas.style.height = Math.floor(page.height * scale) + "px";

  ctx.drawImage(maskImg, 0, 0);

  page.regions.forEach((region, i) => {
    const key = `${page.id}-${i}`;
    const target = isTargetRegion(page.id, i);
    const committed = sessionResults[key];
    const pending = pendingAnswers[key];
    if (committed || pending || !target) {
      const pad = 4;
      const sx = Math.max(0, region.x - pad);
      const sy = Math.max(0, region.y - pad);
      const sw = Math.min(page.width - sx, region.w + pad * 2);
      const sh = Math.min(page.height - sy, region.h + pad * 2);
      ctx.drawImage(origImg, sx, sy, sw, sh, sx, sy, sw, sh);
      enhanceOrangeRegion(ctx, sx, sy, sw, sh);
      if (committed) drawResultMark(ctx, region, committed);
      else if (pending) drawPendingMark(ctx, region, pending);
    }
  });

  if (currentRegionIndex < page.regions.length) {
    const region = page.regions[currentRegionIndex];
    const key = `${page.id}-${currentRegionIndex}`;
    if (!isAnswered(key)) {
      const lw = markLineWidth(ctx);
      const pad = 6 + lw / 2;
      ctx.strokeStyle = "#e8a040";
      ctx.lineWidth = lw;
      ctx.strokeRect(region.x - pad, region.y - pad, region.w + pad * 2, region.h + pad * 2);
    }
  }

  updateControlVisibility();
}

// 画像は300DPI(横4000px超)で画面では約1/4に縮小されるため、線幅は画像幅に比例させる
function markLineWidth(ctx) {
  return Math.max(8, Math.round(ctx.canvas.width * 0.004));
}

function drawResultMark(ctx, region, result) {
  const lw = markLineWidth(ctx);
  const pad = 4 + lw / 2;
  ctx.strokeStyle = result === "correct" ? "rgba(52,199,89,0.85)" : "rgba(255,59,48,0.85)";
  ctx.lineWidth = lw;
  ctx.strokeRect(region.x - pad, region.y - pad, region.w + pad * 2, region.h + pad * 2);
}

function drawPendingMark(ctx, region, result) {
  const lw = markLineWidth(ctx);
  const pad = 4 + lw / 2;
  ctx.strokeStyle = result === "correct" ? "rgba(52,199,89,0.85)" : "rgba(255,59,48,0.85)";
  ctx.lineWidth = lw;
  ctx.setLineDash([lw * 2.5, lw * 1.5]);
  ctx.strokeRect(region.x - pad, region.y - pad, region.w + pad * 2, region.h + pad * 2);
  ctx.setLineDash([]);
}

function updateControlVisibility() {
  const page = activePages[currentPageIndex];
  const key = `${page.id}-${currentRegionIndex}`;
  const revealRow = document.getElementById("reveal-row");
  const judgeRow = document.getElementById("judge-row");
  revealRow.classList.add("hidden");
  judgeRow.classList.add("hidden");
  if (!isTargetRegion(page.id, currentRegionIndex)) revealRow.classList.remove("hidden");
  else if (pendingAnswers[key]) { judgeRow.classList.remove("hidden"); updatePendingVisual(); }
  else if (sessionResults[key]) revealRow.classList.remove("hidden");
  else if (answerRevealed) { judgeRow.classList.remove("hidden"); updatePendingVisual(); }
  else revealRow.classList.remove("hidden");

  // 解説ボタン: 当該ページに解説画像があれば両rowで表示
  const hasExpl = Array.isArray(page.explanationImages) && page.explanationImages.length > 0;
  document.getElementById("btn-explain-reveal").classList.toggle("hidden", !hasExpl);
  document.getElementById("btn-explain-judge").classList.toggle("hidden", !hasExpl);
}

// ==============================
// 解説オーバーレイ
// ==============================
let explainImages = [];
let explainIndex = 0;

function openExplanation() {
  const page = activePages[currentPageIndex];
  if (!page || !Array.isArray(page.explanationImages) || page.explanationImages.length === 0) return;
  explainImages = page.explanationImages;
  explainIndex = 0;
  document.getElementById("explain-overlay").classList.remove("hidden");
  renderExplanation();
}

function renderExplanation() {
  const base = unitImagesBase();
  const img = document.getElementById("explain-img");
  img.style.transform = "";
  img.src = base + explainImages[explainIndex];
  document.getElementById("explain-viewport").scrollTop = 0;
  const multi = explainImages.length > 1;
  document.getElementById("explain-nav").classList.toggle("hidden", !multi);
  document.getElementById("explain-indicator").textContent =
    multi ? `${explainIndex + 1} / ${explainImages.length}枚` : "";
  document.getElementById("explain-page-indicator").textContent =
    `${explainIndex + 1} / ${explainImages.length}`;
  document.getElementById("explain-prev").disabled = explainIndex === 0;
  document.getElementById("explain-next").disabled = explainIndex === explainImages.length - 1;
}

function closeExplanation() {
  document.getElementById("explain-overlay").classList.add("hidden");
}

function enhanceOrangeRegion(ctx, sx, sy, sw, sh) {
  const imageData = ctx.getImageData(sx, sy, sw, sh);
  const d = imageData.data;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], g = d[i+1], b = d[i+2];
    if (r > g && g > b && (r - b) > 15) {
      d[i]   = Math.min(255, Math.round(r * 1.6 - (g + b) * 0.15));
      d[i+1] = Math.min(255, Math.round(g * 0.6));
      d[i+2] = Math.min(255, Math.round(b * 0.4));
    }
  }
  ctx.putImageData(imageData, sx, sy);
}

async function revealAnswer() {
  resetIdleTimer();
  const page = activePages[currentPageIndex];
  const region = page.regions[currentRegionIndex];
  const canvas = document.getElementById("quiz-canvas");
  const ctx = canvas.getContext("2d");
  const origImg = await loadImage(unitImagesBase() + page.image);
  const pad = 4;
  const sx = Math.max(0, region.x - pad);
  const sy = Math.max(0, region.y - pad);
  const sw = Math.min(page.width - sx, region.w + pad * 2);
  const sh = Math.min(page.height - sy, region.h + pad * 2);
  ctx.drawImage(origImg, sx, sy, sw, sh, sx, sy, sw, sh);
  enhanceOrangeRegion(ctx, sx, sy, sw, sh);
  const lw = markLineWidth(ctx);
  ctx.strokeStyle = "#e8a040";
  ctx.lineWidth = lw;
  ctx.strokeRect(sx - 2 - lw / 2, sy - 2 - lw / 2, sw + 4 + lw, sh + 4 + lw);
  answerRevealed = true;
  updateControlVisibility();
}

// 仮選択
function resetIdleTimer() {
  if (idleTimer) clearTimeout(idleTimer);
  if (Object.keys(pendingAnswers).length > 0)
    idleTimer = setTimeout(commitAllPending, IDLE_TIMEOUT);
}

function commitAllPending() {
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  const keys = Object.keys(pendingAnswers);
  if (keys.length === 0) return;
  for (const key of keys) {
    const result = pendingAnswers[key];
    sessionResults[key] = result;
    const lastDash = key.lastIndexOf('-');
    const pageId = parseInt(key.substring(0, lastDash));
    const regionIndex = parseInt(key.substring(lastDash + 1));
    recordAnswer(currentUnit.id, pageId, regionIndex, result === "correct");
  }
  pendingAnswers = {};
  updatePendingVisual();
  renderQuiz();
}

function updatePendingVisual() {
  const page = activePages[currentPageIndex];
  const key = `${page.id}-${currentRegionIndex}`;
  const pending = pendingAnswers[key];
  const btnC = document.getElementById("btn-correct");
  const btnI = document.getElementById("btn-incorrect");
  if (pending) {
    const isCorrect = pending === "correct";
    btnC.classList.toggle("pending", isCorrect);
    btnI.classList.toggle("pending", !isCorrect);
    btnC.classList.toggle("pending-dim", !isCorrect);
    btnI.classList.toggle("pending-dim", isCorrect);
  } else {
    btnC.classList.remove("pending", "pending-dim");
    btnI.classList.remove("pending", "pending-dim");
  }
}

function judgeAnswer(isCorrect) {
  const page = activePages[currentPageIndex];
  const key = `${page.id}-${currentRegionIndex}`;
  pendingAnswers[key] = isCorrect ? "correct" : "wrong";
  updatePendingVisual();
  resetIdleTimer();
  answerRevealed = false;
  const nextIdx = findNextUnansweredInSession(page, currentRegionIndex);
  if (nextIdx !== -1) {
    currentRegionIndex = nextIdx;
    renderQuiz();
  } else {
    if (currentPageIndex < activePages.length - 1) {
      currentPageIndex++;
      currentRegionIndex = findFirstUnansweredInSession(activePages[currentPageIndex]);
      renderQuiz();
    } else {
      commitAllPending();
      showResults();
    }
  }
}

function showResults() {
  commitAllPending();
  let correct = 0, answered = 0;
  // 全アクティブページの集計
  activePages.forEach(page => {
    page.regions.forEach((_, i) => {
      if (!isTargetRegion(page.id, i)) return;
      const key = `${page.id}-${i}`;
      if (sessionResults[key]) {
        answered++;
        if (sessionResults[key] === "correct") correct++;
      }
    });
  });
  const percent = answered > 0 ? Math.round((correct / answered) * 100) : 0;
  document.getElementById("score-correct").textContent = correct;
  document.getElementById("score-total").textContent = answered;
  document.getElementById("score-percent").textContent = percent + "%";
  let emoji = "📚";
  if (percent === 100) emoji = "🎉";
  else if (percent >= 80) emoji = "👍";
  else if (percent >= 50) emoji = "💪";
  document.getElementById("score-emoji").textContent = emoji;
  const hasWrong = activePages.some(p => p.regions.some((_, i) =>
    sessionResults[`${p.id}-${i}`] === "wrong" && isTargetRegion(p.id, i)));
  document.getElementById("btn-retry-wrong").disabled = !hasWrong;
  showScreen("screen-results");
}

// 印刷
// ★半ページ（見開きの左右分割で保存されているポイントチェック/デイリーステップ等）は、
//   隣の半ページと合わせて B4 見開き1枚で印刷する（2026-08-23 ユーザー要望）。
//   同じ種別の半ページ列の中で偶数番目=左・奇数番目=右とみなす（元スキャンの分割順）。
function _findSpreadPartner(page) {
  if (!quizData || !quizData.pages || !page || !page.width) return null;
  const maxW = Math.max(...quizData.pages.map(p => p.width || 0));
  if (!(page.width < 0.6 * maxW)) return null;
  const key = p => (p.type || "") + "|" + ((p.containsSections || []).join(","));
  const col = quizData.pages.filter(p => p.width && p.width < 0.6 * maxW && key(p) === key(page));
  const idx = col.findIndex(p => p.id === page.id);
  if (idx < 0) return null;
  const partner = (idx % 2 === 0) ? col[idx + 1] : col[idx - 1];
  if (!partner) return null;
  return (idx % 2 === 0) ? { left: page, right: partner } : { left: partner, right: page };
}

async function printCurrentPage() {
  if (!activePages || activePages.length === 0) return;
  const page = activePages[currentPageIndex];
  if (!page) return;
  const isFiltered = ["below50", "below50u", "below67"].includes(currentMode);
  const pair = _findSpreadPartner(page);
  if (pair) {
    // 見開き2-up: 左右それぞれ（フィルタ印刷なら対象強調）を横連結して B4 横1枚に
    let imgs;
    try {
      imgs = [];
      for (const pg of [pair.left, pair.right]) {
        const o = unitImagesBase() + pg.image, m = unitImagesBase() + pg.imageMasked;
        imgs.push(isFiltered ? await renderFilteredPrintCanvas(pg, o, m) : await loadImage(m));
      }
    } catch (e) { alert("画像の読み込みに失敗しました"); return; }
    const h = Math.max(imgs[0].height, imgs[1].height);
    const cc = document.createElement("canvas");
    cc.width = imgs[0].width + imgs[1].width; cc.height = h;
    const ctx = cc.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, cc.width, cc.height);
    ctx.drawImage(imgs[0], 0, 0); ctx.drawImage(imgs[1], imgs[0].width, 0);
    openPrintIframe(`${currentUnit.title} - ${getPageLabel(pair.left)}/${getPageLabel(pair.right)}`, "B4 landscape", cc.toDataURL("image/jpeg", 0.92));
    return;
  }
  const origPath = unitImagesBase() + page.image;
  const maskPath = unitImagesBase() + page.imageMasked;
  let baseImage;
  try {
    baseImage = isFiltered
      ? await renderFilteredPrintCanvas(page, origPath, maskPath)
      : await loadImage(maskPath);
  } catch (e) { alert("画像の読み込みに失敗しました"); return; }
  const crop = getVisibleSourceRegion(baseImage.width, baseImage.height);
  const cc = document.createElement("canvas");
  cc.width = crop.w; cc.height = crop.h;
  cc.getContext("2d").drawImage(baseImage, crop.x, crop.y, crop.w, crop.h, 0, 0, crop.w, crop.h);
  const dataURL = cc.toDataURL("image/png");
  const pageSize = crop.h > crop.w ? "A4 portrait" : "B4 landscape";
  openPrintIframe(`${currentUnit.title} - ${getPageLabel(page)}`, pageSize, dataURL);
}

// ===== プリントオーバーレイ方式（iPad対応・同期 print()）=====
// iOS Safari の「自動プリント禁止」警告と hidden iframe 起因の白紙印刷を回避。
// 1. オーバーレイで画像を表示
// 2. ユーザーが「プリント」ボタンタップ → そのハンドラ内で window.print() を同期呼び出し
// 3. @media print でオーバーレイの画像のみ印刷、他要素は非表示
function _dataURLtoBlobURL(dataURL) {
  const [head, b64] = dataURL.split(",");
  const mime = (head.match(/data:([^;]+)/) || [, "image/png"])[1];
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return URL.createObjectURL(new Blob([buf], { type: mime }));
}

let _printActiveBlobURLs = [];

function _resetPrintOverlay() {
  const body = document.getElementById("print-overlay-body");
  if (body) body.innerHTML = "";
  _printActiveBlobURLs.forEach(u => { try { URL.revokeObjectURL(u); } catch (e) {} });
  _printActiveBlobURLs = [];
}

function _closePrintOverlay() {
  const ov = document.getElementById("print-overlay");
  if (ov) ov.classList.remove("active");
  _resetPrintOverlay();
}

// 印刷用紙の向きと「1画像=1ページ」用の高さ上限を、先頭画像の向きから決める。
// ★高さ上限は vh(画面基準)ではなく物理mmで指定する。vh だと iOS Safari の印刷で
//   画面px→紙mm 換算が端末ごとに狂い、特定iPadで「次ページが前ページに食い込む」
//   ドリフトが出る(算数アプリで実際に発生→mm化で解消)。
function _setPrintPageGeometry(img, forced) {
  let portrait = !!(img && img.naturalHeight > img.naturalWidth);
  let pageSize = portrait ? "A4 portrait" : "B4 landscape";
  // 呼び出し側が用紙を指定できる（コアプラスの1ページ印刷・歴史人物まとめ＝B4縦）
  if (forced === "B4 portrait" || forced === "A4 portrait" || forced === "B4 landscape") { pageSize = forced; portrait = /portrait/.test(forced); }
  // ★2026-12-20 ユーザー指摘「用紙を B4 にしても A4 の大きさのまま」: 高さ上限の物理mm（縦=A4 の 285mm 固定）をやめ、
  //   ページ箱 .pg の縦横比（幅/高さ）だけを注入する。印刷可能領域（余白5mm）は 縦: A4 200×287・B4 247×354（高さ/幅 1.435/1.433）
  //   横: A4 287×200・B4 354×247（0.697/0.698）。箱の幅は用紙の印刷幅に追随するので、A4/B4 どちらを選んでも紙いっぱいになる。
  //   少し低め（縦 1.425・横 0.690）にして丸めで次ページへ落ちないようにする。画像は箱に contain（style.css .pg img）。
  //   @page の用紙は iPad では無視される（ダイアログの用紙が優先）＝PC での既定値。
  // ★2026-12-24 縦は 1425→1400: 印刷ダイアログの余白を「なし」にすると紙の比は 1.414 で、1.425 の箱は次ページへはみ出した
  //   （A4 は余白3mm＝このプリンターの「最小」でもはみ出した）。1.400 なら余白 0mm から収まる。横 0.690 は余白 0〜8mm で収まる
  // ★2026-12-29 縦 1400→1370・横 690→660: ダイアログで余白「最小」＋「ヘッダーとフッター」ありだと、Chrome は上下の余白だけ約5mm 足す
  //   （このプリンターで 左右3mm・上下8mm＝A4 縦の印刷範囲 204×281 比1.377／A4 横 291×194 比0.666）→ 1.400／0.690 の箱は次の紙へはみ出して白紙がはさまった
  const ratio = portrait ? "1000 / 1370" : "1000 / 660";
  let style = document.getElementById("dynamic-print-page");
  if (!style) {
    style = document.createElement("style");
    style.id = "dynamic-print-page";
    document.head.appendChild(style);
  }
  style.textContent =
    `@page { size: ${pageSize}; margin: 5mm; }\n` +
    `@media print { #print-overlay-body .pg { aspect-ratio: ${ratio} !important; } }`;
}

// ===== 印刷の濃度補正（2026-09-15 ユーザー要望: スキャン系プリントの印刷が薄くて読みにくい）=====
// 算数アプリ(math-quiz)の toMonoWhite と同じ式を、全印刷経路が通る _openPrintOverlay に共通適用する。
//  1. 画像ごとに紙の明るさ(輝度の90パーセンタイル)を測り、紙より cut 暗い所から先を文字とみなして
//     t^gamma で黒へ寄せる（薄い印字ほど強く濃くする。網掛け・図の灰色塗りは中間グレーのまま）
//     cut を大きくすると文字のまわりの薄いにじみ(ハロー)が白に飛んで輪郭が締まる（12=算数と同じ／30=締め気味）
//  2. bold>0 のとき 3x3 最小値フィルタを bold の割合だけ混ぜて芯を太らせる（太らせは読みにくいとユーザー判断→既定 0）
//  3. 彩度の高い画素（赤の対象文字・橙の枠や解答・赤ペン採点・青の罫線）は色をそのまま残す
//  4. 変換後は JPEG(q0.85) にして iPad の印刷準備を軽くする。失敗したページは元画像のまま印刷を止めない
// 切り分け・調整用 URL パラメータ（カンマ区切りで併用可）:
//   ?print=color        補正なし（元画像のまま印刷）
//   ?print=bold25       太らせ 25%（bold0=太らせ無し, bold50=半分）
//   ?print=cut30        輪郭締め量（cut12=算数と同じ, cut30=締め気味）
//   ?print=gamma65      薄い文字の持ち上げ（小さいほど濃い。既定 65）
const PRINT_DEFAULTS = { bold: 0, cut: 12, gamma: 0.65 };
const PRINT_OPTS = (() => {
  const o = { color: false, bold: PRINT_DEFAULTS.bold, cut: PRINT_DEFAULTS.cut, gamma: PRINT_DEFAULTS.gamma };
  const m = location.search.match(/[?&]print=([^&]*)/);
  if (!m) return o;
  for (const t of decodeURIComponent(m[1]).split(",")) {
    let mm;
    if (t === "color") o.color = true;
    else if ((mm = t.match(/^bold(\d+)$/))) o.bold = Math.min(100, +mm[1]) / 100;
    else if ((mm = t.match(/^cut(\d+)$/))) o.cut = +mm[1];
    else if ((mm = t.match(/^gamma(\d+)$/))) o.gamma = Math.max(10, +mm[1]) / 100;
  }
  return o;
})();
const PRINT_MONO = !PRINT_OPTS.color;
const PRINT_MONO_BLACK = 70;     // この輝度以下は完全な黒
const PRINT_MONO_KEEP_SAT = 80;  // max-min がこれ以上の画素は色付きとして無加工
function toMonoWhite(ctx, w, h) {
  const id = ctx.getImageData(0, 0, w, h);
  const d = id.data, n = w * h;
  const lum = new Uint8ClampedArray(n);
  const hist = new Uint32Array(256);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const v = (d[p] * 299 + d[p + 1] * 587 + d[p + 2] * 114) / 1000 | 0;
    lum[i] = v; hist[v]++;
  }
  let acc = 0, bg = 255;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * 0.9) { bg = v; break; } }
  const hi = Math.max(bg - PRINT_OPTS.cut, PRINT_MONO_BLACK + 20);
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) {
    let t = (hi - v) / (hi - PRINT_MONO_BLACK);
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    lut[v] = 255 * (1 - Math.pow(t, PRINT_OPTS.gamma));
  }
  // 太らせ: 3x3 最小値（横→縦の分離フィルタ）を bold の割合で混ぜる。bold=0 なら計算しない
  const b256 = Math.round(PRINT_OPTS.bold * 256);
  let mn = null;
  if (b256 > 0) {
    const tmp = new Uint8ClampedArray(n); mn = new Uint8ClampedArray(n);
    for (let y = 0; y < h; y++) {
      const o = y * w;
      for (let x = 0; x < w; x++) {
        let m = lum[o + x];
        if (x > 0 && lum[o + x - 1] < m) m = lum[o + x - 1];
        if (x < w - 1 && lum[o + x + 1] < m) m = lum[o + x + 1];
        tmp[o + x] = m;
      }
    }
    for (let y = 0; y < h; y++) {
      const o = y * w, up = o - w, dn = o + w;
      for (let x = 0; x < w; x++) {
        let m = tmp[o + x];
        if (y > 0 && tmp[up + x] < m) m = tmp[up + x];
        if (y < h - 1 && tmp[dn + x] < m) m = tmp[dn + x];
        mn[o + x] = m;
      }
    }
  }
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const r = d[p], g = d[p + 1], b = d[p + 2];
    const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const mi = r < g ? (r < b ? r : b) : (g < b ? g : b);
    if (mx - mi >= PRINT_MONO_KEEP_SAT) continue;   // 色付きはそのまま
    if (r === mx && mx - mi >= 25) continue;       // ★2026-10-04 赤文字のふちの薄い赤も残す（白黒補正で灰色に沈むと赤い下敷きごしに輪郭が透ける）
    const L = mn ? (lum[i] * (256 - b256) + mn[i] * b256) >> 8 : lum[i];
    const v = lut[L];
    d[p] = d[p + 1] = d[p + 2] = v;
  }
  ctx.putImageData(id, 0, 0);
}
function _loadPrintImage(u) {
  return new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = rej; im.src = u; });
}
// dataURL の配列を1枚ずつ濃度補正して JPEG dataURL に置き換える（作業canvasは1枚を使い回し、
// 各ページの後で width=0 で即解放＝iOS の canvas メモリ枯渇対策。算数アプリと同じ）
async function _monoPrintDataURLs(urls) {
  if (!PRINT_MONO) return urls;
  const work = document.createElement("canvas");
  const out = [];
  for (const u of urls) {
    let r = u;
    try {
      const im = await _loadPrintImage(u);
      work.width = im.naturalWidth; work.height = im.naturalHeight;
      const ctx = work.getContext("2d");
      ctx.drawImage(im, 0, 0);
      toMonoWhite(ctx, work.width, work.height);
      const j = work.toDataURL("image/jpeg", 0.85);
      if (j && j.length > 1000) r = j;    // iOS は空の canvas から "data:," を返すことがある
    } catch (e) {
      console.warn("print mono failed, using original image", e);
    } finally {
      work.width = 0; work.height = 0;
    }
    out.push(r);
    await new Promise(r2 => setTimeout(r2, 0));   // 1ページごとに event loop へ戻す
  }
  return out;
}

async function _openPrintOverlay(titleText, dataURLs, pageSize) {
  const ov = document.getElementById("print-overlay");
  const body = document.getElementById("print-overlay-body");
  if (!ov || !body) return;
  _resetPrintOverlay();
  const urls = await _monoPrintDataURLs(Array.isArray(dataURLs) ? dataURLs : [dataURLs]);
  _printActiveBlobURLs = urls.map(_dataURLtoBlobURL);
  body.innerHTML = _printActiveBlobURLs
    .map(u => `<div class="pg"><img class="pi" src="${u}"></div>`).join("");
  // 画像 decode 完了したら自動 print()
  const imgs = Array.from(body.querySelectorAll("img.pi"));
  const waits = imgs.map(im => im.decode
    ? im.decode().catch(() => {})
    : new Promise(r => { im.onload = r; im.onerror = r; if (im.complete) r(); }));
  Promise.all(waits).then(() => {
    _setPrintPageGeometry(imgs[0], pageSize);  // 向き判定は先頭画像の実寸で（pageSize 指定があればそれ）
    requestAnimationFrame(() => {
      try { window.print(); } catch (e) { console.warn("print err", e); }
    });
  });
}

function openPrintIframe(titleText, _pageSize, dataURL) {
  _openPrintOverlay(titleText, [dataURL]);
}

async function renderFilteredPrintCanvas(page, origPath, maskPath, mode = currentMode) {
  const off = document.createElement("canvas");
  off.width = page.width; off.height = page.height;
  const oCtx = off.getContext("2d");
  const origImg = await loadImage(origPath);
  const maskImg = await loadImage(maskPath);
  oCtx.drawImage(maskImg, 0, 0);
  for (let i = 0; i < page.regions.length; i++) {
    if (isTargetForMode(page.id, i, mode)) continue;
    const r = page.regions[i];
    const pad = 4;
    oCtx.drawImage(origImg, r.x - pad, r.y - pad, r.w + pad*2, r.h + pad*2,
                            r.x - pad, r.y - pad, r.w + pad*2, r.h + pad*2);
  }
  oCtx.strokeStyle = "#ff8c00"; oCtx.lineWidth = 5;
  for (let i = 0; i < page.regions.length; i++) {
    if (!isTargetForMode(page.id, i, mode)) continue;
    const r = page.regions[i];
    oCtx.strokeRect(r.x - 3, r.y - 3, r.w + 6, r.h + 6);
  }
  return new Promise(resolve => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.src = off.toDataURL("image/png");
  });
}

// 閲覧ページ（説明文・表紙など）の印刷
async function printReadingPage() {
  const page = readingPages[readingIndex];
  if (!page) return;
  const imgPath = unitImagesBase() + page.image;
  let baseImage;
  try { baseImage = await loadImage(imgPath); }
  catch (e) { alert("画像の読み込みに失敗しました"); return; }
  const cc = document.createElement("canvas");
  cc.width = baseImage.width; cc.height = baseImage.height;
  cc.getContext("2d").drawImage(baseImage, 0, 0);
  const pageSize = baseImage.width > baseImage.height ? "B4 landscape" : "A4 portrait";
  openPrintIframe(`${currentUnit.title} - ${getPageLabel(page)}`, pageSize, cc.toDataURL("image/jpeg", 0.92));
}

// セクションの対象ページを一括印刷（モード別）
async function bulkPrint(mode) {
  const allPages = getSectionPages(currentSection);
  let targetPages, kind;
  if (mode === "reading") {
    targetPages = allPages;          // 全ページ（解答表示の image）
    kind = "image";
  } else {
    // 対象region（このモード）を1つ以上持つページ
    targetPages = allPages.filter(p => p.regions.length > 0 &&
      p.regions.some((_, ri) => isTargetForMode(p.id, ri, mode)));
    kind = ["below50", "below50u", "below67"].includes(mode) ? "filtered" : "masked";
  }
  if (targetPages.length === 0) { alert("対象ページがありません"); return; }

  const base = unitImagesBase();
  const dataURLs = [];
  for (const page of targetPages) {
    let img;
    if (kind === "image") {
      img = await loadImage(base + page.image);
    } else if (kind === "filtered") {
      img = await renderFilteredPrintCanvas(page, base + page.image, base + page.imageMasked, mode);
    } else {
      img = await loadImage(base + (page.imageMasked || page.image));
    }
    const cc = document.createElement("canvas");
    cc.width = img.width; cc.height = img.height;
    cc.getContext("2d").drawImage(img, 0, 0);
    dataURLs.push(cc.toDataURL("image/jpeg", 0.92));
  }
  const p0 = targetPages[0];
  const pageSize = p0.width > p0.height ? "B4 landscape" : "A4 portrait";
  openPrintIframeMulti(`${currentUnit.title} - ${sectionDisplayLabel(currentSection)}（${targetPages.length}枚）`, pageSize, dataURLs);
}

function openPrintIframeMulti(titleText, _pageSize, dataURLs) {
  _openPrintOverlay(titleText, dataURLs);
}

function getVisibleSourceRegion(srcW, srcH) {
  const canvas = document.getElementById("quiz-canvas");
  const wrapper = document.getElementById("canvas-wrapper");
  if (!canvas || !wrapper) return { x: 0, y: 0, w: srcW, h: srcH };
  const cssW = canvas.offsetWidth || canvas.width;
  const cssH = canvas.offsetHeight || canvas.height;
  const scaleX = srcW / cssW;
  const scaleY = srcH / cssH;
  const cr = canvas.getBoundingClientRect();
  const wr = wrapper.getBoundingClientRect();
  const visL = Math.max(cr.left, wr.left);
  const visT = Math.max(cr.top, wr.top);
  const visR = Math.min(cr.right, wr.right);
  const visB = Math.min(cr.bottom, wr.bottom);
  if (visR <= visL || visB <= visT) return { x: 0, y: 0, w: srcW, h: srcH };
  return {
    x: Math.max(0, Math.round((visL - cr.left) * scaleX)),
    y: Math.max(0, Math.round((visT - cr.top) * scaleY)),
    w: Math.min(srcW, Math.round((visR - visL) * scaleX)),
    h: Math.min(srcH, Math.round((visB - visT) * scaleY)),
  };
}

function loadImage(src) {
  if (imageCache[src]) return Promise.resolve(imageCache[src]);
  return new Promise((resolve, reject) => {
    const img = new Image();
    // 画像repo分離(絶対URL)時もcanvasが汚染されないように（GitHub PagesはACAO:*を返す）
    if (/^https?:/.test(src)) img.crossOrigin = "anonymous";
    img.onload = () => { imageCache[src] = img; resolve(img); };
    img.onerror = reject;
    img.src = src;
  });
}

// 単元画像のベースURL。quizData.imageBase（画像repo分離時の絶対URL）があればそちらを使う
function unitImagesBase() {
  if (quizData && quizData.imageBase) return quizData.imageBase;
  return "categories/" + currentCategory.id + "/units/" + currentUnit.id + "/images/";
}

// ==============================
// イベントリスナー
// ==============================
function setupEventListeners() {
  document.querySelectorAll(".btn-user").forEach(btn =>
    btn.addEventListener("click", () => selectUser(btn.dataset.user)));
  document.getElementById("btn-switch-user").addEventListener("click", () => {
    currentUser = null;
    sessionStorage.removeItem("shakai-current-user-v2");
    try { localStorage.removeItem('study-user'); } catch (e) {}
    showScreen("screen-user");
  });
  document.getElementById("btn-settings").addEventListener("click", openSettings);
  document.getElementById("btn-save-settings").addEventListener("click", saveSettings);
  document.getElementById("btn-restore").addEventListener("click", restoreFromSheets);
  document.getElementById("btn-close-settings").addEventListener("click", closeSettings);
  // ※ プリントは _openPrintOverlay 内で画像 decode 後に自動 window.print() 呼び出し

  document.getElementById("btn-back-categories").addEventListener("click", () => {
    renderCategories(); showScreen("screen-categories", true);
  });
  document.getElementById("btn-back-units").addEventListener("click", () => {
    renderUnits(); showScreen("screen-units", true);
  });

  // セクション詳細から戻る
  document.getElementById("btn-back-section").addEventListener("click", () => {
    renderUnitDetail();
    showScreen("screen-unit-detail", true);
  });

  // 閲覧モード（ページめくり）
  document.getElementById("reading-print-all-btn").addEventListener("click", () => bulkPrint("reading"));
  document.getElementById("btn-back-reading").addEventListener("click", () => {
    if (readingDirect) { readingDirect = false; renderUnitDetail(); showScreen("screen-unit-detail", true); return; }
    if (currentSection) {
      renderSectionDetail();
      showScreen("screen-section-detail", true);
    } else {
      showScreen("screen-unit-detail", true);
    }
  });
  document.getElementById("btn-reading-prev").addEventListener("click", () => {
    if (readingIndex > 0) { readingIndex--; renderReading(); }
  });
  document.getElementById("btn-reading-next").addEventListener("click", () => {
    if (readingIndex < readingPages.length - 1) { readingIndex++; renderReading(); }
  });
  document.getElementById("btn-explain-reading").addEventListener("click", openExplanationReading);

  // セクション詳細のモード選択（reading + quiz modes）
  document.querySelectorAll("[data-section-mode]").forEach(btn =>
    btn.addEventListener("click", () => startWithMode(btn.dataset.sectionMode)));
  // セクション詳細の一括印刷
  document.querySelectorAll("[data-print-mode]").forEach(btn =>
    btn.addEventListener("click", () => bulkPrint(btn.dataset.printMode)));
  document.getElementById("reading-print-btn").addEventListener("click", printReadingPage);
  document.getElementById("btn-reveal").addEventListener("click", revealAnswer);
  document.getElementById("btn-correct").addEventListener("click", () => judgeAnswer(true));
  document.getElementById("btn-incorrect").addEventListener("click", () => judgeAnswer(false));
  document.getElementById("btn-explain-reveal").addEventListener("click", openExplanation);
  document.getElementById("btn-explain-judge").addEventListener("click", openExplanation);
  document.getElementById("explain-close").addEventListener("click", closeExplanation);
  document.getElementById("explain-prev").addEventListener("click", () => {
    if (explainIndex > 0) { explainIndex--; renderExplanation(); }
  });
  document.getElementById("explain-next").addEventListener("click", () => {
    if (explainIndex < explainImages.length - 1) { explainIndex++; renderExplanation(); }
  });
  document.getElementById("explain-overlay").addEventListener("click", (e) => {
    if (e.target.id === "explain-overlay") closeExplanation();
  });
  document.getElementById("btn-undo").addEventListener("click", () => {
    const pendingKeys = Object.keys(pendingAnswers);
    if (pendingKeys.length > 0) {
      const lastKey = pendingKeys[pendingKeys.length - 1];
      const dashIdx = lastKey.lastIndexOf("-");
      const targetPageId = lastKey.slice(0, dashIdx);
      const targetRegionIdx = parseInt(lastKey.slice(dashIdx + 1), 10);
      const targetPageIdx = activePages.findIndex(p => String(p.id) === targetPageId);
      if (targetPageIdx !== -1) {
        currentPageIndex = targetPageIdx;
        currentRegionIndex = targetRegionIdx;
      }
      delete pendingAnswers[lastKey];
      answerRevealed = false;
      updatePendingVisual();
      resetIdleTimer();
      renderQuiz();
      return;
    }
    if (currentRegionIndex > 0) {
      currentRegionIndex--;
      answerRevealed = false;
      renderQuiz();
    }
  });
  document.getElementById("btn-prev-page").addEventListener("click", () => {
    resetIdleTimer();
    if (currentPageIndex > 0) {
      currentPageIndex--;
      currentRegionIndex = findFirstUnansweredInSession(activePages[currentPageIndex]);
      answerRevealed = false;
      renderQuiz();
    }
  });
  document.getElementById("btn-next-page").addEventListener("click", () => {
    resetIdleTimer();
    if (currentPageIndex < activePages.length - 1) {
      currentPageIndex++;
      currentRegionIndex = findFirstUnansweredInSession(activePages[currentPageIndex]);
      answerRevealed = false;
      renderQuiz();
    }
  });
  document.getElementById("quiz-list-btn").addEventListener("click", () => {
    commitAllPending(); answerRevealed = false;
    openSection(currentSection);
  });
  document.querySelectorAll("#quiz-modebar [data-quiz-mode]").forEach(btn =>
    btn.addEventListener("click", () => setQuizMode(btn.dataset.quizMode)));
  document.getElementById("btn-back-detail").addEventListener("click", () => {
    commitAllPending();
    answerRevealed = false;
    if (quizDirect) { quizDirect = false; renderUnitDetail(); showScreen("screen-unit-detail", true); return; }
    if (currentSection) {
      renderSectionDetail();
      showScreen("screen-section-detail", true);
    } else {
      renderUnitDetail();
      showScreen("screen-unit-detail", true);
    }
  });
  document.getElementById("print-btn").addEventListener("click", printCurrentPage);

  document.addEventListener("visibilitychange", () => { if (document.hidden) { commitAllPending(); commitXyz(); } });
  window.addEventListener("beforeunload", () => { commitAllPending(); commitXyz(); });

  document.getElementById("btn-results").addEventListener("click", showResults);
  document.getElementById("btn-retry-wrong").addEventListener("click", () => {
    activePages.forEach(page => {
      page.regions.forEach((_, i) => {
        const key = `${page.id}-${i}`;
        if (sessionResults[key] === "wrong") delete sessionResults[key];
      });
    });
    currentPageIndex = 0;
    currentRegionIndex = findFirstUnansweredInSession(activePages[0]);
    answerRevealed = false;
    showScreen("screen-quiz");
    renderQuiz();
  });
  document.getElementById("btn-back-unit-detail").addEventListener("click", () => {
    if (quizDirect) { quizDirect = false; renderUnitDetail(); showScreen("screen-unit-detail", true); return; }
    if (currentSection) {
      renderSectionDetail();
      showScreen("screen-section-detail", true);
    } else {
      renderUnitDetail();
      showScreen("screen-unit-detail", true);
    }
  });
  document.getElementById("btn-back-from-results").addEventListener("click", () => {
    showScreen("screen-quiz"); renderQuiz();
  });
  document.getElementById("quiz-canvas").addEventListener("click", () => {
    const page = activePages[currentPageIndex];
    if (!answerRevealed && isTargetRegion(page.id, currentRegionIndex)) revealAnswer();
  });

  // 授業の確認問題（X/Y/Z方式: 問題/解答タブ + 正誤表）
  document.querySelectorAll("#wsm-modebar [data-wsm-mode]").forEach(btn =>
    btn.addEventListener("click", () => setWsFilter(btn.dataset.wsmMode)));
  document.getElementById("btn-back-wsmondai").addEventListener("click", () => {
    if (proposalReviewMode) discardProposalReview();   // 未確定の提案は捨てる
    commitXyz();
    if (wsmDirect) { renderUnits(); showScreen("screen-units", true); return; }
    renderUnitDetail();
    showScreen("screen-unit-detail", true);
  });
  document.getElementById("wsm-tab-q").addEventListener("click", () => setWsTab(false));
  document.getElementById("wsm-tab-a").addEventListener("click", () => setWsTab(true));
  const tk = document.getElementById("wsm-tab-k");
  if (tk) tk.addEventListener("click", setWsTabKaisetsu);
  document.getElementById("wsm-print-btn").addEventListener("click", wsmPrint);

  // データバンク復習画面
  document.getElementById("btn-back-review").addEventListener("click", () => {
    showScreen("screen-unit-detail", true);
    renderUnitDetail();
  });
  document.getElementById("rvw-tab-q").addEventListener("click", () => setReviewTab(false));
  document.getElementById("rvw-tab-a").addEventListener("click", () => setReviewTab(true));
  document.getElementById("rvw-print-btn").addEventListener("click", reviewPrint);
  // 正誤表の縦幅トグル（まとめて入力したいとき広げる）
  const wsmToggle = document.getElementById("wsm-table-toggle");
  if (wsmToggle) wsmToggle.addEventListener("click", toggleWsmTableHeight);
  initWsmDivider();
  restoreWsmTableHeight();
}

// ==============================
// 授業の確認問題 X/Y/Z方式（問題/解答タブ + 正誤表 + 印刷）
// （理科v2のデイリーサポート方式を移植。マスク検出を使わず、問題/解答ページ画像＋
//   大問/小問構造だけで成立。正誤は子が自己採点で ○/✕ 登録）
// ==============================
let wsmShowingAnswer = false;
let wsmShowingKaisetsu = false; // ★2026-09-20 解説タブ（問題／解答／解説の横並び。解説中は wsmShowingAnswer も true）
let pendingXyz = {};       // {subId: "correct"|"wrong"} 仮選択
let xyzIdleTimer = null;
let wsmDirect = false; // 単元一覧からモード選択へ直行した（戻るは単元一覧へ）
// ★2026-09-06 モード再編: below50/below67=解答済みのみ（未解答を除外）、
//   below50u=50%未満＋未解答（従来の below50 相当）。below99(80%未満)は廃止
let wsmFilter = "all";     // all | below50 | below50u | below67 | unanswered
let wsmFilteredIds = null; // Set of target 小問id（all のとき null）
// wsm画面で開いているブロック。quizData.xyz のほか、Weekly SapiX「知識の総完成」は
// pages/regions から合成したブロック（keyMap で既存 reveal 式の正誤キー {page}-{regionIdx} をそのまま使う）
let currentWsm = null;

const WS_MODE_LABELS = {
  all: "全問", below50: "正答率50%未満", below50u: "50%未満＆未解答",
  below67: "正答率66%未満", unanswered: "未解答",
};
const WS_MODE_BASE = {
  all: "全問を解く", below50: "正答率 50% 未満を解く", below50u: "50% 未満＆未解答を解く",
  below67: "正答率 66% 未満を解く", unanswered: "未解答問題を解く",
};

// 旧マスク方式の確認問題の正誤履歴を「消さずに退避」: 初回1度だけ tracking 全体をバックアップキーへ複製
function backupLegacyTrackingOnce() {
  if (!currentUser) return;
  const flag = `shakai-kakunin-legacy-backup-done-${currentUser}`;
  if (localStorage.getItem(flag) === "1") return;
  const src = localStorage.getItem(`shakai-tracking-v2-${currentUser}`);
  if (src) localStorage.setItem(`shakai-tracking-v2-legacy-backup-${currentUser}`, src);
  localStorage.setItem(flag, "1");
}

// 小問id→localStorage/GAS の記録キー。keyMap を持つブロック（知識の総完成）は既存の
// reveal式キー {pageId}-{regionIdx} をそのまま使う＝過去の○×・同期データを無変換で引き継ぐ
function blockStorageKey(block, subId) {
  return (block && block.keyMap && block.keyMap[subId]) || `xyz-${subId}`;
}
function blockSubTracking(block, unitId, subId) {
  const ss = Soshiage.tracking(block, unitId, subId);
  if (ss) return ss;   // 総仕上げ問題: 引用元と共通の記録（soshiage.js）
  const t = getTracking()[unitId] || {};
  return t[blockStorageKey(block, subId)] || { attempts: 0, correct: 0 };
}

function getXyzTracking(unitId, subId) {
  return blockSubTracking(currentWsm, unitId, subId);
}

function recordXyzAnswer(unitId, subId, isCorrect) {
  if (Soshiage.record(currentWsm, unitId, subId, isCorrect)) return;   // 総仕上げ問題: 引用元と共通の記録（soshiage.js）
  const tracking = getTracking();
  if (!tracking[unitId]) tracking[unitId] = {};
  const key = blockStorageKey(currentWsm, subId);
  if (!tracking[unitId][key]) tracking[unitId][key] = { attempts: 0, correct: 0 };
  tracking[unitId][key].attempts++;
  if (isCorrect) tracking[unitId][key].correct++;
  setTracking(tracking);
  appendEvent({ unitId, key, date: new Date().toISOString(), correct: isCorrect ? 1 : 0 });
  flushSyncQueue();
}

// 各小問が指定モードの対象か
function xyzSubMatchesMode(subId, mode) {
  const t = getXyzTracking(currentUnit.id, subId);
  const pct = t.attempts ? Math.round(t.correct / t.attempts * 100) : null;
  if (mode === "unanswered") return t.attempts === 0;
  if (mode === "below50") return pct !== null && pct < 50;
  if (mode === "below50u") return pct === null || pct < 50;
  if (mode === "below67") return pct !== null && pct < 66;
  return true; // all
}

function computeWsFilterIds(mode) {
  if (mode === "all") return null;
  const ids = new Set();
  currentWsm.daimons.forEach(dm => dm.questions.forEach(q => {
    if (xyzSubMatchesMode(q.id, mode)) ids.add(q.id);
  }));
  return ids;
}

// Weekly SapiX「知識の総完成」: pages/regions から wsm ブロックを合成する。
// 問題タブ=マスク画像・解答タブ=赤答え入り画像・正誤表は1ページ=1大問（小問=空らん通し番号）。
// 正誤キーは既存 reveal 式と同じ {pageId}-{regionIdx}（keyMap）＝過去の○×を無変換で引き継ぐ。
function buildChishikiWsmBlock() {
  const pages = getSectionPages("kakunin").filter(p => (p.regions || []).length > 0);
  if (pages.length === 0) return null;
  const keyMap = {};
  const daimons = pages.map((p, i) => {
    // furiganaRegions: ふりがなだけが別regionとして誤検出されたもの（scripts/ws_furigana_scan.py で判定・
    // quiz-data.json に追記）。正誤表の小問には出さない（regionsとキー体系は不変＝過去の○×無傷）
    const skip = new Set(p.furiganaRegions || []);
    const questions = [];
    p.regions.forEach((r, j) => {
      if (skip.has(j)) return;
      const id = `p${p.id}-${j + 1}`;
      keyMap[id] = `${p.id}-${j}`;
      questions.push({ id, label: String(questions.length + 1), region: r });
    });
    return { id: `${p.id}ページ`, label: `${p.id}ページ`, qpage: i, questions };
  });
  return {
    label: "知識の総完成",
    // ★2026-11-07 ユーザー指示「WS-01〜24 くらいが B4横になっていない」: 縦向きの面（見開きの半分＝1536×2165）は2面ずつ見開きで表示・印刷（B4横）
    spread: pages.length > 1 && (pages[0].width || 0) < (pages[0].height || 1),
    questionPages: pages.map(p => p.imageMasked || p.image),
    // 解いた原本（採点済みスキャン）は解答タブ末尾に表示（quiz-data.json chishikiSolvedPages）
    answerPages: pages.map(p => p.image).concat(quizData.chishikiSolvedPages || []),
    daimons, keyMap,
    regionPages: pages,   // 番号バッジ・下線ハイライトのオーバーレイ描画用（regions + width/height）
    // ★2026-10-28 知識の総完成の解説（quiz-data.json chishikiKaisetsu="kaisetsu_chishiki.html"・1空らん=1カード・qid「1ページ 5」）
    kaisetsu: quizData.chishikiKaisetsu || null,
  };
}

// ★2026-09-29 授業内テストのブロック（quiz-data.json のキー名）。表示順もこの順
const TEST_BLOCK_KEYS = ["dctest", "wctest", "cptest"];
const TEST_BLOCK_META = {
  dctest: { icon: "📒", defaultLabel: "デイリーチェック" },
  wctest: { icon: "📝", defaultLabel: "ウィークリーチェック" },   // ★2026-10-03 WS-25〜（土特の採点済み WC＝前回WSの確認・理科v2 と同じキー）
  cptest: { icon: "📗", defaultLabel: "コアプラス確認テスト" },
};

// ★2026-11-25 xyz.parts（quiz-data.json）: 1つの xyz ブロックを複数のカードに分けて見せる（640-21〜 入試問題演習／◯◯のまとめ）。
//   parts: [{id, label, icon?, daimons:[大問id…], questionPages?:[問題ページのファイル名…], answerPages:[解答ページのファイル名…]}]（作成・点検は scripts/shakai_xyz_parts.py）
//   データ（小問id・記録キー xyz-…・ページの添字・qpos.json・kaisetsu.html）は xyz のまま変えない。
//   カードごとの派生ブロックは「見せる大問・ページ」をしぼるだけ（_showQ/_showA）＝過去の○×・同期・印刷束の道具に影響しない。
//   どの part にも入らない大問があるときは分けない（従来の1カード）
function buildXyzPartBlocks(xyz) {
  if (!xyz || !Array.isArray(xyz.parts) || xyz.parts.length < 2) return null;
  const covered = new Set();
  const blocks = xyz.parts.map(p => {
    const ids = new Set(p.daimons || []);
    const daimons = xyz.daimons.filter(dm => ids.has(dm.id));
    daimons.forEach(dm => covered.add(dm.id));
    return Object.assign({}, xyz, {
      label: p.label, daimons, _partId: p.id, _parentKey: "xyz", _icon: p.icon || "✏️", _dmIds: ids,
      // ★2026-12-30 part.questionPages（ファイル名）: 大問が何ページにもわたるとき・白紙の解答用紙など、大問の先頭ページ以外も見せる（F64 冬期講習）
      _showQ: new Set(daimons.map(dm => dm.qpage).concat((p.questionPages || []).map(f => xyz.questionPages.indexOf(f)).filter(i => i >= 0))),
      _showA: new Set((p.answerPages || []).map(f => xyz.answerPages.indexOf(f)).filter(i => i >= 0)),
    });
  });
  // どの part にも入っていない解答ページ（あとから足した解いた用紙など）は消えないよう全部のカードに出す
  const assigned = new Set();
  blocks.forEach(b => b._showA.forEach(i => assigned.add(i)));
  xyz.answerPages.forEach((f, i) => { if (!assigned.has(i)) blocks.forEach(b => b._showA.add(i)); });
  if (blocks.some(b => b.daimons.length === 0) || xyz.daimons.some(dm => !covered.has(dm.id))) return null;
  return blocks;
}
// 派生ブロックで見せるページか（pt: "q" 問題／"a" 解答。ふつうのブロックは全部 true）
function wsmPageVisible(pt, i, block) {
  const b = block || currentWsm;
  const s = b && (pt === "q" ? b._showQ : b._showA);
  return !s || s.has(i);
}
// 解説（kaisetsu.html）も派生ブロックの大問だけにする（大問ごとの <div class="daimon" id="大問id"> と目次）
function wsKaisetsuScoped(html) {
  const b = currentWsm;
  if (!b || !b._dmIds || !html) return html;
  const d = document.createElement("div");
  d.innerHTML = html;
  d.querySelectorAll(".daimon[id]").forEach(e => { if (!b._dmIds.has(e.id)) e.remove(); });
  d.querySelectorAll(".toc a[href^='#']").forEach(a => {
    if (!b._dmIds.has(a.getAttribute("href").slice(1))) (a.closest("li") || a).remove();
  });
  return d.innerHTML;
}

// 単元詳細の正誤表カード（xyzブロック / 知識の総完成の合成ブロック / 授業内テストブロック共用）
function buildXyzCard(block, icon) {
  const xyz = block;
  let good = 0, total = 0, attempted = 0;
  xyz.daimons.forEach(dm => dm.questions.forEach(q => {
    total++;
    const t = blockSubTracking(xyz, currentUnit.id, q.id);
    if (t.attempts > 0) { attempted++; if (t.correct / t.attempts >= GOOD_RATE) good++; }
  }));
  const progress = total > 0 ? Math.round(good / total * 100) : 0;
  const xyzBar = unitBarHTML({ total, attempted, good, low: attempted - good, unanswered: total - attempted });
  const card = document.createElement("div");
  card.className = "section-card";
  card.innerHTML = `
    <div class="section-card-icon">${icon || "✏️"}</div>
    <div class="section-card-body">
      <div class="section-card-title">${xyz.label || "授業の確認問題"}</div>
      <div class="section-card-meta">問題${xyz._showQ ? xyz._showQ.size : xyz.questionPages.length}ページ ・ 全${total}問</div>${xyzBar}
    </div>
    <div class="section-card-stats">
      <div class="section-card-stats-main">${good}/${total}</div>
      <div class="section-card-stats-sub">50%↑ 達成 (${progress}%)</div>
    </div>`;
  card.addEventListener("click", () => openWsMode(block));
  return card;
}

function wsTitle() {
  return (currentWsm && currentWsm.label) || "授業の確認問題";
}

// ----- モード選択画面 -----
// ★2026-08-24 ユーザー確定（全アプリ共通の階層構造＝算数デイリーサポート方式）:
//   項目を選んだ瞬間に問題ページを表示し、「全ての問題／正答率XX%未満／未解答」は画面上部の1行（モードバー）で切替。
//   旧「学習モード選択ページ（screen-wsmode）」は廃止
function openWsMode(block) {
  commitXyz();
  currentWsm = block || quizData.xyz;
  startWsMode("all");
}

function wsModeCounts() {
  const counts = { all: 0, below50: 0, below50u: 0, below67: 0, unanswered: 0 };
  currentWsm.daimons.forEach(dm => dm.questions.forEach(q => {
    for (const m of Object.keys(counts)) if (xyzSubMatchesMode(q.id, m)) counts[m]++;
  }));
  return counts;
}
const WS_MODE_SHORT = { all: "全ての問題", below50: "正答率50%未満", below50u: "50%未満＆未解答", below67: "正答率66%未満", unanswered: "未解答問題" };
function updateWsModeBar() {
  const counts = wsModeCounts();
  document.querySelectorAll("#wsm-modebar [data-wsm-mode]").forEach(btn => {
    const m = btn.dataset.wsmMode;
    btn.textContent = `${WS_MODE_SHORT[m]} (${counts[m]})`;
    btn.classList.toggle("active", m === wsmFilter);
    btn.disabled = counts[m] === 0 && m !== "all";
  });
}
function setWsFilter(mode) {
  commitXyz();
  wsmFilter = mode;
  wsmFilteredIds = computeWsFilterIds(mode);
  renderXyzTable();
  updateWsTargetBanners();
  updateWsModeBar();
  applyKaisetsuFilterMarks();
}


// ----- 問題画面（タブ + 正誤表 + ページ）-----
function startWsMode(mode) {
  wsmFilter = mode;
  wsmFilteredIds = computeWsFilterIds(mode);
  wsmShowingAnswer = false;
  wsmShowingKaisetsu = false;
  pendingXyz = {};
  document.getElementById("wsmondai-title").textContent =
    wsmDirect && currentUnit.title ? `${currentUnit.id} ${currentUnit.title}` : `${currentUnit.id} ${wsTitle()}`;
  renderXyzTable();
  updateWsModeBar();
  restoreWsmTableHeight();
  loadXyzProposals();   // AI正誤提案バナー
  renderWsPages();
  loadWsSubRects().then(r => { if (r) updateWsTargetBoxes(); });
  updateWsTabUI();
  showScreen("screen-wsmondai");
  document.getElementById("wsm-pages").scrollTop = 0;
}

function renderXyzTable() {
  const xyz = currentWsm;
  const el = document.getElementById("wsm-table");
  if (!xyz) { el.innerHTML = ""; return; }
  const prevScroll = el.scrollTop;
  const renderChip = (q, groupLabel) => {
    const t = getXyzTracking(currentUnit.id, q.id);
    const pend = pendingXyz[q.id];
    let tint = "";
    if (t.attempts > 0) {
      const acc = t.correct / t.attempts;
      tint = acc >= 0.999 ? "sub-perfect" : acc >= 0.5 ? "sub-mid" : "sub-low";
    }
    const dim = wsmFilteredIds && !wsmFilteredIds.has(q.id) ? "ws-dim" : "";
    const idEsc = q.id.replace(/'/g, "\\'");
    const cnt = t.attempts > 0 ? `${t.correct}/${t.attempts}` : "";
    // group ラベルは行頭に1つだけ出すので、チップは小問内のサブ部分のみ表示
    const sub = (groupLabel && q.label.startsWith(groupLabel)) ? q.label.slice(groupLabel.length) : q.label;
    const labelHtml = sub ? `<span class="wsm-sub-label">${sub}</span>` : "";
    return `<span class="wsm-sub ${tint} ${dim}" data-qid="${q.id}">
      ${labelHtml}
      <button class="wsm-qc-btn ok ${pend === "correct" ? "selected" : ""}" onclick="markXyz('${idEsc}', true)">○</button>
      <button class="wsm-qc-btn ng ${pend === "wrong" ? "selected" : ""}" onclick="markXyz('${idEsc}', false)">✕</button>
      <span class="wsm-sub-count">${cnt}</span>
    </span>`;
  };
  el.innerHTML = xyz.daimons.map(dm => {
    // 小問(group)ごとに行を分ける（連続する同groupをまとめ、各小問の集合を独立行に）
    const groups = [];
    dm.questions.forEach(q => {
      const g = q.group != null ? q.group : "";
      const last = groups[groups.length - 1];
      if (last && last.g === g) last.items.push(q);
      else groups.push({ g, items: [q] });
    });
    const rowsHtml = groups.map(gr => {
      const chips = gr.items.map(q => renderChip(q, gr.g)).join("");
      const prefix = gr.g ? `<span class="wsm-group-label">${gr.g}</span>` : "";
      return `<div class="wsm-sub-row">${prefix}${chips}</div>`;
    }).join("");
    return `<div class="wsm-daimon">
      <div class="wsm-daimon-head">${dm.label || dm.id}</div>
      ${rowsHtml}
    </div>`;
  }).join("");
  el.scrollTop = prevScroll;
}

// ==============================
// AI正誤提案（categories/{cat}/units/{unit}/proposed.json）
// 採点済み原本の赤ペンを読み取った提案を「仮入力」→ユーザーが直して「確定」する
// ==============================
let proposalReviewMode = false;   // true の間は自動確定（10秒・画面離脱）しない
let currentProposalDoneKey = null;   // 確定済み判定用（retry提案の再提示防止）
let currentProposalClosedKey = null; // 「閉じる」済み判定用（明示的に閉じた提案は再提示しない）
let currentProposalRetry = false;
let currentProposals = null;      // {subId: bool} 未入力トグルのみ
const dismissedProposalUnits = new Set();

async function loadXyzProposals() {
  const banner = document.getElementById("wsm-proposal-banner");
  if (!banner) return;
  banner.style.display = "none";
  banner.innerHTML = "";
  proposalReviewMode = false;
  currentProposals = null;
  if (!currentCategory || !currentUnit || !quizData || !currentWsm) return;
  const unitKey = `${currentCategory.id}/${currentUnit.id}`;
  if (dismissedProposalUnits.has(unitKey)) return;
  let prop = null;
  try {
    const r = await fetch(`categories/${currentCategory.id}/units/${encodeURIComponent(currentUnit.id)}/proposed.json`, { cache: "no-cache" });
    if (!r.ok) return;
    prop = await r.json();
  } catch (e) { return; }
  if (!currentUnit || unitKey !== `${currentCategory.id}/${currentUnit.id}`) return;
  if (!prop || !prop.grades) return;
  // 解き直し（retry）提案: 入力済みでも「新しい回」として仮入力する。retryは確定後・通常は「閉じる」後のみ再提示しない
  // （通常提案は確定後も、未入力で残った分があれば次回また提示される。ブラウザを閉じただけでは消えない）
  const retry = !!prop.retry;
  currentProposalDoneKey = `proposal-done:${currentUser}:${unitKey}:${prop.id || prop.created || ''}:${Object.keys(prop.grades).length}`   // id=提案バッチ固有（同日2枚目でも別扱い）;
  currentProposalClosedKey = currentProposalDoneKey.replace('proposal-done:', 'proposal-closed:');
  try {
    if (localStorage.getItem(currentProposalClosedKey) === "1") return;
    if (retry && localStorage.getItem(currentProposalDoneKey) === "1") return;
  } catch (e) {}
  const validIds = new Set();
  currentWsm.daimons.forEach(dm => dm.questions.forEach(q => validIds.add(q.id)));
  const applicable = {};
  for (const qid of Object.keys(prop.grades)) {
    if (!validIds.has(qid)) continue;
    const v = prop.grades[qid];
    if (v !== true && v !== false) continue;
    if (!retry && getXyzTracking(currentUnit.id, qid).attempts > 0) continue;   // 入力済みは提案しない（解き直し提案は除く）
    applicable[qid] = v;
  }
  currentProposalRetry = retry;
  if (Object.keys(applicable).length === 0) return;
  currentProposals = applicable;
  renderProposalBanner("idle");
}

function renderProposalBanner(state) {
  const banner = document.getElementById("wsm-proposal-banner");
  if (!banner || !currentProposals) { if (banner) banner.style.display = "none"; return; }
  const vals = Object.values(currentProposals);
  const nOk = vals.filter(v => v).length;
  const nNg = vals.length - nOk;
  if (state === "idle") {
    banner.innerHTML = `
      <span class="pb-text">🤖 採点用紙から読み取った正誤提案があります${currentProposalRetry ? "（解き直し分＝新しい回として記録）" : ""}（${currentProposalRetry ? "解き直し" : "未入力"} ${vals.length}件: ○${nOk} ×${nNg}）</span>
      <span class="pb-btns">
        <button class="btn btn-primary pb-btn" onclick="applyProposals()">仮入力する</button>
        <button class="btn btn-secondary pb-btn" onclick="dismissProposals()">閉じる</button>
      </span>`;
  } else {
    banner.innerHTML = `
      <span class="pb-text">✏️ 提案を仮入力しました。違うものは○✕をタップして直し、最後に「確定」を押してください（確定まで保存されません）</span>
      <span class="pb-btns">
        <button class="btn btn-primary pb-btn" onclick="confirmProposalReview()">確定</button>
        <button class="btn btn-secondary pb-btn" onclick="discardProposalReview()">取り消し</button>
      </span>`;
  }
  banner.style.display = "flex";
}

function applyProposals() {
  if (!currentProposals) return;
  if (xyzIdleTimer) { clearTimeout(xyzIdleTimer); xyzIdleTimer = null; }
  proposalReviewMode = true;
  for (const qid of Object.keys(currentProposals)) {
    pendingXyz[qid] = currentProposals[qid] ? "correct" : "wrong";
  }
  renderXyzTable();
  // 正誤表を広げて全体を見えるようにする
  setWsmTableHeight(wsmTableMaxH(), false);
  renderProposalBanner("review");
}

function markProposalDone() {
  try { if (currentProposalDoneKey) localStorage.setItem(currentProposalDoneKey, "1"); } catch (e) {}
}
function markProposalClosed() {
  try { if (currentProposalClosedKey) localStorage.setItem(currentProposalClosedKey, "1"); } catch (e) {}
}
function confirmProposalReview() {
  proposalReviewMode = false;
  commitXyz();
  if (currentProposalRetry) markProposalDone();   // 通常提案はフラグを立てず、未入力で残った分を次回も提示
  currentProposals = null;
  const banner = document.getElementById("wsm-proposal-banner");
  if (banner) banner.style.display = "none";
}

function discardProposalReview() {
  proposalReviewMode = false;
  pendingXyz = {};
  renderXyzTable();
  renderProposalBanner("idle");
}

function dismissProposals() {
  markProposalClosed();
  if (currentCategory && currentUnit) dismissedProposalUnits.add(`${currentCategory.id}/${currentUnit.id}`);
  currentProposals = null;
  const banner = document.getElementById("wsm-proposal-banner");
  if (banner) banner.style.display = "none";
}

// ==============================
// 正誤表の高さ: ドラッグバーで可変（最小〜画面の半分）＋「広げる」は半分まで
// ==============================
const WSM_TABLE_MIN_H = 34;
function wsmTableMaxH() { return Math.max(200, Math.round(window.innerHeight * 0.5)); }   // 画面の半分（非表示時のガード200px）
function wsmTableDefaultH() { return 64; }
function getWsmTableEl() { return document.getElementById("wsm-table"); }
function setWsmTableHeight(h, persist) {
  const t = getWsmTableEl();
  if (!t) return;
  h = Math.max(WSM_TABLE_MIN_H, Math.min(wsmTableMaxH(), Math.round(h)));
  t.style.maxHeight = h + "px";
  t.style.height = h + "px";
  const chev = document.querySelector("#wsm-table-toggle .wsm-table-chev");
  const big = h >= wsmTableMaxH() - 2;
  t.classList.toggle("expanded", big);
  if (chev) chev.textContent = big ? "△ 閉じる" : "▽ 広げる";
  if (persist) { try { localStorage.setItem("wsm-table-h", String(h)); } catch (e) {} }
}
function restoreWsmTableHeight() {
  let h = wsmTableDefaultH();
  try { const s = parseInt(localStorage.getItem("wsm-table-h") || "", 10); if (s > 0) h = s; } catch (e) {}
  setWsmTableHeight(h, false);
}
function toggleWsmTableHeight() {
  const t = getWsmTableEl();
  if (!t) return;
  const cur = t.getBoundingClientRect().height;
  if (cur >= wsmTableMaxH() - 2) setWsmTableHeight(wsmTableDefaultH(), true);
  else setWsmTableHeight(wsmTableMaxH(), true);
}
function initWsmDivider() {
  const bar = document.getElementById("wsm-divider");
  const t = getWsmTableEl();
  if (!bar || !t || bar._init) return;
  bar._init = true;
  let startY = 0, startH = 0, dragging = false;
  const onMove = ev => {
    if (!dragging) return;
    ev.preventDefault();
    setWsmTableHeight(startH + (ev.clientY - startY), false);
  };
  const onUp = ev => {
    if (!dragging) return;
    dragging = false;
    bar.classList.remove("dragging");
    setWsmTableHeight(t.getBoundingClientRect().height, true);
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
  };
  bar.addEventListener("pointerdown", ev => {
    ev.preventDefault();
    dragging = true;
    startY = ev.clientY;
    startH = t.getBoundingClientRect().height;
    bar.classList.add("dragging");
    try { bar.setPointerCapture(ev.pointerId); } catch (e) {}
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  });
}

function markXyz(subId, isCorrect) {
  pendingXyz[subId] = isCorrect ? "correct" : "wrong";
  renderXyzTable();
  resetXyzIdle();
}

function resetXyzIdle() {
  if (xyzIdleTimer) clearTimeout(xyzIdleTimer);
  if (proposalReviewMode) return;   // 提案レビュー中は「確定」ボタンでのみ保存
  if (Object.keys(pendingXyz).length > 0) xyzIdleTimer = setTimeout(commitXyz, IDLE_TIMEOUT);
}

function commitXyz() {
  if (xyzIdleTimer) { clearTimeout(xyzIdleTimer); xyzIdleTimer = null; }
  if (proposalReviewMode) return;   // レビュー中は仮入力を保持（確定/取り消しはバナーから）
  const ids = Object.keys(pendingXyz);
  if (ids.length === 0) return;
  for (const id of ids) {
    recordXyzAnswer(currentUnit.id, id, pendingXyz[id] === "correct");
    delete pendingXyz[id];
  }
  const scr = document.getElementById("screen-wsmondai");
  if (scr && scr.classList.contains("active")) renderXyzTable();
}

// 知識の総完成: フィルタ対象の空らんは下線部を赤バーでハイライト（四角で囲わない・ユーザー確定 2026-09-05）
// ★2026-10-26 空らん位置の番号バッジ（.wsm-qnum）は廃止＝答えの一部を隠していた（ユーザー指摘）。下線だけで対象が分かる
// 位置は黒い下線に合わせる: region下端+4px（下線は下端の3〜7px下に実測で分布）
const WSM_ULINE_OFFSET = 4;
function wsRegionOverlayHTML(pageIdx) {
  const xyz = currentWsm;
  if (!xyz || !xyz.regionPages) return "";
  const page = xyz.regionPages[pageIdx];
  if (!page) return "";
  const W = page.width, H = page.height;
  const dm = xyz.daimons[pageIdx];
  return dm.questions.map(q => {
    const r = q.region;
    if (!r) return "";
    const left = (r.x / W * 100).toFixed(2), width = (r.w / W * 100).toFixed(2);
    const topLine = ((r.y + r.h + WSM_ULINE_OFFSET) / H * 100).toFixed(2);
    return `<span class="wsm-uline" data-qid="${q.id}" style="left:${left}%;top:${topLine}%;width:${width}%"></span>`;
  }).join("");
}

// ★2026-09-20 余白カット: xyz.crops[i]={x,y,w,h,W,H} があるページは、その枠だけを表示する（画像本体は変更しない）
function wsmCrop(i) {
  const c = currentWsm && currentWsm.crops && currentWsm.crops[i];
  return (c && c.w > 0 && c.h > 0) ? c : null;
}
// ★2026-10-10 1ページずつの印刷（コアプラス=A4縦・2026-10-02〜）にも同じ余白カットを適用する。
//   赤丸・青丸・赤文字を描き込んだあとの canvas を枠で切り出す（見開き印刷 composeSpreadDataURLs の cropped() と同じ計算）。
//   ★これが無いと cp-14〜21（正方形スキャン）は左右の白余白ごと A4 に収められ、本文が約6割の幅に縮んで印刷される（ユーザー指摘 2026-10-10）
function wsmCropCanvas(cc, i) {
  const c = wsmCrop(i);
  if (!c) return cc;
  const k = cc.width / c.W;            // 画像の実寸とデータ上の寸法の比
  const cv = document.createElement("canvas");
  cv.width = Math.round(c.w * k); cv.height = Math.round(c.h * k);
  const x = cv.getContext("2d");
  x.fillStyle = "#fff"; x.fillRect(0, 0, cv.width, cv.height);
  x.drawImage(cc, -Math.round(c.x * k), -Math.round(c.y * k));
  return cv;
}
function wsmCropImgHTML(i, imgTag, pt = "q") {
  const c = wsmCrop(i);
  const layer = `<div class="wsm-tboxes" data-idx="${i}" data-pt="${pt}"></div>`;   // ★2026-09-24 対象小問の赤丸（qpos.json）／★2026-10-04 解答ページは青（data-pt=a）
  if (!c) return `<div class="wsm-imgwrap">${imgTag}${wsRegionOverlayHTML(i)}${layer}</div>`;
  const pct = v => (v * 100).toFixed(3) + "%";
  const st = `width:${pct(c.W / c.w)};left:${pct(-c.x / c.w)};top:${pct(-c.y / c.h)}`;
  return `<div class="wsm-imgwrap wsm-cropped" style="aspect-ratio:${c.w}/${c.h}">${imgTag.replace("<img ", `<img style="${st}" `)}${layer}</div>`;
}

// ★2026-09-24 対象小問のラベル「(1)」「①」に赤い丸（理科v2の loadWsSubRects を移植・位置は qpos.json）。
//   qpos.json は scripts/daily_print/detect_qpos.py が OCR で作る（SS特訓・Weekly 入試総合演習・640-21〜の演習/レベル型）。
//   番号列が読み順でそろった大問だけ入っている。小問の位置が無く大問見出し（A1 等）だけあるときは見出しに丸。
//   位置が無い教材は従来どおり上のバナーだけ（誤った場所を囲まない）。知識の総完成（合成ブロック）は赤下線のまま
let _subRectsCache = {};
function wsmBlockKeyOf() {
  if (!quizData || !currentWsm) return "";
  if (currentWsm._parentKey) return currentWsm._parentKey;   // ★2026-11-25 xyz.parts の派生ブロック
  return Object.keys(quizData).find(k => quizData[k] === currentWsm) || "";
}
function wsSubRectsKey() {
  const bk = wsmBlockKeyOf();
  const part = currentWsm && currentWsm._partId ? `#${currentWsm._partId}` : "";   // 印は派生ブロックの小問ぶんだけ作るので別々に持つ
  return currentCategory && currentUnit && bk ? `${currentCategory.id}/${currentUnit.id}/${bk}${part}` : "";
}
async function loadWsSubRects() {
  const key = wsSubRectsKey();
  if (!key) return null;
  if (key in _subRectsCache) return _subRectsCache[key];
  _subRectsCache[key] = null;
  const rects = {};
  const bk = wsmBlockKeyOf();
  try {
    // ★2026-10-07 ブロック別の qpos_{block}.json（pointseiri など・印刷束 build_bundle.py と同じ探し方）があればそれを優先
    let res = bk && bk !== "xyz" ? await fetch(`categories/${currentCategory.id}/units/${currentUnit.id}/qpos_${bk}.json`, { cache: "no-cache" }) : null;
    if (!res || !res.ok) res = await fetch(`categories/${currentCategory.id}/units/${currentUnit.id}/qpos.json`, { cache: "no-cache" });
    if (res.ok) { const j = await res.json(); _subRectsCache[key] = wsRectsFromQpos(j, bk); }   // ★2026-10-13 変換は wsRectsFromQpos（印刷用 qpos_print.json と共用）
  } catch (e) { console.warn("qpos 読み込み失敗", e); }
  return _subRectsCache[key];
}
// ★2026-10-13 qpos の JSON → {小問id: [印]}（__answerSame/__answerMap/__a は enumerable でない属性）。loadWsSubRects と loadWsPrintRects が使う
function wsRectsFromQpos(j, bk) {
  const rects = {};
      if (j && j.subs && (j.block || "xyz") === bk) {
        const pageWH = {};
        (j.pages || []).forEach(p => { pageWH[p.i] = p; });
        (currentWsm.daimons || []).forEach(dm => (dm.questions || []).forEach(q => {
          const s = j.subs[q.id];
          const p = s || (j.daimons && j.daimons[String(dm.id)]);
          const list = [];
          if (s && Array.isArray(s.ul) && s.ul.length) {
            // ★2026-10-12 空らんの下線に沿った赤いバー（歴史人物まとめ cp-jinbutsu・scripts/pointseiri/build.py の qpos.markStyle=underline）。
            //   丸は人物名を書くときにじゃまになる（ユーザー指摘）ので、下線を赤くする
            const wh = pageWH[s.page] || {};
            s.ul.forEach(u => list.push({ qpage: s.page, bar: true, cx: u.x, cy: u.y, w: u.w, W: wh.W || 1000, H: wh.H || 700 }));
          } else if (p) {
            const wh = pageWH[p.page] || {};
            list.push({ qpage: p.page, ring: true, sub: !!s, cx: p.x, cy: p.y, W: wh.W || 1000, H: wh.H || 700 });
          }
          // ★2026-10-05 コアプラス（scripts/coreplus_struct/coreplus_qpos.py --app shakai）: 本文側の問題番号（★95・qpos.dmq）にも、その問のどれかが対象なら丸（理科v2と同じ）
          const dq = j.dmq && j.dmq[String(dm.id)];
          if (dq) {
            const wh = pageWH[dq.page] || {};
            list.push({ qpage: dq.page, ring: true, sub: false, dmKey: String(dm.id), cx: dq.x, cy: dq.y, W: wh.W || 1000, H: wh.H || 700 });
          }
          if (list.length) rects[q.id] = list;
        }));
        // ★2026-10-05 answerSame=true（コアプラス: 解答ページ page_NN_answer は問題ページ page_NN_qmasked と同じ紙面・同じ位置）→ 解答ページにも同じ位置に青丸
        if (j.answerSame) Object.defineProperty(rects, "__answerSame", { value: true, enumerable: false });
        // ★2026-10-04 answerMap（qpos_answer_map.py）: 解答ページの添字 → 同じ紙面の問題ページの添字。無い解答ページには印を出さない
        if (j.answerMap) Object.defineProperty(rects, "__answerMap", { value: j.answerMap, enumerable: false });
        // ★2026-10-04 解答ページ自体を OCR した位置（qpos.answer・detect_qpos.py）: 解答冊子（別紙）は問題と紙面が違うので、こちらを優先する
        if (j.answer && j.answer.subs) {
          const arects = {}, apWH = {};
          (j.answer.pages || []).forEach(p => { apWH[p.i] = p; });
          (currentWsm.daimons || []).forEach(dm => (dm.questions || []).forEach(q => {
            const s = j.answer.subs[q.id];
            const p = s || (j.answer.daimons && j.answer.daimons[String(dm.id)]);
            if (!p) return;
            const wh = apWH[p.page] || {};
            if (s && Array.isArray(s.ul) && s.ul.length) {   // ★2026-10-12 解答ページも同じ下線に青いバー
              arects[q.id] = s.ul.map(u => ({ qpage: s.page, bar: true, cx: u.x, cy: u.y, w: u.w, W: wh.W || 1000, H: wh.H || 700 }));
              return;
            }
            arects[q.id] = [{ qpage: p.page, ring: true, sub: !!s, cx: p.x, cy: p.y, W: wh.W || 1000, H: wh.H || 700 }];
          }));
          if (Object.keys(arects).length) Object.defineProperty(rects, "__a", { value: arects, enumerable: false });
        }
      }
  return Object.keys(rects).length ? rects : null;
}
// ★2026-10-13 印刷用の面（xyz.printPages: 歴史人物まとめ＝1列=B4縦1面）の印の位置 qpos_print.json
let _printRectsCache = {};
async function loadWsPrintRects() {
  const xyz = currentWsm, pp = xyz && xyz.printPages;
  if (!pp || !pp.qpos || !currentCategory || !currentUnit) return null;
  const key = `${currentCategory.id}/${currentUnit.id}/${pp.qpos}`;
  if (key in _printRectsCache) return _printRectsCache[key];
  _printRectsCache[key] = null;
  try {
    const res = await fetch(`categories/${currentCategory.id}/units/${currentUnit.id}/${pp.qpos}`, { cache: "no-cache" });
    if (res.ok) _printRectsCache[key] = wsRectsFromQpos(await res.json(), wsmBlockKeyOf());
  } catch (e) { console.warn("qpos_print 読み込み失敗", e); }
  return _printRectsCache[key];
}
function wsTargetRectsForPage(idx, idsSet, pt, rectsOverride) {
  const rects = rectsOverride || _subRectsCache[wsSubRectsKey()];
  if (!rects || !idsSet) return [];
  if (pt === "a" && rects.__a) {   // ★2026-10-04 解答ページ自体の位置（qpos.answer）があればそれを使う
    const out = [];
    idsSet.forEach(id => (rects.__a[id] || []).forEach(r => { if (r.qpage === idx) out.push(r); }));
    return out;
  }
  if (pt === "a" && !rects.__answerSame) {   // ★2026-10-04 解答ページ: 問題と同じ紙面のページだけ（answerMap）。以前は同じ添字の印をそのまま出していた＝Weekly 等でページがずれていた
    const m = rects.__answerMap;                // ★2026-10-05 コアプラス（answerSame）は同じ添字のまま
    if (!m || m[String(idx)] == null) return [];
    idx = m[String(idx)];
  }
  const out = [], seen = new Set();
  idsSet.forEach(id => (rects[id] || []).forEach(r => {
    if (r.qpage !== idx) return;
    if (r.dmKey) { const k = "dm:" + r.dmKey; if (seen.has(k)) return; seen.add(k); }   // ★2026-10-05 同じ問の本文側の番号の丸は1つだけ
    out.push(r);
  }));
  return out;
}
function updateWsTargetBoxes() {
  document.querySelectorAll('#wsm-pages .wsm-tboxes').forEach(layer => {
    const idx = parseInt(layer.dataset.idx);
    const pt = layer.dataset.pt || "q";
    const rs = wsTargetRectsForPage(idx, wsmFilteredIds, pt);
    const c = wsmCrop(idx);
    const cls = pt === "a" ? " wsm-tring-a" : "";   // ★2026-10-04 解答ページは青（赤い下敷きで隠しても見える）
    layer.innerHTML = rs.map(r => {
      if (r.bar) {   // ★2026-10-12 空らんの下線に沿ったバー（太さは紙面の幅の 0.33%＝B4横 4240px で 14px）
        let w = r.w, h = 0.0033 * r.W / r.H, cx = r.cx, cy = r.cy;
        if (c) { cx = (cx * c.W - c.x) / c.w; cy = (cy * c.H - c.y) / c.h; w = w * c.W / c.w; h = h * c.H / c.h; }
        return `<span class="wsm-tbar${cls}" style="left:${((cx - w / 2) * 100).toFixed(2)}%;top:${((cy - h / 2) * 100).toFixed(2)}%;width:${(w * 100).toFixed(2)}%;height:${(h * 100).toFixed(2)}%"></span>`;
      }
      // 寸法は算数 drawTargetRings と同じ（小問=少し左・少し小さめ／大問見出し=そのまま）
      // ★2026-10-04 丸の中心はラベルの中心のまま（左に W×0.6% 寄せるのは算数だけ。「(1)」が丸の右に寄って見えた＝ユーザー指摘）
      let w = 0.033 * (r.sub ? 0.92 : 1.15), h = 0.033 * r.W / r.H, cx = r.cx, cy = r.cy;
      if (c) {   // 余白カット表示: 画像座標 → 枠内の割合へ
        cx = (cx * c.W - c.x) / c.w; cy = (cy * c.H - c.y) / c.h; w = w * c.W / c.w; h = h * c.H / c.h;
      }
      return `<span class="wsm-tring${cls}" style="left:${((cx - w / 2) * 100).toFixed(2)}%;top:${((cy - h / 2) * 100).toFixed(2)}%;width:${(w * 100).toFixed(2)}%;height:${(h * 100).toFixed(2)}%"></span>`;
    }).join("");
  });
}
// 印刷用: 赤丸を canvas に焼き込む
function drawWsTargetBoxes(ctx, idx, idsSet, W, H, pt, rectsOverride) {
  const rs = wsTargetRectsForPage(idx, idsSet, pt || "q", rectsOverride);
  if (!rs.length) return;
  ctx.save();
  ctx.strokeStyle = pt === "a" ? "#0a5fd6" : "#ff3b30";   // ★2026-10-04 解答ページは青
  ctx.lineWidth = Math.max(6, Math.round(W * 0.0022));
  ctx.fillStyle = ctx.strokeStyle;
  rs.forEach(r => {
    if (r.bar) {   // ★2026-10-12 空らんの下線に沿ったバー
      const bh = Math.max(6, W * 0.0033), bw = r.w * W;
      ctx.fillRect(r.cx * W - bw / 2, r.cy * H - bh / 2, bw, bh);
      return;
    }
    const rr = Math.max(9, W * 0.0165);
    ctx.beginPath();
    ctx.ellipse(r.cx * W, r.cy * H, rr * (r.sub ? 0.92 : 1.15), rr, 0, 0, Math.PI * 2);   // ★2026-10-04 左寄せ廃止（理社）
    ctx.stroke();
  });
  ctx.restore();
}

function wsmPageHTML(pt, file, i, total, base, no) {
  const lbl = pt === "q" ? "問題" : "解答";
  const banner = pt === "q" ? `<div class="wsm-target-banner" style="display:none"></div>` : "";
  return `<div class="wsm-page" data-pt="${pt}" data-idx="${i}"${pt === "a" ? ' style="display:none"' : ""}>
       <div class="wsm-page-label">${lbl} ${(no == null ? i : no) + 1} / ${total}</div>${banner}
       ${wsmCropImgHTML(i, `<img src="${base}${file}" loading="lazy" alt="${lbl}${i + 1}">`, pt)}
     </div>`;
}

function renderWsPages() {
  const xyz = currentWsm;
  const base = unitImagesBase();
  const el = document.getElementById("wsm-pages-inner");
  if (xyz.spread) {
    // ★コアプラス等: 2ページを左右見開きで表示（印刷もB4横2面）
    const rows = [];
    for (const pt of ["q", "a"]) {
      const files = pt === "q" ? xyz.questionPages : xyz.answerPages;
      for (let i = 0; i < files.length; i += 2) {
        let inner = wsmPageHTML(pt, files[i], i, files.length, base);
        if (i + 1 < files.length) inner += wsmPageHTML(pt, files[i + 1], i + 1, files.length, base);
        rows.push(`<div class="wsm-spread" data-pt="${pt}"${pt === "a" ? ' style="display:none"' : ""}>${inner}</div>`);
      }
    }
    el.innerHTML = rows.join("");
  } else {
    // ★2026-11-25 xyz.parts の派生ブロックは見せるページだけ（data-idx は元の添字のまま＝印・対象バナーがずれない）
    const qi = xyz.questionPages.map((p, i) => i).filter(i => wsmPageVisible("q", i));
    const ai = xyz.answerPages.map((p, i) => i).filter(i => wsmPageVisible("a", i));
    const q = qi.map((i, n) => wsmPageHTML("q", xyz.questionPages[i], i, qi.length, base, n)).join("");
    const a = ai.map((i, n) => wsmPageHTML("a", xyz.answerPages[i], i, ai.length, base, n)).join("");
    el.innerHTML = q + a;
  }
  // ★2026-09-14 解説（HTML断片 kaisetsu.html）: 解答タブの末尾に付ける（SS特訓 社会から）
  if (xyz.kaisetsu) {
    el.insertAdjacentHTML("beforeend",
      `<div class="wsm-page wsm-kaisetsu-wrap" data-pt="k" id="wsm-kaisetsu" style="display:none">
         <div class="wsm-page-label">解説</div>
         <div class="kaisetsu-toolbar">
           <span class="kaisetsu-toolbar-title">解説。右上の「🖨 印刷」で解説を印刷（上の問題選択で絞った小問だけ・B4横）</span>
         </div>
         <div class="kaisetsu-target-note" id="wsm-kaisetsu-note" style="display:none"></div>
         <div class="kaisetsu" id="wsm-kaisetsu-body"><p class="kaisetsu-loading">解説を読み込み中…</p></div>
       </div>`);
    loadWsKaisetsu();
  }
  applyWsTabVisibility();
  updateWsTargetBanners();
}

// 解説断片の取得（単元ごとに1回だけ fetch してキャッシュ）
let _kaisetsuCache = {};
function wsKaisetsuURL() {
  const xyz = currentWsm;
  if (!xyz || !xyz.kaisetsu) return null;
  return `categories/${currentCategory.id}/units/${currentUnit.id}/${xyz.kaisetsu}`;
}
async function loadWsKaisetsu() {
  const url = wsKaisetsuURL();
  const body = document.getElementById("wsm-kaisetsu-body");
  if (!url || !body) return;
  try {
    if (!_kaisetsuCache[url]) {
      const res = await fetch(url, { cache: "no-cache" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      _kaisetsuCache[url] = await res.text();
    }
    if (document.getElementById("wsm-kaisetsu-body") === body) {
      body.innerHTML = wsKaisetsuScoped(_kaisetsuCache[url]);
      // 目次リンク(#A1 等)は location.hash（画面ルーティング）を変えずにブロック内スクロール
      body.querySelectorAll(".toc a[href^='#']").forEach(a => a.addEventListener("click", ev => {
        ev.preventDefault();
        const target = body.querySelector(`[id="${a.getAttribute("href").slice(1)}"]`);
        const pages = document.getElementById("wsm-pages");
        if (target && pages) pages.scrollTop = pages.scrollTop + target.getBoundingClientRect().top - pages.getBoundingClientRect().top - 6;
      }));
      applyKaisetsuFilterMarks();
    }
  } catch (e) {
    body.innerHTML = `<p class="kaisetsu-loading">解説を読み込めませんでした（${e.message}）</p>`;
  }
}
// ★2026-09-20 解説の対象絞り込み（kaisetsu_filter.js・全アプリ共通）: 正誤表の小問 → {id, dm, dmLabel, group, label}
function wsKaisetsuQuestions() {
  const b = currentWsm;
  const out = [];
  ((b && b.daimons) || []).forEach(dm => (dm.questions || []).forEach(q =>
    out.push({ id: q.id, dm: dm.id, dmLabel: dm.label || "", group: q.group || "", label: q.label || "" })));
  return out;
}
// 画面の解説: 問題選択（全問以外）のときは対象外カードを薄くし、上に件数を出す
function applyKaisetsuFilterMarks() {
  const body = document.getElementById("wsm-kaisetsu-body");
  const note = document.getElementById("wsm-kaisetsu-note");
  if (!body || !window.KaisetsuFilter || !body.querySelector(".card")) return;
  const r = KaisetsuFilter.markCards(body, wsKaisetsuQuestions(), wsmFilteredIds);
  if (!note) return;
  if (!wsmFilteredIds) { note.style.display = "none"; note.textContent = ""; return; }
  note.style.display = "";
  note.textContent = `${WS_MODE_SHORT[wsmFilter] || wsmFilter}: 対象の解説 ${r.kept} / ${r.total} 問（薄いカードは対象外。印刷は対象の問だけ・全体像は含む）`;
}
// 「解説」タブ: 問題／解答／解説の3タブ目（2026-09-20・旧「解説へ▼」ジャンプは廃止）
function setWsTabKaisetsu() {
  if (wsmShowingKaisetsu) return;
  wsmShowingAnswer = true;
  wsmShowingKaisetsu = true;
  applyWsTabVisibility();
  updateWsTabUI();
  document.getElementById("wsm-pages").scrollTop = 0;
}
// 解説の印刷: B4横・2段組（別紙と同じ紙）。画面の読みやすさ（カード単位・余白）を保ち、カードは段の途中で割らない
async function printWsKaisetsu() {
  const url = wsKaisetsuURL();
  if (!url) return;
  if (!_kaisetsuCache[url]) await loadWsKaisetsu();
  const html = wsKaisetsuScoped(_kaisetsuCache[url]);
  if (!html) { alert("解説がまだ読み込めていません"); return; }
  const ov = document.getElementById("print-overlay");
  const body = document.getElementById("print-overlay-body");
  if (!ov || !body) return;
  _resetPrintOverlay();
  // ★2026-09-20 上の問題選択（全問以外）なら対象の小問のカードだけ残す（大問見出し・全体像・まとめは残す）
  let printHTML = html, sub = "";
  if (wsmFilteredIds && window.KaisetsuFilter) {
    const r = KaisetsuFilter.filterHTML(html, wsKaisetsuQuestions(), wsmFilteredIds);
    if (r.kept === 0) { alert("いまの問題選択に対象の解説はありません（「全ての問題」に戻すか、別の選択にしてください）"); return; }
    printHTML = r.html;
    sub = `${WS_MODE_SHORT[wsmFilter] || wsmFilter}の解説（${r.kept} / ${r.total} 問）`;
  }
  const title = `${currentUnit.id} ${(currentWsm && currentWsm._partId) ? wsTitle() : (currentUnit.title || wsTitle())} 解説`;
  // ★2026-12-26 ユーザー指摘「印刷がB4横前提になっている。A4でもB4でも縦を前提にしたい」→ 総仕上げ問題（大問の箱 .daimon が無く1段で流れる図つきカード）は縦向き・カードは途中で割らない
  const tate = !!(currentCategory && currentCategory.id === "soshiage");
  body.innerHTML = `<div class="kp${tate ? " kp-tate" : ""}"><div class="kp-title">${title}</div>${sub ? `<div class="kp-sub">${sub}</div>` : ""}<div class="kaisetsu kaisetsu-print">${printHTML}</div></div>`;
  let style = document.getElementById("dynamic-print-page");
  if (!style) { style = document.createElement("style"); style.id = "dynamic-print-page"; document.head.appendChild(style); }
  style.textContent = tate ? `@page { size: portrait; margin: 10mm; }` : `@page { size: B4 landscape; margin: 12mm 12mm 12mm 12mm; }`;
  requestAnimationFrame(() => { try { window.print(); } catch (e) { console.warn("print err", e); } });
}

// 対象バナーの小問ラベル: 親番号(group)を落とさず、同じgroupの小問はまとめる
//   例: (2),(5),(6)①②,(9)  /  (1)1・2・3 / (7)あ・い（囲み文字以外は「・」区切りで誤読防止）
function wsTargetLabels(subs) {
  const runs = [];
  subs.forEach(q => {
    const g = q.group || "";
    const s = (g && q.label.startsWith(g)) ? q.label.slice(g.length) : q.label;
    const last = runs[runs.length - 1];
    if (g && last && last.g === g) last.items.push(s);
    else runs.push({ g, items: [s] });
  });
  return runs.map(r => {
    if (!r.g) return r.items.join(",");
    const compact = r.items.every(s => /^[\u2460-\u24FF\u3251-\u32BF]$/.test(s));   // ①②…㊿ の囲み文字だけ詰める
    return r.g + r.items.join(compact ? "" : "・");
  }).join(",");
}

function wsTargetTextForPage(idx, idsSet) {
  if (!idsSet) return "";
  const parts = [];
  currentWsm.daimons.forEach(dm => {
    if (dm.qpage !== idx) return;
    const subs = dm.questions.filter(q => idsSet.has(q.id));
    if (!subs.length) return;
    parts.push(dm.id === "問" ? `問${wsTargetLabels(subs)}` : `${dm.label || dm.id}-${wsTargetLabels(subs)}`);
  });
  return parts.length ? "対象 " + parts.join("　/　") : "";
}

function updateWsTargetBanners() {
  document.querySelectorAll('#wsm-pages .wsm-page[data-pt="q"]').forEach(pageEl => {
    const idx = parseInt(pageEl.dataset.idx);
    const banner = pageEl.querySelector(".wsm-target-banner");
    if (!banner) return;
    // ★2026-10-13 xyz.noTargetBanner（歴史人物まとめ）: 「対象 …」に人物名が出て内容バレ → 出さない（印は下線バーで足りる）
    const txt = (currentWsm && currentWsm.noTargetBanner) ? "" : wsTargetTextForPage(idx, wsmFilteredIds);
    if (txt) { banner.textContent = txt; banner.style.display = ""; }
    else { banner.style.display = "none"; banner.textContent = ""; }
  });
  // 知識の総完成: フィルタ対象の空らんは下線を赤ハイライト（番号バッジは 2026-10-26 廃止）
  document.querySelectorAll('#wsm-pages .wsm-uline').forEach(el =>
    el.classList.toggle("target", !!(wsmFilteredIds && wsmFilteredIds.has(el.dataset.qid))));
  updateWsTargetBoxes();
}

function applyWsTabVisibility() {
  const showA = wsmShowingAnswer && !wsmShowingKaisetsu, showQ = !wsmShowingAnswer && !wsmShowingKaisetsu;
  document.querySelectorAll('#wsm-pages .wsm-page[data-pt="q"]').forEach(e => e.style.display = showQ ? "" : "none");
  document.querySelectorAll('#wsm-pages .wsm-page[data-pt="a"]').forEach(e => e.style.display = showA ? "" : "none");
  document.querySelectorAll('#wsm-pages .wsm-spread[data-pt="q"]').forEach(e => e.style.display = showQ ? "flex" : "none");
  document.querySelectorAll('#wsm-pages .wsm-spread[data-pt="a"]').forEach(e => e.style.display = showA ? "flex" : "none");
  document.querySelectorAll('#wsm-pages .wsm-page[data-pt="k"]').forEach(e => e.style.display = wsmShowingKaisetsu ? "" : "none");
}

function updateWsTabUI() {
  document.getElementById("wsm-tab-q").classList.toggle("active", !wsmShowingAnswer && !wsmShowingKaisetsu);
  document.getElementById("wsm-tab-a").classList.toggle("active", wsmShowingAnswer && !wsmShowingKaisetsu);
  const tk = document.getElementById("wsm-tab-k");
  if (tk) {
    tk.style.display = (currentWsm && currentWsm.kaisetsu) ? "" : "none";
    tk.classList.toggle("active", wsmShowingKaisetsu);
  }
}

function setWsTab(showAnswer) {
  if (wsmShowingAnswer === showAnswer && !wsmShowingKaisetsu) return;
  wsmShowingAnswer = showAnswer;
  wsmShowingKaisetsu = false;
  applyWsTabVisibility();
  updateWsTabUI();
  document.getElementById("wsm-pages").scrollTop = 0;
}

// 対象問題テキストを赤文字でページ上部に焼き込む（印刷用）。必ず1行（収まらなければ縮小）。
function drawWsTargetText(ctx, text, W, H) {
  if (!text) return;
  let fontSize = Math.round(W * 0.012);
  const minFont = Math.round(W * 0.007);
  const maxTextW = W * 0.94;
  ctx.font = `bold ${fontSize}px sans-serif`;
  while (ctx.measureText(text).width > maxTextW && fontSize > minFont) {
    fontSize -= 2;
    ctx.font = `bold ${fontSize}px sans-serif`;
  }
  const padding = fontSize * 0.45;
  const boxH = fontSize * 1.25 + padding * 2;
  const boxW = Math.min(W * 0.96, ctx.measureText(text).width + padding * 2);
  const x = W * 0.02, y = H * 0.006;
  ctx.fillStyle = "rgba(255,255,255,0.92)";
  ctx.fillRect(x, y, boxW, boxH);
  ctx.strokeStyle = "#ff3b30"; ctx.lineWidth = 2;
  ctx.strokeRect(x, y, boxW, boxH);
  ctx.fillStyle = "#ff3b30"; ctx.textBaseline = "top";
  ctx.fillText(text, x + padding, y + padding);
}

// 知識の総完成: 印刷用にフィルタ対象の赤下線をcanvasへ焼き込む（番号バッジは 2026-10-26 廃止＝答えを隠していた）
function drawWsRegionOverlays(ctx, pageIdx, idsSet, pt, pw, ph) {
  const xyz = currentWsm;
  if (!xyz || !xyz.regionPages || !idsSet) return;
  const page = xyz.regionPages[pageIdx];
  if (!page) return;
  const dm = xyz.daimons[pageIdx];
  const W = pw || ctx.canvas.width, H = ph || ctx.canvas.height;   // ★2026-11-07 見開き合成ではページ1面ぶんの幅・高さを渡す
  const sx = W / page.width, sy = H / page.height;
  const fs = Math.max(14, Math.round(W * 0.013));
  dm.questions.forEach(q => {
    const r = q.region;
    if (!r || !idsSet.has(q.id)) return;
    const x = r.x * sx, w = r.w * sx, yb = (r.y + r.h + WSM_ULINE_OFFSET) * sy;   // yb = 下線の位置
    ctx.fillStyle = pt === "a" ? "rgba(10,95,214,0.8)" : "rgba(255,59,48,0.8)";   // ★2026-11-05 解答ページは青（赤い下敷きで隠しても見える・ユーザー指示）
    const bh = Math.max(4, fs * 0.3);
    ctx.fillRect(x, yb - bh / 2, w, bh);
  });
}

// 見開き(2-up)用: 2ページを1枚のB4横キャンバスに合成
async function composeSpreadDataURLs(files, base, perPageDraw) {
  const urls = [];
  // 余白カット（xyz.crops）があるページは、その枠だけを切り出して並べる
  const cropped = async (idx) => {
    const img = await loadImage(base + files[idx]);
    const c = wsmCrop(idx);
    if (!c) return img;
    const k = img.width / c.W;            // 画像の実寸とデータ上の寸法の比
    const cv = document.createElement("canvas");
    cv.width = Math.round(c.w * k); cv.height = Math.round(c.h * k);
    const x = cv.getContext("2d");
    x.fillStyle = "#fff"; x.fillRect(0, 0, cv.width, cv.height);
    x.drawImage(img, -Math.round(c.x * k), -Math.round(c.y * k));
    return cv;
  };
  for (let i = 0; i < files.length; i += 2) {
    let img1, img2 = null;
    try { img1 = await cropped(i); } catch (e) { continue; }
    if (i + 1 < files.length) {
      try { img2 = await cropped(i + 1); } catch (e) { img2 = null; }
    }
    const gap = Math.round(img1.width * 0.015);
    const W = img1.width + gap + (img2 ? img2.width : img1.width);
    const H = Math.max(img1.height, img2 ? img2.height : 0);
    const cc = document.createElement("canvas");
    cc.width = W; cc.height = H;
    const ctx = cc.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, W, H);
    ctx.drawImage(img1, 0, 0);
    if (perPageDraw) { ctx.save(); perPageDraw(ctx, i, img1.width, img1.height); ctx.restore(); }
    if (img2) {
      ctx.save(); ctx.translate(img1.width + gap, 0);
      ctx.drawImage(img2, 0, 0);
      if (perPageDraw) perPageDraw(ctx, i + 1, img2.width, img2.height);
      ctx.restore();
    }
    urls.push(cc.toDataURL("image/jpeg", 0.9));
  }
  return urls;
}

// ★2026-10-02 ユーザー要望: コアプラスは B4 横の見開き印刷だと字が小さい → 印刷だけ 1ページずつ出す
//   （画面の見開き表示はそのまま）
function wsmPrintAsSpread(xyz) {
  return !!(xyz && xyz.spread) && !(currentCategory && currentCategory.id === "coreplus");
}
// ★2026-10-19 ユーザー指摘「コアプラスの社会を B4 縦で印刷しても A4 サイズにしかならない」
//   原因: 1ページ印刷の高さ上限が A4 縦(285mm)固定で、用紙を B4 にしても画像が A4 の高さで止まっていた。
//   → コアプラスの1ページ印刷は B4 縦（@page B4 portrait・高さ上限 350mm）。ページ画像は縦横比 1.417＝B4 と同じなので
//     余白 5mm でちょうど紙いっぱいになる（A4 に印刷しても幅 100% で収まる）。
function wsmSinglePagePaper() {
  return (currentCategory && currentCategory.id === "coreplus") ? "B4 portrait" : undefined;
}

// モード別に問題ページを印刷（対象小問を赤文字で焼き込む）
async function printWsMode(mode) {
  commitXyz();
  const xyz = currentWsm;
  if (!xyz) return;
  const ids = computeWsFilterIds(mode);
  const base = unitImagesBase();
  if (ids) await loadWsSubRects();
  // ★2026-10-13 xyz.printPages（歴史人物まとめ: 1列=B4縦1面・ユーザー指示「印刷の既定をB4縦に」）: 画面とは別の面を印刷。印は qpos_print.json・バナーなし
  if (xyz.printPages && Array.isArray(xyz.printPages.q) && xyz.printPages.q.length) {
    const prects = ids ? await loadWsPrintRects() : null;
    const urls = [];
    for (let i = 0; i < xyz.printPages.q.length; i++) {
      let img;
      try { img = await loadImage(base + xyz.printPages.q[i]); } catch (e) { continue; }
      const cc = document.createElement("canvas");
      cc.width = img.width; cc.height = img.height;
      const ctx = cc.getContext("2d");
      ctx.drawImage(img, 0, 0);
      if (ids && !xyz.noTargetBanner) drawWsTargetText(ctx, wsTargetTextForPage(i, ids), cc.width, cc.height);
      if (ids && prects) drawWsTargetBoxes(ctx, i, ids, cc.width, cc.height, "q", prects);
      urls.push(cc.toDataURL("image/jpeg", 0.92));
    }
    if (urls.length === 0) { alert("画像の読み込みに失敗しました"); return; }
    _openPrintOverlay(`${currentUnit.id} ${wsTitle()}（${WS_MODE_LABELS[mode]}）`, urls, xyz.printPages.pageSize);
    return;
  }
  if (wsmPrintAsSpread(xyz)) {
    const urls = await composeSpreadDataURLs(xyz.questionPages, base, (ctx, idx, W, H) => {
      if (xyz.regionPages) {   // ★2026-11-07 知識の総完成の見開き: 空らんの赤い下線＋対象の印（1ページ印刷と同じ）
        drawWsRegionOverlays(ctx, idx, ids, "q", W, H);
        if (ids) { if (!xyz.noTargetBanner) drawWsTargetText(ctx, wsTargetTextForPage(idx, ids), W, H); drawWsTargetBoxes(ctx, idx, ids, W, H); }
        return;
      }
      if (ids) drawWsTargetText(ctx, wsTargetTextForPage(idx, ids), W, H);
    });
    if (urls.length === 0) { alert("画像の読み込みに失敗しました"); return; }
    _openPrintOverlay(`${currentUnit.id} ${wsTitle()}（${WS_MODE_LABELS[mode]}）`, urls);
    return;
  }
  const dataURLs = [];
  for (let i = 0; i < xyz.questionPages.length; i++) {
    if (!wsmPageVisible("q", i)) continue;
    if (!Soshiage.pageNeeded(xyz, i, ids)) continue;   // 総仕上げ問題: 対象の問があるページだけ
    let img;
    try { img = await loadImage(base + xyz.questionPages[i]); } catch (e) { continue; }
    const cc = document.createElement("canvas");
    cc.width = img.width; cc.height = img.height;
    const ctx = cc.getContext("2d");
    ctx.drawImage(img, 0, 0);
    drawWsRegionOverlays(ctx, i, ids);
    if (ids) { if (!xyz.noTargetBanner) drawWsTargetText(ctx, wsTargetTextForPage(i, ids), cc.width, cc.height); drawWsTargetBoxes(ctx, i, ids, cc.width, cc.height); }
    dataURLs.push(wsmCropCanvas(cc, i).toDataURL("image/jpeg", 0.92));   // ★2026-10-10 余白カット（xyz.crops）
  }
  if (dataURLs.length === 0) { alert("画像の読み込みに失敗しました"); return; }
  _openPrintOverlay(`${currentUnit.id} ${wsTitle()}（${WS_MODE_LABELS[mode]}）`, dataURLs, wsmSinglePagePaper());
}

// 問題画面ヘッダーの印刷: 表示中タブを印刷（問題タブは現フィルタの赤文字付き）
async function wsmPrint() {
  commitXyz();
  const xyz = currentWsm;
  if (!xyz) return;
  if (wsmShowingKaisetsu) { return printWsKaisetsu(); }   // ★2026-09-20 解説タブ中の右上「印刷」＝解説（対象の問だけ）
  if (!wsmShowingAnswer) { return printWsMode(wsmFilter || "all"); }
  const base = unitImagesBase();
  if (xyz.printPages && Array.isArray(xyz.printPages.a) && xyz.printPages.a.length) {   // ★2026-10-13 解答も印刷用の面（1列=B4縦1面＋解いた用紙）・フィルタ中は青い下線
    const prects = wsmFilteredIds ? await loadWsPrintRects() : null;
    const urls = [];
    for (let i = 0; i < xyz.printPages.a.length; i++) {
      let img;
      try { img = await loadImage(base + xyz.printPages.a[i]); } catch (e) { continue; }
      const cc = document.createElement("canvas");
      cc.width = img.width; cc.height = img.height;
      const ctx = cc.getContext("2d");
      ctx.drawImage(img, 0, 0);
      if (wsmFilteredIds && prects) drawWsTargetBoxes(ctx, i, wsmFilteredIds, cc.width, cc.height, "a", prects);
      urls.push(cc.toDataURL("image/jpeg", 0.92));
    }
    if (urls.length === 0) { alert("画像の読み込みに失敗しました"); return; }
    _openPrintOverlay(`${currentUnit.id} ${wsTitle()}（解答）`, urls, xyz.printPages.pageSize);
    return;
  }
  if (wsmPrintAsSpread(xyz)) {
    const urls = await composeSpreadDataURLs(xyz.answerPages, base, xyz.regionPages ? (ctx, idx, W, H) => {
      // ★2026-11-07 知識の総完成の見開き: 解答も対象の空らんに青い下線（赤い下敷きで隠しても見える）
      drawWsRegionOverlays(ctx, idx, wsmFilteredIds, "a", W, H);
      if (wsmFilteredIds) drawWsTargetBoxes(ctx, idx, wsmFilteredIds, W, H, "a");
    } : null);
    if (urls.length === 0) { alert("画像の読み込みに失敗しました"); return; }
    _openPrintOverlay(`${currentUnit.id} ${wsTitle()}（解答）`, urls);
    return;
  }
  const dataURLs = [];
  for (let i = 0; i < xyz.answerPages.length; i++) {
    if (!wsmPageVisible("a", i)) continue;
    let img;
    try { img = await loadImage(base + xyz.answerPages[i]); } catch (e) { continue; }
    const cc = document.createElement("canvas");
    cc.width = img.width; cc.height = img.height;
    const ctx = cc.getContext("2d");
    ctx.drawImage(img, 0, 0);
    drawWsRegionOverlays(ctx, i, wsmFilteredIds, "a");   // ★2026-11-05 知識の総完成: 解答の印刷もフィルタ中（50%未満＆未解答など）の空らんに青い下線（ユーザー指示）
    if (wsmFilteredIds) drawWsTargetBoxes(ctx, i, wsmFilteredIds, cc.width, cc.height, "a");   // ★2026-10-04 解答の印刷もフィルタ中は青い印
    dataURLs.push(wsmCropCanvas(cc, i).toDataURL("image/jpeg", 0.92));   // ★2026-10-10 余白カット（xyz.crops）
  }
  if (dataURLs.length === 0) { alert("画像の読み込みに失敗しました"); return; }
  _openPrintOverlay(`${currentUnit.id} ${wsTitle()}（解答）`, dataURLs, wsmSinglePagePaper());
}

// ==============================
// データバンク復習（問題/解答タブ + 印刷。正誤表なしの閲覧型）
// ==============================
let rvwShowingAnswer = false;

function buildReviewCard() {
  const rv = quizData.review;
  const card = document.createElement("div");
  card.className = "section-card";
  card.innerHTML = `
    <div class="section-card-icon">✏️</div>
    <div class="section-card-body">
      <div class="section-card-title">${rv.label || "復習"}</div>
      <div class="section-card-meta">問題${rv.questionPages.length}ページ ・ 問題/解答タブ</div>
    </div>
    <div class="section-card-stats">
      <div class="section-card-stats-main" style="color:#86868b">📄</div>
      <div class="section-card-stats-sub">閲覧・印刷</div>
    </div>`;
  card.addEventListener("click", openReview);
  return card;
}

function reviewTitle() {
  return (quizData && quizData.review && quizData.review.label) || "復習";
}

function openReview() {
  rvwShowingAnswer = false;
  document.getElementById("review-title").textContent =
    `${currentUnit.title} ${reviewTitle()}`;
  renderReviewPages();
  updateReviewTabUI();
  showScreen("screen-review");
  document.getElementById("rvw-pages").scrollTop = 0;
}

function renderReviewPages() {
  const rv = quizData.review;
  const base = unitImagesBase();
  const el = document.getElementById("rvw-pages-inner");
  const q = rv.questionPages.map((p, i) =>
    `<div class="wsm-page" data-pt="q">
       <div class="wsm-page-label">問題 ${i + 1} / ${rv.questionPages.length}</div>
       <img src="${base}${p}" loading="lazy" alt="問題${i + 1}">
     </div>`).join("");
  const a = rv.answerPages.map((p, i) =>
    `<div class="wsm-page" data-pt="a" style="display:none">
       <div class="wsm-page-label">解答 ${i + 1} / ${rv.answerPages.length}</div>
       <img src="${base}${p}" loading="lazy" alt="解答${i + 1}"></div>`).join("");
  el.innerHTML = q + a;
  applyReviewTabVisibility();
}

function applyReviewTabVisibility() {
  document.querySelectorAll('#rvw-pages .wsm-page[data-pt="q"]').forEach(e => e.style.display = rvwShowingAnswer ? "none" : "");
  document.querySelectorAll('#rvw-pages .wsm-page[data-pt="a"]').forEach(e => e.style.display = rvwShowingAnswer ? "" : "none");
}

function updateReviewTabUI() {
  document.getElementById("rvw-tab-q").classList.toggle("active", !rvwShowingAnswer);
  document.getElementById("rvw-tab-a").classList.toggle("active", rvwShowingAnswer);
}

function setReviewTab(showAnswer) {
  if (rvwShowingAnswer === showAnswer) return;
  rvwShowingAnswer = showAnswer;
  applyReviewTabVisibility();
  updateReviewTabUI();
  document.getElementById("rvw-pages").scrollTop = 0;
}

// 表示中タブ（問題 or 解答）の全ページを印刷
async function reviewPrint() {
  const rv = quizData.review;
  if (!rv) return;
  const files = rvwShowingAnswer ? rv.answerPages : rv.questionPages;
  const base = unitImagesBase();
  const dataURLs = [];
  for (const p of files) {
    let img;
    try { img = await loadImage(base + p); } catch (e) { continue; }
    const cc = document.createElement("canvas");
    cc.width = img.width; cc.height = img.height;
    cc.getContext("2d").drawImage(img, 0, 0);
    dataURLs.push(cc.toDataURL("image/jpeg", 0.92));
  }
  if (dataURLs.length === 0) { alert("画像の読み込みに失敗しました"); return; }
  _openPrintOverlay(`${currentUnit.title} ${reviewTitle()}（${rvwShowingAnswer ? "解答" : "問題"}）`, dataURLs);
}

// ==============================
// 起動
// ==============================
// ==============================
// ディープリンク（#user/category/unit）: 正誤提案の案内URLから直接その単元を開く
// ==============================
async function openFromHash() {
  const raw = decodeURIComponent(location.hash.replace(/^#/, ""));
  if (!raw) return false;
  const [user, catId, unitId] = raw.split("/");
  if (!user || !catId) return false;
  selectUser(user);
  await new Promise(r => setTimeout(r, 0));
  try {
    const res = await fetch("categories.json");
    categoriesList = await res.json();
  } catch (e) { return false; }
  const cat = categoriesList.find(c => c.id === catId);
  if (!cat) return false;
  await openCategory(cat);
  if (!unitId) return true;
  const unit = unitsList.find(u => u.id === unitId);
  if (!unit) return true;
  await openUnit(unit);
  return true;
}

function init() {
  setupEventListeners();
  if (location.hash && location.hash !== "#") { openFromHash(); return; }
  const savedUser = localStorage.getItem('study-user') || sessionStorage.getItem("shakai-current-user-v2");
  if (savedUser === 'さと' || savedUser === 'ぱぱ') selectUser(savedUser);
}

init();

// ==============================
// Pinch-zoom for canvas-wrapper / reading-wrapper
// ==============================
function attachPinchZoom(wrapperId, contentSelector, minScale = 1, maxScale = 4) {
  const wrapper = document.getElementById(wrapperId);
  if (!wrapper) return;
  let scale = 1;
  const isContainer = /-inner$/.test(contentSelector);
  let startDist = 0, startScale = 1;
  let isPinching = false;
  let baseWidth = 0;
  let panStartX = 0, panStartY = 0;
  let panScrollL = 0, panScrollT = 0;
  let isPanning = false;
  // ★慣性スクロール: 指を離した速度で滑らせ、減速して止まる（次のタッチで即停止）
  let velX = 0, velY = 0, lastMoveX = 0, lastMoveY = 0, lastMoveT = 0;
  let momentumId = null;
  function stopMomentum() {
    if (momentumId !== null) { cancelAnimationFrame(momentumId); momentumId = null; }
  }
  function startMomentum() {
    if (Math.hypot(velX, velY) < 0.25) return;   // ゆっくり離した時は滑らせない(px/ms)
    let vx = velX, vy = velY, prev = performance.now();
    const step = now => {
      const dt = Math.min(now - prev, 50); prev = now;
      const decay = Math.pow(0.94, dt / 16.7);
      vx *= decay; vy *= decay;
      const bL = wrapper.scrollLeft, bT = wrapper.scrollTop;
      wrapper.scrollLeft = bL + vx * dt;
      wrapper.scrollTop = bT + vy * dt;
      if (wrapper.scrollLeft === bL) vx = 0;   // 端に着いた軸は止める
      if (wrapper.scrollTop === bT) vy = 0;
      momentumId = Math.hypot(vx, vy) > 0.02 ? requestAnimationFrame(step) : null;
    };
    momentumId = requestAnimationFrame(step);
  }

  function getContent() {
    return wrapper.querySelector(contentSelector);
  }

  function getBaseWidth() {
    const cvs = getContent();
    if (!cvs) return 0;
    if (scale === 1) baseWidth = cvs.getBoundingClientRect().width;
    return baseWidth;
  }

  function applyZoom(midXClient, midYClient) {
    const cvs = getContent();
    if (!cvs) return;
    const bw = getBaseWidth() || wrapper.clientWidth;
    const newW = bw * scale;
    const prevScrollLeft = wrapper.scrollLeft;
    const prevScrollTop = wrapper.scrollTop;
    const wRect = wrapper.getBoundingClientRect();
    const canvasX = prevScrollLeft + midXClient - wRect.left;
    const canvasY = prevScrollTop + midYClient - wRect.top;
    const ratioX = canvasX / (cvs.offsetWidth || 1);
    const ratioY = canvasY / (cvs.offsetHeight || 1);
    cvs.style.width = newW + 'px';
    cvs.style.maxWidth = 'none';
    cvs.style.maxHeight = 'none';
    cvs.style.height = 'auto';
    if (isContainer) { cvs.style.marginLeft = "auto"; cvs.style.marginRight = "auto"; }  // 50%縮小時は中央寄せ
    const newCanvasX = ratioX * cvs.offsetWidth;
    const newCanvasY = ratioY * cvs.offsetHeight;
    wrapper.scrollLeft = newCanvasX - (midXClient - wRect.left);
    wrapper.scrollTop = newCanvasY - (midYClient - wRect.top);
  }

  function resetZoom() {
    const cvs = getContent();
    if (!cvs) return;
    scale = 1;
    cvs.style.marginLeft = ""; cvs.style.marginRight = "";
    const wW = wrapper.clientWidth - 8;
    const wH = wrapper.clientHeight - 8;
    const cW = cvs.naturalWidth || cvs.width || 1;
    const cH = cvs.naturalHeight || cvs.height || 1;
    const fitScale = Math.min(wW / cW, wH / cH);
    const fitW = Math.floor(cW * fitScale);
    cvs.style.width = fitW + 'px';
    cvs.style.maxWidth = 'none';
    cvs.style.maxHeight = 'none';
    cvs.style.height = 'auto';
    baseWidth = fitW;
  }

  function getDist(t1, t2) {
    const dx = t1.clientX - t2.clientX, dy = t1.clientY - t2.clientY;
    return Math.sqrt(dx * dx + dy * dy);
  }

  wrapper.addEventListener('touchstart', e => {
    stopMomentum();
    if (e.touches.length === 2) {
      isPinching = true; isPanning = false;
      startDist = getDist(e.touches[0], e.touches[1]);
      startScale = scale;
      if (scale === 1) getBaseWidth();
    } else if (e.touches.length === 1) {
      isPanning = true;
      panStartX = e.touches[0].clientX;
      panStartY = e.touches[0].clientY;
      panScrollL = wrapper.scrollLeft;
      panScrollT = wrapper.scrollTop;
      velX = 0; velY = 0;
      lastMoveX = panStartX; lastMoveY = panStartY; lastMoveT = performance.now();
    }
  }, { passive: true });

  wrapper.addEventListener('touchmove', e => {
    if (isPinching && e.touches.length === 2) {
      e.preventDefault();
      const dist = getDist(e.touches[0], e.touches[1]);
      scale = Math.min(maxScale, Math.max(minScale, startScale * (dist / startDist)));
      const midX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
      const midY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      applyZoom(midX, midY);
    } else if (isPanning && e.touches.length === 1) {
      e.preventDefault();
      const dx = panStartX - e.touches[0].clientX;
      const dy = panStartY - e.touches[0].clientY;
      wrapper.scrollLeft = panScrollL + dx;
      wrapper.scrollTop = panScrollT + dy;
      const now = performance.now();
      const mdt = now - lastMoveT;
      if (mdt > 0) {
        const a = Math.min(1, mdt / 30);   // 速度は直近サンプル重視の移動平均
        velX = velX * (1 - a) + ((lastMoveX - e.touches[0].clientX) / mdt) * a;
        velY = velY * (1 - a) + ((lastMoveY - e.touches[0].clientY) / mdt) * a;
      }
      lastMoveX = e.touches[0].clientX; lastMoveY = e.touches[0].clientY; lastMoveT = now;
    }
  }, { passive: false });

  wrapper.addEventListener('touchend', e => {
    if (isPinching && e.touches.length < 2) {
      isPinching = false;
      if (scale > 0.95 && scale < 1.05) resetZoom();   // 100%付近はぴったり戻す（縮小はそのまま保持）
    }
    if (e.touches.length === 0) {
      if (isPanning && performance.now() - lastMoveT < 80) startMomentum();   // 止めてから離した時は滑らせない
      isPanning = false;
    }
  }, { passive: true });

  let lastTap = 0;
  wrapper.addEventListener('touchend', e => {
    if (e.touches.length > 0) return;
    const now = Date.now();
    if (now - lastTap < 300 && scale !== 1) {
      resetZoom();
      wrapper.scrollTop = 0;
    }
    lastTap = now;
  }, { passive: true });

  // ページ切替・画像変更時にリセット
  const cvs = getContent();
  if (cvs) {
    const observer = new MutationObserver(() => { if (scale > 1) resetZoom(); });
    observer.observe(cvs, { attributes: true, attributeFilter: ['width', 'height', 'src'] });
  }
}

attachPinchZoom('canvas-wrapper', '#quiz-canvas');
attachPinchZoom('reading-wrapper', '#reading-image');
attachPinchZoom('explain-viewport', '#explain-img');
attachPinchZoom('wsm-pages', '#wsm-pages-inner', 0.5, 2);   // 問題/解答ページは50%〜200%
attachPinchZoom('rvw-pages', '#rvw-pages-inner');
