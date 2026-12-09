// 2027重大ニュース（時事用語 一問一答）
//   q = 説明→単語（問題・答えらんは空らん） / a = 解答（単語がオレンジ＝赤下敷きで消える）
//   r = 単語→説明（説明がオレンジ）        / k = 解説
// データ news-data.json: cards[{n, s(シート), t(単語・{漢字|よみ} でふりがな), q(説明), k(解説), p(ポイント)}]
let DATA = null;
let mode = "q";
let sec = 0;        // 0 = すべて
let cover = false;  // 赤シートのかわりに隠す

const listEl = document.getElementById("list");
const hintEl = document.getElementById("hint");
const chipsEl = document.getElementById("chips");
const btnCover = document.getElementById("btn-cover");
const btnOpen = document.getElementById("btn-open");

const HINTS = {
  q: "説明を読んで、あてはまる単語をノートや紙に書こう。答えは「解答」タブで。",
  a: "オレンジの単語は赤下敷きで消えるよ。下敷きがないときは「🟥 かくす」→ タップで1つずつ表示。",
  r: "単語を見て、説明を言ってみよう。オレンジの説明は赤下敷きで消えるよ（「🟥 かくす」でも隠せる）。",
  k: "単語ごとのくわしい説明。まちがえた単語や、説明があやふやな単語を読もう。",
};
const MODE_NAME = { q: "説明→単語（問題）", a: "説明→単語（解答）", r: "単語→説明", k: "解説" };

function esc(s) {
  return String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}
// {漢字|よみ} → <ruby>
function ruby(s) {
  return esc(s).replace(/\{([^|{}]+)\|([^|{}]+)\}/g, "<ruby>$1<rt>$2</rt></ruby>");
}

function cardsOf(sid) { return DATA.cards.filter(c => c.s === sid); }

function rowHTML(c) {
  const no = `<td class="no">${c.n}</td>`;
  if (mode === "q") return `<tr>${no}<td class="desc">${esc(c.q)}</td><td class="term"><span class="blank"></span></td></tr>`;
  if (mode === "a") return `<tr>${no}<td class="desc">${esc(c.q)}</td><td class="term"><span class="ans">${ruby(c.t)}</span></td></tr>`;
  return `<tr>${no}<td class="term">${ruby(c.t)}</td><td class="desc"><span class="ans">${esc(c.q)}</span></td></tr>`;
}

function kcardHTML(c) {
  return `<section class="kcard">
    <div class="kcard-head"><span class="kcard-no">${c.n}</span><span class="kcard-term">${ruby(c.t)}</span></div>
    <p class="kcard-q"><b>カード</b>${esc(c.q)}</p>
    <p class="kcard-k">${esc(c.k)}</p>
    ${c.p ? `<p class="kcard-p"><b>ポイント</b>${esc(c.p)}</p>` : ""}
  </section>`;
}

function render() {
  if (!DATA) return;
  document.querySelectorAll(".tab").forEach(t => t.classList.toggle("active", t.dataset.mode === mode));
  hintEl.textContent = HINTS[mode];
  const canCover = mode === "a" || mode === "r";
  btnCover.hidden = !canCover;
  btnOpen.hidden = !(canCover && cover);
  btnCover.classList.toggle("on", cover);
  btnCover.textContent = cover ? "🟥 かくし中（もどす）" : "🟥 かくす";
  listEl.className = "list mode-" + mode + (canCover && cover ? " cover" : "");

  chipsEl.innerHTML = [{ id: 0, name: "すべて" }].concat(DATA.sections).map(s =>
    `<button class="chip${s.id === sec ? " active" : ""}" data-sec="${s.id}">${s.id ? s.id + " " : ""}${esc(s.name)}</button>`).join("");

  const secs = DATA.sections.filter(s => !sec || s.id === sec);
  const total = secs.reduce((a, s) => a + cardsOf(s.id).length, 0);
  let html = `<div id="print-head">2027重大ニュース　${MODE_NAME[mode]}${sec ? "　" + esc(secs[0].name) : ""}（${total}語）</div>`;
  for (const s of secs) {
    const cs = cardsOf(s.id);
    html += `<h2 class="sec-title">${s.id}　${esc(s.name)}（${cs[0].n}〜${cs[cs.length - 1].n}）</h2>`;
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
btnCover.addEventListener("click", () => { cover = !cover; render(); });
btnOpen.addEventListener("click", () => listEl.querySelectorAll(".ans").forEach(a => a.classList.add("shown")));
listEl.addEventListener("click", e => {
  if (!listEl.classList.contains("cover")) return;
  const a = e.target.closest(".ans");
  if (a) a.classList.toggle("shown");
});
document.getElementById("btn-print").addEventListener("click", () => window.print());

fetch("news-data.json?v=1")
  .then(r => r.json())
  .then(d => { DATA = d; render(); })
  .catch(() => { hintEl.textContent = "データを読み込めませんでした"; });
