// 旅行候補の取り込み（保留キュー経由）— 10_旅行候補取り込み仕様 確定版
// 実装: Claude（プロジェクト「割り勘エージェント」2026-12-27）
// 統合時の調整: Card/Field/Button は window.UI、ボタンは既存 Button、
// want/vote/votes は既存候補取り込みに合わせて付けない。

const TI_MAX = 8;
const TI_STOPS_MAX = 20000;
const TI_NAME_MAX = 60;
const TI_MEMO_MAX = 100;
const TI_KINDS = ["観光", "食事", "カフェ", "買い物", "宿泊", "移動", "体験・予約", "休憩", "その他"];

function tiCodePoints(s) { return [...String(s)].length; }

function tiNormalizeUrl(raw) {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch (e) { return null; }
  if (u.protocol !== "https:") return null;
  if (u.hostname !== "instagram.com" && u.hostname !== "www.instagram.com") return null;
  const m = /^\/(p|reel)\/([A-Za-z0-9_-]+)\/?$/.exec(u.pathname);
  if (!m) return null;
  return "https://www.instagram.com/" + m[1] + "/" + m[2] + "/";
}

function tiNameKey(s) {
  return String(s || "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

function tiNewId() {
  return "tp_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function tiParseStops(cur) {
  try {
    const a = JSON.parse((cur && cur.stopsJson) || "[]");
    return Array.isArray(a) ? a : null;
  } catch (e) { return null; }
}

function tiExistingKeys(stops, pendingForTrip) {
  const names = new Set(), urls = new Set();
  stops.forEach(s => {
    if (s && s.name) names.add(tiNameKey(s.name));
    const u = tiNormalizeUrl(s && s.url);
    if (u) urls.add(u);
  });
  pendingForTrip.forEach(p => {
    if (p.name) names.add(tiNameKey(p.name));
    if (p.url) urls.add(p.url);
  });
  return { names, urls };
}

function tiToStop(it, status) {
  return {
    name: it.name,
    time: "",
    day: 1,
    memo: it.memo || "",
    transport: "",
    stay: "",
    url: it.url,
    kind: it.kind || "その他",
    src: "AI提案",
    status
  };
}

function tiValidate(text, ctx) {
  let arr;
  try { arr = JSON.parse(text); }
  catch (e) { return { ok: false, errors: ["JSONとして読めません"] }; }
  if (!Array.isArray(arr)) return { ok: false, errors: ["配列（[ ... ]）で入れてください"] };
  if (arr.length < 1 || arr.length > TI_MAX)
    return { ok: false, errors: ["1回は1〜" + TI_MAX + "件まで（今回" + arr.length + "件）"] };
  if (ctx.pendingCount + arr.length > TI_MAX)
    return { ok: false, errors: ["新候補は合計" + TI_MAX + "件まで（現在" + ctx.pendingCount + "件）"] };

  const errors = [], items = [];
  const names = new Set(ctx.names), urls = new Set(ctx.urls);
  arr.forEach((c, i) => {
    const no = (i + 1) + "件目";
    if (!c || typeof c !== "object" || Array.isArray(c)) {
      errors.push(no + ": オブジェクトではありません"); return;
    }
    const url = tiNormalizeUrl(c.url);
    if (!url) { errors.push(no + ": Instagram投稿URL（/p/ または /reel/）ではありません"); return; }
    const rawName = typeof c.name === "string" ? c.name.trim() : "";
    const name = [...rawName].slice(0, TI_NAME_MAX).join("");
    if (!name) { errors.push(no + ": nameが空です"); return; }
    const key = tiNameKey(name);
    if (names.has(key)) { errors.push(no + ": 同じ名前が登録済み、または今回重複"); return; }
    if (urls.has(url)) { errors.push(no + ": 同じURLが登録済み、または今回重複"); return; }
    const kind = c.kind === undefined ? "その他" : c.kind;
    if (!TI_KINDS.includes(kind)) { errors.push(no + ": kindが不正（" + TI_KINDS.join("・") + "のいずれか）"); return; }
    const rawMemo = typeof c.memo === "string" ? c.memo.trim() : "";
    const memo = [...rawMemo].slice(0, TI_MEMO_MAX).join("");
    names.add(key); urls.add(url);
    items.push({ name, memo, url, kind });
  });

  return errors.length ? { ok: false, errors } : { ok: true, items };
}

function TripImportPanel({ db, roomRef, tripsCol, cur , onCountChange}) {
  const { Card, Field, Button, Icon } = window.UI;
  const pendingCol = () => roomRef().collection("tripPending");
  const tripId = cur ? cur.id : null;

  const [text, setText] = React.useState("");
  const [errors, setErrors] = React.useState([]);
  const [msg, setMsg] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [pending, setPending] = React.useState([]);
  React.useEffect(()=>{ if(onCountChange) onCountChange(pending.length); },[pending.length]);

  React.useEffect(() => {
    if (!tripId) { setPending([]); return; }
    const unsub = pendingCol().where("tripId", "==", tripId).onSnapshot(
      snap => {
        const list = snap.docs.map(d => ({ id: d.id, ...d.data() }))
          .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
        setPending(list);
      },
      err => setErrors(["新候補を読めませんでした（" + (err.code || "error") + "）"])
    );
    return unsub;
  }, [tripId]);

  if (!cur) return null;

  const onImport = async () => {
    if (busy) return;
    const stops = tiParseStops(cur);
    if (stops === null) { setErrors(["旅行データ（stopsJson）が壊れているため取り込めません"]); return; }
    const keys = tiExistingKeys(stops, pending);
    const r = tiValidate(text, { names: keys.names, urls: keys.urls, pendingCount: pending.length });
    if (!r.ok) { setErrors(r.errors); setMsg(""); return; }
    const projected = JSON.stringify([...stops, ...r.items.map(it => tiToStop(it, "planned"))]);
    if (tiCodePoints(projected) > TI_STOPS_MAX) {
      setErrors(["保存先の上限（" + TI_STOPS_MAX + "文字）を超えるため保存できません"]); setMsg(""); return;
    }
    setBusy(true);
    try {
      const batchId = "imp_" + Date.now().toString(36);
      const batch = db.batch();
      r.items.forEach(it => {
        batch.set(pendingCol().doc(tiNewId()), {
          tripId,
          name: it.name,
          memo: it.memo,
          url: it.url,
          kind: it.kind,
          status: "pending",
          createdAt: Date.now(),
          importBatchId: batchId
        });
      });
      await batch.commit();
      setErrors([]);
      setText("");
      setMsg(r.items.length + "件を新候補に入れました（まだ旅行には入っていません）");
    } catch (e) {
      setErrors(["保存に失敗しました（" + (e.code || e.message || "error") + "）"]);
    } finally {
      setBusy(false);
    }
  };

  const onApprove = async (p) => {
    if (busy) return;
    if (p.tripId !== tripId) { setErrors(["この候補の旅行が選択されていません"]); return; }
    setBusy(true);
    try {
      const ref = tripsCol().doc(tripId);
      const snap = await ref.get();
      const data = snap.data() || {};
      let stops;
      try {
        stops = JSON.parse(data.stopsJson || "[]");
        if (!Array.isArray(stops)) throw new Error("not array");
      } catch (e) {
        setErrors(["旅行データが壊れているため反映できません"]); return;
      }
      const keys = tiExistingKeys(stops, []);
      if (keys.names.has(tiNameKey(p.name)) || keys.urls.has(p.url)) {
        setErrors(["「" + p.name + "」は既に旅行に同じ候補があります。新候補の「削除」で消してください"]);
        return;
      }
      const next = [...stops, tiToStop(p, "planned")];
      const json = JSON.stringify(next);
      if (tiCodePoints(json) > TI_STOPS_MAX) {
        setErrors(["保存先の上限（" + TI_STOPS_MAX + "文字）を超えるため反映できません。計画を減らしてください"]);
        return;
      }
      const batch = db.batch();
      batch.update(ref, { stopsJson: json, updatedAt: Date.now() });
      batch.delete(pendingCol().doc(p.id));
      await batch.commit();
      setErrors([]);
      setMsg("「" + p.name + "」をルートに入れました");
    } catch (e) {
      setErrors(["反映に失敗しました（" + (e.code || e.message || "error") + "）"]);
    } finally {
      setBusy(false);
    }
  };

  const onReject = async (p) => {
    if (busy) return;
    try {
      await pendingCol().doc(p.id).delete();
    } catch (e) {
      setErrors(["削除に失敗しました（" + (e.code || e.message || "error") + "）"]);
    }
  };

  return (
    <div>
      <div style={{fontWeight:700,margin:"6px 0",display:"flex",alignItems:"center",gap:6}}><Icon name="bell" size={16}/>新候補</div>
      <details>
        <summary style={{fontSize:12,opacity:0.7,cursor:"pointer"}}>取り込み（Muse用）</summary>
      <div className="note">Museなどで作ったJSONを貼ってください。確認後に新候補へ入り、二人が「これを選ぶ」と旅行に入ります。</div>
      <Field label="取り込みJSON" htmlFor="tripImportJson">
        <textarea id="tripImportJson" className="input" rows={5}
          placeholder='[{"name":"...","memo":"...","url":"https://www.instagram.com/p/...","kind":"観光"}]'
          value={text} onChange={e => setText(e.target.value)} />
      </Field>
      <Button variant="primary" block disabled={busy || !text.trim()} onClick={onImport}>検証して新候補に入れる</Button>
      {errors.map((e, i) => <div key={i} className="err" role="alert">{e}</div>)}
      {msg && <div className="note">{msg}</div>}
      </details>
      
      {pending.length === 0 && <div className="muted">新しく届いた候補はありません</div>}
      {pending.map(p => (
        <div key={p.id} className="mini accent-edge">
          <span>
            <a href={p.url} target="_blank" rel="noopener noreferrer">{p.name}</a>
            <div className="note">{p.kind}{p.memo ? " / " + p.memo : ""}</div>
          </span>
          <span>
            <button className="btn ghost" disabled={busy} onClick={() => onApprove(p)}>これを選ぶ</button>
            <button className="btn ghost" disabled={busy} onClick={() => onReject(p)}>削除</button>
          </span>
        </div>
      ))}
    </div>
  );
}

// 探索依頼の進行表示（10_旅行候補取り込み仕様 / 11_旅行タブ画面仕様 段階2）
const INGEST_STALE_MS = 10 * 60 * 1000;
function describeBatch(batch, nowMs, requestAtMs) {
  const now = nowMs || Date.now();
  if (!batch) {
    if (requestAtMs && now - requestAtMs > INGEST_STALE_MS)
      return { kind: "fail", busy: false, text: "うまく探せませんでした。もう一度押せます。" };
    return { kind: "waiting", busy: true, text: "探しています…（このままほかの画面に移っても大丈夫です）" };
  }
  const n = batch.acceptedCount || 0;
  if (batch.status === "done")
    return { kind: "done", busy: false, text: "新しい候補が" + n + "件届きました" };
  if (batch.status === "failed")
    return { kind: "fail", busy: false, text: "うまく探せませんでした。もう一度押せます。" };
  if (now - (batch.updatedAt || 0) > INGEST_STALE_MS) {
    return n > 0
      ? { kind: "stopped", busy: false, text: "途中で止まりました。届いた" + n + "件は残っています。" }
      : { kind: "fail", busy: false, text: "うまく探せませんでした。もう一度押せます。" };
  }
  return { kind: "running", busy: true, text: "探しています…（" + n + "/3件 届きました）" };
}
