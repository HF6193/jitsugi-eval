"use strict";

// 実技試験評価アプリ
// - データはこの端末の localStorage にのみ保存する（外部通信なし。index.html の CSP で禁止済み）
// - 結果はCSVで書き出し、AirDrop等で集約する

const APP_VERSION = "v44";
const BASE_KEY = "jitsugi-eval-v1";
// 消去・復元・メモを守る（v43・v44）：消去と復元は、この画面で見えている内容が最新のときだけ行う（upToDate）。合わせられなかったメモは
// 「保存していないメモ」から見直せる（このタブを閉じるまで）。保存データを読めない間は、設定の退避・復元だけを使える。新しい版が届いたら「開き直す」を出す。
// 残る制約：2つの画面がまったく同時に保存したときは、後の保存が残る。
// 2つの画面（タブ）で開いたとき（v42）：別の画面が保存したら読み直して、いつも同じ中身を出す。読み直す前に入力したときは、
// ほかの学生の入力なら両方残し、同じ所の入力なら保存せずに知らせる（黙って上書きしない）。takeOthers・syncFromOthers。1つの画面だけなら動きは変わらない。
// 長押し＋ドラッグの並べ替え（v41）：学生一覧（全員の表示と「並べ替え・欠席・移動」）で、行を長押ししてから動かすと順番が入れ替わる。setupDragReorder。
// ブース移動・未評価に戻す（v40）：「学生を追加」で他のブースから移ってきた学生に元の教員名を付ける。元のiPadでは「他ブースへ」で人数から外す。書き出しの「移動元の教員」列で集約ツールが自動採用する。
// 評価中（確定前）の入力は「入力を取り消して未評価に戻す」で消せる。
// 学年の切り替え（v39）：両学年を担当する教員のiPadで、名簿・評価・チェックリスト・教員名を学年ごとに別々に保存する。
// 1年生は従来の保存場所（main）をそのまま使う。2年生は新しい保存場所（g2）。
// v33までの検討用（review1・review2）に残っているデータは使わず、消しもしない。
const SLOT_KEY = "jitsugi-eval-slot";
const SLOTS = { main: "1年生", g2: "2年生" };
let slot = readSlot();

function readSlot() {
  try {
    const v = localStorage.getItem(SLOT_KEY);
    return SLOTS[v] ? v : "main";
  } catch {
    return "main";
  }
}

function storeKey(sl = slot) {
  return sl === "main" ? BASE_KEY : `${BASE_KEY}:${sl}`;
}
// 「データを消去」した時刻の印。別の画面での消去と、保存場所が空になっただけのとき（手元を残す）を見分ける
function wipeKey() { return storeKey() + "-wiped"; }
const app = document.getElementById("app");
const dlg = document.getElementById("dlg");

// ---------- 状態 ----------

// 名簿の時間帯：名簿CSVの「午前」「午後」だけの行から下の学生をその時間帯とし、一覧に見出しを出す
// （保存データの読み込み時の検証で使うため、load() より前に定義する）
const SESSIONS = ["午前", "午後"];

function blankState() {
  return {
    teacher: "",
    checklist: null, // null のときは checklist.js の既定を使う
    students: [], // { id, name, session?: "午前"|"午後", absent?, moved?（他ブースへ）, from?（移動元の教員名） }
    evals: {}, // studentId -> { checked: {itemId: true}, measures: {itemId: cm}, memo, status, updatedAt, finalizedAt, revised }
  };
}

let loadError = "";
let persistence = { ok: true, at: null, error: "" };
let seenRaw = null, seenWipe = null; // この画面が最後に読み書きした保存内容と、消去の印（別の画面が変えたかを、これと比べて見分ける）
let state = load();
let observedSignature = dataSignature();
let view = { name: "home", studentId: null };
let homeFilter = "all";
let rosterEdit = false; // 一覧の「並べ替え・欠席・移動」モード

function load() {
  try {
    const raw = localStorage.getItem(storeKey());
    seenRaw = raw;
    seenWipe = localStorage.getItem(wipeKey());
    if (raw) return parseSaved(raw);
  } catch (e) {
    console.error(e);
    loadError = "保存データを読み込めません。元データを保護しています。設定からバックアップを復元してください。";
  }
  return blankState();
}

function parseSaved(raw) {
  const loaded = Object.assign(blankState(), JSON.parse(raw));
  validateState(loaded);
  // 旧版には評価ごとの教員名がないため、現在の登録名を引き継ぐ。
  for (const ev of Object.values(loaded.evals)) if (!ev.teacher) ev.teacher = loaded.teacher;
  return loaded;
}

// 別の画面が変えたか（保存場所が空になっただけで、消去の印がなければ、変えたとは見ない）
function changedElsewhere() {
  const raw = localStorage.getItem(storeKey());
  if (raw !== null) return raw !== seenRaw;
  const wiped = localStorage.getItem(wipeKey());
  return seenRaw !== null && !!wiped && wiped !== seenWipe; // 印まで消えているのは、保存場所が丸ごと空になったとき（手元を残す）
}

// 保存場所が、消去していないのに空になったか
function vanished() {
  return seenRaw !== null && localStorage.getItem(storeKey()) === null && !changedElsewhere();
}

// 消去・復元をしてよいか：この画面で見えていた内容（shown）が、保存されている最新のものか。違えば読み直して知らせる
function upToDate(what, shown) {
  let raw;
  try {
    raw = localStorage.getItem(storeKey());
    if (!changedElsewhere() && (raw === null || raw === shown)) return true;
  } catch (e) {
    alert(`${what}していません：端末の保存内容を読めません。開き直してから、もう一度操作してください。\n${e.message}`);
    return false;
  }
  let msg;
  if (!loadError && !persistence.ok) msg = "別の画面にも入力があります。設定からバックアップを保存し、この画面を開き直してください。"; // 読み直すと、保存できていない入力が消える
  else {
    try { reloadSaved(); msg = raw === null ? "別の画面で、すでに消去されています。" : "別の画面で入力がありました。最新の内容に読み直しました。確かめて、もう一度操作してください。"; }
    catch (e) { msg = "別の画面で変わった内容を読めません。開き直してください。\n" + e.message; }
  }
  alert(`${what}していません：${msg}`);
  return false;
}

// 別の画面の保存を取り込む。この画面で変えたのが「いま採点している学生1人の入力」だけで、別の画面がその学生も
// 採点基準も変えていなければ、両方を残して true。それ以外は何も変えずに false。
function takeOthers() {
  const raw = localStorage.getItem(storeKey());
  if (raw === null || view.name !== "eval") return false;
  const id = view.studentId, theirs = parseSaved(raw), base = seenRaw ? parseSaved(seenRaw) : blankState();
  const used = (d) => Object.entries(d.evals).filter(([, e]) => e.status !== "none");
  const rest = (d) => JSON.stringify([d.teacher, d.checklist, d.students, used(d).filter(([k]) => k !== id)]);
  const mine = (d) => JSON.stringify([d.checklist, d.students.find((x) => x.id === id), used(d).filter(([k]) => k === id)]);
  if (rest(state) !== rest(base) || mine(theirs) !== mine(base)) return false;
  const ev = state.evals[id], { viewMode } = state;
  for (const k of Object.keys(state)) delete state[k];
  Object.assign(state, theirs);
  observedSignature = dataSignature();
  if (viewMode) state.viewMode = viewMode;
  if (ev) state.evals[id] = ev; else delete state.evals[id];
  return true;
}

// 保存されている最新の内容に読み直して、描き直す
function reloadSaved() {
  const raw = localStorage.getItem(storeKey());
  state = raw === null ? blankState() : parseSaved(raw); // 読めなければ例外（手元は変えない）
  loadError = "";
  seenRaw = raw;
  const wiped = localStorage.getItem(wipeKey());
  if (raw === null && wiped !== seenWipe) clearLostMemos();
  seenWipe = wiped;
  observedSignature = dataSignature();
  persistence = { ok: true, at: state.savedAt, error: "" };
  const st = state.students.find((x) => x.id === view.studentId);
  if (view.name === "eval" && (!st || isOut(st))) view = { name: "home", studentId: null }; // 別の画面で、欠席・他ブースへ・消去にした
  const y = window.scrollY;
  render();
  window.scrollTo(0, y);
}

// 別の画面の保存を、手が空いているときに取り込む（入力中・確認の窓・並べ替えの途中・未保存の入力があるときは触らない）
function syncFromOthers() {
  if (drag || dlg.open) return;
  if (loadError) { // 読めない間は入力を受け付けていないので、別の画面で直ったらそのまま読み直してよい
    try { if (localStorage.getItem(storeKey()) !== seenRaw) reloadSaved(); } catch (e) { console.error(e); }
    return;
  }
  if (!persistence.ok) return;
  try {
    if (vanished()) { persistence = { ok: false, error: "端末の保存内容が消えています。「再保存」を押してください。" }; return updateSaveBadge(); }
  } catch (e) { return console.error(e); }
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "")) return;
  const name = app.querySelector("#s-teacher");
  if (name && name.value !== state.teacher) return;
  try { if (changedElsewhere()) reloadSaved(); }
  catch (e) { console.error(e); } // 読めないときは、手元のまま続ける（保存のときに知らせる）
}

const STALE = "別の画面でも入力があったため、いまの操作は保存していません。最新の内容に読み直しました。";

function save(quiet = false) {
  if (loadError) { persistence = { ok: false, error: loadError }; updateSaveBadge(); return false; }
  try {
    if (changedElsewhere() && !takeOthers()) {
      if (!persistence.ok) { // 保存できていない入力がたまっている：読み直すと消えるので、手元を残す
        const error = "別の画面の入力と合わせられません。設定からバックアップを保存してから、開き直してください。";
        if (persistence.error !== error) alert(error);
        persistence = { ok: false, error };
        updateSaveBadge();
        return false;
      }
      reloadSaved();
      if (!quiet) alert(STALE + "\n確かめて、もう一度操作してください。");
      return false;
    }
  } catch (e) { return saveFailed(e); }
  const signature = dataSignature();
  if (signature !== observedSignature) {
    state.dataRevision = (state.dataRevision || 0) + 1;
    observedSignature = signature;
  }
  const at = new Date().toISOString();
  try {
    const raw = JSON.stringify({ ...state, savedAt: at });
    localStorage.setItem(storeKey(), raw);
    seenRaw = raw;
    seenWipe = localStorage.getItem(wipeKey());
    state.savedAt = at;
    persistence = { ok: true, at, error: "" };
    updateSaveBadge();
    return true;
  } catch (e) {
    return saveFailed(e);
  }
}

function saveFailed(e) {
  const wasOK = persistence.ok;
  persistence = { ok: false, error: "保存できません。再保存するか、設定からバックアップを保存してください。" };
  updateSaveBadge();
  if (wasOK) alert(persistence.error + "\n" + e.message);
  return false;
}

function switchSlot(next) {
  if (!SLOTS[next] || next === slot) return;
  if (!loadError && !save()) return;
  slot = next;
  try { localStorage.setItem(SLOT_KEY, slot); } catch {}
  loadError = "";
  state = load();
  observedSignature = dataSignature();
  persistence = { ok: !loadError, at: state.savedAt, error: loadError };
  rosterEdit = false;
  go(state.teacher || state.students.length ? "home" : "settings");
}

// 学年ごとの中身（評価者・チェックリストの版・人数）を見るだけ
function peekSlot(sl) {
  try {
    const d = sl === slot ? state : JSON.parse(localStorage.getItem(storeKey(sl)) || "null");
    if (!d || (!d.teacher && !(d.students || []).length && !d.checklist)) return "未設定（教員名・チェックリスト・名簿を入れてください）";
    const n = (d.students || []).length, done = Object.values(d.evals || {}).filter((e) => e.status === "final").length;
    return `評価者 ${d.teacher || "未設定"}／${d.checklist ? "版 " + d.checklist.version : "チェックリスト未読み込み"}／学生 ${n} 名（確定 ${done} 名）`;
  } catch {
    return "読み込めません";
  }
}

// どの学年のデータを開いているかを、画面のいちばん上に常に出す
function slotBanner() {
  return `<div class="slot-banner"><span class="grade-mark">${esc(SLOTS[slot])}</span><b>${esc(SLOTS[slot])}の試験</b>として採点します<span class="slot-banner-note">学年の切り替えは「設定」から</span></div>`;
}

function checklist() {
  return withIds(state.checklist || window.DEFAULT_CHECKLIST || { title: "", passLine: 60, groups: [] });
}

function hasChecklist() {
  return checklist().groups.length > 0;
}

// 試験名・合格点はチェックリストCSVで一括して決める（各教員は変更できない）
function examTitle() {
  return checklist().title || "実技試験";
}

function passLine() {
  return checklist().passLine ?? 60;
}

// チェックリストの版：内容から計算する短い識別子（同じ内容なら同じ値になる）
function checklistVersion(rows) {
  const text = rows.map((r) => {
    const a = [...r];
    while (a.length && a[a.length - 1] === "") a.pop();
    return a.join("\t");
  }).join("\n");
  let h = 0x811c9dc5;
  for (const ch of text) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).toUpperCase().padStart(8, "0").slice(0, 6);
}

