// 2027重大ニュース（時事用語 一問一答）
//   q = 説明→単語（問題・答えらんは空らん） / a = 解答（単語がオレンジ＝赤下敷きで消える）
//   r = 単語→説明（説明がオレンジ）        / k = 解説
// データ news-data.json: cards[{n, s(シート), t(単語・{漢字|よみ} でふりがな), q(説明), k(解説), p(ポイント), img[{src,cap,credit}]}]
//
// ○×の記録（2026-12-10）: 社会v2 本体（../../app.js）と同じ保存先・同じ形式を使う。
//   tracking  localStorage `shakai-tracking-v2-{user}` の [UNIT][key] = {attempts, correct}
//   events    `shakai-events-v2-{user}`（未送信分を cursor から GAS に POST・本体と共有の待ち行列）
//   key = "q{n}"（説明→単語）/ "r{n}"（単語→説明）
// 正答率の絞り込みは全アプリ共通の4分類（below50 / below50u / below67 / unanswered・キー名は変えない）
const UNIT = "juudai-news-2027";
const DEFAULT_SYNC_URL = "https://script.google.com/macros/s/AKfycbzMudApjWjGc3OkrRA6iwHCTVclVWe3ht2fxDUd6_1uBcHKwcxDOCcGhEiYTqFfDCqZ/exec";
let SHEETS_API_URL = "";
let currentUser = "";
try {
  SHEETS_API_URL = localStorage.getItem("shakai-v2-sheets-api-url") || DEFAULT_SYNC_URL;
  currentUser = localStorage.getItem("study-user") || sessionStorage.getItem("shakai-current-user-v2") || "";
} catch (e) {}

let DATA = null;
let mode = "q";
let sec = 0;         // 0 = すべて
let filter = "all";  // all | below50 | below50u | below67 | unanswered
let cover = false;   // 赤シートのかわりに隠す

const listEl = document.getElementById("list");
const hintEl = document.getElementById("hint");
const chipsEl = document.getElementById("chips");
const modebarEl = document.getElementById("modebar");
const btnCover = document.getElementById("btn-cover");
const btnOpen = document.getElementById("btn-open");

const HINTS = {
  q: "説明を読んで、あてはまる単語をノートや紙に書こう。答え合わせと○×の記録は「解答」タブで。",
  a: "オレンジの単語は赤下敷きで消えるよ（下敷きがないときは「🟥 かくす」→ タップで表示）。合っていたら ○、ちがったら × を押して記録しよう。",
  r: "単語を見て、説明を言ってみよう。オレンジの説明は赤下敷きで消えるよ。言えたら ○、言えなかったら ×。",
  k: "単語ごとのくわしい説明。まちがえた単語や、説明があやふやな単語を読もう。",
};
const MODE_NAME = { q: "説明→単語（問題）", a: "説明→単語（解答）", r: "単語→説明", k: "解説" };
const FILTERS = [["all", "全ての問題"], ["below50", "正答率50%未満"], ["below50u", "50%未満＆未解答"], ["below67", "正答率66%未満"], ["unanswered", "未解答問題"]];
const FILTER_NAME = Object.fromEntries(FILTERS);
const GOOD_RATE = 0.5;

// ---------- 記録（本体と同じ形式） ----------
function getTracking() { try { return JSON.parse(localStorage.getItem(`shakai-tracking-v2-${currentUser}`)) || {}; } catch (e) { return {}; } }
function setTracking(d) { localStorage.setItem(`shakai-tracking-v2-${currentUser}`, JSON.stringify(d)); }
function getEvents() { try { return JSON.parse(localStorage.getItem(`shakai-events-v2-${currentUser}`)) || []; } catch (e) { return []; } }
function setEvents(evs) { localStorage.setItem(`shakai-events-v2-${currentUser}`, JSON.stringify(evs)); }
function getCursor() { return parseInt(localStorage.getItem(`shakai-cursor-v2-${currentUser}`) || "0", 10); }
function setCursor(i) { localStorage.setItem(`shakai-cursor-v2-${currentUser}`, String(i)); }
function encodeSyncKey(k) { return "k:" + k; }
function decodeSyncKey(raw) { const s = String(raw); return s.startsWith("k:") ? s.slice(2) : s; }

