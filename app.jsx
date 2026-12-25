// 割り勘・精算 v2（作業コピー・未デプロイ）
// 変更点: UID判定 / 購読エラー表示と再購読 / 二重登録防止 / 同時編集の競合検知(version)
//         CSV出力 / 即時精算 / 変更履歴(items/{id}/history)
//         前回複製 / 検索・絞り込み / 月別集計 / 予算表示(meta/budget)
//         レシート無料OCR試作(Tesseract.js遅延読み込み・端末内処理のみ、写真は保存/送信しない)
// 既存構造 rooms/main/items, settlements, meta/names と互換。旧データ(version/statusなし)も読める。
const {useState, useEffect, useMemo, useRef} = React;
const {Icon, Button, Chip, Card, Segment, Field, Notice} = window.UI;

const CATS = ["食費","外食費","日用品","交通費","宿泊費","娯楽費","買い物","その他"];
// 生活費台帳（2ページ目）専用カテゴリ。割り勘のCATSとは別に持つ
const HCATS = ["住居","光熱費","通信費","食費","日用品","交通費","医療費","娯楽費","その他"];
const MAX = 99999999;
const ROOM = "main";

// Firebase UIDでAさん/Bさんを決める（メールアドレスは公開コードに書かない）
const ROLE_BY_UID = {
  "djLWxXg7BmcgxTITxlECoXljxpF3": "A",
  "x425iaII7SUX1W4LjtfSuCqSELk2": "B"
};

const yen = n => `${Number(n).toLocaleString("ja-JP")}円`;
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const other = s => (s === "A" ? "B" : "A");
const versionOf = it => (typeof it.version === "number" ? it.version : 0);

// ---- 日付 ----
const pad = n => String(n).padStart(2, "0");
const toDateStr = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayStr = () => toDateStr(new Date());
const monthStr = () => todayStr().slice(0, 7);
const dateOf = it => it.date || toDateStr(new Date(it.createdAt));
const monthOf = it => dateOf(it).slice(0, 7);
const fmtDate = str => {
  const [y, m, d] = str.split("-").map(Number);
  const w = ["日","月","火","水","木","金","土"][new Date(y, m - 1, d).getDay()];
  return `${y !== new Date().getFullYear() ? y + "年" : ""}${m}月${d}日（${w}）`;
};
const fmtDateTime = ms => {
  const d = new Date(ms);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

function groupByDate(list){
  const map = new Map();
  [...list]
    .sort((a, b) => dateOf(b).localeCompare(dateOf(a)) || b.createdAt - a.createdAt)
    .forEach(it => {
      const k = dateOf(it);
      if(!map.has(k)) map.set(k, []);
      map.get(k).push(it);
    });
  return [...map.entries()];
}

// 精算計算（端数の1円はB側に加算）
function calc(items, me){
  const paid = {A:0, B:0}, owe = {A:0, B:0};
  let total = 0, splitTotal = 0, odd = false;
  items.forEach(i => {
    total += i.amount;
    paid[i.payer] += i.amount;
    if(i.burden === "A") owe.A += i.amount;
    else if(i.burden === "B") owe.B += i.amount;
    else {
      const a = Math.floor(i.amount / 2);
      owe.A += a;
      owe.B += i.amount - a;
      splitTotal += i.amount;
      if(i.amount % 2 === 1) odd = true;
    }
  });
  return {total, paid, owe, splitTotal, personalTotal: total - splitTotal, odd,
    balance: paid[me] - owe[me]};
}

function parseAmount(v){
  const s = String(v).replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 65248)).replace(/[,，\s]/g, "").trim();
  if(s === "") return {error:"金額を入力してください"};
  if(!/^-?\d+$/.test(s)) return {error:"金額は半角数字の整数で入力してください"};
  const n = Number(s);
  if(n <= 0) return {error:"0円より大きい金額を入力してください"};
  if(n > MAX) return {error:"金額が大きすぎます（9,999万円まで）"};
  return {value:n};
}
function validDate(v){ return /^\d{4}-\d{2}-\d{2}$/.test(v); }

// ---- 生活費台帳（2ページ目・純粋関数／テスト対象） ----
// 固定費の月次計上ID。同じ固定費・同じ月は同じIDになり、二重計上を防ぐ
const fixedPostingId = (fixedId, yyyyMm) => `${fixedId}_${yyyyMm}`;
// 計上日: 表示中の月の支払日（月末を超えたら月末に寄せる）
function fixedPostingDate(yyyyMm, dueDay){
  const [y, m] = yyyyMm.split("-").map(Number);
  const last = new Date(y, m, 0).getDate();
  const d = Math.min(Math.max(1, dueDay || 1), last);
  return `${yyyyMm}-${pad(d)}`;
}
// 表示中の月の集計（合計・項目別・支払い元別・固定/変動別・予算使用率）
function householdSummary(expenses, yyyyMm, budget){
  const list = expenses.filter(e => String(e.date || "").slice(0, 7) === yyyyMm);
  const byCat = {}; HCATS.forEach(c => byCat[c] = 0);
  const byPayer = {A: 0, B: 0, card: 0};
  let total = 0, fixedTotal = 0, variableTotal = 0;
  list.forEach(e => {
    total += e.amount;
    if(byCat[e.category] !== undefined) byCat[e.category] += e.amount;
    if(byPayer[e.payer] !== undefined) byPayer[e.payer] += e.amount;
    if(e.kind === "fixed") fixedTotal += e.amount; else variableTotal += e.amount;
  });
  const budgetTotal = HCATS.reduce((n, c) => n + ((budget && budget[c]) || 0), 0);
  return {list, total, byCat, byPayer, fixedTotal, variableTotal, count: list.length,
    budgetTotal, budgetPct: budgetTotal > 0 ? Math.round(total / budgetTotal * 100) : null};
}
// まだ計上されていない有効な固定費だけを返す
function unpostedFixed(fixedList, expenses, yyyyMm){
  const posted = new Set(expenses.map(e => e.id));
  return fixedList.filter(f => f.active !== false && !posted.has(fixedPostingId(f.id, yyyyMm)));
}

// ---- レシートOCR抽出（純粋関数・テスト対象） ----
// OCRテキストから合計金額・日付・店名候補を取り出す。写真そのものは扱わない。
function ocrNormalizeText(text){
  return String(text || "")
    .replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 65248))
    .replace(/[Ａ-Ｚａ-ｚ]/g, c => String.fromCharCode(c.charCodeAt(0) - 65248))
    .replace(/，/g, ",")
    .replace(/[￥¥]/g, "¥")
    .replace(/\r\n?/g, "\n");
}
const ocrCompact = s => String(s).replace(/[\s　]+/g, "");

// 1行の中の金額候補（日付・時刻・%・数量・電話番号の断片は除く）
function ocrAmountsInLine(line){
  const s = line
    .replace(/\d{4}\s*[\/\-.年]\s*\d{1,2}\s*[\/\-.月]\s*\d{1,2}\s*日?/g, " ")
    .replace(/\d{1,2}\s*月\s*\d{1,2}\s*日/g, " ")
    .replace(/\d{1,2}:\d{2}(:\d{2})?/g, " ")
    .replace(/\d+(?:\.\d+)?\s*%/g, " ")
    .replace(/\d+\s*(点|個|本|枚|袋|人|名|回|階|歳)/g, " ")
    // 数字の途中の O は 0 の読み違いとして直す（例: 1,O80）
    .replace(/(\d)[Oo](?=[\d,])/g, "$10")
    .replace(/([,\d])[Oo](?=\d)/g, "$10");
  const out = [];
  const re = /(?<![\d\-.])(¥\s*)?(\d{1,3}(?:,\d{3})+|\d{2,7})(?:\.\d{2})?(\s*円)?(?![\d\-])/g;
  let m;
  while((m = re.exec(s)) !== null){
    const value = Number(m[2].replace(/,/g, ""));
    if(value >= 1 && value <= MAX)
      out.push({value, hasYen: !!(m[1] || m[3]), hasComma: m[2].includes(","), index: m.index});
  }
  return out;
}

// 合計らしい行のキーワード（強い順）と、金額候補から外す行
const OCR_STRONG = ["税込合計","合計金額","合計額","総合計","お支払い金額","お支払金額","お支払い","お支払",
  "支払い金額","支払金額","支払額","ご請求金額","請求金額","請求額","お買上げ合計","お買い上げ合計",
  "お買上金額","お買い上げ金額","買上合計","ご利用金額","ご利用額","利用金額","利用額",
  "領収金額","お会計","会計金額","合計"];
const OCR_MEDIUM = [["税込",62],["クレジット",58],["カード支払",58],["現金",52],["小計",34],["金額",40]];
const OCR_EXCLUDE = ["お釣り","おつり","釣銭","お預り","お預かり","預り金","ポイント","残高","割引","値引",
  "クーポン","消費税","内税","外税","税率","対象額","単価","電話","TEL","登録番号","インボイス","領収書No","レシートNo"];

function ocrExtractAmount(lines){
  const compactLines = lines.map(ocrCompact);
  const candidates = [];
  lines.forEach((line, i) => {
    const c = compactLines[i];
    if(!c) return;
    const strong = OCR_STRONG.find(k => c.includes(k));
    const excluded = OCR_EXCLUDE.some(k => c.includes(k));
    // お釣り・ポイント等の行は候補にしない（同じ行に合計がある場合だけ拾う）
    if(excluded && !strong) return;
    const amounts = ocrAmountsInLine(line);
    // 合計の行に金額がなく、次の行に金額だけある形（ラベルと金額が別行）
    const prevStrong = !strong && !excluded && amounts.length > 0 && i > 0 &&
      OCR_STRONG.some(k => compactLines[i - 1].includes(k)) &&
      ocrAmountsInLine(lines[i - 1]).length === 0;
    amounts.forEach(a => {
      let score = 10;
      let label = "最大の金額候補";
      if(strong){ score = 100; label = "「" + strong + "」の行"; }
      else if(prevStrong){ score = 88; label = "合計の次の行"; }
      else {
        const med = OCR_MEDIUM.find(([k]) => c.includes(k));
        if(med){ score = med[1]; label = "「" + med[0] + "」の行"; }
      }
      if(a.hasYen) score += 8;
      if(a.hasComma) score += 4;
      score += Math.min(10, Math.log10(a.value) * 2);
      if(a.value < 50 && !strong && !prevStrong) score -= 20;
      // 年号らしい4桁（円・カンマなし）は金額らしくない
      if(a.value >= 1900 && a.value <= 2100 && !a.hasYen && !a.hasComma && !strong) score -= 30;
      candidates.push({value: a.value, score, label, line: i});
    });
  });
  if(candidates.length === 0) return {amount: null, amountLabel: ""};
  candidates.sort((x, y) => y.score - x.score || y.value - x.value || x.line - y.line);
  return {amount: candidates[0].value, amountLabel: candidates[0].label};
}