// 各項目に安定したIDを振る（g{群番号}-{項目番号}）
function withIds(cl) {
  return {
    ...cl,
    groups: cl.groups.map((g, gi) => ({
      ...g,
      id: "g" + (gi + 1),
      items: g.items.map((it, ii) => ({ ...it, id: `g${gi + 1}-${ii + 1}` })),
    })),
  };
}

function isCaution(it) {
  return it.points === "注意";
}

// 入力が必要な項目か：測定（cm。measure = [{ min: 1, points: 20 }, ...]）または択一（区分を選ぶ。choices = [{ label, points }, ...]）
function isMeasure(it) {
  return Array.isArray(it.measure) || Array.isArray(it.choices);
}
// 択一（例：1.9cm以下／2.0〜2.9cm／3.0cm以上 から1つ選ぶ）。選んだ区分の文言をそのまま保存する
function isChoice(it) {
  return Array.isArray(it.choices);
}
// その項目の入力値として正しいか（測定は0〜5の0.1刻み、択一は選択肢のどれか）
function validValue(it, v) {
  if (isChoice(it)) return typeof v === "string" && it.choices.some((c) => c.label === v);
  return validMeasure(v);
}

function measureDeduction(it, v) {
  if (isChoice(it)) return it.choices.find((c) => c.label === v)?.points ?? 0;
  let p = 0;
  for (const s of it.measure) if (v >= s.min) p = Math.max(p, s.points);
  return p;
}

function measureGuide(it) {
  if (isChoice(it)) return it.choices.map((c) => `${c.label} ${c.points ? `−${c.points}` : "0"}`).join("／");
  return it.measure.map((s) => `${s.min}cm以上 −${s.points}`).join("／");
}

function maxPoints(it) {
  if (isChoice(it)) return Math.max(0, ...it.choices.map((c) => c.points));
  if (isMeasure(it)) return Math.max(0, ...it.measure.map((s) => s.points));
  return typeof it.points === "number" ? it.points : 0;
}

// その項目ひとつで不合格になる減点か
function isCritical(it) {
  const group = checklist().groups.find(g => g.items.some(x => x.id === it.id));
  return Math.min(maxPoints(it), group?.max ?? 100) > 100 - passLine();
}

// ---------- 採点 ----------

function scoreOf(ev) {
  const cl = checklist();
  const checked = (ev && ev.checked) || {};
  const measures = (ev && ev.measures) || {};
  let total = 0;
  const byGroup = {};
  const cautions = [];
  const deductions = [];
  const unmeasured = [];
  for (const g of cl.groups) {
    let sum = 0;
    const labels = [];
    for (const it of g.items) {
      if (isMeasure(it)) {
        const v = measures[it.id];
        if (!validValue(it, v)) { unmeasured.push(it.label); continue; }
        const p = measureDeduction(it, v);
        if (p) { sum += p; labels.push(`${it.label} ${fmtMeasure(v)}(−${p})`); }
        continue;
      }
      if (!checked[it.id]) continue;
      if (isCaution(it)) cautions.push(it.label);
      else {
        sum += it.points;
        labels.push(`${it.label}(−${it.points})`);
      }
    }
    const d = Math.min(sum, g.max);
    if (labels.length) deductions.push(`${g.name} −${d}${sum > g.max ? `（上限${g.max}を適用）` : ""}：${labels.join("、")}`);
    byGroup[g.id] = d;
    total += d;
  }
  const score = Math.max(0, 100 - total);
  return { total, score, pass: score >= passLine(), byGroup, cautions, deductions, unmeasured };
}

function getEval(id) {
  if (!state.evals[id]) {
    state.evals[id] = { checked: {}, measures: {}, memo: "", status: "none", updatedAt: null, finalizedAt: null, revised: 0, teacher: state.teacher, history: [] };
  }
  return state.evals[id];
}

function touch(ev, quiet = false) {
  if (ev.status === "none") { ev.status = "draft"; ev.teacher = state.teacher; ev.startedAt = new Date().toISOString(); } // startedAt：採点をやり直したかを見分ける印
  ev.updatedAt = new Date().toISOString();
  return save(quiet);
}

// メモを保存する。同じ学生が別の画面で変わっていたときも、書いた文は消さない
function saveMemo(id, ev, text) {
  const before = ev.memo || "", was = ev.status, born = ev.startedAt, who = (d) => JSON.stringify([d.checklist, d.students.find((x) => x.id === id)?.name]), same = who(state);
  ev.memo = text;
  if (touch(ev, true) || !persistence.ok) return;
  const now = state.students.some((x) => x.id === id && !isOut(x)) ? getEval(id) : null; // 読み直した後の評価
  // 別の画面で、名簿や試験が替わった・評価を消した・確定したときは、そこへ書かずに文だけを知らせる
  if (!now || now.status === "final" || same !== who(state) || (was !== "none" && (now.status === "none" || now.startedAt !== born))) return loseMemo(id, text);
  const theirs = now.memo || "";
  if (theirs === before || theirs === text) now.memo = text;
  else if (text.startsWith(before)) now.memo = [theirs, text.slice(before.length)].filter(Boolean).join("\n"); // 相手の直しを生かし、ここで書き足した分だけを足す
  else { render(); return loseMemo(id, text); } // どちらも前の文を書き換えた：相手の文を残し、こちらの文は見直せるようにする
  touch(now);
  render();
  const box = app.querySelector("#memo");
  if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
}

// 保存しなかったメモ。このタブを閉じるまで、見直して写せる
function lostMemos() { try { return JSON.parse(sessionStorage.getItem(storeKey() + "-memos")) || []; } catch { return []; } }
function clearLostMemos() { try { sessionStorage.removeItem(storeKey() + "-memos"); } catch {} }
function loseMemo(id, text) {
  let kept = false;
  if (text.trim()) try { sessionStorage.setItem(storeKey() + "-memos", JSON.stringify([...lostMemos(), { id, text }].slice(-20))); kept = true; } catch {}
  updateSaveBadge();
  alert(STALE + `\n保存していないメモ：${text}${kept ? "\n（後からも、画面の「保存していないメモ」で見られます）" : ""}`);
}
async function showLostMemos() {
  const name = (id) => state.students.find((x) => x.id === id)?.name || "";
  const del = await openDialog(`
    <h2>保存していないメモ</h2>
    <div class="dlg-body form">${lostMemos().map((m) => `<p><b>${esc(m.id)} ${esc(name(m.id))}</b></p><textarea rows="3" readonly>${esc(m.text)}</textarea>`).join("")}</div>
    <div class="dlg-actions"><button class="btn" data-dlg="cancel">閉じる</button><button class="btn" data-dlg="ok">一覧から消す</button></div>`, () => true);
  if (del) { clearLostMemos(); updateSaveBadge(); }
}

// ---------- ユーティリティ ----------

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function fmtDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function isStandalone() {
  return window.navigator.standalone === true || window.matchMedia("(display-mode: standalone)").matches;
}

// CSV 解析（引用符・改行・BOM 対応）
function parseCSV(text) {
  text = text.replace(/^\uFEFF/, "");
  const rows = [];
  let row = [], cur = "", quoted = false, closed = false, line = 1, start = 1;
  const field = () => { row.push(cur.trim()); cur = ""; closed = false; };
  const record = () => { field(); if(row.some(v=>v!=="")) { Object.defineProperty(row,"sourceLine",{value:start}); rows.push(row); } row=[]; };
  for (let i=0;i<text.length;i++) {
    const c=text[i];
    if (quoted) {
      if(c==='"') { if(text[i+1]==='"') {cur+='"';i++;} else {quoted=false;closed=true;} }
      else {cur+=c;if(c==='\n')line++;}
    } else if(c==='"') {
      if(cur.trim() || closed) throw new Error(`${line}行目：引用符の位置が不正です。`);
      cur="";quoted=true;
    } else if(c===',') field();
    else if(c==='\n' || c==='\r') {
      if(c==='\r' && text[i+1]==='\n')i++;
      record();line++;start=line;
    } else {
      if(closed && c.trim()) throw new Error(`${line}行目：引用符の後に不要な文字があります。`);
      if(!closed)cur+=c;
    }
  }
  if(quoted)throw new Error(`${start}行目：引用符が閉じていません。`);
  if(cur!=="" || row.length || closed)record();
  return rows;
}

function toCSV(rows) {
  return "﻿" + rows.map((r) => r.map((v) => {
    const s = String(v ?? "");
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(",")).join("\r\n") + "\r\n";
}

// Excel(Mac/Win)の「CSV」は Shift_JIS のことが多いので、UTF-8で読めなければ Shift_JIS で読む
async function readTextFile(file) {
  const buf = await file.arrayBuffer();
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder("shift_jis").decode(buf);
  }
}

function pickFile(accept) {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.hidden = true;
    const finish = (file) => { input.remove(); resolve(file); };
    input.onchange = () => finish(input.files[0] || null);
    input.addEventListener("cancel", () => finish(null), { once: true });
    document.body.appendChild(input);
    input.click();
  });
}