let UNIT_DATA = {};
function loadUnitData() { UNIT_DATA = currentUser ? (getTracking()[UNIT] || {}) : {}; }

function recordAnswer(key, isCorrect) {
  const tracking = getTracking();
  if (!tracking[UNIT]) tracking[UNIT] = {};
  if (!tracking[UNIT][key]) tracking[UNIT][key] = { attempts: 0, correct: 0 };
  tracking[UNIT][key].attempts++;
  if (isCorrect) tracking[UNIT][key].correct++;
  setTracking(tracking);
  UNIT_DATA = tracking[UNIT];
  const evs = getEvents();
  evs.push({ unitId: UNIT, key, date: new Date().toISOString(), correct: isCorrect ? 1 : 0 });
  if (evs.length > 5000) evs.splice(0, evs.length - 5000);
  setEvents(evs);
  flushSyncQueue();
}

async function flushSyncQueue() {
  if (!SHEETS_API_URL || !currentUser) return;
  const evs = getEvents();
  const cur = getCursor();
  if (cur >= evs.length) return;
  const batch = evs.slice(cur);
  try {
    const res = await fetch(SHEETS_API_URL, {
      method: "POST", mode: "cors", headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ user: currentUser, entries: batch.map(ev => ({ ...ev, key: encodeSyncKey(ev.key) })) }),
    });
    if (res.type === "opaque" || res.ok) setCursor(evs.length);
  } catch (e) { console.warn("flushSyncQueue failed (will retry):", e.message); }
}