function ocrValidYmd(y, m, d){
  if(y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(y, m - 1, d);
  if(dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

function ocrExtractDate(text, now){
  const today = toDateStr(now || new Date());
  const found = [];
  const push = (y, m, d, prio) => {
    const s = ocrValidYmd(y, m, d);
    if(s) found.push({s, prio});
  };
  let m;
  const era = /令和\s*(元|\d{1,2})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g;
  while((m = era.exec(text)) !== null)
    push(2018 + (m[1] === "元" ? 1 : Number(m[1])), Number(m[2]), Number(m[3]), 0);
  const full = /(20\d{2})\s*[年\/\-.]\s*(\d{1,2})\s*[月\/\-.]\s*(\d{1,2})\s*日?/g;
  while((m = full.exec(text)) !== null)
    push(Number(m[1]), Number(m[2]), Number(m[3]), 1);
  if(found.length === 0){
    // 年なし（M月D日）は今年、未来になるなら去年として扱う
    const md = /(\d{1,2})\s*月\s*(\d{1,2})\s*日/g;
    const baseYear = (now || new Date()).getFullYear();
    while((m = md.exec(text)) !== null){
      let s = ocrValidYmd(baseYear, Number(m[1]), Number(m[2]));
      if(s && s > today) s = ocrValidYmd(baseYear - 1, Number(m[1]), Number(m[2]));
      if(s) found.push({s, prio: 2});
    }
  }
  if(found.length === 0) return "";
  found.sort((a, b) => a.prio - b.prio);
  // 未来日は読み違いの可能性が高いので、過去〜今日の候補を優先する
  const past = found.find(f => f.s <= today);
  return (past || found[0]).s;
}

const OCR_STORE_EXCLUDE = ["領収書","レシート","ありがとう","またのご来店","TEL","電話","FAX","登録番号",
  "インボイス","適格請求書","住所","営業時間","ポイント","クーポン","http","www.","@","〒","No.","NO."];
const OCR_STORE_HINT = ["店","ストア","マート","スーパー","コンビニ","薬局","ドラッグ","カフェ","レストラン",
  "食堂","市場","ホームセンター","百貨店","モール","SHOP","STORE","MART","CAFE"];

function ocrExtractStore(lines){
  let best = null;
  lines.slice(0, 10).forEach((raw, i) => {
    // 日本語の文字間に入った空白は詰める（OCRが分かち書きしやすい）
    let s = raw.replace(/([぀-ヿ一-鿿])\s+(?=[぀-ヿ一-鿿])/g, "$1").trim();
    s = s.replace(/^[*＊#＃\-_=~〜・:：]+/, "").replace(/[*＊#＃\-_=~〜・:：]+$/, "").trim();
    const c = ocrCompact(s);
    if(c.length < 2 || c.length > 30) return;
    if(OCR_STORE_EXCLUDE.some(k => c.includes(k))) return;
    if(/^\d+$/.test(c)) return;                                   // 数字だけ
    if((c.match(/\d/g) || []).length > c.length / 2) return;      // 数字が多すぎる
    if(/\d{1,2}:\d{2}/.test(c)) return;                           // 時刻
    if(/(都|道|府|県).{0,12}(市|区|町|村)/.test(c) && /(丁目|番地|号|\d+-\d+)/.test(c)) return; // 住所
    if(!/[぀-ヿ一-鿿A-Za-z]/.test(c)) return;
    let score = 30 - i * 3;                                       // 上の行ほど店名らしい
    if(OCR_STORE_HINT.some(k => c.includes(k))) score += 12;
    if(c.length >= 3 && c.length <= 16) score += 6;
    if(/[぀-ヿ一-鿿]/.test(c)) score += 4;
    if(!best || score > best.score) best = {store: s, score};
  });
  return best ? best.store : "";
}

// ---- 店名補正（よく行く店＋既存メモに近い場合だけ直す） ----
// 候補と別名。別名は英字表記・略称・長音なし表記など、レシートに出やすい形。
const OCR_STORE_CANDIDATES = [
  {name: "イオン長崎店", aliases: ["イオン長崎", "AEON長崎店"]},
  {name: "イオンチトセピア店", aliases: ["イオンチトセピア", "チトセピア"]},
  {name: "イオン東長崎店", aliases: ["イオン東長崎"]},
  {name: "イオン時津店", aliases: ["イオン時津"]},
  {name: "イオン", aliases: ["AEON"]},
  {name: "ドン・キホーテ", aliases: ["ドンキホーテ", "ドンキ", "DONQUIJOTE", "MEGAドン・キホーテ", "メガドンキ"]},
  {name: "ダイレックス", aliases: ["DIREX"]},
  {name: "マックスバリュ", aliases: ["MAXVALU", "マックスバリュー"]},
  {name: "ローソン", aliases: ["LAWSON"]},
  {name: "セブン-イレブン", aliases: ["セブンイレブン", "7-ELEVEN", "SEVENELEVEN", "セブン"]},
  {name: "はま寿司", aliases: ["はまずし"]},
  {name: "マクドナルド", aliases: ["MCDONALD", "MCDONALDS", "マック"]},
  {name: "スターバックス", aliases: ["STARBUCKS", "STARBUCKSCOFFEE", "スタバ"]},
  {name: "3COINS", aliases: ["スリーコインズ", "3コインズ"]},
  {name: "アミュプラザ", aliases: ["AMUPLAZA", "アミュ"]},
  // 長崎市内の店舗（2026-12-25 公式一覧で確認。コンビニはチェーン名のみ）
  {name: "ドン・キホーテ 浜町店", aliases: ["ドンキホーテ浜町店", "ドン・キホーテ浜町"]},
  {name: "ダイレックス新大工町ファンスクエア店", aliases: ["ダイレックス新大工町店"]},
  {name: "ダイレックス福田店", aliases: []},
  {name: "ダイレックス長崎店", aliases: []},
  {name: "ダイレックス平瀬店", aliases: []},
  {name: "ダイレックス東長崎店", aliases: []},
  {name: "ダイレックス三重店", aliases: []},
  {name: "ダイレックス岩見店", aliases: []},
  {name: "ダイレックス滑石店", aliases: []},
  {name: "ダイレックス若葉町店", aliases: []},
  {name: "マックスバリュ琴海店", aliases: ["マックスバリュ琴海"]},
  {name: "メルクス長崎店", aliases: ["マックスバリュメルクス長崎店", "MVメルクス長崎店", "メルクス長崎"]},
  {name: "マックスバリュ南長崎店", aliases: ["マックスバリュ南長崎"]},
  {name: "マックスバリュ本原店", aliases: ["マックスバリュ本原"]},
  {name: "マックスバリュ新大工町ファンスクエア店", aliases: ["マックスバリュ新大工町店", "マックスバリュ新大工町"]},
  {name: "はま寿司 長崎浜町店", aliases: ["はま寿司長崎浜町店"]},
  {name: "はま寿司 長崎小ヶ倉店", aliases: ["はま寿司長崎小ヶ倉店"]},
  {name: "マクドナルド長崎家野町店", aliases: []},
  {name: "マクドナルド長崎浜町店", aliases: []},
  {name: "マクドナルド長崎夢彩都店", aliases: []},
  {name: "マクドナルド34号東長崎店", aliases: []},
  {name: "マクドナルド江川マックスバリュ店", aliases: []},
  {name: "マクドナルド長崎ミスターマックスS.C.店", aliases: ["マクドナルド長崎ミスターマックス店"]},
  {name: "マクドナルドみらい長崎ココウォーク店", aliases: []},
  {name: "マクドナルド499浪の平店", aliases: []},
  {name: "マクドナルドJR長崎駅店", aliases: []},
  {name: "マクドナルド長崎滑石店", aliases: []},
  {name: "スターバックス ティー＆カフェ アミュプラザ長崎 本館1階店", aliases: ["スターバックスアミュプラザ長崎本館1階店", "スターバックスティーアンドカフェアミュプラザ長崎"]},
  {name: "スターバックス アミュプラザ長崎 新館店", aliases: ["スターバックスアミュプラザ長崎新館店"]},
  {name: "スターバックス 長崎ゆめタウン夢彩都店", aliases: ["スターバックス長崎ゆめタウン夢彩都店"]},
  {name: "スターバックス みらい長崎ココウォーク店", aliases: ["スターバックスみらい長崎ココウォーク店"]},
  {name: "スターバックス 長崎スタジアムシティ店", aliases: ["スターバックス長崎スタジアムシティ店"]},
  {name: "スターバックス 長崎ハマクロス411店", aliases: ["スターバックス長崎ハマクロス411店"]},
  {name: "3COINS+plus アミュプラザ長崎店", aliases: ["3COINSアミュプラザ長崎店", "スリーコインズアミュプラザ長崎店"]},
  {name: "3COINS+plus 長崎浜町店", aliases: ["3COINS長崎浜町店", "スリーコインズ長崎浜町店"]},
  {name: "3COINS+plus ゆめタウン夢彩都店", aliases: ["3COINSゆめタウン夢彩都店", "スリーコインズゆめタウン夢彩都店"]},
  {name: "アミュプラザ長崎", aliases: []},
  {name: "アミュプラザ長崎 本館", aliases: ["アミュプラザ長崎本館"]},
  {name: "アミュプラザ長崎 新館", aliases: ["アミュプラザ長崎新館"]},
  {name: "長崎街道かもめ市場", aliases: []}
];

// 比較用の正規化：全角半角・大文字小文字・カタカナ/ひらがな・長音・中黒・空白・記号のゆれを消す。
// 「一」はカタカナの間にあるとき長音「ー」の読み違いとして扱う（例：ドンキホ一テ）。
function normalizeStoreName(s){
  let t = String(s || "").normalize("NFKC").toLowerCase();
  t = t.replace(/([぀-ヿ])一(?=[぀-ヿ])/g, "$1ー");
  t = t.replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60)); // カタカナ→ひらがな
  const small = {"ぁ":"あ","ぃ":"い","ぅ":"う","ぇ":"え","ぉ":"お","っ":"つ","ゃ":"や","ゅ":"ゆ","ょ":"よ","ゎ":"わ","を":"お","ぢ":"じ","づ":"ず"};
  t = t.replace(/[ぁぃぅぇぉっゃゅょゎをぢづ]/g, c => small[c]);
  t = t.replace(/ー/g, "");                                                   // 長音の有無を無視
  t = t.replace(/[\s　・･·\-‐‑‒–—―_\/\\.,、。:：;；'’"“”()（）\[\]【】!！?？]/g, "");
  return t;
}

// 正規化しつつ、各文字が元の文字列のどの位置かも返す（部分補正で支店名等を残すため）
function normalizeStoreNameWithMap(s){
  const src = String(s || "");
  let norm = "", map = [];
  [...src].forEach((ch, i) => {
    const n = normalizeStoreName(ch);
    // 「一」単体では長音判定できないので、かなに挟まれた一はここで落とす
    const prev = src[i - 1] || "", next = src[i + 1] || "";
    if(ch === "一" && /[぀-ヿ]/.test(prev) && /[぀-ヿ]/.test(next)) return;
    for(const c of n){ norm += c; map.push(i); }
  });
  return {norm, map};
}

function editDistance(a, b){
  const A = [...a], B = [...b];
  if(A.length === 0) return B.length;
  if(B.length === 0) return A.length;
  let prev = Array.from({length: B.length + 1}, (_, j) => j);
  for(let i = 1; i <= A.length; i++){
    const cur = [i];
    for(let j = 1; j <= B.length; j++){
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (A[i - 1] === B[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[B.length];
}

// 補正してよい近さか。類似度0.8だけだと短い店名（イオン3文字で1文字違い=0.67）が直らないため、
// 短い店名は編集距離1以内を許可する。ただし先頭文字が違う短い名前は別店の可能性が高いので直さない。
function storeMatchAllowed(dist, targetNorm, aliasNorm){
  const len = Math.max([...targetNorm].length, [...aliasNorm].length);
  if(dist === 0) return true;
  const sim = 1 - dist / len;
  if(sim >= 0.8) return true;
  if(dist <= 1 && len >= 3 && [...targetNorm][0] === [...aliasNorm][0]) return true;
  if(dist <= 2 && len >= 6 && sim >= 0.7 && [...targetNorm][0] === [...aliasNorm][0]) return true;
  return false;
}

function commonPrefixLength(a, b){
  const A = [...a], B = [...b];
  let i = 0;
  while(i < A.length && i < B.length && A[i] === B[i]) i++;
  return i;
}

// 後半が数字・記号混じりに大きく崩れても、前半（チェーン＋地名）が長く一致し、
// 候補が1店に絞れる場合だけその店名へ寄せる。
// 例：マックスバリュ新大工町7ッメ217店 → マックスバリュ新大工町ファンスクエア店
function findPrefixStore(norm, candidates){
  const normLen = [...norm].length;
  const perName = new Map();
  candidates.forEach(cand => {
    if(cand.memo) return;
    [cand.name, ...cand.aliases].forEach(alias => {
      const aliasNorm = normalizeStoreName(alias);
      const aliasLen = [...aliasNorm].length;
      const prefix = commonPrefixLength(norm, aliasNorm);
      const suffix = norm.slice(prefix);
      if(prefix < 9) return;
      if(prefix < aliasLen * 0.55 || prefix < normLen * 0.5) return;
      if(aliasLen - prefix < 1 || normLen - prefix < 3) return;
      // 崩れた後半らしい形（数字混じり、または「店」で終わる）だけに限定する
      if(!/\d/.test(suffix) && !suffix.endsWith("店") && !suffix.endsWith("てん")) return;
      const prev = perName.get(cand.name);
      if(!prev || prefix > prev.prefix) perName.set(cand.name, {cand, prefix});
    });
  });
  const ranked = [...perName.values()].sort((a, b) => b.prefix - a.prefix);
  if(ranked.length === 0) return null;
  // 同じくらい前半が合う候補が複数あるときは誤補正を避ける
  if(ranked.length > 1 && ranked[0].prefix - ranked[1].prefix < 3) return null;
  return ranked[0].cand;
}

// 断片判定（最後の手段）：前半が英字等に大きく崩れても、候補店名の特徴的な
// 部分文字列（3文字以上）が複数一致し、2位と差がある場合だけその店名へ寄せる。
// 例：RYDRA/INY ュ新大工町 7 ンスクア店
//     →「ゆ新大工町」「んすく」がマックスバリュ新大工町ファンスクエア店に一致
// ダイレックス新大工町ファンスクエア店も「新大工町」「んすく」が合うが、
// 「ゆ新大工町」はマックスバリュ側だけなので、断片の珍しさ（候補55件中いくつに
// 出るか）で重み付けして差をつける。1断片だけ（新大工町だけ等）では直さない。
function findFragmentStore(norm, candidates){
  const formal = candidates.filter(c => !c.memo);
  const candNorms = formal.map(c => normalizeStoreName(c.name));
  const ocrChars = [...norm];
  const dfCache = new Map();
  const docFreq = text => {
    if(!dfCache.has(text))
      dfCache.set(text, candNorms.filter(n => n.includes(text)).length);
    return dfCache.get(text);
  };
  const ranked = formal.map((cand, ci) => {
    const candNorm = candNorms[ci];
    // OCRと候補の共通部分文字列（3文字以上、かな・漢字を含むもの）を集める
    const matches = [];
    for(let start = 0; start + 3 <= ocrChars.length; start++){
      for(let end = start + 3; end <= ocrChars.length; end++){
        const text = ocrChars.slice(start, end).join("");
        // かな・漢字を含む断片、または英数字だけでも4文字以上の断片（3COINS等）
        if(!/[぀-ヿ一-鿿]/.test(text) && end - start < 4) continue;
        const candStart = candNorm.indexOf(text);
        if(candStart < 0) continue;
        matches.push({text, start, end, candStart, candEnd: candStart + [...text].length,
          len: end - start, df: docFreq(text)});
      }
    }
    // 長い断片・珍しい断片を優先し、重ならない断片だけを選ぶ
    matches.sort((a, b) => b.len - a.len || a.df - b.df);
    const chosen = [];
    matches.forEach(m => {
      const overlap = chosen.some(c =>
        (m.start < c.end && c.start < m.end) || (m.candStart < c.candEnd && c.candStart < m.candEnd));
      if(!overlap) chosen.push(m);
    });
    const total = chosen.reduce((sum, m) => sum + m.len, 0);
    const longest = chosen.reduce((max, m) => Math.max(max, m.len), 0);
    // 珍しい断片ほど重くする（多くの候補に出る「長崎店」等は軽く）
    const score = chosen.reduce((sum, m) => sum + m.len / Math.sqrt(m.df), 0);
    return {cand, chosen, total, longest, score, candLen: [...candNorm].length};
  }).filter(r =>
    r.chosen.length >= 2 &&                    // 断片は複数必須（1断片だけでは直さない）
    r.total >= 7 &&
    r.longest >= 4 &&
    r.chosen.some(m => m.df <= 3) &&           // 特徴的な断片が少なくとも1つ
    r.total / r.candLen >= 0.35 &&
    r.total / ocrChars.length >= 0.35 &&
    r.score >= 5.5
  ).sort((a, b) => b.score - a.score);
  if(ranked.length === 0) return null;
  // 2位と差がなければ（例：新大工町ファンスクエア店だけでは2店が同点）直さない
  if(ranked.length > 1 &&
     (ranked[0].score - ranked[1].score < 1.5 || ranked[0].score < ranked[1].score * 1.2))
    return null;
  return ranked[0].cand;
}

// 店名を候補へ補正する。近くなければ元のまま返す。
// memoCandidates: 既存の支払いメモ（文字列配列）。よく使う表記ほど優先する。
// 戻り値 {store, original, corrected}
function correctStoreName(store, memoCandidates){
  const original = String(store || "").trim();
  if(!original) return {store: original, original, corrected: false};
  const {norm, map} = normalizeStoreNameWithMap(original);
  if(!norm) return {store: original, original, corrected: false};

  // 既存メモ候補（出現回数つき、店名らしくない長文は除く）
  const memoCount = new Map();
  (memoCandidates || []).forEach(m => {
    const t = String(m || "").trim();
    if(t.length >= 2 && t.length <= 24 && !/[。、]/.test(t)) memoCount.set(t, (memoCount.get(t) || 0) + 1);
  });
  const candidates = OCR_STORE_CANDIDATES.map(c => ({...c, bonus: 0, memo: false}));
  memoCount.forEach((count, name) => {
    if(!candidates.some(c => c.name === name))
      candidates.push({name, aliases: [], bonus: Math.min(0.03, count * 0.01), memo: true});
  });

  let best = null;
  const consider = (cand, aliasNorm, targetNorm, start, end) => {
    // start/end は norm 上の範囲。全体一致は start=0, end=norm.length
    const dist = editDistance(targetNorm, aliasNorm);
    if(!storeMatchAllowed(dist, targetNorm, aliasNorm)) return;
    const len = Math.max([...targetNorm].length, [...aliasNorm].length);
    const sim = 1 - dist / len;
    const isFull = start === 0 && end === norm.length;
    const remainder = norm.length - (end - start);
    if(!isFull){
      // 部分一致は、残りが支店名程度か、候補自体が長い場合だけ（関係ない店名への誤補正防止）
      if(dist > 1) return;
      if(remainder > 5 && [...aliasNorm].length < 5) return;
    }
    // 全体一致・長い候補・既存メモを優先するスコア（部分一致の別名に全体一致が負けないよう全体を強く優遇）
    const coverage = (end - start) / norm.length;
    const score = sim + (isFull ? 0.15 : -0.05) + coverage * 0.05
      + Math.min(0.04, [...aliasNorm].length * 0.005) + cand.bonus;
    if(!best || score > best.score) best = {cand, dist, start, end, isFull, score};
  };

  candidates.forEach(cand => {
    [cand.name, ...cand.aliases].forEach(alias => {
      const aliasNorm = normalizeStoreName(alias);
      if(!aliasNorm) return;
      consider(cand, aliasNorm, norm, 0, norm.length);
      if(cand.memo) return;   // 既存メモは全体一致に近い場合だけ使う
      // 支店名つき（例：イオソ長崎店）でも拾えるよう、候補長±1の窓でも比較する
      const aLen = [...aliasNorm].length;
      for(let w = Math.max(2, aLen - 1); w <= aLen + 1; w++){
        for(let start = 0; start + w <= norm.length; start++){
          if(start === 0 && start + w === norm.length) continue;
          consider(cand, aliasNorm, norm.slice(start, start + w), start, start + w);
        }
      }
    });
  });

  // 全体が近い候補がない場合、前半一致ルールで崩れた後半ごと候補店名へ寄せる
  if(!best || !best.isFull || best.dist > 2){
    const prefixCand = findPrefixStore(norm, candidates);
    if(prefixCand) return {store: prefixCand.name, original, corrected: prefixCand.name !== original};
  }
  let result = original;
  if(best && best.isFull){
    result = best.cand.name;
  } else if(best){
    // 一致した部分だけを候補名に置き換え、前後（支店名など）は元の表記のまま残す
    const srcChars = [...original];
    const from = map[best.start];
    const to = best.end < map.length ? map[best.end] : srcChars.length;
    result = srcChars.slice(0, from).join("") + best.cand.name + srcChars.slice(to).join("");
  }
  // 全体一致・部分一致・前半一致で直らなかった場合だけ、断片判定を最後の手段として使う
  if(result === original && !(best && best.isFull)){
    const fragmentCand = findFragmentStore(norm, candidates);
    if(fragmentCand) return {store: fragmentCand.name, original, corrected: fragmentCand.name !== original};
  }
  return {store: result, original, corrected: result !== original};
}

function extractReceipt(text, now, memoCandidates){
  const normalized = ocrNormalizeText(text);
  const lines = normalized.split("\n").map(l => l.trim()).filter(Boolean);
  const {amount, amountLabel} = ocrExtractAmount(lines);
  const rawStore = ocrExtractStore(lines);
  const fixed = correctStoreName(rawStore, memoCandidates);
  return {
    amount,
    amountLabel,
    date: ocrExtractDate(normalized, now),
    store: fixed.store,
    storeOriginal: fixed.original,
    storeCorrected: fixed.corrected
  };
}
// ---- /レシートOCR抽出 ----

// Tesseract.js はボタン押下時にだけCDNから読み込む（通常表示を重くしない）
let tesseractLoadPromise = null;
function loadTesseract(){
  if(window.Tesseract) return Promise.resolve(window.Tesseract);
  if(!tesseractLoadPromise){
    tesseractLoadPromise = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
      s.async = true;
      s.onload = () => window.Tesseract
        ? resolve(window.Tesseract)
        : reject(new Error("tesseract-load"));
      s.onerror = () => { tesseractLoadPromise = null; reject(new Error("tesseract-load")); };
      document.head.appendChild(s);
    });
  }
  return tesseractLoadPromise;
}

// 読み取り前に長辺を縮小し、白黒・コントラストを整える（端末内処理のみ）
async function prepareReceiptImage(file){
  try{
    if(!window.createImageBitmap) return file;
    let bitmap;
    try{ bitmap = await createImageBitmap(file, {imageOrientation: "from-image"}); }
    catch(e){ bitmap = await createImageBitmap(file); }
    const maxSide = 2200;
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    const ctx = canvas.getContext("2d");
    try{ ctx.filter = "grayscale(1) contrast(1.15)"; }catch(e){}
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    if(bitmap.close) bitmap.close();
    const blob = await new Promise(res => canvas.toBlob(res, "image/jpeg", 0.92));
    return blob || file;
  }catch(e){
    return file;
  }
}

// ---- CSV（UTF-8 BOM付き・Excelで文字化けしない） ----
const csvCell = v => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
function downloadCsv(filename, rows){
  const text = "\uFEFF" + rows.map(r => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
  const blob = new Blob([text], {type: "text/csv;charset=utf-8"});
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const roomRef = () => db.collection("rooms").doc(ROOM);
const itemsCol = () => roomRef().collection("items");
const settleCol = () => roomRef().collection("settlements");
const metaDoc = name => roomRef().collection("meta").doc(name);
const hhExpensesCol = () => roomRef().collection("householdExpenses");
const hhFixedCol = () => roomRef().collection("householdFixed");

// 変更履歴に残すスナップショット（idは含めない）
function snapshotOf(it){
  return {
    payer: it.payer, burden: it.burden, category: it.category, amount: it.amount,
    memo: it.memo || "", date: dateOf(it), createdAt: it.createdAt,
    updatedAt: it.updatedAt || it.createdAt, version: versionOf(it),
    settledAt: it.settledAt || null, settlementId: it.settlementId || null
  };
}

function App(){
  const [authUser, setAuthUser] = useState(undefined);
  const role = authUser ? (ROLE_BY_UID[authUser.uid] || null) : null;

  const [items, setItems] = useState([]);
  const [settlements, setSettlements] = useState([]);
  const [names, setNames] = useState({A:"", B:""});
  const [nameDraft, setNameDraft] = useState({A:"", B:""});
  const [budget, setBudget] = useState({});          // {カテゴリ: 月予算}
  const [budgetDraft, setBudgetDraft] = useState({});
  const [status, setStatus] = useState("connecting");
  const [syncError, setSyncError] = useState(null);  // {source, code}
  const [subNonce, setSubNonce] = useState(0);       // 再購読トリガー
  const [notice, setNotice] = useState("");
  const [undoItem, setUndoItem] = useState(null);
  const [tab, setTab] = useState("open");
  const [page, setPage] = useState("warikan");       // warikan(1ページ目) | household(2ページ目)

  // 生活費台帳（2ページ目）
  const [hhExpenses, setHhExpenses] = useState([]);
  const [hhFixed, setHhFixed] = useState([]);
  const [hhBudget, setHhBudget] = useState({});
  const [hhBudgetDraft, setHhBudgetDraft] = useState({});
  const [hhError, setHhError] = useState("");
  const [hhMonth, setHhMonth] = useState(monthStr());
  const [hhBusy, setHhBusy] = useState("");
  const [hhForm, setHhForm] = useState({date: todayStr(), category: HCATS[3], amount: "", payer: "card", memo: ""});
  const [hhFormErr, setHhFormErr] = useState("");
  const [fxForm, setFxForm] = useState({name: "", category: HCATS[0], amount: "", payer: "card", dueDay: "1"});
  const [fxFormErr, setFxFormErr] = useState("");

  const [payer, setPayer] = useState("A");
  const [burden, setBurden] = useState("split");
  const [cat, setCat] = useState(CATS[0]);
  const [amt, setAmt] = useState("");
  const [date, setDate] = useState(todayStr());
  const [memo, setMemo] = useState("");
  const [err, setErr] = useState("");
  const [lastId, setLastId] = useState(null);
  const [editId, setEditId] = useState(null);
  const [draft, setDraft] = useState(null);
  const [editErr, setEditErr] = useState("");

  // 検索・絞り込み・月別
  const [query, setQuery] = useState("");
  const [filterCat, setFilterCat] = useState("all");
  const [filterPayer, setFilterPayer] = useState("all");
  const [month, setMonth] = useState(monthStr());

  // 二重実行防止
  const [busy, setBusy] = useState("");              // add|edit|settle|undoSettle|delete|reset
  const pendingAddRef = useRef(null);                // 送信中の登録IDを固定（再試行でも同じID）

  // レシートOCR（試作）
  const [ocrBusy, setOcrBusy] = useState(false);
  const [ocrProgress, setOcrProgress] = useState(null);  // {label, pct}
  const [ocrError, setOcrError] = useState("");
  const [ocrSummary, setOcrSummary] = useState(null);    // {filled:[...], amountLabel}
  const receiptInputRef = useRef(null);

  const me = role || "A";
  const partner = other(me);
  const unsettled = useMemo(() => items.filter(i => !i.settledAt), [items]);
  const stats = useMemo(() => calc(unsettled, me), [unsettled, me]);
  const label = s => names[s] || (s === role ? "自分" : "相手");
  const burdenLabel = b => b === "split" ? "割り勘" : `${label(b)}の分`;
  // 既存のproposedデータも確定扱いで表示する（承認フローは廃止）
  const latestSettlementId = (settlements[0] || {}).id || null;

  // 絞り込み後の未精算
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return unsettled.filter(i =>
      (filterCat === "all" || i.category === filterCat) &&
      (filterPayer === "all" || i.payer === filterPayer) &&
      (!q || (i.memo || "").toLowerCase().includes(q) || i.category.includes(q)));
  }, [unsettled, query, filterCat, filterPayer]);
  const filtering = query.trim() !== "" || filterCat !== "all" || filterPayer !== "all";

  // 月別集計（精算済みも含む全件が対象）
  const monthItems = useMemo(() => items.filter(i => monthOf(i) === month), [items, month]);
  const monthStats = useMemo(() => {
    const byCat = {}; CATS.forEach(c => byCat[c] = 0);
    let total = 0; const paid = {A:0, B:0};
    monthItems.forEach(i => { total += i.amount; paid[i.payer] += i.amount; if(byCat[i.category] !== undefined) byCat[i.category] += i.amount; });
    return {total, paid, byCat, count: monthItems.length};
  }, [monthItems]);
  const months = useMemo(() => {
    const set = new Set(items.map(monthOf)); set.add(monthStr());
    return [...set].sort().reverse();
  }, [items]);

  useEffect(() => auth.onAuthStateChanged(u => setAuthUser(u || null)), []);

  // リアルタイム購読。どれか失敗したら画面に明示し、再購読/再読込できるようにする
  useEffect(() => {
    if(!authUser) return;
    setStatus("connecting");
    const onErr = source => e => {
      setStatus("error");
      setSyncError({source, code: e.code || "unknown"});
      if(e.code === "permission-denied")
        setNotice("このGoogleアカウントは利用が許可されていません。");
    };
    const ok = () => { setStatus("online"); setSyncError(null); };
    const unsubs = [
      itemsCol().onSnapshot(snap => {
        setItems(snap.docs.map(d => ({id: d.id, ...d.data()})));
        ok();
      }, onErr("支払い一覧")),
      settleCol().orderBy("createdAt", "desc").onSnapshot(snap => {
        setSettlements(snap.docs.map(d => ({id: d.id, ...d.data()})));
      }, onErr("精算履歴")),
      metaDoc("names").onSnapshot(snap => {
        const d = snap.data();
        setNames({A: (d && d.A) || "", B: (d && d.B) || ""});
      }, onErr("名前")),
      metaDoc("budget").onSnapshot(snap => {
        const d = snap.data() || {};
        const b = {}; CATS.forEach(c => { if(typeof d[c] === "number") b[c] = d[c]; });
        setBudget(b);
      }, onErr("予算")),
      // 生活費台帳。失敗しても1ページ目を止めないよう、エラーは2ページ目内だけに表示する
      hhExpensesCol().onSnapshot(snap => {
        setHhExpenses(snap.docs.map(d => ({id: d.id, ...d.data()})));
        setHhError("");
      }, e => setHhError("生活費の同期に失敗しています（" + (e.code || "unknown") + "）。Firestoreルールの公開が先に必要です。")),
      hhFixedCol().onSnapshot(snap => {
        setHhFixed(snap.docs.map(d => ({id: d.id, ...d.data()})));
      }, e => setHhError("固定費の同期に失敗しています（" + (e.code || "unknown") + "）。")),
      metaDoc("householdBudget").onSnapshot(snap => {
        const d = snap.data() || {};
        const b = {}; HCATS.forEach(c => { if(typeof d[c] === "number") b[c] = d[c]; });
        setHhBudget(b);
      }, e => setHhError("生活費予算の同期に失敗しています（" + (e.code || "unknown") + "）。"))
    ];
    return () => unsubs.forEach(u => u());
  }, [authUser, subNonce]);

  useEffect(() => { setNameDraft(d => ({...d, A: names.A})); }, [names.A]);
  useEffect(() => { setNameDraft(d => ({...d, B: names.B})); }, [names.B]);
  useEffect(() => {
    const d = {}; CATS.forEach(c => d[c] = budget[c] ? String(budget[c]) : "");
    setBudgetDraft(d);
  }, [budget]);
  useEffect(() => {
    if(!lastId) return;
    const t = setTimeout(() => setLastId(null), 2500);
    return () => clearTimeout(t);
  }, [lastId]);
  useEffect(() => {
    if(!undoItem) return;
    const t = setTimeout(() => setUndoItem(null), 5000);
    return () => clearTimeout(t);
  }, [undoItem]);
  useEffect(() => { if(role) setPayer(role); }, [role]);
  useEffect(() => {
    const d = {}; HCATS.forEach(c => d[c] = hhBudget[c] ? String(hhBudget[c]) : "");
    setHhBudgetDraft(d);
  }, [hhBudget]);

  const signIn = async () => {
    const provider = new firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({prompt: "select_account"});
    try{
      await auth.signInWithPopup(provider);
    }catch(e){
      if(e.code === "auth/popup-blocked"){
        setNotice("ログイン用のポップアップがブロックされました。ブラウザの設定でこのサイトのポップアップを許可して、もう一度押してください。");
      } else if(e.code !== "auth/popup-closed-by-user" && e.code !== "auth/cancelled-popup-request"){
        setNotice("ログインに失敗しました。LINEなどのアプリ内ブラウザではなく、SafariやChromeで開き直してください。（" + e.code + "）");
      }
    }
  };
  const signOutGoogle = async () => {
    await auth.signOut();
    setItems([]); setSettlements([]); setUndoItem(null); setStatus("connecting");
    setHhExpenses([]); setHhFixed([]); setHhBudget({});
  };

  // ---- 登録（二重登録防止：送信中は無効化、IDは送信開始時に固定して再試行でも再利用） ----
  const add = async () => {
    if(busy || ocrBusy) return;
    const p = parseAmount(amt);
    if(p.error) return setErr(p.error);
    if(!validDate(date)) return setErr("日付を入力してください");
    if(!pendingAddRef.current) pendingAddRef.current = uid();
    const id = pendingAddRef.current;
    const now = Date.now();
    const item = {payer, burden, category: cat, amount: p.value, memo: memo.trim(), date,
      createdAt: now, updatedAt: now, version: 1, settledAt: null, settlementId: null};
    setBusy("add");
    try{
      await itemsCol().doc(id).set(item);
      pendingAddRef.current = null;
      setAmt(""); setMemo(""); setErr("");
      setLastId(id); setTab("open");
    }catch(e){
      // IDを保持したまま再試行できる（同じIDへのsetなので二重登録にならない）
      setNotice("登録に失敗しました。もう一度「登録する」を押すと同じ内容で再試行します。（" + e.code + "）");
    }finally{ setBusy(""); }
  };

  // 前回複製：直近の支払いをフォームへ入れる（金額・メモ含む、日付は今日）
  const duplicate = src => {
    const it = src || [...items].sort((a, b) => b.createdAt - a.createdAt)[0];
    if(!it) return setNotice("複製できる支払いがまだありません。");
    setPayer(it.payer); setBurden(it.burden); setCat(it.category);
    setAmt(String(it.amount)); setMemo(it.memo || ""); setDate(todayStr()); setErr("");
    setNotice("前回の内容を入力欄に入れました。確認して「登録する」を押してください。");
    window.scrollTo({top: 0, behavior: "smooth"});
  };

  // ---- レシートOCR：端末内だけで読み取り、結果を入力欄へ入れる（登録はしない） ----
  const runReceiptOcr = async file => {
    if(!file || ocrBusy) return;
    if(file.type && !file.type.startsWith("image/")){
      setOcrSummary(null);
      setOcrError("画像ファイルを選んでください。");
      return;
    }
    setOcrBusy(true);
    setOcrError("");
    setOcrSummary(null);
    setErr("");
    setOcrProgress({label: "読み取りの準備中", pct: 0});
    const statusLabel = {
      "loading tesseract core": "読み取りの準備中",
      "initializing tesseract": "読み取りの準備中",
      "loading language traineddata": "日本語データを読み込み中（初回は少し時間がかかります）",
      "initializing api": "読み取りの準備中",
      "recognizing text": "レシートを読み取り中"
    };
    let worker = null;
    try{
      const Tesseract = await loadTesseract();
      const image = await prepareReceiptImage(file);
      worker = await Tesseract.createWorker("jpn+eng", 1, {
        logger: m => setOcrProgress({
          label: statusLabel[m.status] || "読み取り中",
          pct: Math.round((m.progress || 0) * 100)
        })
      });
      const {data} = await Promise.race([
        worker.recognize(image),
        new Promise((_, reject) => setTimeout(() => reject(new Error("ocr-timeout")), 120000))
      ]);
      const text = (data && data.text) || "";
      if(!text.trim()) throw new Error("ocr-empty");
      const r = extractReceipt(text, null, items.map(i => i.memo));
      const filled = [];
      if(r.amount){ setAmt(String(r.amount)); filled.push("金額 " + yen(r.amount)); }
      if(r.date){ setDate(r.date); filled.push("日付 " + fmtDate(r.date)); }
      if(r.store){
        setMemo(r.store.slice(0, 60));
        filled.push(r.storeCorrected
          ? "メモ「" + r.store + "」（読み取り「" + r.storeOriginal + "」から補正）"
          : "メモ「" + r.store + "」");
      }
      if(filled.length === 0){
        setOcrError("金額・日付・店名を読み取れませんでした。レシート全体が入るよう、明るい場所でまっすぐ撮り直すか、手で入力してください。");
      } else {
        setOcrSummary({filled, amountLabel: r.amountLabel, hasAmount: !!r.amount,
          storeCorrection: r.storeCorrected ? {from: r.storeOriginal, to: r.store} : null});
      }
    }catch(e){
      setOcrError(e && e.message === "tesseract-load"
        ? "読み取り機能を読み込めませんでした。通信環境を確認して、もう一度試すか、手で入力してください。"
        : "レシートを読み取れませんでした。レシート全体が入るよう、明るい場所でまっすぐ撮り直すか、手で入力してください。");
    }finally{
      if(worker){ try{ await worker.terminate(); }catch(e){} }
      setOcrBusy(false);
      setOcrProgress(null);
    }
  };

  const startEdit = it => {
    setEditId(it.id);
    setDraft({payer: it.payer, burden: it.burden, category: it.category,
      amount: String(it.amount), memo: it.memo || "", date: dateOf(it),
      baseVersion: versionOf(it), baseUpdatedAt: it.updatedAt || it.createdAt});
    setEditErr("");
  };

  // ---- 編集（競合検知＋変更履歴をトランザクションで原子的に） ----
  const saveEdit = async id => {
    if(busy) return;
    const p = parseAmount(draft.amount);
    if(p.error) return setEditErr(p.error);
    if(!validDate(draft.date)) return setEditErr("日付を入力してください");
    setBusy("edit");
    try{
      const ref = itemsCol().doc(id);
      await db.runTransaction(async tx => {
        const snap = await tx.get(ref);
        if(!snap.exists) throw Object.assign(new Error("deleted"), {code: "app/deleted"});
        const cur = snap.data();
        if(versionOf(cur) !== draft.baseVersion || (cur.updatedAt || cur.createdAt) !== draft.baseUpdatedAt)
          throw Object.assign(new Error("conflict"), {code: "app/conflict"});
        const now = Date.now();
        tx.set(ref.collection("history").doc(uid()),
          {action: "edit", by: me, at: now, before: snapshotOf({id, ...cur})});
        tx.update(ref, {payer: draft.payer, burden: draft.burden, category: draft.category,
          amount: p.value, memo: draft.memo.trim(), date: draft.date,
          updatedAt: now, version: versionOf(cur) + 1});
      });
      setEditId(null); setLastId(id);
    }catch(e){
      if(e.code === "app/conflict")
        setEditErr("相手が先にこの支払いを変更しました。画面を閉じて最新の内容を確認してから、もう一度編集してください。");
      else if(e.code === "app/deleted")
        setEditErr("この支払いは削除されています。");
      else
        setEditErr("保存に失敗しました。（" + e.code + "）");
    }finally{ setBusy(""); }
  };

  // ---- 削除（削除前の内容をhistoryへ残す） ----
  const remove = async id => {
    if(busy) return;
    if(!window.confirm("この支払いを削除しますか？\n（二人の画面から同時に消えます。削除前の内容は変更履歴に残ります）")) return;
    const target = items.find(i => i.id === id);
    setBusy("delete");
    try{
      const ref = itemsCol().doc(id);
      await db.runTransaction(async tx => {
        const snap = await tx.get(ref);
        if(!snap.exists) return;
        tx.set(ref.collection("history").doc(uid()),
          {action: "delete", by: me, at: Date.now(), before: snapshotOf({id, ...snap.data()})});
        tx.delete(ref);
      });
      if(editId === id) setEditId(null);
      if(target){
        const {id: _id, ...data} = target;
        setUndoItem({id, data});
      }
    }catch(e){
      setNotice("削除に失敗しました。（" + e.code + "）");
    }finally{ setBusy(""); }
  };

  const undoDelete = async () => {
    if(!undoItem || busy) return;
    const {id, data} = undoItem;
    setUndoItem(null);
    try{
      await itemsCol().doc(id).set({...data, version: versionOf(data) + 1, updatedAt: Date.now()});
    }catch(e){
      setNotice("元に戻せませんでした。（" + e.code + "）");
    }
  };

  const saveName = async s => {
    const v = nameDraft[s].trim();
    if(v === names[s]) return;
    try{
      await metaDoc("names").set({[s]: v}, {merge: true});
    }catch(e){
      setNotice("名前の保存に失敗しました。（" + e.code + "）");
    }
  };

  const saveBudget = async c => {
    const raw = (budgetDraft[c] || "").trim();
    const v = raw === "" ? 0 : Number(raw.replace(/[,，\s]/g, ""));
    if(!Number.isInteger(v) || v < 0 || v > MAX){
      setNotice("予算は0以上の整数で入力してください。");
      setBudgetDraft(d => ({...d, [c]: budget[c] ? String(budget[c]) : ""}));
      return;
    }
    if(v === (budget[c] || 0)) return;
    try{
      await metaDoc("budget").set({[c]: v, updatedAt: Date.now()}, {merge: true});
    }catch(e){
      setNotice("予算の保存に失敗しました。（" + e.code + "）");
    }
  };


  // ---- 生活費台帳（2ページ目） ----
  const hhSummary = useMemo(() => householdSummary(hhExpenses, hhMonth, hhBudget),
    [hhExpenses, hhMonth, hhBudget]);
  const hhMonths = useMemo(() => {
    const set = new Set(hhExpenses.map(e => String(e.date || "").slice(0, 7)).filter(Boolean));
    set.add(monthStr());
    return [...set].sort().reverse();
  }, [hhExpenses]);
  const payerLabel = v => v === "card" ? "共通カード" : label(v);

  const addHouseholdExpense = async () => {
    if(hhBusy) return;
    const p = parseAmount(hhForm.amount);
    if(p.error) return setHhFormErr(p.error);
    if(!validDate(hhForm.date)) return setHhFormErr("日付を入力してください");
    setHhBusy("addExpense");
    try{
      const now = Date.now();
      await hhExpensesCol().doc(uid()).set({
        date: hhForm.date, category: hhForm.category, amount: p.value,
        payer: hhForm.payer, kind: "variable", fixedId: null,
        memo: hhForm.memo.trim().slice(0, 60), createdAt: now, updatedAt: now});
      setHhForm(f => ({...f, amount: "", memo: ""}));
      setHhFormErr("");
      setNotice("生活費を登録しました。");
    }catch(e){
      setHhFormErr("登録に失敗しました。（" + e.code + "）");
    }finally{ setHhBusy(""); }
  };

  const removeHouseholdExpense = async e => {
    if(hhBusy) return;
    if(!window.confirm(`この生活費を削除しますか？\n\n${e.memo || e.category}／${yen(e.amount)}`)) return;
    setHhBusy("deleteExpense");
    try{ await hhExpensesCol().doc(e.id).delete(); }
    catch(err){ setNotice("削除に失敗しました。（" + err.code + "）"); }
    finally{ setHhBusy(""); }
  };

  const addFixed = async () => {
    if(hhBusy) return;
    const name = fxForm.name.trim();
    if(!name) return setFxFormErr("固定費の名前を入力してください");
    const p = parseAmount(fxForm.amount);
    if(p.error) return setFxFormErr(p.error);
    const dueDay = Number(fxForm.dueDay);
    if(!Number.isInteger(dueDay) || dueDay < 1 || dueDay > 31)
      return setFxFormErr("支払日は1〜31で入力してください");
    setHhBusy("addFixed");
    try{
      const now = Date.now();
      await hhFixedCol().doc(uid()).set({
        name: name.slice(0, 40), category: fxForm.category, amount: p.value,
        payer: fxForm.payer, dueDay, active: true, createdAt: now, updatedAt: now});
      setFxForm(f => ({...f, name: "", amount: ""}));
      setFxFormErr("");
      setNotice("固定費を登録しました。");
    }catch(e){
      setFxFormErr("登録に失敗しました。（" + e.code + "）");
    }finally{ setHhBusy(""); }
  };

  const toggleFixed = async f => {
    if(hhBusy) return;
    setHhBusy("toggleFixed");
    try{
      await hhFixedCol().doc(f.id).update({active: f.active === false, updatedAt: Date.now()});
    }catch(e){ setNotice("固定費の更新に失敗しました。（" + e.code + "）"); }
    finally{ setHhBusy(""); }
  };

  const removeFixed = async f => {
    if(hhBusy) return;
    if(!window.confirm(`固定費「${f.name}」を削除しますか？\n計上済みの生活費は消えません。`)) return;
    setHhBusy("deleteFixed");
    try{ await hhFixedCol().doc(f.id).delete(); }
    catch(e){ setNotice("削除に失敗しました。（" + e.code + "）"); }
    finally{ setHhBusy(""); }
  };

  // 表示中の月分の固定費を計上する。ID固定なので同じ月を二重計上しない
  const postFixedForMonth = async () => {
    if(hhBusy) return;
    const targets = unpostedFixed(hhFixed, hhExpenses, hhMonth);
    const monthLabel = hhMonth.replace("-", "年") + "月";
    if(targets.length === 0){
      setNotice(`${monthLabel}分の固定費は、すでに計上済みか対象がありません。`);
      return;
    }
    const total = targets.reduce((n, f) => n + f.amount, 0);
    if(!window.confirm(`${monthLabel}分の固定費${targets.length}件・合計${yen(total)}を生活費に計上します。\n\nよろしいですか？`)) return;
    setHhBusy("postFixed");
    try{
      const now = Date.now();
      const batch = db.batch();
      targets.forEach(f => {
        batch.set(hhExpensesCol().doc(fixedPostingId(f.id, hhMonth)), {
          date: fixedPostingDate(hhMonth, f.dueDay), category: f.category,
          amount: f.amount, payer: f.payer, kind: "fixed", fixedId: f.id,
          memo: f.name, createdAt: now, updatedAt: now});
      });
      await batch.commit();
      setNotice(`${monthLabel}分の固定費${targets.length}件を計上しました。`);
    }catch(e){
      setNotice("固定費の計上に失敗しました。（" + e.code + "）");
    }finally{ setHhBusy(""); }
  };

  const saveHouseholdBudget = async c => {
    const raw = (hhBudgetDraft[c] || "").trim();
    const v = raw === "" ? 0 : Number(raw.replace(/[,，\s]/g, ""));
    if(!Number.isInteger(v) || v < 0 || v > MAX){
      setNotice("予算は0以上の整数で入力してください。");
      setHhBudgetDraft(d => ({...d, [c]: hhBudget[c] ? String(hhBudget[c]) : ""}));
      return;
    }
    if(v === (hhBudget[c] || 0)) return;
    try{
      await metaDoc("householdBudget").set({[c]: v, updatedAt: Date.now()}, {merge: true});
    }catch(e){
      setNotice("生活費予算の保存に失敗しました。（" + e.code + "）");
    }
  };

  // ---- CSV出力 ----
  const exportItemsCsv = () => {
    const rows = [["日付","支払った人","負担","項目","金額","メモ","状態","精算ID","登録日時","更新日時","version"]];
    [...items].sort((a, b) => dateOf(a).localeCompare(dateOf(b)) || a.createdAt - b.createdAt)
      .forEach(i => rows.push([dateOf(i), label(i.payer), burdenLabel(i.burden), i.category, i.amount,
        i.memo || "", i.settledAt ? "精算済み" : "未精算", i.settlementId || "",
        fmtDateTime(i.createdAt), fmtDateTime(i.updatedAt || i.createdAt), versionOf(i)]));
    downloadCsv(`warikan-items-${todayStr()}.csv`, rows);
  };
  const exportSettlementsCsv = () => {
    const rows = [["精算日時","状態","精算した人","支払う人","受け取る人","金額","件数","合計"]];
    [...settlements].sort((a, b) => a.createdAt - b.createdAt)
      .forEach(s => rows.push([fmtDateTime(s.createdAt), "確定",
        label(s.by || s.proposedBy),
        s.from ? label(s.from) : "", s.to ? label(s.to) : "", s.amount, s.count, s.total]));
    downloadCsv(`warikan-settlements-${todayStr()}.csv`, rows);
  };

  // ---- 精算：未精算をそのまま精算済みに移して確定する ----
  const settle = async () => {
    if(busy || unsettled.length === 0) return;
    const b = stats.balance;
    let from = null, to = null, amount = 0;
    if(b > 0){ from = partner; to = me; amount = b; }
    else if(b < 0){ from = me; to = partner; amount = -b; }
    const who = amount === 0 ? "差額なし" : `${label(from)} から ${label(to)} へ ${yen(amount)}`;
    if(!window.confirm(`精算します。\n\n${unsettled.length}件／合計${yen(stats.total)}\n${who}\n\nよろしいですか？`)) return;
    const sid = uid();
    const now = Date.now();
    setBusy("settle");
    try{
      const refs = unsettled.map(i => itemsCol().doc(i.id));
      for(let k = 0; k < refs.length; k += 450){
        const batch = db.batch();
        refs.slice(k, k + 450).forEach(r => batch.update(r, {
          settledAt: now, settlementId: sid, updatedAt: now,
          version: firebase.firestore.FieldValue.increment(1)}));
        if(k === 0) batch.set(settleCol().doc(sid), {
          createdAt: now, from, to, amount, count: unsettled.length, total: stats.total,
          by: me, status: "confirmed", proposedBy: me, confirmedBy: me, confirmedAt: now});
        await batch.commit();
      }
      setEditId(null);
      setNotice(`精算しました（${who}）。`);
    }catch(e){
      setNotice("精算に失敗しました。（" + e.code + "）");
    }finally{ setBusy(""); }
  };

  // ---- 精算の取り消し（対象を未精算に戻し、履歴を消す） ----
  const revertSettlement = async (s, verb) => {
    const targets = items.filter(i => i.settlementId === s.id);
    const refs = targets.map(i => itemsCol().doc(i.id));
    const now = Date.now();
    for(let k = 0; k < Math.max(refs.length, 1); k += 450){
      const batch = db.batch();
      refs.slice(k, k + 450).forEach(r => batch.update(r, {
        settledAt: null, settlementId: null, updatedAt: now,
        version: firebase.firestore.FieldValue.increment(1)}));
      if(k + 450 >= refs.length) batch.delete(settleCol().doc(s.id));
      await batch.commit();
    }
    setNotice(`精算を${verb}ました。支払いは未精算に戻りました。`);
  };

  const undoSettle = async s => {
    if(busy) return;
    if(s.id !== latestSettlementId){
      setNotice("取り消せるのは最新の精算だけです。");
      return;
    }
    if(!window.confirm("この精算を取り消して、支払いを未精算に戻しますか？")) return;
    setBusy("undoSettle");
    try{ await revertSettlement(s, "取り消し"); }
    catch(e){ setNotice("取り消しに失敗しました。（" + e.code + "）"); }
    finally{ setBusy(""); }
  };

  const resetAll = async () => {
    if(busy) return;
    if(!window.confirm("すべての支払いと精算履歴を削除します。よろしいですか？")) return;
    if(!window.confirm("本当に全件削除しますか？二人の画面から同時に消えます。先にCSV出力でのバックアップをおすすめします。")) return;
    setBusy("reset");
    try{
      const refs = [...items.map(i => itemsCol().doc(i.id)), ...settlements.map(s => settleCol().doc(s.id))];
      for(let k = 0; k < refs.length; k += 450){
        const batch = db.batch();
        refs.slice(k, k + 450).forEach(r => batch.delete(r));
        await batch.commit();
      }
      setEditId(null); setUndoItem(null);
    }catch(e){
      setNotice("全件削除に失敗しました。（" + e.code + "）");
    }finally{ setBusy(""); }
  };

  if(authUser === undefined){
    return (
      <div className="wrap auth-wrap">
        <h1 className="title">waRikan</h1>
        <Card><div className="muted">確認中…</div></Card>
      </div>
    );
  }
  if(authUser === null){
    return (
      <div className="wrap auth-wrap">
        <h1 className="title">waRikan</h1>
        {notice && <Notice onDismiss={() => setNotice("")}>{notice}</Notice>}
        <Card title="ログイン">
          <p className="note" style={{marginTop:0, marginBottom:16}}>
            利用を許可されたGoogleアカウントでログインしてください。
          </p>
          <Button variant="primary" block onClick={signIn}>Googleでログイン</Button>
        </Card>
      </div>
    );
  }
  if(!role){
    return (
      <div className="wrap auth-wrap">
        <h1 className="title">waRikan</h1>
        <Card title="利用できないアカウントです">
          <p className="note" style={{marginTop:0, marginBottom:16}}>
            このGoogleアカウントは、二人の部屋に登録されていません。
          </p>
          <Button variant="secondary" block onClick={signOutGoogle}>別のアカウントでログイン</Button>
        </Card>
      </div>
    );
  }

  const b = stats.balance;
  const settleEl = stats.total === 0
    ? <div className="settle-hero done">
        <div className="done-icon"><Icon name="check" size={28} /></div>
        <div className="label" style={{marginTop:12}}>精算結果</div>
        <div className="amount-m">すべて精算済みです</div>
        <div className="sub-note">未精算の支払いはありません</div>
      </div>
    : b === 0
      ? <div className="settle-hero done">
          <div className="done-icon"><Icon name="check" size={28} /></div>
          <div className="label" style={{marginTop:12}}>精算結果</div>
          <div className="amount-m">差額はありません</div>
          <div className="sub-note">お互いの負担は同額です。送金はいりません</div>
        </div>
      : <div className="settle-hero">
          <div className="label">精算結果</div>
          <div className="lead">{b > 0 ? label(partner) : label(me)} から {b > 0 ? label(me) : label(partner)} へ</div>
          <div className="amount-xl">{yen(Math.abs(b))}</div>
          <div className="sub-note">送れば精算完了です</div>
        </div>;

  const meRatio = stats.total ? (stats.paid[me] / stats.total) * 100 : 50;
  const statusText = {online: "同期中", connecting: "接続中…", error: "エラー"}[status];
  const groups = groupByDate(filtered);
  const payerTone = who => who === "A" ? "solid" : "outline";
  const burdenTone = x => x === "split" ? "muted" : (x === "A" ? "solid" : "outline");
  const budgetCats = CATS.filter(c => budget[c] > 0);

  const renderItem = (it, readOnly) => {
    const isNew = it.id === lastId;
    const isEdit = !readOnly && it.id === editId && draft;
    const proxy = it.burden !== "split" && it.burden !== it.payer;
    return (
      <div key={it.id} className={"item" + (isNew ? " is-new" : "")}>
        {isEdit ? (
          <div>
            <Field label="支払った人">
              <Segment value={draft.payer} onChange={v => setDraft({...draft, payer: v})}
                options={[{value:"A", label: label("A")}, {value:"B", label: label("B")}]} />
            </Field>
            <Field label="負担（誰の分か）">
              <Segment value={draft.burden} onChange={v => setDraft({...draft, burden: v})} columns={3}
                options={[{value:"split", label:"割り勘"}, {value:"A", label: label("A") + "の分"}, {value:"B", label: label("B") + "の分"}]} />
            </Field>
            <Field label="日付">
              <input className="input" type="date" value={draft.date} onChange={e => setDraft({...draft, date: e.target.value})} />
            </Field>
            <Field label="支払い項目">
              <select className="input" value={draft.category} onChange={e => setDraft({...draft, category: e.target.value})}>
                {CATS.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </Field>
            <Field label="金額（円）" error={editErr}>
              <input className="input" type="text" inputMode="numeric" value={draft.amount}
                onChange={e => { setDraft({...draft, amount: e.target.value}); setEditErr(""); }} />
            </Field>
            <Field label="メモ（任意）">
              <input className="input" type="text" maxLength={60} value={draft.memo}
                onChange={e => setDraft({...draft, memo: e.target.value})} />
            </Field>
            <div className="acts">
              <Button variant="primary" disabled={!!busy} onClick={() => saveEdit(it.id)}>{busy === "edit" ? "保存中…" : "保存"}</Button>
              <Button variant="secondary" disabled={!!busy} onClick={() => setEditId(null)}>キャンセル</Button>
            </div>
          </div>
        ) : (
          <>
            <div className="item-top">
              <span className="item-icon" aria-hidden="true">{it.category.slice(0, 1)}</span>
              <div className="item-main">
                <div className="item-title">{it.memo || it.category}</div>
                <div className="item-meta">
                  <Chip tone={payerTone(it.payer)}>{label(it.payer)}が支払い</Chip>
                  <Chip tone={burdenTone(it.burden)}>{burdenLabel(it.burden)}</Chip>
                  {it.memo && <span className="item-cat">{it.category}</span>}
                </div>
              </div>
              <span className="amount-s">{yen(it.amount)}</span>
            </div>
            {proxy && <div className="item-note">{label(it.payer)}が{label(it.burden)}の分を立て替え</div>}
            {!readOnly && (
              <div className="acts">
                <Button variant="secondary" small className="icon-btn" disabled={!!busy} onClick={() => startEdit(it)}>
                  <Icon name="pencil" />編集
                </Button>
                <Button variant="secondary" small className="icon-btn" disabled={!!busy} onClick={() => duplicate(it)}>
                  <Icon name="plus" />複製
                </Button>
                <Button variant="danger" small className="icon-btn" disabled={!!busy} onClick={() => remove(it.id)}>
                  <Icon name="trash" />削除
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    );
  };

  return (
    <div className="wrap">
      <div className="head">
        <h1 className="title">waRikan</h1>
        <span className={"status " + status}><span className="status-dot"></span>{statusText}</span>
      </div>

      {syncError && (
        <Notice action={
          <span className="acts" style={{marginTop:0}}>
            <Button variant="primary" small onClick={() => { setSyncError(null); setSubNonce(n => n + 1); }}>再接続</Button>
            <Button variant="primary" small onClick={() => window.location.reload()}>再読込</Button>
          </span>
        }>{syncError.source}の同期に失敗しています（{syncError.code}）。表示が古い可能性があります。</Notice>
      )}
      {notice && <Notice onDismiss={() => setNotice("")}>{notice}</Notice>}
      {undoItem && (
        <Notice action={
          <Button variant="primary" small className="icon-btn" onClick={undoDelete}>
            <Icon name="undo" />元に戻す
          </Button>
        }>支払いを削除しました</Notice>
      )}

      <div className="tabs" style={{marginBottom:16}}>
        <Segment value={page} onChange={setPage}
          options={[
            {value:"warikan", label:"割り勘"},
            {value:"household", label:"生活費"}
          ]} />
      </div>

      {page === "warikan" && (
      <>
      <Card className="settle-card">
        {settleEl}
        <div className="settle-actions">
          <Button variant="primary" block onClick={settle} disabled={unsettled.length === 0 || !!busy}>
            <Icon name="check" />{busy === "settle" ? "精算中…" : "精算する"}
          </Button>
          <div className="note">押すと今の未精算が精算済みになります。精算後に登録した支払いは次の精算に入ります。</div>
        </div>
      </Card>

      <Card title="未精算分のサマリー">
        <div className="label">合計支払額</div>
        <div className="amount-xl" style={{marginBottom:14}}>{yen(stats.total)}</div>
        <div className="stats">
          <div className="stat"><div className="label">割り勘の合計</div><div className="amount-m">{yen(stats.splitTotal)}</div></div>
          <div className="stat"><div className="label">個人負担（立て替え等）</div><div className="amount-m">{yen(stats.personalTotal)}</div></div>
          <div className="stat"><div className="label">{label(me)}の負担合計</div><div className="amount-m">{yen(stats.owe[me])}</div></div>
          <div className="stat"><div className="label">{label(partner)}の負担合計</div><div className="amount-m">{yen(stats.owe[partner])}</div></div>
          <div className="stat"><div className="label">{label(me)}の支払合計</div><div className="amount-m">{yen(stats.paid[me])}</div></div>
          <div className="stat"><div className="label">{label(partner)}の支払合計</div><div className="amount-m">{yen(stats.paid[partner])}</div></div>
        </div>
        {stats.odd && <div className="note">割り勘の奇数金額で生じた1円の端数は、Bさん側の負担に含めています。</div>}
        <div className="bar">
          <div className="bar-a" style={{width: meRatio + "%"}}></div>
          <div className="bar-b" style={{width: (100 - meRatio) + "%"}}></div>
        </div>
        <div className="note" style={{marginTop:0}}>
          {stats.total === 0 ? "未精算の支払いはありません"
            : stats.paid[me] === stats.paid[partner] ? "支払額は同じです"
            : stats.paid[me] > stats.paid[partner]
              ? `${label(me)}が${yen(stats.paid[me] - stats.paid[partner])}多く支払っています`
              : `${label(partner)}が${yen(stats.paid[partner] - stats.paid[me])}多く支払っています`}
        </div>
      </Card>

      {/* 予算（今月・項目別） */}
      {budgetCats.length > 0 && (
        <Card title={`今月の予算（${monthStr()}）`}>
          {budgetCats.map(c => {
            const used = items.filter(i => monthOf(i) === monthStr() && i.category === c)
              .reduce((n, i) => n + i.amount, 0);
            const pct = Math.min(100, Math.round(used / budget[c] * 100));
            return (
              <div key={c} className="budget-row">
                <div className="sett-row">
                  <span>{c}</span>
                  <span className="label">{yen(used)} / {yen(budget[c])}（{pct}%）</span>
                </div>
                <div className="budget-bar"><div className={"budget-fill" + (used > budget[c] ? " over" : "")} style={{width: pct + "%"}}></div></div>
                {used > budget[c] && <div className="item-note">{yen(used - budget[c])} 超過しています</div>}
              </div>
            );
          })}
        </Card>
      )}

      <Card title="支払いを追加">
        <div className="ocr-box">
          <Button variant="secondary" block disabled={ocrBusy || !!busy}
            onClick={() => receiptInputRef.current && receiptInputRef.current.click()}>
            <Icon name="camera" />{ocrBusy ? "読み取り中…" : "レシートを撮って読み取る"}
          </Button>
          <input ref={receiptInputRef} type="file" accept="image/*" capture="environment"
            style={{display: "none"}} aria-hidden="true" tabIndex={-1}
            onChange={e => { const f = e.target.files && e.target.files[0]; e.target.value = ""; runReceiptOcr(f); }} />
          <div className="note ocr-note">
            写真は保存・送信されず、この端末の中だけで読み取ります。読み取った金額・日付・店名は下の入力欄に入るので、登録前に確認・修正してください。
          </div>
          {ocrProgress && (
            <div className="ocr-progress" role="status" aria-live="polite">
              <div className="ocr-progress-label">{ocrProgress.label}… {ocrProgress.pct}%</div>
              <div className="budget-bar">
                <div className="budget-fill" style={{width: ocrProgress.pct + "%"}}></div>
              </div>
            </div>
          )}
          {ocrSummary && (
            <div className="ocr-result" role="status">
              入力欄に入れました：{ocrSummary.filled.join("／")}
              {ocrSummary.hasAmount && ocrSummary.amountLabel
                ? `（金額は${ocrSummary.amountLabel}から）` : ""}
              {ocrSummary.storeCorrection
                ? `（店名は「${ocrSummary.storeCorrection.from}」を「${ocrSummary.storeCorrection.to}」に補正）` : ""}
              。読み違いがないか確認してから「登録する」を押してください。
            </div>
          )}
          {ocrError && <div className="err" role="alert">{ocrError}</div>}
        </div>
        <Field label="支払った人">
          <Segment value={payer} onChange={setPayer}
            options={[{value:"A", label: label("A")}, {value:"B", label: label("B")}]} />
        </Field>
        <Field label="負担（誰の分か）">
          <Segment value={burden} onChange={setBurden} columns={3}
            options={[{value:"split", label:"割り勘"}, {value:"A", label: label("A") + "の分"}, {value:"B", label: label("B") + "の分"}]} />
        </Field>
        <Field label="日付" htmlFor="date">
          <input id="date" className="input" type="date" value={date} onChange={e => { setDate(e.target.value); setErr(""); }} />
        </Field>
        <Field label="支払い項目" htmlFor="cat">
          <select id="cat" className="input" value={cat} onChange={e => setCat(e.target.value)}>
            {CATS.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
        </Field>
        <Field label="金額（円）" htmlFor="amt" error={err}>
          <input id="amt" className="input" type="text" inputMode="numeric" placeholder="例：3200"
            value={amt} onChange={e => { setAmt(e.target.value); setErr(""); }}
            onKeyDown={e => e.key === "Enter" && add()} />
        </Field>
        <Field label="メモ（任意）" htmlFor="memo">
          <input id="memo" className="input" type="text" placeholder="例：スーパーでの買い物" maxLength={60}
            value={memo} onChange={e => setMemo(e.target.value)}
            onKeyDown={e => e.key === "Enter" && add()} />
        </Field>
        <Button variant="primary" block onClick={add} disabled={!!busy || ocrBusy}>
          <Icon name="plus" />{busy === "add" ? "登録中…" : ocrBusy ? "読み取り中…" : "登録する"}
        </Button>
        <div className="acts">
          <Button variant="secondary" disabled={!!busy || ocrBusy || items.length === 0} onClick={() => duplicate(null)}>前回を複製</Button>
        </div>
      </Card>

      <Card className="list-card">
        <div className="tabs">
          <Segment value={tab} onChange={setTab}
            options={[
              {value:"open", label:`未精算（${unsettled.length}件）`},
              {value:"done", label:`精算済み（${settlements.length}回）`}
            ]} />
        </div>

        {tab === "open" && (
          <>
            <div className="filters">
              <input className="input" type="search" placeholder="メモ・項目で検索" value={query}
                onChange={e => setQuery(e.target.value)} aria-label="検索" />
              <select className="input" value={filterCat} onChange={e => setFilterCat(e.target.value)} aria-label="項目で絞り込み">
                <option value="all">すべての項目</option>
                {CATS.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
              <select className="input" value={filterPayer} onChange={e => setFilterPayer(e.target.value)} aria-label="支払った人で絞り込み">
                <option value="all">二人とも</option>
                <option value="A">{label("A")}が支払い</option>
                <option value="B">{label("B")}が支払い</option>
              </select>
            </div>
            {filtering && (
              <div className="note" style={{marginTop:0}}>
                {filtered.length}件・{yen(filtered.reduce((n, i) => n + i.amount, 0))}（絞り込み中）
                <button type="button" className="link-btn" onClick={() => { setQuery(""); setFilterCat("all"); setFilterPayer("all"); }}>解除</button>
              </div>
            )}
            {status === "connecting" && unsettled.length === 0 && <div className="muted">読み込み中…</div>}
            {status !== "connecting" && filtered.length === 0 && (
              <div className="muted">{filtering ? "条件に合う支払いはありません" : "未精算の支払いはありません"}</div>
            )}
            {groups.map(([d, list]) => (
              <div key={d}>
                <div className="dayhead">
                  <span>{fmtDate(d)}</span>
                  <span className="sum">{list.length}件・{yen(list.reduce((n, i) => n + i.amount, 0))}</span>
                </div>
                {list.map(it => renderItem(it, false))}
              </div>
            ))}
          </>
        )}

        {tab === "done" && (
          <>
            {settlements.length === 0 && <div className="muted">精算済みの履歴はまだありません</div>}
            {settlements.map(s => {
              const list = items.filter(i => i.settlementId === s.id);
              const sg = groupByDate(list);
              const canUndo = s.id === latestSettlementId;
              return (
                <details key={s.id} className="sett">
                  <summary>
                    <div className="sett-row">
                      <Chip tone="muted"><Icon name="check" size={12} />精算済み</Chip>
                      <span className="label">{fmtDateTime(s.createdAt)}</span>
                    </div>
                    <div className="sett-row" style={{marginTop:10}}>
                      <span style={{fontSize:14}}>
                        {s.amount === 0 ? "差額なし" : `${label(s.from)} から ${label(s.to)} へ`}
                      </span>
                      <span className="amount-s">{s.amount === 0 ? "—" : yen(s.amount)}</span>
                    </div>
                    <div className="item-note">
                      {s.count}件・合計{yen(s.total)}（タップで内訳）
                    </div>
                  </summary>
                  {sg.map(([d, l]) => (
                    <div key={d}>
                      <div className="dayhead" style={{margin:"14px 0 4px"}}><span>{fmtDate(d)}</span></div>
                      {l.map(it => (
                        <div key={it.id} className="mini">
                          <span>{it.category}・{label(it.payer)}が{burdenLabel(it.burden)}{it.memo ? "・" + it.memo : ""}</span>
                          <span style={{fontWeight:700}}>{yen(it.amount)}</span>
                        </div>
                      ))}
                    </div>
                  ))}
                  <div className="acts">
                    {canUndo
                      ? <Button variant="danger" small className="icon-btn" disabled={!!busy} onClick={() => undoSettle(s)}>この精算を取り消す</Button>
                      : <div className="note" style={{marginTop:0}}>後の精算があるため、この精算は取り消せません</div>}
                  </div>
                </details>
              );
            })}
          </>
        )}
      </Card>

      {/* 月別集計 */}
      <Card title="月別集計">
        <Field label="月" htmlFor="month">
          <select id="month" className="input" value={month} onChange={e => setMonth(e.target.value)}>
            {months.map(m => <option key={m} value={m}>{m.replace("-", "年")}月</option>)}
          </select>
        </Field>
        <div className="stats">
          <div className="stat"><div className="label">合計（{monthStats.count}件）</div><div className="amount-m">{yen(monthStats.total)}</div></div>
          <div className="stat"><div className="label">1日平均</div><div className="amount-m">{yen(monthStats.total ? Math.round(monthStats.total / new Date(Number(month.slice(0,4)), Number(month.slice(5,7)), 0).getDate()) : 0)}</div></div>
          <div className="stat"><div className="label">{label("A")}の支払</div><div className="amount-m">{yen(monthStats.paid.A)}</div></div>
          <div className="stat"><div className="label">{label("B")}の支払</div><div className="amount-m">{yen(monthStats.paid.B)}</div></div>
        </div>
        {CATS.filter(c => monthStats.byCat[c] > 0).map(c => (
          <div key={c} className="mini">
            <span>{c}{budget[c] > 0 ? `（予算${yen(budget[c])}）` : ""}</span>
            <span style={{fontWeight:700}}>{yen(monthStats.byCat[c])}</span>
          </div>
        ))}
        {monthStats.count === 0 && <div className="muted">この月の支払いはありません</div>}
      </Card>

      <Card title="設定">
        <div className="names">
          <Field label="Aさんの名前" htmlFor="nm-a">
            <input id="nm-a" className="input" value={nameDraft.A} placeholder="Aさん" maxLength={12}
              onChange={e => setNameDraft({...nameDraft, A: e.target.value})}
              onBlur={() => saveName("A")} />
          </Field>
          <Field label="Bさんの名前" htmlFor="nm-b">
            <input id="nm-b" className="input" value={nameDraft.B} placeholder="Bさん" maxLength={12}
              onChange={e => setNameDraft({...nameDraft, B: e.target.value})}
              onBlur={() => saveName("B")} />
          </Field>
        </div>

        <div className="label" style={{marginBottom:8}}>項目別の月予算（円・空欄で未設定）</div>
        <div className="budget-grid">
          {CATS.map(c => (
            <Field key={c} label={c} htmlFor={"bd-" + c}>
              <input id={"bd-" + c} className="input" type="text" inputMode="numeric" placeholder="未設定"
                value={budgetDraft[c] || ""}
                onChange={e => setBudgetDraft({...budgetDraft, [c]: e.target.value})}
                onBlur={() => saveBudget(c)} />
            </Field>
          ))}
        </div>

        <div className="label" style={{margin:"8px 0"}}>バックアップ（CSV出力）</div>
        <div className="acts" style={{marginTop:0}}>
          <Button variant="secondary" onClick={exportItemsCsv}>支払いCSV</Button>
          <Button variant="secondary" onClick={exportSettlementsCsv}>精算履歴CSV</Button>
        </div>
        <p className="note">
          ログイン中：{role === "A" ? "Aさん" : "Bさん"}。二人で同じ支払いデータを共有しています。
        </p>
        <div className="acts">
          <Button variant="secondary" onClick={signOutGoogle}>Googleからログアウト</Button>
        </div>
        <div style={{marginTop:16}}>
          <Button variant="danger" block onClick={resetAll} disabled={!!busy || (items.length === 0 && settlements.length === 0)}>全データを削除</Button>
        </div>
      </Card>
      </>
      )}

      {page === "household" && (
        <>
          {hhError && <Notice>{hhError}</Notice>}

          <Card title="生活費サマリー">
            <Field label="月" htmlFor="hh-month">
              <select id="hh-month" className="input" value={hhMonth} onChange={e => setHhMonth(e.target.value)}>
                {hhMonths.map(m => <option key={m} value={m}>{m.replace("-", "年")}月</option>)}
              </select>
            </Field>
            <div className="label">合計（{hhSummary.count}件）</div>
            <div className="amount-xl" style={{marginBottom:14}}>{yen(hhSummary.total)}</div>
            <div className="stats">
              <div className="stat"><div className="label">固定費</div><div className="amount-m">{yen(hhSummary.fixedTotal)}</div></div>
              <div className="stat"><div className="label">変動費</div><div className="amount-m">{yen(hhSummary.variableTotal)}</div></div>
              <div className="stat"><div className="label">{label("A")}の支払</div><div className="amount-m">{yen(hhSummary.byPayer.A)}</div></div>
              <div className="stat"><div className="label">{label("B")}の支払</div><div className="amount-m">{yen(hhSummary.byPayer.B)}</div></div>
              <div className="stat"><div className="label">共通カード</div><div className="amount-m">{yen(hhSummary.byPayer.card)}</div></div>
              <div className="stat"><div className="label">予算合計</div><div className="amount-m">{hhSummary.budgetTotal > 0 ? yen(hhSummary.budgetTotal) : "未設定"}</div></div>
            </div>
            {hhSummary.budgetTotal > 0 && (
              <div className="budget-row">
                <div className="sett-row">
                  <span>予算使用率</span>
                  <span className="label">{yen(hhSummary.total)} / {yen(hhSummary.budgetTotal)}（{hhSummary.budgetPct}%）</span>
                </div>
                <div className="budget-bar"><div className={"budget-fill" + (hhSummary.total > hhSummary.budgetTotal ? " over" : "")} style={{width: Math.min(100, hhSummary.budgetPct) + "%"}}></div></div>
                {hhSummary.total > hhSummary.budgetTotal && <div className="item-note">{yen(hhSummary.total - hhSummary.budgetTotal)} 超過しています</div>}
              </div>
            )}
            {HCATS.filter(c => hhSummary.byCat[c] > 0 || hhBudget[c] > 0).map(c => (
              <div key={c} className="mini">
                <span>{c}{hhBudget[c] > 0 ? `（予算${yen(hhBudget[c])}）` : ""}</span>
                <span style={{fontWeight:700}}>{yen(hhSummary.byCat[c])}</span>
              </div>
            ))}
            {hhSummary.count === 0 && <div className="muted">この月の生活費はまだありません</div>}
          </Card>

          <Card title="生活費を追加">
            <Field label="支払い元">
              <Segment value={hhForm.payer} onChange={v => setHhForm({...hhForm, payer: v})} columns={3}
                options={[{value:"A", label: label("A")}, {value:"B", label: label("B")}, {value:"card", label:"共通カード"}]} />
            </Field>
            <Field label="日付" htmlFor="hh-date">
              <input id="hh-date" className="input" type="date" value={hhForm.date}
                onChange={e => { setHhForm({...hhForm, date: e.target.value}); setHhFormErr(""); }} />
            </Field>
            <Field label="項目" htmlFor="hh-cat">
              <select id="hh-cat" className="input" value={hhForm.category}
                onChange={e => setHhForm({...hhForm, category: e.target.value})}>
                {HCATS.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </Field>
            <Field label="金額（円）" htmlFor="hh-amt" error={hhFormErr}>
              <input id="hh-amt" className="input" type="text" inputMode="numeric" placeholder="例：5000"
                value={hhForm.amount}
                onChange={e => { setHhForm({...hhForm, amount: e.target.value}); setHhFormErr(""); }}
                onKeyDown={e => e.key === "Enter" && addHouseholdExpense()} />
            </Field>
            <Field label="メモ（任意）" htmlFor="hh-memo">
              <input id="hh-memo" className="input" type="text" placeholder="例：電気代" maxLength={60}
                value={hhForm.memo}
                onChange={e => setHhForm({...hhForm, memo: e.target.value})}
                onKeyDown={e => e.key === "Enter" && addHouseholdExpense()} />
            </Field>
            <Button variant="primary" block onClick={addHouseholdExpense} disabled={!!hhBusy}>
              <Icon name="plus" />{hhBusy === "addExpense" ? "登録中…" : "登録する"}
            </Button>
          </Card>

          <Card title={`${hhMonth.replace("-", "年")}月の生活費`}>
            {hhSummary.list.length === 0 && <div className="muted">この月の生活費はまだありません</div>}
            {[...hhSummary.list]
              .sort((a, b) => String(b.date).localeCompare(String(a.date)) || b.createdAt - a.createdAt)
              .map(e => (
                <div key={e.id} className="item">
                  <div className="item-top">
                    <span className="item-icon" aria-hidden="true">{e.category.slice(0, 1)}</span>
                    <div className="item-main">
                      <div className="item-title">{e.memo || e.category}</div>
                      <div className="item-meta">
                        <Chip tone="outline">{payerLabel(e.payer)}</Chip>
                        <Chip tone="muted">{e.kind === "fixed" ? "固定費" : "変動費"}</Chip>
                        <span className="item-cat">{e.category}・{fmtDate(e.date)}</span>
                      </div>
                    </div>
                    <span className="amount-s">{yen(e.amount)}</span>
                  </div>
                  <div className="acts">
                    <Button variant="danger" small className="icon-btn" disabled={!!hhBusy}
                      onClick={() => removeHouseholdExpense(e)}>
                      <Icon name="trash" />削除
                    </Button>
                  </div>
                </div>
              ))}
          </Card>

          <Card title="固定費">
            <Button variant="primary" block onClick={postFixedForMonth} disabled={!!hhBusy || hhFixed.length === 0}>
              <Icon name="check" />{hhBusy === "postFixed" ? "計上中…" : `${hhMonth.replace("-", "年")}月分を計上する`}
            </Button>
            <div className="note">表示中の月の分だけ計上します。同じ月をもう一度押しても二重には入りません。</div>
            {hhFixed.length === 0 && <div className="muted">固定費はまだ登録されていません</div>}
            {[...hhFixed].sort((a, b) => (a.dueDay || 1) - (b.dueDay || 1)).map(f => {
              const posted = hhExpenses.some(e => e.id === fixedPostingId(f.id, hhMonth));
              return (
                <div key={f.id} className="item">
                  <div className="item-top">
                    <span className="item-icon" aria-hidden="true">{f.category.slice(0, 1)}</span>
                    <div className="item-main">
                      <div className="item-title">{f.name}</div>
                      <div className="item-meta">
                        <Chip tone="outline">{payerLabel(f.payer)}</Chip>
                        <Chip tone="muted">{f.active === false ? "停止中" : posted ? "今月計上済み" : "未計上"}</Chip>
                        <span className="item-cat">{f.category}・毎月{f.dueDay}日</span>
                      </div>
                    </div>
                    <span className="amount-s">{yen(f.amount)}</span>
                  </div>
                  <div className="acts">
                    <Button variant="secondary" small disabled={!!hhBusy} onClick={() => toggleFixed(f)}>
                      {f.active === false ? "再開" : "停止"}
                    </Button>
                    <Button variant="danger" small className="icon-btn" disabled={!!hhBusy} onClick={() => removeFixed(f)}>
                      <Icon name="trash" />削除
                    </Button>
                  </div>
                </div>
              );
            })}

            <div className="label" style={{margin:"16px 0 8px"}}>固定費を追加</div>
            <Field label="名前" htmlFor="fx-name" error={fxFormErr}>
              <input id="fx-name" className="input" type="text" placeholder="例：家賃" maxLength={40}
                value={fxForm.name}
                onChange={e => { setFxForm({...fxForm, name: e.target.value}); setFxFormErr(""); }} />
            </Field>
            <Field label="支払い元">
              <Segment value={fxForm.payer} onChange={v => setFxForm({...fxForm, payer: v})} columns={3}
                options={[{value:"A", label: label("A")}, {value:"B", label: label("B")}, {value:"card", label:"共通カード"}]} />
            </Field>
            <Field label="項目" htmlFor="fx-cat">
              <select id="fx-cat" className="input" value={fxForm.category}
                onChange={e => setFxForm({...fxForm, category: e.target.value})}>
                {HCATS.map(c => <option key={c} value={c}>{c}</option>)}
              </select>
            </Field>
            <Field label="月額（円）" htmlFor="fx-amt">
              <input id="fx-amt" className="input" type="text" inputMode="numeric" placeholder="例：77815"
                value={fxForm.amount}
                onChange={e => { setFxForm({...fxForm, amount: e.target.value}); setFxFormErr(""); }} />
            </Field>
            <Field label="支払日（1〜31）" htmlFor="fx-due">
              <input id="fx-due" className="input" type="text" inputMode="numeric"
                value={fxForm.dueDay}
                onChange={e => { setFxForm({...fxForm, dueDay: e.target.value}); setFxFormErr(""); }} />
            </Field>
            <Button variant="secondary" block onClick={addFixed} disabled={!!hhBusy}>
              <Icon name="plus" />{hhBusy === "addFixed" ? "登録中…" : "固定費を登録する"}
            </Button>
          </Card>

          <Card title="生活費の月予算">
            <div className="label" style={{marginBottom:8}}>項目別の月予算（円・空欄で未設定）</div>
            <div className="budget-grid">
              {HCATS.map(c => (
                <Field key={c} label={c} htmlFor={"hhbd-" + c}>
                  <input id={"hhbd-" + c} className="input" type="text" inputMode="numeric" placeholder="未設定"
                    value={hhBudgetDraft[c] || ""}
                    onChange={e => setHhBudgetDraft({...hhBudgetDraft, [c]: e.target.value})}
                    onBlur={() => saveHouseholdBudget(c)} />
                </Field>
              ))}
            </div>
          </Card>
        </>
      )}

    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")).render(<App />);