// iPad では共有シート（AirDrop等）を開き、それ以外ではダウンロード
async function shareFile(name, content, type) {
  const file = new File([content], name, { type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return { status: "shared" };
    } catch (e) {
      if (e.name === "AbortError") return { status: "cancelled" };
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return { status: "download" };
}

// ---------- ダイアログ ----------

function openDialog(html, onSubmit) {
  dlg.innerHTML = html;
  dlg.showModal();
  return new Promise((resolve) => {
    dlg.onclick = (e) => {
      const btn = e.target.closest("[data-dlg]");
      if (!btn) return;
      const act = btn.dataset.dlg;
      if (act === "cancel") { dlg.close(); resolve(null); return; }
      const result = onSubmit ? onSubmit(act) : act;
      if (result === false) return; // 入力不備
      dlg.close();
      resolve(result);
    };
  });
}

function confirmDialog(title, body, okLabel = "OK", danger = false) {
  return openDialog(`
    <h2>${esc(title)}</h2>
    <div class="dlg-body">${body}</div>
    <div class="dlg-actions">
      <button class="btn" data-dlg="cancel">キャンセル</button>
      <button class="btn ${danger ? "danger" : "primary"}" data-dlg="ok">${esc(okLabel)}</button>
    </div>`).then((r) => r === "ok");
}

// 保存・復元は採点データを変換せず、旧版の項目IDを保持する。
// 名簿の時間帯（SESSIONS は先頭で定義）
function sessionRank(s) { return SESSIONS.indexOf(s.session) + 1; }
function hasSessions() { return state.students.some((s) => s.session); }
// 並べ替えた学生は、移動先の前の学生（先頭なら次の学生）と同じ時間帯にする
function adoptSession(i) {
  if (!hasSessions()) return;
  const s = state.students[i], near = state.students[i - 1] || state.students[i + 1];
  if (near?.session) s.session = near.session; else delete s.session;
}
function sessionSummary() {
  if (!hasSessions()) return "";
  return "（" + SESSIONS.map((t) => [t, state.students.filter((s) => s.session === t).length]).filter(([, n]) => n).map(([t, n]) => `${t} ${n}`).join("・") + "）";
}

function validId(id) {
  return typeof id === "string" && !!id.trim() && !["__proto__", "constructor", "prototype"].includes(id);
}
function validMeasure(v) { return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 5 && Math.abs(v * 10 - Math.round(v * 10)) < 1e-8; }
function plainObject(v) { return v !== null && typeof v === "object" && !Array.isArray(v); }
function validateChecklist(cl) {
  if (!plainObject(cl) || typeof cl.title !== "string" || !Number.isFinite(cl.passLine) || cl.passLine < 0 || cl.passLine > 100 || !Array.isArray(cl.groups) || !cl.groups.length) throw new Error("チェックリストの試験名・合格点・項目群が不正です。");
  const seen = new Set();
  for (const g of cl.groups) {
    if (!plainObject(g) || typeof g.name !== "string" || !g.name.trim() || typeof g.category !== "string" || !Number.isFinite(g.max) || g.max < 0 || g.max > 100 || !Array.isArray(g.items) || !g.items.length) throw new Error("項目群の名称・減点上限・内容が不正です。");
    const key = JSON.stringify([g.category, g.name]);
    if (seen.has(key)) throw new Error(`項目群が離れた行に重複しています：${g.name}`);
    seen.add(key);
    if (g.images && (!Array.isArray(g.images) || g.images.some(src => typeof src !== "string" || !/^img\/[\w.-]+\.(svg|png|jpe?g|webp)$/i.test(src)))) throw new Error("補足画像の指定が不正です。");
    for (const it of g.items) {
      if (!plainObject(it) || typeof it.label !== "string" || !it.label.trim()) throw new Error("チェック内容が空欄です。");
      if (Array.isArray(it.choices)) {
        const labels = new Set();
        if (!it.choices.length) throw new Error("択一の選択肢がありません。");
        for (const c of it.choices) {
          if (!plainObject(c) || typeof c.label !== "string" || !c.label.trim() || labels.has(c.label) || !Number.isFinite(c.points) || c.points < 0 || c.points > 100) throw new Error(`択一の選択肢が不正です：${it.label}`);
          labels.add(c.label);
        }
      } else if (Array.isArray(it.measure)) {
        const mins = new Set();
        if (!it.measure.length) throw new Error("測定基準がありません。");
        let last = -1;
        for (const rule of it.measure) {
          if (!validMeasure(rule.min) || !Number.isFinite(rule.points) || rule.points < 0 || rule.points > 100 || mins.has(rule.min) || rule.points < last) throw new Error(`測定基準が不正です：${it.label}`);
          mins.add(rule.min); last = rule.points;
        }
      } else if (it.points !== "注意" && (!Number.isFinite(it.points) || it.points < 0 || it.points > 100)) throw new Error(`減点は0〜100の数値または「注意」にしてください：${it.label}`);
    }
  }
}
function validateState(d) {
  if (!plainObject(d) || typeof d.teacher !== "string" || !Array.isArray(d.students) || !plainObject(d.evals)) throw new Error("保存データの形式が不正です。");
  if (d.checklist) validateChecklist(d.checklist);
  const ids = new Set();
  for (const st of d.students) {
    if (!plainObject(st) || !validId(st.id) || typeof st.name !== "string" || ids.has(st.id) || (st.absent !== undefined && typeof st.absent !== "boolean") || (st.moved !== undefined && typeof st.moved !== "boolean") || (st.from !== undefined && (typeof st.from !== "string" || !st.from.trim() || st.from.length > 40)) || (st.session !== undefined && !SESSIONS.includes(st.session))) throw new Error("名簿の学籍番号・氏名・重複を確認してください。");
    ids.add(st.id);
  }
  const items = new Map(withIds(d.checklist || {groups:[]}).groups.flatMap(g => g.items.map(it => [it.id,it])));
  function snapshot(v) {
    if (!plainObject(v) || !plainObject(v.checked) || (v.measures != null && !plainObject(v.measures)) || (v.memo != null && typeof v.memo !== "string")) throw new Error("評価内容の形式が不正です。");
    for (const [id, checked] of Object.entries(v.checked)) if (!items.has(id) || typeof checked !== "boolean" || isMeasure(items.get(id))) throw new Error("減点項目がチェックリストと一致しません。");
    for (const [id, value] of Object.entries(v.measures || {})) if (!items.has(id) || !isMeasure(items.get(id)) || !validValue(items.get(id), value)) throw new Error("測定値が不正です。");
  }
  for (const [id, ev] of Object.entries(d.evals)) {
    if (!ids.has(id) || !["none","draft","final"].includes(ev?.status)) throw new Error("評価と名簿の対応が不正です。");
    snapshot(ev);
    if (ev.teacher != null && typeof ev.teacher !== "string") throw new Error("評価者が不正です。");
    if (ev.revisionBase) snapshot(ev.revisionBase);
    if (ev.history != null) {
      if (!Array.isArray(ev.history)) throw new Error("修正履歴が不正です。");
      for (const h of ev.history) {
        if (!plainObject(h) || typeof h.at !== "string" || typeof h.editor !== "string") throw new Error("履歴の日付・評価者が不正です。");
        snapshot(h.after); if (h.before) snapshot(h.before);
      }
    }
  }
  if (d.dataRevision != null && (!Number.isSafeInteger(d.dataRevision) || d.dataRevision < 0)) throw new Error("保存番号が不正です。");
}
function dataSignature() {
  return JSON.stringify([state.teacher,state.checklist,state.students,Object.fromEntries(Object.entries(state.evals).filter(([,e])=>e.status!=="none"))]);
}
function saveStatusHTML() {
  const n = lostMemos().length;
  return saveStateHTML() + (n ? `<button class="btn small" data-lost-memos>保存していないメモ ${n}件</button>` : "");
}
function saveStateHTML() {
  if (loadError) return `<div class="warn-text">${esc(loadError)}</div>`;
  if (view.name === "eval") return `<span class="${persistence.ok ? "muted" : "warn-text"}">${persistence.ok ? "保存済み" : "未保存：端末への保存に失敗しています"}</span>${persistence.ok ? "" : '<button class="btn small" data-retry-save>再保存</button>'}`;
  const last = view.name === "home" ? state.lastExport : null;
  const changed = last && last.revision !== (state.dataRevision || 0);
  return `<span class="${persistence.ok ? "muted" : "warn-text"}">${persistence.ok ? (state.savedAt ? `保存済み ${fmtDate(state.savedAt)}` : "入力すると自動保存します") : "未保存：端末への保存に失敗しています"}</span>
    ${persistence.ok ? "" : '<button class="btn small" data-retry-save>再保存</button>'}
    ${view.name !== "home" ? "" : `<span class="${changed ? "warn-text" : "muted"}">${last ? (changed ? "書き出し後の変更あり：再書き出しが必要" : `書き出し操作 ${fmtDate(last.at)}（受領はMac側で確認）`) : "結果CSV：未書き出し"}</span>`}`;
}
function updateSaveBadge() {
  document.querySelectorAll("[data-save-status]").forEach(el=>{el.innerHTML=saveStatusHTML();});
  document.querySelectorAll("[data-retry-save]").forEach(el=>{el.onclick=()=>{save();render();};});
}
function evaluationSnapshot(ev) {
  return JSON.parse(JSON.stringify({checked:ev.checked || {},measures:ev.measures || {},memo:ev.memo || "",teacher:ev.teacher || state.teacher,score:scoreOf(ev).score,finalizedAt:ev.finalizedAt || null}));
}
function historyHTML(ev) {
  if (!ev.history?.length) return "";
  const items = checklist().groups.flatMap(g=>g.items);
  const display=(v)=>v == null ? "未測定" : fmtMeasure(v);
  return `<details class="history" open><summary>確定・修正履歴（${ev.history.length}件）</summary>${ev.history.map(h=>{
    const changes=[];
    const before=h.before, after=h.after;
    for(const it of items) {
      if(isMeasure(it)) { if(!before || before.measures?.[it.id]!==after.measures?.[it.id]) changes.push(`${it.label}：${before ? display(before.measures?.[it.id])+" → " : ""}${display(after.measures?.[it.id])}`); }
      else if(!before ? after.checked[it.id] : !!before.checked[it.id]!==!!after.checked[it.id]) changes.push(`${it.label}：${before ? (before.checked[it.id]?"該当":"該当なし")+" → " : ""}${after.checked[it.id]?"該当":"該当なし"}`);
    }
    if(before && before.memo!==after.memo) changes.push(`メモ：${before.memo || "なし"} → ${after.memo || "なし"}`);
    return `<div><b>${esc(fmtDate(h.at))} ${h.action === "cancelRevision" ? "修正取消" : (before?"再確定":"初回確定")}（操作：${esc(h.editor)}）</b><p>${before ? `${before.score} → ` : ""}${after.score}点</p><ul>${changes.map(x=>`<li>${esc(x)}</li>`).join("") || "<li>減点・測定値・メモの変更なし</li>"}</ul></div>`;
  }).join("")}</details>`;
}
async function exportBackup() {
  if (loadError) {
    // 読めないデータも上書きせず退避できる。
    try { return await shareFile(`復旧用_${SLOTS[slot]}_${stamp()}.txt`,localStorage.getItem(storeKey()) || "", "text/plain"); }
    catch(e) { return alert("元データを取得できません："+e.message); }
  }
  syncFromOthers(); // 別の画面の入力も入れる
  const data = { format:"jitsugi-eval-backup",schema:1,createdAt:new Date().toISOString(),slot,state };
  return shareFile(`実技評価バックアップ_${SLOTS[slot]}_${stamp()}.json`,JSON.stringify(data,null,2),"application/json");
}
async function restoreBackup() {
  const shown = seenRaw;
  if(!upToDate("復元",shown)) return;
  const file = await pickFile(".json,application/json");
  if(!file) return;
  let payload;
  try {
    if(file.size>20*1024*1024) throw new Error("20MBを超えるファイルは読み込めません。");
    payload=JSON.parse(await readTextFile(file));
    if(payload.format!=="jitsugi-eval-backup" || payload.schema!==1 || !SLOTS[payload.slot]) throw new Error("対応するバックアップではありません。");
    validateState(payload.state);
    if(payload.slot!==slot) throw new Error(`このバックアップは「${SLOTS[payload.slot]}」のものです。設定で「${SLOTS[payload.slot]}」に切り替えてから復元してください。`);
  } catch(e) { return alert("復元していません："+e.message); }
  const d=payload.state;
  if(!upToDate("復元",shown)) return; // ファイルを選んでいる間に、別の画面が変えていないか
  if(!(await confirmDialog("バックアップから復元",`<p>作成：${esc(payload.createdAt)}／保存元：${esc(SLOTS[payload.slot])}</p><p>試験：${esc(d.checklist?.title || "未設定")}／版：${esc(d.checklist?.version || "なし")}／学生：${d.students.length}名／教員：${esc(d.teacher)}</p><p><b>現在の「${SLOTS[slot]}」の内容を置き換えます。</b>必要な現データは先にバックアップしてください。他の保存場所は変わりません。</p>`,"この内容で復元する",true))) return;
  const restored=Object.assign(blankState(),d);
  delete restored.lastExport; // 復元後は改めて提出する。
  restored.dataRevision=(restored.dataRevision || 0)+1;
  restored.savedAt=new Date().toISOString();
  if(!upToDate("復元",shown)) return;
  try { const raw=JSON.stringify(restored); localStorage.setItem(storeKey(),raw); seenRaw=raw; seenWipe=localStorage.getItem(wipeKey()); }
  catch(e) { return alert("保存できないため復元を中止しました。元データは変更していません。\n"+e.message); }
  state=parseSaved(seenRaw); loadError=""; observedSignature=dataSignature(); persistence={ok:true,at:state.savedAt};
  go("home");
}

// ---------- 画面: ホーム ----------

// 欠席・他ブースへ：人数と未確定の対象から外す
function isOut(s) { return !!(s.absent || s.moved); }
function needsReview(s) {
  const ev=getEvalIfAny(s.id);
  return !isOut(s) && ev?.status === "final" && scoreOf(ev).unmeasured.length > 0;
}
function isComplete(s) { return !isOut(s) && getEvalIfAny(s.id)?.status === "final" && !needsReview(s); }
function nextPending(id) {
  const i=state.students.findIndex(s=>s.id===id);
  return [...state.students.slice(i+1),...state.students.slice(0,i)].find(s=>!isOut(s) && !isComplete(s));
}
function preparationHTML() {
  // 見出しには足りないものの名前を出す（オフラインはすぐ下の行に状態が出るので含めない）
  const missing=[!state.teacher && "評価者", !hasChecklist() && "採点基準", !state.students.length && "名簿"].filter(Boolean);
  return `<details class="preparation" open><summary>開始前の準備確認：${missing.length ? `<span class="prep-missing">${missing.join("・")}が未設定です</span>` : `<span class="prep-ok">✓ 設定済み</span>`}</summary>
    <dl><dt>評価者</dt><dd>${esc(state.teacher)||"未設定"} <button class="btn small" data-prep-settings>設定へ</button></dd>
    <dt>学年</dt><dd><span class="grade-mark">${esc(SLOTS[slot])}</span></dd>
    <dt>採点基準</dt><dd>${hasChecklist()?esc(examTitle())+" ／ 版 "+esc(checklist().version||"未設定"):"未読み込み"}</dd>
    <dt>担当学生</dt><dd>${state.students.length}名${sessionSummary()}</dd>
    <dt>オフライン</dt><dd data-offline>${offlineBadge()}</dd></dl></details>`;
}
function renderHome() {
  const cl = checklist();
  const done = state.students.filter(isComplete).length;
  const banner = isStandalone() ? "" : `
    <div class="banner">
      <b>ホーム画面に追加して使ってください。</b>
      Safari の共有ボタン → 「ホーム画面に追加」。Safari で開いたまま使うと、データがホーム画面のアプリとは別に保存されます。
    </div>`;

  const n = state.students.length;
  const absentCount = state.students.filter((s) => s.absent).length;
  const movedCount = state.students.filter((s) => s.moved && !s.absent).length;
  const offCount = absentCount + movedCount;
  const offText = (a, m) => [a && `欠席 ${a}`, m && `他ブースへ ${m}`].filter(Boolean).join("・");
  const visible = state.students.map((s,i)=>({s,i})).filter(({s})=>rosterEdit || homeFilter==="all" || (!isOut(s) && !isComplete(s)));
  if(homeFilter==="pending" && !rosterEdit) visible.sort((a,b)=>sessionRank(a.s)-sessionRank(b.s) || (Number(needsReview(b.s))*2+Number(getEvalIfAny(b.s.id)?.status==="draft"))-(Number(needsReview(a.s))*2+Number(getEvalIfAny(a.s.id)?.status==="draft")) || a.i-b.i);
  const sessionHead = (s, prev) => {
    if (!s.session || s.session === prev?.session) return "";
    const g = state.students.filter((x) => x.session === s.session);
    return `<div class="row session"><span>${esc(s.session)}</span><span class="cnt">確定 ${g.filter(isComplete).length} / ${g.filter((x) => !isOut(x)).length} 名${g.some(isOut) ? `（${offText(g.filter((x) => x.absent).length, g.filter((x) => x.moved && !x.absent).length)}）` : ""}</span></div>`;
  };
  const rows = visible.map(({s, i}, k) => sessionHead(s, visible[k - 1]?.s) + rowHTML(s, i)).join("");
  function rowHTML(s, i) {
    const ev = getEvalIfAny(s.id);
    const st = needsReview(s) ? "review" : (ev?.status || "none");
    const r = !s.absent && ev && st !== "none" && st !== "review" ? scoreOf(ev) : null;
    const fromChip = s.from ? ` <span class="chip from">${esc(s.from)}ブースから</span>` : "";
    const chip = s.absent
      ? `<span class="chip absent">欠席</span>`
      : s.moved ? `<span class="chip absent">他ブースへ</span>`
      : { none: `<span class="chip">未評価</span>`, draft: `<span class="chip warn">評価中</span>`, review: `<span class="chip warn">要確認・未測定</span>`, final: `<span class="chip ok">確定</span>` }[st];
    if (rosterEdit) {
      const id = esc(s.id);
      return `
      <div class="row edit ${isOut(s) ? "is-absent" : ""}" data-idx="${i}" data-st="${isOut(s) ? "absent" : st}">
        <span class="row-no">${i + 1}</span>
        <span class="row-id">${id}</span>
        <span class="row-name">${esc(s.name)}${fromChip}</span>
        <span class="row-status">${chip}</span>
        <span class="row-ctl">
          <button class="btn small" data-move="up" data-sid="${id}" ${i === 0 ? "disabled" : ""} aria-label="上へ">↑</button>
          <button class="btn small" data-move="down" data-sid="${id}" ${i === n - 1 ? "disabled" : ""} aria-label="下へ">↓</button>
          <button class="btn small" data-move="last" data-sid="${id}" ${i === n - 1 ? "disabled" : ""}>最後へ</button>
          <button class="btn small" data-absent="${id}">${s.absent ? "欠席を取消" : "欠席"}</button>
          <button class="btn small" data-moveout="${id}">${s.moved ? "他ブースへ を取消" : "他ブースへ"}</button>
        </span>
      </div>`;
    }
    return `
      <button class="row ${isOut(s) ? "is-absent" : ""}" data-idx="${i}" data-st="${isOut(s) ? "absent" : st}" data-open="${esc(s.id)}">
        <span class="row-no">${i + 1}</span>
        <span class="row-id">${esc(s.id)}</span>
        <span class="row-name">${esc(s.name)}${fromChip}</span>
        <span class="row-status">${chip}</span>
        <span class="row-score ${r ? (r.pass ? "pass" : "fail") : ""}">${r ? r.score : "—"}</span>
        <span class="row-pass">${r && st === "final" ? (r.pass ? `<span class="pass">合</span>` : `<span class="fail">否</span>`) : ""}</span>
      </button>`;
  }

  app.innerHTML = `
    ${banner}
    <header class="top">
      <div>
        <div class="title">${esc(examTitle())}</div>
        <div class="sub"><span class="nw">評価者：${esc(state.teacher) || "<span class='muted'>未設定</span>"}　／</span>　<span class="nw">確定 ${done} / ${n - offCount} 名${offCount ? `（${offText(absentCount, movedCount)} 名）` : ""}</span></div>
      </div>
      <button class="btn" data-act="settings">設定</button>
    </header>
    <main class="home">
      ${preparationHTML()}
      ${hasChecklist() ? "" : `
        <div class="banner need">
          <b>チェックリストが読み込まれていません。</b>
          配布されたチェックリストCSVを読み込んでから評価してください。
          <button class="btn primary small" data-act="load-checklist">チェックリストCSVを読み込む</button>
        </div>`}
      <div class="toolbar">
        <details class="roster-tools" open><summary>名簿管理</summary><div class="btns">
        <button class="btn" data-act="import-roster">名簿CSVを読み込む</button>
        <button class="btn" data-act="add-student">学生を追加</button>
        ${n ? `<button class="btn ${rosterEdit ? "primary" : ""}" data-act="roster-edit">${rosterEdit ? "並べ替え・欠席・移動を終える" : "並べ替え・欠席・移動"}</button>` : ""}</div></details>
        <span class="spacer"></span>
        <button class="btn primary" data-act="export">結果をCSVで書き出す</button>
      </div>
      ${state.students.length ? `
        ${n ? `<div class="progress" aria-label="評価の進み具合">
          <div class="progress-bar"><span style="width:${n - offCount ? (done / (n - offCount)) * 100 : 0}%"></span></div>
          <div class="progress-text"><b>${done}</b> / ${n - offCount} 名 確定${offCount ? `<span class="muted">（${offText(absentCount, movedCount)}）</span>` : ""}</div>
        </div>` : ""}
        ${rosterEdit ? `<p class="note">行を長押ししてから動かすか、↑↓で順番を入れ替えます。遅れてきた学生は「最後へ」、受験しない学生は「欠席」、他の先生のブースへ移った学生は「他ブースへ」にしてください（どちらも人数から外れ、取り消せます）。${hasSessions() ? "午前・午後の境目をまたいで動かすと、移動先の時間帯に入ります。" : ""}</p>` : ""}
        <div class="btns filter" role="group" aria-label="学生の表示"><button class="btn small ${homeFilter==="all"?"primary":""}" data-home-filter="all">全員</button><button class="btn small ${homeFilter==="pending"?"primary":""}" data-home-filter="pending">未確定</button></div>
        ${!visible.length ? '<p>未確定の学生はいません。</p>' : ""}
        <div class="list ${rosterEdit ? "editing" : ""}" data-roster>
          <div class="row head ${rosterEdit ? "edit" : ""}">
            <span class="row-no">#</span><span class="row-id">学籍番号</span><span class="row-name">氏名</span>
            <span class="row-status">状態</span>${rosterEdit ? `<span class="row-ctl">操作</span>` : `<span class="row-score">得点</span><span class="row-pass">合否</span>`}
          </div>
          ${rows}
        </div>` : `
        <div class="empty">
          <p>担当学生の名簿がまだありません。</p>
          <p class="muted">「名簿CSVを読み込む」で 学籍番号,氏名 のCSVを取り込むか、「学生を追加」で1人ずつ登録してください。</p>
        </div>`}
      ${cl.groups.some((g) => g.check) && !state.checklist ? `<p class="note">※ 既定のチェックリストには配点を推定した項目（要確認）が含まれています。</p>` : ""}
    </main>`;

  app.querySelectorAll("[data-open]").forEach((b) => b.addEventListener("click", async () => {
    if (!hasChecklist()) return alert("先にチェックリストCSVを読み込んでください。");
    const st = state.students.find((x) => x.id === b.dataset.open);
    if (st?.absent) {
      if (!(await confirmDialog("欠席の学生", `<p>${esc(st.name)} は欠席になっています。欠席を取り消して評価しますか？</p>`, "取り消して評価する"))) return;
      st.absent = false;
      if (!save() && persistence.ok) return;
    } else if (st?.moved) {
      if (!(await confirmDialog("他ブースへ移った学生", `<p>${esc(st.name)} は「他ブースへ」になっています。取り消して、このiPadで評価しますか？</p>`, "取り消して評価する"))) return;
      st.moved = false;
      if (!save() && persistence.ok) return;
    }
    go("eval", b.dataset.open);
  }));
  const keepScroll = (fn) => { const y = window.scrollY; fn(); save(); renderHome(); window.scrollTo(0, y); };
  const at = (id) => state.students.findIndex((x) => x.id === id);
  app.querySelectorAll("[data-move]").forEach((b) => b.addEventListener("click", () => keepScroll(() => {
    const i = at(b.dataset.sid);
    const list = state.students;
    const [s] = list.splice(i, 1);
    const to = { up: i - 1, down: i + 1, last: list.length }[b.dataset.move];
    list.splice(Math.max(0, Math.min(to, list.length)), 0, s);
    adoptSession(list.indexOf(s));
  })));
  // 「未確定」の表示は並び順が違うので、長押しの並べ替えは全員の表示と編集中だけ
  if (rosterEdit || homeFilter === "all") setupDragReorder(app.querySelector("[data-roster]"), (from, slot, session) => {
    const list = state.students, to = slot > from ? slot - 1 : slot, s = list[from];
    if (to === from && (!session || session === s.session)) return;
    keepScroll(() => {
      list.splice(from, 1);
      list.splice(to, 0, s);
      if (session) s.session = session; else adoptSession(to);
    });
  });
  app.querySelectorAll("[data-absent]").forEach((b) => b.addEventListener("click", async () => {
    const s = state.students[at(b.dataset.absent)];
    if (!s.absent && getEvalIfAny(s.id)?.status && getEvalIfAny(s.id).status !== "none" &&
        !(await confirmDialog("欠席に変更", `<p>${esc(s.id)} ${esc(s.name)} の評価を集計対象から外します。入力内容は保持され、欠席を取り消すと戻ります。</p>`, "欠席にする"))) return;
    keepScroll(() => { s.absent = !s.absent; if (s.absent) s.moved = false; });
  }));
  app.querySelectorAll("[data-moveout]").forEach((b) => b.addEventListener("click", async () => {
    const s = state.students[at(b.dataset.moveout)];
    if (!s.moved && getEvalIfAny(s.id)?.status && getEvalIfAny(s.id).status !== "none" &&
        !(await confirmDialog("他ブースへ", `<p>${esc(s.id)} ${esc(s.name)} にはこのiPadで入力した評価があります。他ブースへにすると、この評価は書き出されません（入力内容は残り、取り消すと戻ります）。</p>`, "他ブースへにする"))) return;
    keepScroll(() => { s.moved = !s.moved; if (s.moved) s.absent = false; });
  }));
  app.querySelectorAll("[data-home-filter]").forEach(b=>b.onclick=()=>{homeFilter=b.dataset.homeFilter;rosterEdit=false;renderHome();});
  app.querySelectorAll("[data-prep-settings]").forEach(b=>b.onclick=()=>go("settings"));
  const re = app.querySelector("[data-act=roster-edit]");
  if (re) re.onclick = () => { rosterEdit = !rosterEdit; renderHome(); };
  app.querySelector("[data-act=settings]").onclick = () => go("settings");
  app.querySelector("[data-act=import-roster]").onclick = importRoster;
  app.querySelector("[data-act=add-student]").onclick = addStudent;
  app.querySelector("[data-act=export]").onclick = exportResults;
  const lc = app.querySelector("[data-act=load-checklist]");
  if (lc) lc.onclick = importChecklist;
}

// 長押し＋ドラッグの並べ替え（v41）。長押しの前に指が動いたら、ふつうのスクロールとして扱う。
const DRAG_HOLD_MS = 450, DRAG_SLOP = 10, DRAG_EDGE = 70;
let drag = null;
let swallowClick = false; // 離した直後のクリックで評価画面が開かないようにする
function setupDragReorder(list, onDrop) {
  if (!list) return;
  list.addEventListener("pointerdown", (e) => {
    if (drag) { if (e.pointerId !== drag.id) endDrag(false); return; } // 2本目の指で取り消す
    if (e.button !== 0 || e.target.closest(".row-ctl")) return;
    const row = e.target.closest(".row[data-idx]");
    if (!row) return;
    drag = { list, onDrop, row, id: e.pointerId, x0: e.clientX, y0: e.clientY, y: e.clientY, active: false };
    drag.timer = setTimeout(startDrag, DRAG_HOLD_MS);
  });
}
function startDrag() {
  const d = drag, r = d.row.getBoundingClientRect();
  d.active = true;
  d.grab = d.y - r.top;
  d.ghost = d.row.cloneNode(true);
  d.ghost.classList.add("drag-ghost");
  d.ghost.style.left = r.left + "px";
  d.ghost.style.width = r.width + "px";
  d.els = [...d.list.children].filter((el) => !el.classList.contains("head")); // 学生の行と、午前・午後の見出し
  d.src = d.els.indexOf(d.row);
  d.row.classList.add("drag-src");
  d.list.classList.add("dragging");
  document.body.append(d.ghost);
  const tick = () => {
    if (drag !== d) return;
    // 画面の端の行を長押ししただけでは動かさず、端のほうへ指を動かしたときだけスクロールする
    const dy = d.y < DRAG_EDGE && d.y < d.y0 - DRAG_SLOP ? -8 : d.y > window.innerHeight - DRAG_EDGE && d.y > d.y0 + DRAG_SLOP ? 8 : 0;
    if (dy) window.scrollBy(0, dy);
    showDrop(d);
    d.raf = requestAnimationFrame(tick);
  };
  tick();
}
// 入る場所の候補。at＝d.els の何番目の前に入るか、center＝そこに空くすき間の中心（画面上の位置）。
// 午前・午後の境目は、見出しの上（前の時間帯の最後）と下（次の時間帯の先頭）を分ける
function dropSpots(d) {
  const base = d.list.getBoundingClientRect().top - d.list.offsetTop, h = d.row.offsetHeight;
  const center = (at, y) => base + y + (at <= d.src ? h / 2 : -h / 2);
  let slot = 0;
  const spots = d.els.map((el, at) => {
    const spot = { at, slot, center: center(at, el.offsetTop) };
    if (el.classList.contains("session")) spot.session = state.students[slot - 1]?.session; // 見出しの上
    else {
      if (d.els[at - 1]?.classList.contains("session")) spot.session = state.students[slot].session; // 見出しの下
      slot++;
    }
    return spot;
  }).filter((s) => s.slot || !d.els[s.at].classList.contains("session")); // 最初の見出しの上には入れない
  const last = d.els[d.els.length - 1];
  spots.push({ at: d.els.length, slot, center: center(d.els.length, last.offsetTop + last.offsetHeight) });
  return spots;
}
// 持ち上げた行を指に合わせ、ほかの行をよけて入る場所を空ける
function showDrop(d) {
  d.ghost.style.top = d.y - d.grab + "px";
  const h = d.row.offsetHeight, mid = d.y - d.grab + h / 2;
  d.spot = dropSpots(d).reduce((a, b) => (Math.abs(b.center - mid) < Math.abs(a.center - mid) ? b : a));
  d.els.forEach((el, k) => {
    const dy = k > d.src && k < d.spot.at ? -h : k < d.src && k >= d.spot.at ? h : 0;
    el.style.transform = dy ? `translateY(${dy}px)` : "";
  });
}
function endDrag(drop) {
  const d = drag;
  if (!d) return;
  drag = null;
  clearTimeout(d.timer);
  if (!d.active) return;
  cancelAnimationFrame(d.raf);
  if (drop) showDrop(d);
  d.ghost.remove();
  d.els.forEach((el) => { el.style.transform = ""; });
  d.row.classList.remove("drag-src");
  d.list.classList.remove("dragging");
  swallowClick = true;
  setTimeout(() => { swallowClick = false; }, 300);
  if (drop) d.onDrop(Number(d.row.dataset.idx), d.spot.slot, d.spot.session);
}
window.addEventListener("pointermove", (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  if (!drag.active && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) > DRAG_SLOP) return endDrag(false);
  drag.y = e.clientY;
});
window.addEventListener("pointerup", (e) => { if (drag && e.pointerId === drag.id) { drag.y = e.clientY; endDrag(true); } });
window.addEventListener("pointercancel", (e) => { if (drag && e.pointerId === drag.id) endDrag(false); });
document.addEventListener("visibilitychange", () => { if (document.hidden) endDrag(false); });
document.addEventListener("touchmove", (e) => { if (drag?.active) e.preventDefault(); }, { passive: false }); // 動かしている間は画面をスクロールさせない
document.addEventListener("contextmenu", (e) => { if (drag) e.preventDefault(); });
document.addEventListener("click", (e) => { if (swallowClick) { swallowClick = false; e.preventDefault(); e.stopPropagation(); } }, true);

function getEvalIfAny(id) {
  return state.evals[id] || null;
}

async function importRoster() {
  const file = await pickFile(".csv,text/csv,text/plain");
  if (!file) return;
  let rows;
  try { rows=parseCSV(await readTextFile(file)); }
  catch(e){return alert("名簿は読み込んでいません："+e.message);}
  const data=rows.filter((r,i)=>!(i===0 && /^(学籍番号|番号|id)$/i.test(r[0])));
  const isHead=r=>SESSIONS.includes(r[0]) && r.slice(1).every(v=>!v);
  const invalid=data.filter(r=>!isHead(r) && (r.length!==2 || !validId(r[0]) || !r[1]?.trim()));
  if(invalid.length)return alert("名簿は読み込んでいません。学籍番号・氏名の2列を確認してください（午前・午後の区切りは、1列目に「午前」「午後」だけを書いた行）。\n"+invalid.map(r=>`${r.sourceLine}行目：${r.join(" ／ ")}`).join("\n"));
  let session="";
  const list=[];
  for(const r of data){ if(isHead(r)) session=r[0]; else list.push(session?{id:r[0],name:r[1],session}:{id:r[0],name:r[1]}); }
  const withSessions=list.some(s=>s.session);
  if (!list.length) {
    alert("学生を読み取れませんでした。1列目に学籍番号、2列目に氏名のCSVを用意してください。");
    return;
  }
  const errors = [];
  const seen = new Map();
  for (const s of list) {
    if (!s.name.trim()) errors.push(`氏名が空欄：${s.id}`);
    if (!validId(s.id)) errors.push(`使用できない学籍番号：${s.id}`);
    if (seen.has(s.id)) errors.push(`学籍番号の重複：${s.id}（${seen.get(s.id)}／${s.name}）`);
    seen.set(s.id, s.name);
    const prior = state.students.find(x => x.id === s.id);
    if (prior && prior.name !== s.name) errors.push(`登録済みの氏名と不一致：${s.id}（${prior.name}／${s.name}）`);
  }
  if (errors.length) return alert("名簿は読み込んでいません。\n" + errors.join("\n"));
  const existing = new Set(state.students.map((s) => s.id));
  const added = list.filter((s) => !existing.has(s.id));
  const dup = list.length - added.length;
  // 区切りのある名簿では、登録済みの学生の時間帯もCSVに合わせる
  const resession = withSessions ? list.filter((s) => existing.has(s.id) && (state.students.find((x) => x.id === s.id).session || "") !== (s.session || "")) : [];
  const ok = await confirmDialog("名簿の読み込み",
    `<p>${added.length} 名を追加します。${dup ? (resession.length ? `（登録済みの ${dup} 名のうち、${resession.length} 名の時間帯を変更します。評価は変わりません）` : `（登録済みの ${dup} 名は変更しません）`) : ""}</p>
     ${withSessions ? `<p>時間帯：${SESSIONS.map((t) => `${t} ${list.filter((s) => s.session === t).length} 名`).join("・")}${list.some((s) => !s.session) ? `・区切りの前 ${list.filter((s) => !s.session).length} 名` : ""}</p>` : ""}
     <ul class="preview">${added.slice(0, 30).map((s) => `<li>${s.session ? `[${esc(s.session)}] ` : ""}${esc(s.id)}　${esc(s.name)}</li>`).join("")}${added.length > 30 ? "<li>…</li>" : ""}</ul>`,
    "追加する");
  if (!ok) return;
  for (const s of resession) state.students.find((x) => x.id === s.id).session = s.session;
  state.students.push(...added);
  if (withSessions) {
    // 時間帯の順に並べ直す。CSVにない登録済みの学生（区切りなし）は最後に回し、最後の時間帯に入れる
    const listed = new Set(list.map((s) => s.id));
    const rank = (s) => (!s.session && !listed.has(s.id) ? SESSIONS.length + 1 : sessionRank(s));
    state.students = state.students.map((s, i) => [s, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([s]) => s);
    state.students.forEach((s, i) => { if (!listed.has(s.id) && !s.session) adoptSession(i); });
  }
  save();
  render();
}

async function addStudent() {
  setTimeout(() => {
    const cb = dlg.querySelector("#f-moved");
    if (cb) cb.onchange = () => { dlg.querySelector("#f-from-box").hidden = !cb.checked; if (cb.checked) dlg.querySelector("#f-from").focus(); };
  });
  const r = await openDialog(`
    <h2>学生を追加</h2>
    <div class="dlg-body form">
      <label>学籍番号<input id="f-id" inputmode="numeric" autocomplete="off"></label>
      <label>氏名<input id="f-name" autocomplete="off"></label>
      <label class="check-line"><input type="checkbox" id="f-moved"> 他のブースから移ってきた学生</label>
      <div id="f-from-box" class="from-box" hidden>
        <label>元の教員名<input id="f-from" autocomplete="off"></label>
        <p class="note">元のブースの教員名を入れてください。集約のときに使います。</p>
      </div>
    </div>
    <div class="dlg-actions">
      <button class="btn" data-dlg="cancel">キャンセル</button>
      <button class="btn primary" data-dlg="ok">追加</button>
    </div>`, () => {
    const id = dlg.querySelector("#f-id").value.trim();
    const name = dlg.querySelector("#f-name").value.trim();
    if (!validId(id)) { alert("学籍番号を確認してください。"); dlg.querySelector("#f-id").focus(); return false; }
    if (!name) { alert("氏名を入力してください。"); return false; }
    if (state.students.some((s) => s.id === id)) { alert("その学籍番号は登録済みです。"); return false; }
    const moved = dlg.querySelector("#f-moved").checked;
    const from = dlg.querySelector("#f-from").value.trim().replace(/\s+/g, " ");
    if (moved && !from) { alert("元の教員名を入れてください。"); dlg.querySelector("#f-from").focus(); return false; }
    if (from.length > 40) { alert("元の教員名が長すぎます。"); return false; }
    return moved ? { id, name, from } : { id, name };
  });
  if (!r) return;
  state.students.push(r);
  adoptSession(state.students.length - 1);
  save();
  render();
}

// ---------- 部品: 測定値の入力・補足画像 ----------

// 測定値の範囲：0.0〜4.9cm は0.1cm刻み、5.0cm以上はまとめて「5.0cm以上」（値は5として保存）
const MEASURE_MAX = 5;

function cmRange() {
  const a = [];
  for (let i = 0; i <= MEASURE_MAX * 10; i++) a.push(i / 10);
  return a;
}

function fmtMeasure(v) {
  if (typeof v === "string") return v; // 択一は区分の文言そのまま
  return v >= MEASURE_MAX ? `${MEASURE_MAX.toFixed(1)}cm以上` : `${v.toFixed(1)}cm`;
}

// プルダウンの選択肢：測定は 0.0〜5.0cm以上、択一はチェックリストの区分
function measureOptions(it, v, has) {
  if (isChoice(it)) return it.choices.map((c) => `<option value="${esc(c.label)}" ${has && c.label === v ? "selected" : ""}>${esc(c.label)}</option>`).join("");
  return cmRange().map((x) => `<option value="${x}" ${has && x === v ? "selected" : ""}>${fmtMeasure(x)}</option>`).join("");
}

// 測定値の入力はプルダウンだけにする（2026-10-20）
function measureHTML(it, ev, locked) {
  const v = ev.measures?.[it.id];
  const has = v != null;
  const p = has ? measureDeduction(it, v) : 0;
  const dis = locked ? "disabled" : "";
  return `<div class="mrow compact ${has ? (p ? "on" : "zero") : "unset"}"><div class="mcompact"><label for="measure-${it.id}" class="mlabel">${esc(it.label)}</label><div class="mctl select"><select class="msel" id="measure-${it.id}" aria-label="${esc(it.label)}" data-mselect="${it.id}" ${dis}>
      <option value="" ${has ? "" : "selected"}>未測定</option>
      ${measureOptions(it, v, has)}
    </select></div><span class="spt">${has ? `減点 ${p}` : "未測定"}</span></div><div class="mguide">${esc(measureGuide(it))}</div></div>`;
}

function imageButton(g) {
  return g.images && g.images.length ? `<button class="btn small imgbtn" data-img="${g.id}">図を見る</button>` : "";
}

function showImages(groupId) {
  const g = checklist().groups.find((x) => x.id === groupId);
  if (!g) return;
  openDialog(`
    <h2>${esc(g.name)}</h2>
    <div class="dlg-body figs">${g.images.map((src) => `<img src="${esc(src)}" alt="${esc(g.name)}の補足図">`).join("")}</div>
    <div class="dlg-actions"><button class="btn primary" data-dlg="cancel">閉じる</button></div>`);
}

// 項目を「短い項目が続くまとまり」と「それ以外（1つずつ）」に分ける
const SHORT_LABEL = 10;
function isShort(it) {
  return !isMeasure(it) && [...it.label].length <= SHORT_LABEL;
}
function shortRuns(items) {
  const runs = [];
  for (const it of items) {
    const last = runs[runs.length - 1];
    if (isShort(it) && last && isShort(last[0])) last.push(it);
    else runs.push([it]);
  }
  return runs;
}

// ---------- 画面: 評価 ----------

function renderEval() {
  const s = state.students.find((x) => x.id === view.studentId);
  if (!s || !hasChecklist()) return go("home");
  const ev = getEval(s.id);
  const cl = checklist();
  const locked = ev.status === "final";
  const r = scoreOf(ev);
  const idx = state.students.indexOf(s);
  const next = nextPending(s.id);

  // 表示：一覧（1列・上から下）／詳細（大きな表示）
  // 表示：標準（1列・上から下）／大きく表示／一覧（全項目をiPadの1画面に収める「一枚もの」）。一覧は打ち合わせ後に外すかもしれない（FIT_VIEW を false にすると消える）
  const views = FIT_VIEW ? ["sheet", "fit", "detail"] : ["sheet", "detail"];
  const mode = views.includes(state.viewMode) ? state.viewMode : "sheet";
  const sheet = mode === "sheet";
  const fit = mode === "fit";
  const reviewTag = (g) => (g.check && !state.checklist ? ` <span class="chip small warn">要確認</span>` : "");

  // 区分（準備・説明、感染予防…）ごとに色を変える
  const catIndex = {};
  for (const g of cl.groups) if (!(g.category in catIndex)) catIndex[g.category] = Object.keys(catIndex).length % 6;
  const critTag = (it) => (isCritical(it) ? `<span class="crit-tag">${ev.checked[it.id] ? "不合格に該当" : "該当時"}</span>` : "");

  let lastCat = null;
  const dis = locked ? "disabled" : "";
  const fitChip = (it) => {
    const on = !!ev.checked[it.id];
    const pt = isCaution(it) ? "注意" : `−${it.points}`;
    return `<button class="fchip ${on ? "on" : ""} ${isCaution(it) ? "is-caution" : ""} ${isCritical(it) ? "is-critical" : ""}" data-item="${it.id}" ${dis} aria-pressed="${on}"><span class="fb">${on ? "✓" : ""}</span><span class="fl">${esc(it.label)}</span><span class="fp">${pt}</span></button>`;
  };
  const fitMeasure = (it) => {
    const v = ev.measures?.[it.id];
    const has = v != null;
    const p = has ? measureDeduction(it, v) : 0;
    return `<div class="fmeas ${has ? (p ? "on" : "zero") : "unset"}" title="${esc(measureGuide(it))}">
      <span class="fl">${esc(it.label)}</span>
      <select class="fsel" data-mselect="${it.id}" ${dis}>
        <option value="" ${has ? "" : "selected"}>未測定</option>
        ${measureOptions(it, v, has)}
      </select>
      <span class="fp">${has ? (p ? `−${p}` : "0") : "—"}</span></div>`;
  };
  const fitView = () => `<div class="fit">${cl.groups.map((g) => {
    const first = g.category !== lastCat;
    lastCat = g.category;
    const d = r.byGroup[g.id];
    return `<section class="fg ${d ? "has-ded" : ""}" data-c="${catIndex[g.category]}">
      ${first ? `<div class="fcat">${esc(g.category)}</div>` : ""}
      <div class="fg-head"><span class="fg-name">${esc(g.name)}</span>${g.images && g.images.length ? `<button class="fimg" data-img="${g.id}">図</button>` : ""}<span class="fg-ded">${d ? `−${d}` : "0"}<small>/${g.max}</small></span></div>
      <div class="fg-items">${g.items.map((it) => (isMeasure(it) ? fitMeasure(it) : fitChip(it))).join("")}</div>
    </section>`;
  }).join("")}</div>`;
  const groups = fit ? fitView() : sheet ? `<div class="sheet">${cl.groups.map((g) => {
    const catHead = g.category !== lastCat ? `<h3 class="cat" data-c="${catIndex[g.category]}">${esc(g.category)}</h3>` : "";
    lastCat = g.category;
    const d = r.byGroup[g.id];
    const row = (it, inline) => {
      const on = !!ev.checked[it.id];
      const pt = isCaution(it) ? "注意" : `−${it.points}`;
      return `
        <button class="srow ${inline ? "inline" : ""} ${on ? "on" : ""} ${isCaution(it) ? "is-caution" : ""} ${isCritical(it) ? "is-critical" : ""}"
                data-item="${it.id}" ${locked ? "disabled" : ""} aria-pressed="${on}">
          <span class="sbox">${on ? "✓" : ""}</span><span class="slabel">${esc(it.label)}</span>${critTag(it)}<span class="spt">${pt}</span>
        </button>`;
    };
    // 短い項目（マスク・手袋など）が2つ以上続くところは横に並べる
    let items = "";
    for (const run of shortRuns(g.items)) {
      if (run.length > 1) items += `<div class="srow-wrap">${run.map((it) => row(it, true)).join("")}</div>`;
      else items += isMeasure(run[0]) ? measureHTML(run[0], ev, locked) : row(run[0], false);
    }
    return `${catHead}
      <section class="sg ${d ? "has-ded" : ""}" data-c="${catIndex[g.category]}">
        <div class="sg-head">
          <span class="sg-name">${esc(g.name)}${reviewTag(g)}</span>
          <span class="sg-ded ${d ? "has" : ""}">${d ? `−${d} ` : ""}<span class="muted">上限 ${g.max}</span></span>
          ${imageButton(g)}
        </div>
        <div class="sg-items">${items}</div>
      </section>`;
  }).join("")}</div>` : cl.groups.map((g) => {
    const catHead = g.category !== lastCat ? `<h3 class="cat" data-c="${catIndex[g.category]}">${esc(g.category)}</h3>` : "";
    lastCat = g.category;
    const items = g.items.map((it) => {
      if (isMeasure(it)) return measureHTML(it, ev, locked);
      const on = !!ev.checked[it.id];
      const pt = isCaution(it)
        ? `<span class="pt caution">注意</span>`
        : `<span class="pt ${isCritical(it) ? "critical" : ""}">−${it.points}</span>`;
      return `
        <button class="item ${on ? "on" : ""} ${isCaution(it) ? "is-caution" : ""} ${isCritical(it) ? "is-critical" : ""}"
                data-item="${it.id}" ${locked ? "disabled" : ""} aria-pressed="${on}">
          <span class="box">${on ? "✓" : ""}</span>
          <span class="label">${esc(it.label)}</span>
          ${critTag(it)}${pt}
        </button>`;
    }).join("");
    const d = r.byGroup[g.id];
    return `${catHead}
      <section class="group ${d ? "has-ded" : ""}" data-c="${catIndex[g.category]}">
        <div class="group-head">
          <span class="group-name">${esc(g.name)}${reviewTag(g)} ${imageButton(g)}</span>
          <span class="group-ded ${d ? "has" : ""}">${d ? `減点 ${d} ` : ""}<span class="muted">上限 ${g.max}</span></span>
        </div>
        ${items}
      </section>`;
  }).join("");

  app.innerHTML = `
    <header class="top eval-top">
      <button class="btn" data-act="back">‹ 学生一覧へ</button>
      <div class="who">
        <div class="who-id"><span class="grade-mark small">${esc(SLOTS[slot])}</span> ${esc(s.id)}</div>
        <div class="who-name">${esc(s.name)}</div>
      </div>
      <div class="score ${r.pass ? "" : "is-fail"}">
        <div class="score-main"><span class="score-v">${r.score}</span><span class="score-u">点</span>
        <span class="verdict">${r.unmeasured.length ? "判定保留" : (!locked ? "評価中" : (r.pass ? "合格" : "不合格"))}</span></div>
        <div class="score-sub">減点 ${r.total}　／　合格 ${passLine()}点以上</div>
      </div>
      <div class="head-actions">
        <span class="viewseg" role="group" aria-label="表示">${[["sheet", "標準"], ["detail", "大きく表示"], ["fit", "一覧"]].filter(([k]) => views.includes(k)).map(([k, l]) => `<button class="btn small ${mode === k ? "primary" : ""}" data-view="${k}" aria-pressed="${mode === k}">${l}</button>`).join("")}</span>
        ${fit ? `<button class="btn small" data-act="memo">メモ${ev.memo ? " ●" : ""}</button>` : ""}
        ${locked
          ? `<button class="btn small" data-act="unlock">修正</button>
             ${next ? `<button class="btn small primary" data-act="next">次の未確定学生 ›</button>` : ""}`
          : `<button class="btn small primary" data-act="finalize">確定</button>`}
      </div>
    </header>
    ${needsReview(s) ? `<div class="banner warn">旧データに未測定の項目があります。「修正」から測定値を入力して再確定してください。</div>` : ""}
    ${locked ? `<div class="banner ok">確定済みです（${fmtDate(ev.finalizedAt)}）。修正するには「修正」を押してください。</div>` : ""}
    <main class="eval ${sheet ? "is-sheet" : ""} ${fit ? "is-fit" : ""}">
      ${fit ? "" : `<p class="note">該当する減点項目・注意項目を選んでください。できている項目にはチェックしません。</p>`}
      ${groups}
      ${ev.revisionBase && !locked ? `<button class="btn" data-act="cancel-revision">修正を取り消して確定状態に戻す</button>` : ""}
      ${canReset(ev) ? `<button class="btn" data-act="reset-eval">入力を取り消して未評価に戻す</button>` : ""}
      ${fit ? "" : historyHTML(ev)}
      ${fit ? "" : `
      <h3 class="cat">メモ</h3>
      <textarea id="memo" rows="3" placeholder="特記事項（任意）" ${locked ? "disabled" : ""}>${esc(ev.memo)}</textarea>
      <div class="eval-actions">
        ${locked
          ? `<button class="btn" data-act="unlock">修正する</button>
             ${next ? `<button class="btn primary" data-act="next">次の未確定学生へ ›</button>` : ""}`
          : `<button class="btn primary big" data-act="finalize">評価を確定する</button>`}
      </div>`}
    </main>`;

  app.querySelectorAll("[data-item]").forEach((b) => b.addEventListener("click", () => {
    const id = b.dataset.item;
    if (ev.checked[id]) delete ev.checked[id];
    else ev.checked[id] = true;
    touch(ev);
    const y = window.scrollY;
    renderEval();
    window.scrollTo(0, y);
  }));
  const setMeasure = (id, raw) => {
    if (locked) return;
    ev.measures = ev.measures || {};
    const it = checklist().groups.flatMap((g) => g.items).find((x) => x.id === id);
    if (it && isChoice(it)) {
      if (raw == null || raw === "" || !validValue(it, raw)) delete ev.measures[id];
      else ev.measures[id] = raw;
    } else {
      const v = raw == null || raw === "" ? null : Number(raw);
      if (v == null || Number.isNaN(v)) delete ev.measures[id];
      else ev.measures[id] = Math.min(MEASURE_MAX, Math.round(Math.max(0, v) * 10) / 10);
    }
    touch(ev);
    const y = window.scrollY;
    renderEval();
    window.scrollTo(0, y);
  };
  app.querySelectorAll("[data-mselect]").forEach((el) => el.addEventListener("change", () => {
    setMeasure(el.dataset.mselect, el.value);
  }));
  app.querySelectorAll("[data-img]").forEach((b) => b.addEventListener("click", () => showImages(b.dataset.img)));

  const memo = app.querySelector("#memo");
  if (memo) memo.addEventListener("input", () => saveMemo(s.id, ev, memo.value));

  const on = (act, fn) => app.querySelectorAll(`[data-act=${act}]`).forEach((el) => (el.onclick = fn));
  on("back", () => go("home"));
  on("next", () => go("eval", next.id));
  on("finalize", () => finalize(s, ev));
  on("cancel-revision", () => cancelRevision(s,ev));
  on("reset-eval", () => resetEval(s, ev));
  app.querySelectorAll("[data-view]").forEach((b) => (b.onclick = () => {
    state.viewMode = b.dataset.view;
    save();
    renderEval();
    window.scrollTo(0, 0);
  }));
  on("memo", async () => {
    const r2 = await openDialog(`
      <h2>メモ</h2>
      <div class="dlg-body form"><textarea id="dlg-memo" rows="5" placeholder="特記事項（任意）" ${locked ? "disabled" : ""}>${esc(ev.memo)}</textarea></div>
      <div class="dlg-actions">
        <button class="btn" data-dlg="cancel">閉じる</button>
        ${locked ? "" : `<button class="btn primary" data-dlg="ok">保存</button>`}
      </div>`, () => dlg.querySelector("#dlg-memo").value);
    if (r2 == null || locked) return;
    saveMemo(s.id, ev, r2.trim());
    render();
  });
  on("unlock", async () => {
    if (!(await confirmDialog("評価を修正", "<p>確定を解除して修正できる状態にします。書き出し済みのCSVがある場合は、修正後にもう一度書き出してください。</p>", "修正する"))) return;
    ev.revisionBase = evaluationSnapshot(ev);
    ev.status = "draft";
    ev.revised = (ev.revised || 0) + 1;
    touch(ev);
    renderEval();
  });

  if (fit) fitToScreen();
}

const FIT_VIEW = true;

// 1画面表示：はみ出さなくなるまで文字を小さくする（段数は画面の幅で決める）
function fitToScreen() {
  const root = app.querySelector(".fit");
  if (!root) return;
  const w = window.innerWidth;
  root.style.setProperty("--cols", w >= 1000 ? 3 : w >= 600 ? 2 : 1);
  const fits = () => document.documentElement.scrollHeight <= window.innerHeight + 1;
  let size = 16;
  root.style.setProperty("--fs", `${size}px`);
  while (!fits() && size > 8) {
    size -= 0.5;
    root.style.setProperty("--fs", `${size}px`);
  }
}
let fitTimer = null;
window.addEventListener("resize", () => {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(() => { if (view.name === "eval") fitToScreen(); }, 150);
});

// 間違えて触って「評価中」になった学生を未評価に戻す（一度も確定していない評価だけ）
function canReset(ev) { return ev.status === "draft" && !ev.revisionBase && !(ev.history || []).length; }
async function resetEval(s, ev) {
  if (!canReset(ev)) return;
  if (!(await confirmDialog("未評価に戻す", `<p>${esc(s.id)} ${esc(s.name)} の入力（チェック・測定値・メモ）をすべて消して、未評価に戻します。元には戻せません。</p>`, "未評価に戻す", true))) return;
  const prev = state.evals[s.id];
  delete state.evals[s.id];
  if (!save()) {
    if (!persistence.ok) { state.evals[s.id] = prev; observedSignature = dataSignature(); }
    return render();
  }
  go("home");
}
async function cancelRevision(s, ev) {
  if(!ev.revisionBase) return;
  if(!(await confirmDialog("修正を取り消す","<p>修正中の内容を破棄し、修正前の確定状態に戻します。取消の記録は残ります。</p>","確定状態に戻す")))return;
  const editing=JSON.parse(JSON.stringify(ev));
  const before=evaluationSnapshot(ev),base=ev.revisionBase;
  Object.assign(ev,JSON.parse(JSON.stringify(base)),{status:"final",revised:Math.max(0,(ev.revised||1)-1)});
  delete ev.score;
  delete ev.revisionBase;
  ev.history=[...(editing.history||[]),{action:"cancelRevision",at:new Date().toISOString(),editor:state.teacher,before,after:evaluationSnapshot(ev)}];
  if(!touch(ev)) {for(const k of Object.keys(ev))delete ev[k];Object.assign(ev,editing);observedSignature=dataSignature();}
  renderEval();
}
async function finalize(s, ev) {
  if (!state.teacher) { alert("設定で評価者（教員名）を入力してください。"); return go("settings"); }
  const r = scoreOf(ev);
  if (r.unmeasured.length) {
    alert("未入力のため確定できません。シワがない場合も、該当する区分（1.9cm以下 など）を選んでください。\n" + r.unmeasured.join("、"));
    const target = app.querySelector(".mrow.unset");
    target?.scrollIntoView({ block: "center" });
    target?.querySelector("select, input, button")?.focus();
    return;
  }
  const ok = await confirmDialog("評価を確定", `
    <div class="sum">
      <div><span class="muted">学生</span>　${esc(s.id)}　${esc(s.name)}</div>
      <div class="sum-score ${r.pass ? "" : "is-fail"}">${r.score} 点　${r.pass ? "合格" : "不合格"}</div>
      <div><span class="muted">減点合計</span>　${r.total} 点</div>
      ${r.deductions.length ? `<p class="muted">減点項目</p><ul>${r.deductions.map((d) => `<li>${esc(d)}</li>`).join("")}</ul>` : `<p>減点項目なし</p>`}
      <p class="muted">測定値</p><ul>${checklist().groups.flatMap(g=>g.items).filter(isMeasure).map(it=>`<li>${esc(it.label)}：${esc(fmtMeasure(ev.measures[it.id]))}</li>`).join("") || "<li>測定項目なし</li>"}</ul>
      ${r.cautions.length ? `<p class="muted">注意</p><ul>${r.cautions.map((d) => `<li>${esc(d)}</li>`).join("")}</ul>` : ""}
      ${r.unmeasured.length ? `<p class="warn-text">未測定：${r.unmeasured.map(esc).join("、")}（シワがない場合も区分を選ぶ）</p>` : ""}
    </div>`, nextPending(s.id) ? "確定して次へ" : "確定して一覧へ");
  if (!ok) return;
  const before = JSON.parse(JSON.stringify(ev));
  ev.status = "final";
  ev.teacher = before.status === "none" ? state.teacher : (ev.teacher || state.teacher);
  ev.finalizedAt = new Date().toISOString();
  ev.history = [...(ev.history || []), { at: ev.finalizedAt, editor: state.teacher,
    before: ev.revisionBase || null, after: evaluationSnapshot(ev) }];
  delete ev.revisionBase;
  if (!touch(ev)) {
    for (const key of Object.keys(ev)) delete ev[key];
    Object.assign(ev, before);
    // 失敗した確定状態はメモリにも残さない。再保存は評価途中の状態を保存する。
    observedSignature = dataSignature();
    renderEval();
    return;
  }
  const next=nextPending(s.id);
  go(next ? "eval" : "home",next?.id || null);
}

// ---------- 書き出し ----------

async function exportResults() {
  syncFromOthers(); // 別の画面の入力も入れてから、確定しているかを確かめる
  if (!state.students.length) return alert("学生が登録されていません。");
  if (!state.teacher) {
    alert("先に「設定」で評価者（教員名）を入力してください。");
    return go("settings");
  }
  const notFinal = state.students.filter((s) => !isOut(s) && getEvalIfAny(s.id)?.status !== "final");
  if (notFinal.length) {
    const ok = await confirmDialog("未確定の学生がいます",
      `<p>次の ${notFinal.length} 名は確定していません。このまま書き出しますか？（状態列に「未評価」または「未確定」と記録されます）</p>
       <ul class="preview">${notFinal.map((s) => `<li>${esc(s.id)}　${esc(s.name)}</li>`).join("")}</ul>`, "書き出す");
    if (!ok) return;
  }
  if (loadError || (!persistence.ok && !save())) return alert("未保存のため通常のCSV書き出しを止めました。設定からバックアップを保存してください。");
  if (!save()) return;
  const exportState = state, exportSlot = slot, exportRevision = state.dataRevision || 0;
  const missingFinal = state.students.filter(s => !isOut(s) && getEvalIfAny(s.id)?.status === "final" && scoreOf(getEvalIfAny(s.id)).unmeasured.length);
  if (missingFinal.length) return alert("旧版で未測定のまま確定された評価があります。修正して測定値を入力してください。\n" + missingFinal.map(s=>s.id+" "+s.name).join("\n"));
  const cl = checklist();
  const items = cl.groups.flatMap((g) => g.items.map((it) => ({ g, it })));
  const header = [
    "試験名", "チェックリスト版", "評価者", "学籍番号", "氏名", "状態", "得点", "合否", "減点合計", "確定日時", "修正回数", "減点項目", "注意項目", "メモ", "修正履歴", "合格点",
    ...cl.groups.map((g) => `【減点】${g.name}`),
    ...items.map(({ g, it }) => `${it.id} ${g.name}：${it.label}${isChoice(it) ? "（択一）" : isMeasure(it) ? "（cm・5は5.0以上）" : ""}`),
    "移動元の教員", // v40：他のブースから移ってきた学生だけ、元の教員名が入る
  ];
  const rows = state.students.map((s) => {
    // 欠席・他ブースへの学生は、途中まで入力があっても結果を出さない
    const ev = isOut(s) ? null : getEvalIfAny(s.id);
    const st = s.absent ? "absent" : s.moved ? "moved" : ev?.status || "none";
    const r = scoreOf(ev);
    const evaluated = st !== "none" && st !== "absent" && st !== "moved";
    return [
      examTitle(), cl.version || "", ev?.teacher || state.teacher, s.id, s.name,
      { none: "未評価", draft: "未確定", final: "確定", absent: "欠席", moved: "他ブースへ" }[st],
      evaluated ? r.score : "", st === "final" ? (r.unmeasured.length ? "保留" : (r.pass ? "合" : "否")) : "", evaluated ? r.total : "",
      fmtDate(ev?.finalizedAt), ev?.revised || 0,
      r.deductions.join(" / "), r.cautions.join(" / "), ev?.memo || "", JSON.stringify(ev?.history || []), passLine(),
      ...cl.groups.map((g) => (evaluated ? r.byGroup[g.id] : "")),
      ...items.map(({ it }) => {
        if (isMeasure(it)) return ev?.measures?.[it.id] ?? "";
        return ev?.checked[it.id] ? (isCaution(it) ? "注意" : it.points) : "";
      }),
      s.from || "",
    ];
  });
  // ファイル名に学年を入れる（別の学年の集約フォルダに入れてしまっても気づけるように）
  const name = `評価結果_${examTitle()}_${SLOTS[slot]}_${state.teacher}_${stamp()}.csv`.replace(/[\\/:*?"<>|\s]/g, "");
  const result = await shareFile(name, toCSV([header, ...rows]), "text/csv");
  if (result?.status === "cancelled") return;
  syncFromOthers(); // 送っている間に別の画面で変わっていれば、書き出し済みの印は付けない
  if (state === exportState && slot === exportSlot && result) {
    state.lastExport = { at: new Date().toISOString(), revision: exportRevision, name, status: result.status };
    save();
    render();
  }
}

// ---------- 画面: 設定 ----------

function renderSettings() {
  const cl = checklist();
  const nItems = cl.groups.reduce((n, g) => n + g.items.length, 0);
  app.innerHTML = `
    <header class="top">
      <button class="btn" data-act="back">‹ 学生一覧へ</button>
      <div class="title">設定</div>
      <span></span>
    </header>
    <main class="settings">
      <section class="card form">
        <h3>評価者</h3>
        <label>評価者（教員名）<input id="s-teacher" value="${esc(state.teacher)}" autocomplete="off"></label>
        <button class="btn primary" data-act="save">保存</button>
      </section>

      <section class="card">
        <h3>チェックリスト</h3>
        ${hasChecklist() ? `
          <table class="kv">
            <tr><th>試験名</th><td>${esc(examTitle())}</td></tr>
            <tr><th>合格点</th><td>${passLine()} 点以上</td></tr>
            <tr><th>項目数</th><td>${cl.groups.length} 項目群・${nItems} チェック項目</td></tr>
            <tr><th>版</th><td><b>${esc(cl.version || "—")}</b>　<span class="muted">（全教員で同じ表示になっているか確認してください）</span></td></tr>
          </table>` : `<p><b class="fail">未読み込み</b></p>`}
        <div class="btns">
          <button class="btn" data-act="cl-import">チェックリストCSVを読み込む</button>
          ${state.checklist ? `<button class="btn" data-act="cl-reset">${window.DEFAULT_CHECKLIST ? "内蔵のものに戻す" : "読み込みを解除"}</button>` : ""}
        </div>
        <p class="muted">試験名・合格点はチェックリストCSVで決まります。評価データがある間は差し替えできません。</p>
      </section>

      <section class="card">
        <h3>学年の切り替え</h3>
        <div class="slots">
          ${Object.entries(SLOTS).map(([k, label]) => `
            <button class="slot-btn ${k === slot ? "sel" : ""}" data-slot-go="${k}" ${k === slot ? "disabled" : ""}>
              <b><span class="grade-mark" data-g="${k}">${label}</span>${k === slot ? "　いま開いています" : "　に切り替える"}</b><span>${esc(peekSlot(k))}</span>
            </button>`).join("")}
        </div>
        <p class="muted">名簿・採点・チェックリスト・教員名は、学年ごとに別々に保存されます。切り替えても、もう一方の学年のデータは消えません。<b>試験の前に、画面上部の学年が合っているか確認してください。</b></p>
      </section>

      <section class="card">
        <h3>オフライン動作</h3><p class="muted">アプリ ${APP_VERSION}</p>
        <p data-offline>${offlineBadge(true)}</p>
        <p class="muted">「オフライン準備完了」と表示されてから機内モードにしてください。表示されない場合は、Wi-Fiにつないだままアプリを開き直してください。</p>
        <button class="btn" data-act="offline-check">再確認</button>
      </section>

      <section class="card">
        <h3>データの消去</h3>
        <p class="muted">いま開いている「${SLOTS[slot]}」のデータだけを消去します。もう一方の学年のデータは消えません。試験後、結果CSVを書き出して集約が済んでから消去してください。</p>
        <button class="btn danger" data-act="wipe">${SLOTS[slot]}のデータを消去</button>
      </section>

      <section class="card"><h3>バックアップと復元</h3>
        <p>現在の「${SLOTS[slot]}」の名簿・評価途中の内容・チェックリスト・履歴をファイルに保存します。学生情報を含むため、成績と同じ場所で管理してください。</p>
        <div class="btns"><button class="btn" data-act="backup">バックアップを保存</button><button class="btn" data-act="restore">バックアップから復元</button></div>
      </section>
      <p class="muted center">データはこの端末内にのみ保存され、外部には送信されません。</p>
    </main>`;

  const on = (act, fn) => { const el = app.querySelector(`[data-act=${act}]`); if (el) el.onclick = fn; };
  on("back", () => go("home"));
  on("save", () => {
    const name = app.querySelector("#s-teacher").value.trim();
    if (!name) return alert("評価者（教員名）を入力してください。");
    for (const ev of Object.values(state.evals)) if (ev.status !== "none" && !ev.teacher) ev.teacher = state.teacher;
    state.teacher = name;
    if (save()) go("home");
  });
  on("cl-import", importChecklist);
  on("backup", exportBackup);
  on("restore", restoreBackup);
  on("offline-check", () => checkOffline());
  app.querySelectorAll(".slot-btn[data-slot-go]").forEach((b) => b.addEventListener("click", async () => {
    const next = b.dataset.slotGo;
    if (!(await confirmDialog(`${SLOTS[next]}に切り替え`, `<p><b>${SLOTS[next]}</b>の名簿と採点に切り替えます。</p><p>${SLOTS[slot]}のデータは消えずに残り、いつでも戻せます。</p><p class="muted">${esc(SLOTS[next])}：${esc(peekSlot(next))}</p>`, `${SLOTS[next]}に切り替える`))) return;
    switchSlot(next);
  }));
  on("cl-reset", async () => {
    if (hasEvalData()) return alert("評価データがあるため差し替えできません。先に結果を書き出し、データを消去してください。");
    if (!(await confirmDialog("チェックリストの解除", "<p>読み込んだチェックリストを解除します。</p>"))) return;
    state.checklist = null;
    save();
    render();
  });
  on("wipe", async () => {
    const shown = seenRaw; // この画面で見えている内容。別の画面が変えていたら、消さずに読み直す
    if (!upToDate("消去", shown)) return;
    if (!(await confirmDialog(`${SLOTS[slot]}のデータを消去`, `<p>「${SLOTS[slot]}」の名簿・評価結果・設定だけを消去します。もう一方の学年のデータは残ります。<b>元に戻せません。</b><br>結果CSVの受領・集約、必要なバックアップの保存は済んでいますか？</p>`, "消去に進む", true))) return;
    if (!(await confirmDialog("最終確認", `<p>「${SLOTS[slot]}」を本当に消去しますか？</p><p>${esc(peekSlot(slot))}</p>`, "消去する", true))) return;
    if (!upToDate("消去", shown)) return;
    // 印を先に付ける（消した後で付け損ねると、ほかの画面が古い内容を保存し直してしまう）
    const mark = new Date().toISOString(); let marked = true;
    try { localStorage.setItem(wipeKey(), mark); } catch { marked = false; } // 空きがないときは、消してから付ける
    try { localStorage.removeItem(storeKey()); } catch (e) { return alert("消去できませんでした：" + e.message); }
    if (!marked) try { localStorage.setItem(wipeKey(), mark); } catch {}
    seenWipe = mark; clearLostMemos();
    state = blankState(); loadError = ""; seenRaw = null;
    observedSignature = dataSignature(); persistence = { ok: true, at: null };
    go("home");
  });
}

function hasEvalData() {
  return Object.values(state.evals).some((e) => e.status !== "none");
}

// 減点欄の解釈：数値 / 「注意」 / 「測定 1以上=20 2以上=41」 / 「択一 1.9cm以下=0 2.0〜2.9cm=20 3.0cm以上=41」
function parsePoints(label, ptS) {
  const t = ptS.replace(/\s+/g, " ").trim();
  if (t === "注意") return { label, points: "注意" };
  if (t.startsWith("択一")) {
    if (!/^択一(?:\s+[^\s=＝:：]+\s*[=＝:：]\s*\d+)+$/.test(t)) return null;
    const choices = [...t.matchAll(/([^\s=＝:：]+)\s*[=＝:：]\s*(\d+)/g)].map((m) => ({ label: m[1], points: Number(m[2]) }));
    return choices.length && new Set(choices.map((c) => c.label)).size === choices.length ? { label, choices } : null;
  }
  if (t.startsWith("測定")) {
    if (!/^測定(?:\s+[\d.]+\s*(?:cm|ｃｍ)?\s*以上\s*[=＝:：]\s*\d+)+$/.test(t)) return null;
    const measure = [...t.matchAll(/([\d.]+)\s*(?:cm|ｃｍ)?\s*以上\s*[=＝:：]\s*(\d+)/g)]
      .map((m) => ({ min: Number(m[1]), points: Number(m[2]) }))
      .filter((x) => Number.isFinite(x.min) && Number.isFinite(x.points))
      .sort((a, b) => a.min - b.min);
    return measure.length ? { label, measure } : null;
  }
  const n = Number(t);
  return t !== "" && Number.isFinite(n) && n >= 0 && n <= 100 ? { label, points: n } : null;
}

async function importChecklist() {
  if (hasEvalData()) return alert("評価データがあるため差し替えできません。先に結果を書き出し、データを消去してください。");
  const file = await pickFile(".csv,text/csv,text/plain");
  if (!file) return;
  let rows;
  try { rows=parseCSV(await readTextFile(file)).filter(r=>r[0]!=="区分"); } catch(e){return alert("読み込んでいません："+e.message);}
  const groups = [];
  const errors = [];
  let title = file.name.replace(/\.csv$/i, "").replace(/^チェックリスト_/, "");
  let pass = 60;
  rows.forEach((r, i) => {
    const [category, name, maxS, label, ptS = "", imgS = ""] = r;
    // 「設定」行：試験名・合格点
    if (category === "設定") {
      if (name === "試験名" && maxS) title = maxS;
      else if (name === "合格点" && Number.isFinite(Number(maxS)) && maxS !== "") pass = Number(maxS);
      else errors.push(`${i + 2}行目`);
      return;
    }
    const max = maxS === "" || maxS == null ? NaN : Number(maxS);
    const item = parsePoints(label, ptS);
    if (!name || !label || !Number.isFinite(max) || !item) {
      errors.push(`${i + 2}行目`);
      return;
    }
    let g = groups[groups.length - 1];
    if (!g || g.name !== name || g.category !== category) {
      g = { category, name, max, items: [] };
      groups.push(g);
    }
    if (g.max !== max) errors.push(`${i + 2}行目：同じ項目群の減点上限が不一致`);
    const imgs = imgS.split(/[|｜、]/).map((x) => x.trim()).filter(Boolean).map((x) => (x.includes("/") ? x : `img/${x}`));
    if (imgs.length) g.images = [...(g.images || []), ...imgs];
    g.items.push(item);
  });
  if (errors.length) return alert("読み取れない行があります：" + errors.join("、") + "\n列は 区分, 実施項目, 減点上限, チェック内容, 減点（数値・注意・測定・択一）, 補足画像 です。");
  if (!groups.length) return alert("項目を読み取れませんでした。");
  try { validateChecklist({ title, passLine:pass, groups }); }
  catch(e) { return alert("読み込んでいません：" + e.message); }
  const version = checklistVersion(rows);
  const ok = await confirmDialog("チェックリストの読み込み",
    `<p>「${esc(title)}」：${groups.length} 項目群・${groups.reduce((n, g) => n + g.items.length, 0)} チェック項目</p>
     <p>合格点 <b>${pass}</b> 点以上　／　版 <b>${version}</b></p>
     <ul class="preview">${groups.map((g) => `<li>${esc(g.category)}／${esc(g.name)}（上限 ${g.max}）</li>`).join("")}</ul>`, "読み込む");
  if (!ok) return;
  state.checklist = { title, passLine: pass, version, groups };
  save();
  render();
}

// ---------- オフライン準備の状態 ----------
// ホーム画面のアプリはSafariとは別の保存領域を持つため、アプリ側で準備が終わったかを画面に出す

const OFFLINE_FILES = ["index.html", "app.js", "style.css", "checklist.js"];
let offline = { state: "checking", detail: "" }; // checking | pending | ready | error | unsupported
let swError = null;
let offlineTimer = null;

function offlineBadge(long = false) {
  const d = offline.detail ? `（${esc(offline.detail)}）` : "";
  switch (offline.state) {
    case "ready": return `<span class="chip ok">✓ オフライン準備完了</span>`;
    case "update": return `<span class="chip warn">新しい版があります</span> <button class="btn small" data-reopen>開き直す</button>`;
    case "pending": return `<span class="chip warn">オフライン準備中…</span>${long ? ` ネットにつないだままお待ちください${d}` : ""}`;
    case "error": return `<span class="chip err">オフライン準備エラー</span>${long ? ` ${d}` : ""}`;
    case "unsupported": return `<span class="chip">オフライン非対応</span>${long ? ` ${d}` : ""}`;
    default: return `<span class="chip">オフライン準備を確認中…</span>`;
  }
}

async function checkOffline() {
  clearTimeout(offlineTimer);
  let next;
  try {
    if (location.protocol === "file:" || !("serviceWorker" in navigator) || !window.caches) {
      next = { state: "unsupported", detail: "この環境ではオフライン機能を使えません" };
    } else if (swError) {
      next = { state: "error", detail: swError };
    } else {
      const reg = await navigator.serviceWorker.getRegistration();
      const missing = [];
      for (const f of OFFLINE_FILES) {
        if (!(await caches.match(new URL(f, location.href).href, { ignoreSearch: true }))) missing.push(f);
      }
      const newest = Math.max(0, ...(await caches.keys()).map((k) => +(/^jitsugi-eval-v(\d+)$/.exec(k)?.[1] || 0))); // sw.js の保存場所の名前に版が入っている
      if (reg && reg.active && !reg.installing && !missing.length && newest > +APP_VERSION.slice(1)) next = { state: "update", detail: "" };
      else if (reg && reg.active && !missing.length) next = { state: "ready", detail: "" };
      else next = { state: "pending", detail: !reg ? "登録待ち" : !reg.active ? "取り込み中" : `未保存：${missing.join("、")}` };
    }
  } catch (e) {
    next = { state: "error", detail: `${e.name}: ${e.message}` };
  }
  offline = next;
  // 入力中の欄を消さないよう、表示部分だけ差し替える
  document.querySelectorAll("[data-offline]").forEach((el) => {
    el.innerHTML = offlineBadge(el.tagName === "P");
  });
  if (offline.state === "pending" || offline.state === "checking") offlineTimer = setTimeout(checkOffline, 1500);
}

// ---------- ルーティング ----------

function go(name, studentId = null) {
  view = { name, studentId };
  render();
  window.scrollTo(0, 0);
}

function render() {
  if (loadError) view = { name: "settings", studentId: null }; // 読めない間に受けた入力は保存できないので、退避・復元・消去・学年の切り替えだけを使えるようにする
  if (view.name === "eval") renderEval();
  else if (view.name === "settings") renderSettings();
  else renderHome();
  if (loadError) app.querySelectorAll("input,select,textarea,button").forEach((el) => {
    if (!el.matches("[data-act=backup],[data-act=restore],[data-act=wipe],[data-act=offline-check],[data-slot-go]")) el.disabled = true;
  });
}

// 画面を描くたびに、学年の帯を先頭に付ける（採点画面は見出しの印と色の線で示す）
function decorate() {
  document.body.dataset.slot = slot;
  if (!app.querySelector("[data-save-status]")) {
    const host=view.name === "eval" ? (app.querySelector("header") || app) : app;
    host.insertAdjacentHTML(view.name === "eval" ? "beforeend" : "afterbegin", `<div class="save-status" data-save-status aria-live="polite">${saveStatusHTML()}</div>`);
    document.querySelectorAll("[data-retry-save]").forEach(el=>{el.onclick=()=>{save();render();};});
  }
  if (view.name !== "eval" && !app.querySelector(".slot-banner")) app.insertAdjacentHTML("afterbegin", slotBanner());
}
new MutationObserver(decorate).observe(app, { childList: true });

// 初回は設定から
if (!state.teacher && !state.students.length) view = { name: "settings" };
render();

// 端末の空き容量が逼迫しても消されにくくする
if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

if ("serviceWorker" in navigator && location.protocol !== "file:") {
  navigator.serviceWorker.register("sw.js")
    .then(() => navigator.serviceWorker.ready)
    .then(() => checkOffline())
    .catch((e) => { swError = `${e.name}: ${e.message}`; checkOffline(); });
  navigator.serviceWorker.addEventListener("controllerchange", () => checkOffline());
  navigator.serviceWorker.addEventListener("controllerchange", () => setTimeout(checkOffline, 1500)); // 切り替わった直後は、まだ取り込み中のことがある
}
checkOffline();

// 別の画面（タブ）が保存したら取り込む
window.addEventListener("storage", (e) => { if (e.key === storeKey() || e.key === wipeKey()) syncFromOthers(); });
document.addEventListener("visibilitychange", () => { if (!document.hidden) syncFromOthers(); });
window.addEventListener("pageshow", () => syncFromOthers());
window.addEventListener("focus", () => syncFromOthers());

document.addEventListener("click", (e) => {
  if (e.target.closest("[data-lost-memos]")) showLostMemos();
  else if (e.target.closest("[data-reopen]")) {
    if (!loadError && !persistence.ok) return alert("保存できていない入力があります。先に「再保存」か、設定からバックアップを保存してください。");
    location.reload();
  }
});

// 折りたたみ欄は使わない：見出し（summary）を押しても閉じないようにする
document.addEventListener("click", (e) => {
  if (e.target.closest("summary")) e.preventDefault();
}, true);