// ほかの端末で付けた記録を取りこむ（この単元の分だけ・attempts の多い方を採用＝本体と同じ）
async function pullFromSheets() {
  if (!SHEETS_API_URL || !currentUser) return;
  await flushSyncQueue();
  try {
    const res = await fetch(SHEETS_API_URL + "?user=" + encodeURIComponent(currentUser), { method: "GET", mode: "cors" });
    if (!res.ok) return;
    const json = await res.json();
    if (json.status !== "ok" || !Array.isArray(json.entries)) return;
    const remote = {};
    for (const e of json.entries) {
      if (e.unitId !== UNIT) continue;
      const k = decodeSyncKey(e.key);
      if (!remote[k]) remote[k] = { attempts: 0, correct: 0 };
      remote[k].attempts++;
      if (e.correct) remote[k].correct++;
    }
    const tracking = getTracking();
    if (!tracking[UNIT]) tracking[UNIT] = {};
    let changed = false;
    for (const k in remote) {
      const loc = tracking[UNIT][k] || { attempts: 0, correct: 0 };
      if (remote[k].attempts > loc.attempts) { tracking[UNIT][k] = remote[k]; changed = true; }
    }
    if (changed) { setTracking(tracking); UNIT_DATA = tracking[UNIT]; render(); }
  } catch (e) { console.warn("pullFromSheets failed:", e.message); }
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") flushSyncQueue(); });
window.addEventListener("online", () => flushSyncQueue());

// そのタブで見る記録: 説明→単語（q・a）= q{n} / 単語→説明（r）= r{n} / 解説 = 両方の合計
function statOf(c, m) {
  const z = { attempts: 0, correct: 0 };
  const q = UNIT_DATA["q" + c.n] || z, r = UNIT_DATA["r" + c.n] || z;
  if (m === "r") return r;
  if (m === "k") return { attempts: q.attempts + r.attempts, correct: q.correct + r.correct };
  return q;
}
function matches(t, f) {
  if (f === "all") return true;
  if (!(t.attempts > 0)) return f === "unanswered" || f === "below50u";
  const rate = t.correct / t.attempts;
  if (f === "below50" || f === "below50u") return rate < 0.5;
  if (f === "below67") return rate < 0.66;
  return false;
}

// ---------- 表示 ----------
function esc(s) {
  return String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}
// {漢字|よみ} → <ruby>
function ruby(s) {
  return esc(s).replace(/\{([^|{}]+)\|([^|{}]+)\}/g, "<ruby>$1<rt>$2</rt></ruby>");
}
function plain(s) { return String(s).replace(/\{([^|{}]+)\|[^|{}]+\}/g, "$1"); }
// 解説の本文: 「　」の短いことば → マーカー／その単語そのもの → 太い色文字
function rich(s, c) {
  let h = esc(s).replace(/「([^「」]{1,16})」/g, '「<span class="mk">$1</span>」');
  if (c) {
    const core = plain(c.t).split(/[（、　]/)[0].replace(/^（.*?）/, "");
    if (core.length >= 2) h = h.split(core).join(`<b class="tw">${core}</b>`);
  }
  return h;
}

function badgeHTML(t) {
  if (!(t.attempts > 0)) return `<span class="rate none">未</span>`;
  const rate = t.correct / t.attempts;
  return `<span class="rate ${rate >= GOOD_RATE ? "good" : "low"}">${Math.round(rate * 100)}%</span><span class="tally">○${t.correct} ×${t.attempts - t.correct}</span>`;
}
function recHTML(c, dir) {
  return `<td class="rec"><button class="rec-btn ok" data-key="${dir}${c.n}" data-ok="1">○</button><button class="rec-btn ng" data-key="${dir}${c.n}" data-ok="0">×</button></td>`;
}

function rowHTML(c) {
  const no = `<td class="no"><span class="n">${c.n}</span><span class="st" data-st="${c.n}">${badgeHTML(statOf(c, mode))}</span></td>`;
  if (mode === "q") return `<tr>${no}<td class="desc">${esc(c.q)}</td><td class="term"><span class="blank"></span></td></tr>`;
  if (mode === "a") return `<tr>${no}<td class="desc">${esc(c.q)}</td><td class="term"><span class="ans">${ruby(c.t)}</span></td>${recHTML(c, "q")}</tr>`;
  return `<tr>${no}<td class="term">${ruby(c.t)}</td><td class="desc"><span class="ans">${esc(c.q)}</span></td>${recHTML(c, "r")}</tr>`;
}

function figHTML(c) {
  if (!c.img || !c.img.length) return "";
  // 図解（svg）は横いっぱい・写真や地図は2枚なら横ならび
  const pics = c.img.filter(g => !/\.svg$/.test(g.src)).length;
  return `<div class="kfigs">` + c.img.map(g =>
    `<figure class="kfig ${/\.svg$/.test(g.src) ? "dg" : (pics >= 2 ? "half" : "one")}"><img loading="lazy" src="${esc(g.src)}" alt="${esc(g.cap || "")}">
      <figcaption>${esc(g.cap || "")}${g.credit ? `<span class="credit">${esc(g.credit)}</span>` : ""}</figcaption></figure>`).join("") + `</div>`;
}

function kcardHTML(c) {
  return `<section class="kcard s${c.s}">
    <div class="kcard-head"><span class="kcard-no"><b>${c.n}</b></span><span class="kcard-term">${ruby(c.t)}</span><span class="kcard-st" data-st="${c.n}">${badgeHTML(statOf(c, "k"))}</span></div>
    <p class="kcard-q"><b>🃏 カードの問い</b>${esc(c.q)}</p>
    <p class="kcard-k"><b class="lbl">📖 せつめい</b>${rich(c.k, c)}</p>
    ${figHTML(c)}
    ${c.p ? `<p class="kcard-p"><b class="lbl">✅ ポイント</b>${rich(c.p)}</p>` : ""}
  </section>`;
}

function renderModebar(pool) {
  modebarEl.innerHTML = FILTERS.map(([id, name]) => {
    const n = pool.filter(c => matches(statOf(c, mode), id)).length;
    return `<button class="mode-btn${id === filter ? " active" : ""}" data-filter="${id}">${name}<span class="cnt">${n}</span></button>`;
  }).join("");
}

function render() {
  if (!DATA) return;
  document.querySelectorAll(".tab").forEach(t => t.classList.toggle("active", t.dataset.mode === mode));
  hintEl.textContent = HINTS[mode] + (currentUser ? "" : "　※○×を記録するには、社会アプリのトップで名前を選んでから開いてね。");
  const canCover = mode === "a" || mode === "r";
  btnCover.hidden = !canCover;
  btnOpen.hidden = !(canCover && cover);
  btnCover.classList.toggle("on", cover);
  btnCover.textContent = cover ? "🟥 かくし中（もどす）" : "🟥 かくす";
  listEl.className = "list mode-" + mode + (canCover && cover ? " cover" : "");

  chipsEl.innerHTML = [{ id: 0, name: "すべて" }].concat(DATA.sections).map(s =>
    `<button class="chip${s.id === sec ? " active" : ""}" data-sec="${s.id}">${s.id ? s.id + " " : ""}${esc(s.name)}</button>`).join("");

  const secs = DATA.sections.filter(s => !sec || s.id === sec);
  const pool = DATA.cards.filter(c => !sec || c.s === sec);
  renderModebar(pool);
  const shown = pool.filter(c => matches(statOf(c, mode), filter));
  let html = `<div id="print-head">2027重大ニュース　${MODE_NAME[mode]}${sec ? "　" + esc(secs[0].name) : ""}${filter !== "all" ? "　" + FILTER_NAME[filter] : ""}（${shown.length}語）</div>`;
  if (!shown.length) html += `<p class="empty">「${FILTER_NAME[filter]}」にあてはまる単語はありません。</p>`;
  for (const s of secs) {
    const cs = shown.filter(c => c.s === s.id);
    if (!cs.length) continue;
    html += `<h2 class="sec-title s${s.id}">${s.id}　${esc(s.name)}（${cs.length}語）</h2>`;
    html += mode === "k" ? cs.map(kcardHTML).join("") : `<table class="rows"><tbody>${cs.map(rowHTML).join("")}</tbody></table>`;
  }
  listEl.innerHTML = html;
}

document.querySelectorAll(".tab").forEach(t => t.addEventListener("click", () => {
  if (t.dataset.mode === mode) return;
  mode = t.dataset.mode;
  render();
  window.scrollTo({ top: 0 });
}));
chipsEl.addEventListener("click", e => {
  const b = e.target.closest(".chip");
  if (!b) return;
  sec = Number(b.dataset.sec);
  render();
  window.scrollTo({ top: 0 });
});
modebarEl.addEventListener("click", e => {
  const b = e.target.closest(".mode-btn");
  if (!b) return;
  filter = b.dataset.filter;
  render();
  window.scrollTo({ top: 0 });
});
btnCover.addEventListener("click", () => { cover = !cover; render(); });
btnOpen.addEventListener("click", () => listEl.querySelectorAll(".ans").forEach(a => a.classList.add("shown")));
listEl.addEventListener("click", e => {
  const rb = e.target.closest(".rec-btn");
  if (rb) {
    if (!currentUser) { alert("○×を記録するには、社会アプリのトップで名前を選んでから、もう一度開いてね。"); return; }
    const key = rb.dataset.key, n = Number(key.slice(1));
    recordAnswer(key, rb.dataset.ok === "1");
    // 行はその場に残す（絞り込み中でも消さない）。印と件数だけ更新
    const c = DATA.cards.find(x => x.n === n);
    const st = listEl.querySelector(`.st[data-st="${n}"]`);
    if (st) st.innerHTML = badgeHTML(statOf(c, mode));
    const tr = rb.closest("tr");
    tr.classList.remove("just-ok", "just-ng");
    tr.classList.add(rb.dataset.ok === "1" ? "just-ok" : "just-ng");
    renderModebar(DATA.cards.filter(x => !sec || x.s === sec));
    return;
  }
  if (!listEl.classList.contains("cover")) return;
  const a = e.target.closest(".ans");
  if (a) a.classList.toggle("shown");
});
document.getElementById("btn-print").addEventListener("click", () => window.print());

loadUnitData();
fetch("news-data.json?v=2")
  .then(r => r.json())
  .then(d => { DATA = d; render(); pullFromSheets(); })
  .catch(() => { hintEl.textContent = "データを読み込めませんでした"; });
