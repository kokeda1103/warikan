// 画面ロジック。計算・データ処理・Firestore操作は変更していません（表示のみ刷新）。
const {useState, useEffect, useMemo} = React;
const {Icon, Button, Chip, Card, Segment, Field, Notice} = window.UI;

const CATS = ["食費","外食費","日用品","交通費","宿泊費","娯楽費","買い物","その他"];
const MAX = 99999999;
const ROOM = "main";   // 利用者は許可された二人だけなので、部屋は一つ

// Googleアカウントのメールアドレスで、AさんかBさんを自動で決める（小文字で比較）
const ROLE_BY_EMAIL = {
  "kou.ikeda1103@gmail.com": "A",
  "kenaihenglai84@gmail.com": "B"
};

const yen = n => `${Number(n).toLocaleString("ja-JP")}円`;
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const other = s => (s === "A" ? "B" : "A");

// ---- 日付 ----
const pad = n => String(n).padStart(2, "0");
const toDateStr = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayStr = () => toDateStr(new Date());
const dateOf = it => it.date || toDateStr(new Date(it.createdAt));   // 日付がない昔のデータは登録日を使う
const fmtDate = str => {
  const [y, m, d] = str.split("-").map(Number);
  const w = ["日","月","火","水","木","金","土"][new Date(y, m - 1, d).getDay()];
  return `${y !== new Date().getFullYear() ? y + "年" : ""}${m}月${d}日（${w}）`;
};
const fmtDateTime = ms => {
  const d = new Date(ms);
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

// 日付ごとにまとめる（新しい日付が上、同じ日は新しい登録順）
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

// 精算計算（端末によらず同じ結果：端数の1円はB側に加算）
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
  return {
    total, paid, owe, splitTotal, personalTotal: total - splitTotal, odd,
    balance: paid[me] - owe[me]    // 正：相手が自分へ支払う / 負：自分が相手へ支払う
  };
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

const roomRef = () => db.collection("rooms").doc(ROOM);
const itemsCol = () => roomRef().collection("items");
const settleCol = () => roomRef().collection("settlements");

function App(){
  const [authUser, setAuthUser] = useState(undefined);  // undefined=確認中 / null=未ログイン / ユーザー
  const role = authUser ? (ROLE_BY_EMAIL[(authUser.email || "").toLowerCase()] || null) : null;

  const [items, setItems] = useState([]);
  const [settlements, setSettlements] = useState([]);
  const [names, setNames] = useState({A:"", B:""});
  const [nameDraft, setNameDraft] = useState({A:"", B:""});   // 入力中の名前（離れたときに保存）
  const [status, setStatus] = useState("connecting");   // connecting | online | error
  const [notice, setNotice] = useState("");
  const [undoItem, setUndoItem] = useState(null);       // 直前に削除した支払い（一定時間だけ元に戻せる）
  const [tab, setTab] = useState("open");                // open=未精算 / done=精算済み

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

  const me = role || "A";
  const partner = other(me);
  const unsettled = useMemo(() => items.filter(i => !i.settledAt), [items]);
  const stats = useMemo(() => calc(unsettled, me), [unsettled, me]);
  const label = s => names[s] || (s === role ? "自分" : "相手");
  const burdenLabel = b => b === "split" ? "割り勘" : `${label(b)}の分`;
  // 最新の精算（精算履歴は新しい順）。取り消せるのはこれだけ
  const latestSettlementId = settlements.length > 0 ? settlements[0].id : null;

  // Googleログイン状態の監視
  useEffect(() => {
    return auth.onAuthStateChanged(u => setAuthUser(u || null));
  }, []);

  // ログインしている間、データをリアルタイムで購読
  useEffect(() => {
    if(!authUser) return;
    setStatus("connecting");
    const unsubItems = itemsCol().onSnapshot(snap => {
      setItems(snap.docs.map(d => ({id: d.id, ...d.data()})));
      setStatus("online");
    }, e => {
      setStatus("error");
      setNotice(e.code === "permission-denied" ? "このGoogleアカウントは利用が許可されていません。" : "データの取得に失敗しました。（" + e.code + "）");
    });
    const unsubSettle = settleCol().orderBy("createdAt", "desc").onSnapshot(snap => {
      setSettlements(snap.docs.map(d => ({id: d.id, ...d.data()})));
    }, () => {});
    const unsubNames = roomRef().collection("meta").doc("names").onSnapshot(snap => {
      const d = snap.data();
      setNames({A: (d && d.A) || "", B: (d && d.B) || ""});
    }, () => {});
    return () => { unsubItems(); unsubSettle(); unsubNames(); };
  }, [authUser]);

  // 相手側で名前が変わったときは入力欄にも反映する
  useEffect(() => { setNameDraft(d => ({...d, A: names.A})); }, [names.A]);
  useEffect(() => { setNameDraft(d => ({...d, B: names.B})); }, [names.B]);

  useEffect(() => {
    if(!lastId) return;
    const t = setTimeout(() => setLastId(null), 2500);
    return () => clearTimeout(t);
  }, [lastId]);

  // 削除の取り消し：5秒経つと元に戻せなくなる
  useEffect(() => {
    if(!undoItem) return;
    const t = setTimeout(() => setUndoItem(null), 5000);
    return () => clearTimeout(t);
  }, [undoItem]);

  // 役割が決まったら、支払った人の初期値を自分にする
  useEffect(() => { if(role) setPayer(role); }, [role]);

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
    setItems([]); setSettlements([]);
    setUndoItem(null);
    setStatus("connecting");
  };

  const add = async () => {
    const p = parseAmount(amt);
    if(p.error) return setErr(p.error);
    if(!validDate(date)) return setErr("日付を入力してください");
    const id = uid();
    const now = Date.now();
    const item = {payer, burden, category: cat, amount: p.value, memo: memo.trim(), date, createdAt: now, updatedAt: now, settledAt: null, settlementId: null};
    setAmt(""); setMemo(""); setErr("");
    setLastId(id);
    setTab("open");
    try{
      await itemsCol().doc(id).set(item);
    }catch(e){
      setNotice("登録に失敗しました。（" + e.code + "）");
    }
  };

  const startEdit = it => {
    setEditId(it.id);
    setDraft({payer: it.payer, burden: it.burden, category: it.category, amount: String(it.amount), memo: it.memo || "", date: dateOf(it)});
    setEditErr("");
  };

  const saveEdit = async id => {
    const p = parseAmount(draft.amount);
    if(p.error) return setEditErr(p.error);
    if(!validDate(draft.date)) return setEditErr("日付を入力してください");
    try{
      await itemsCol().doc(id).update({payer: draft.payer, burden: draft.burden, category: draft.category, amount: p.value, memo: draft.memo.trim(), date: draft.date, updatedAt: Date.now()});
      setEditId(null);
      setLastId(id);
    }catch(e){
      setEditErr("保存に失敗しました。（" + e.code + "）");
    }
  };

  // 削除：直後に「元に戻す」を5秒間表示する
  const remove = async id => {
    if(!window.confirm("この支払いを削除しますか？\n（二人の画面から同時に消えます）")) return;
    const target = items.find(i => i.id === id);
    try{
      await itemsCol().doc(id).delete();
      if(editId === id) setEditId(null);
      if(target){
        const {id: _id, ...data} = target;
        setUndoItem({id, data});
      }
    }catch(e){
      setNotice("削除に失敗しました。（" + e.code + "）");
    }
  };

  const undoDelete = async () => {
    if(!undoItem) return;
    const {id, data} = undoItem;
    setUndoItem(null);
    try{
      await itemsCol().doc(id).set(data);
    }catch(e){
      setNotice("元に戻せませんでした。（" + e.code + "）");
    }
  };

  // 名前は入力欄から離れたときだけ保存する
  const saveName = async s => {
    const v = nameDraft[s].trim();
    if(v === names[s]) return;
    try{
      await roomRef().collection("meta").doc("names").set({[s]: v}, {merge: true});
    }catch(e){
      setNotice("名前の保存に失敗しました。（" + e.code + "）");
    }
  };

  // ---- 精算完了：未精算の支払いをまとめて「精算済み」にして、履歴を残す ----
  const settle = async () => {
    if(unsettled.length === 0) return;
    const b = stats.balance;
    let from = null, to = null, amount = 0;
    if(b > 0){ from = partner; to = me; amount = b; }
    else if(b < 0){ from = me; to = partner; amount = -b; }
    const who = amount === 0 ? "差額なし" : `${label(from)} から ${label(to)} へ ${yen(amount)}`;
    if(!window.confirm(`精算を完了にします。\n\n${unsettled.length}件／合計${yen(stats.total)}\n${who}\n\nこの支払いは「精算済み」に移り、集計は0円から始まります。\nよろしいですか？`)) return;
    const sid = uid();
    const now = Date.now();
    try{
      const refs = unsettled.map(i => itemsCol().doc(i.id));
      for(let k = 0; k < refs.length; k += 450){
        const batch = db.batch();
        refs.slice(k, k + 450).forEach(r => batch.update(r, {settledAt: now, settlementId: sid}));
        if(k === 0) batch.set(settleCol().doc(sid), {createdAt: now, from, to, amount, count: unsettled.length, total: stats.total, by: me});
        await batch.commit();
      }
      setEditId(null);
      setNotice(`精算を完了にしました（${who}）。`);
    }catch(e){
      setNotice("精算の更新に失敗しました。（" + e.code + "）");
    }
  };

  // ---- 精算の取り消し：最新の精算だけ可能。その精算の支払いを未精算に戻す ----
  const undoSettle = async s => {
    if(s.id !== latestSettlementId){
      setNotice("後の精算があるため、この精算は取り消せません。");
      return;
    }
    if(!window.confirm("この精算を取り消して、支払いを未精算に戻しますか？")) return;
    try{
      const targets = items.filter(i => i.settlementId === s.id);
      const refs = targets.map(i => itemsCol().doc(i.id));
      for(let k = 0; k < Math.max(refs.length, 1); k += 450){
        const batch = db.batch();
        refs.slice(k, k + 450).forEach(r => batch.update(r, {settledAt: null, settlementId: null}));
        if(k + 450 >= refs.length) batch.delete(settleCol().doc(s.id));
        await batch.commit();
      }
      setNotice("精算を取り消しました。");
    }catch(e){
      setNotice("取り消しに失敗しました。（" + e.code + "）");
    }
  };

  const resetAll = async () => {
    if(!window.confirm("すべての支払いと精算履歴を削除します。よろしいですか？")) return;
    if(!window.confirm("本当に全件削除しますか？二人の画面から同時に消えます。")) return;
    try{
      const refs = [...items.map(i => itemsCol().doc(i.id)), ...settlements.map(s => settleCol().doc(s.id))];
      for(let k = 0; k < refs.length; k += 450){
        const batch = db.batch();
        refs.slice(k, k + 450).forEach(r => batch.delete(r));
        await batch.commit();
      }
      setEditId(null);
      setUndoItem(null);
    }catch(e){
      setNotice("全件削除に失敗しました。（" + e.code + "）");
    }
  };

  // ---- ログイン前・権限なしの画面 ----
  if(authUser === undefined){
    return (
      <div className="wrap">
        <h1 className="title">割り勘・精算</h1>
        <Card><div className="muted">確認中…</div></Card>
      </div>
    );
  }

  if(authUser === null){
    return (
      <div className="wrap">
        <h1 className="title">割り勘・精算</h1>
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
      <div className="wrap">
        <h1 className="title">割り勘・精算</h1>
        <Card title="利用できないアカウントです">
          <p className="note" style={{marginTop:0, marginBottom:16}}>
            このGoogleアカウント（{authUser.email}）は、二人の部屋に登録されていません。
          </p>
          <Button variant="secondary" block onClick={signOutGoogle}>別のアカウントでログイン</Button>
        </Card>
      </div>
    );
  }

  // ---- 精算結果 ----
  const b = stats.balance;
  const settleEl = stats.total === 0
    ? <div className="settle-hero done"><div className="label">未精算の支払いはありません</div></div>
    : b === 0
      ? <div className="settle-hero done"><div className="amount-m">差額なし</div><div className="label" style={{marginTop:4}}>お互いの負担は同額です</div></div>
      : <div className="settle-hero">
          <div className="label">精算</div>
          <div className="lead">{b > 0 ? label(partner) : label(me)} から {b > 0 ? label(me) : label(partner)} へ</div>
          <div className="amount-xl">{yen(Math.abs(b))}</div>
          <div className="label">支払えば精算完了</div>
        </div>;

  const meRatio = stats.total ? (stats.paid[me] / stats.total) * 100 : 50;
  const statusText = {online: "同期中", connecting: "接続中…", error: "エラー"}[status];
  const groups = groupByDate(unsettled);

  // A・Bのチップ：Aは黒塗り、Bは白地に枠（色には頼らない）
  const payerTone = who => who === "A" ? "solid" : "outline";
  const burdenTone = b => b === "split" ? "muted" : (b === "A" ? "solid" : "outline");

  // 1件分の表示（未精算：編集・削除あり／精算済み：表示のみ）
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
              <Button variant="primary" onClick={() => saveEdit(it.id)}>保存</Button>
              <Button variant="secondary" onClick={() => setEditId(null)}>キャンセル</Button>
            </div>
          </div>
        ) : (
          <>
            <div className="item-top">
              <Chip tone={payerTone(it.payer)}>{label(it.payer)}が支払い</Chip>
              <span className="amount-s">{yen(it.amount)}</span>
            </div>
            <div className="item-meta">
              <Chip tone={burdenTone(it.burden)}>{burdenLabel(it.burden)}</Chip>
              <span className="item-cat">{it.category}</span>
            </div>
            {proxy && <div className="item-note">{label(it.payer)}が{label(it.burden)}の分を立て替え</div>}
            {it.memo && <div className="item-memo">{it.memo}</div>}
            {!readOnly && (
              <div className="acts">
                <Button variant="secondary" small className="icon-btn" onClick={() => startEdit(it)}>
                  <Icon name="pencil" />編集
                </Button>
                <Button variant="danger" small className="icon-btn" onClick={() => remove(it.id)}>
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
        <h1 className="title">割り勘・精算</h1>
        <span className={"status " + status}><span className="status-dot"></span>{statusText}</span>
      </div>

      {notice && <Notice onDismiss={() => setNotice("")}>{notice}</Notice>}
      {undoItem && (
        <Notice action={
          <Button variant="primary" small className="icon-btn" onClick={undoDelete}>
            <Icon name="undo" />元に戻す
          </Button>
        }>支払いを削除しました</Notice>
      )}

      {/* 精算（最も目立たせる） */}
      <Card>
        {settleEl}
        <div style={{marginTop:12}}>
          <Button variant="primary" block onClick={settle} disabled={unsettled.length === 0}>
            <Icon name="check" />精算完了にする
          </Button>
          <div className="note">押すと、今の未精算の支払いがすべて「精算済み」に移り、集計は0円から始まります。間違えたときは「精算済み」から取り消せます（最新の精算のみ）。</div>
        </div>
      </Card>

      {/* 精算サマリー（未精算分） */}
      <Card title="精算サマリー（未精算分）">
        <div className="label">合計支払額</div>
        <div className="amount-xl" style={{marginBottom:14}}>{yen(stats.total)}</div>

        <div className="stats">
          <div className="stat">
            <div className="label">割り勘の合計</div>
            <div className="amount-m">{yen(stats.splitTotal)}</div>
          </div>
          <div className="stat">
            <div className="label">個人負担（立て替え等）</div>
            <div className="amount-m">{yen(stats.personalTotal)}</div>
          </div>
          <div className="stat">
            <div className="label">{label(me)}の負担合計</div>
            <div className="amount-m">{yen(stats.owe[me])}</div>
          </div>
          <div className="stat">
            <div className="label">{label(partner)}の負担合計</div>
            <div className="amount-m">{yen(stats.owe[partner])}</div>
          </div>
          <div className="stat">
            <div className="label">{label(me)}の支払合計</div>
            <div className="amount-m">{yen(stats.paid[me])}</div>
          </div>
          <div className="stat">
            <div className="label">{label(partner)}の支払合計</div>
            <div className="amount-m">{yen(stats.paid[partner])}</div>
          </div>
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

      {/* 支払い登録 */}
      <Card title="支払いを登録">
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

        <Button variant="primary" block onClick={add}>
          <Icon name="plus" />登録する
        </Button>
      </Card>

      {/* 支払い一覧（未精算／精算済み） */}
      <Card>
        <div className="tabs">
          <Segment value={tab} onChange={setTab}
            options={[
              {value:"open", label:`未精算（${unsettled.length}件）`},
              {value:"done", label:`精算済み（${settlements.length}回）`}
            ]} />
        </div>

        {tab === "open" && (
          <>
            {status === "connecting" && unsettled.length === 0 && <div className="muted">読み込み中…</div>}
            {status !== "connecting" && unsettled.length === 0 && <div className="muted">未精算の支払いはありません</div>}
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
              const isLatest = s.id === latestSettlementId;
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
                    <div className="item-note">{s.count}件・合計{yen(s.total)}（タップで内訳）</div>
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
                    {isLatest
                      ? <Button variant="danger" small className="icon-btn" onClick={() => undoSettle(s)}>この精算を取り消す</Button>
                      : <div className="note" style={{marginTop:0}}>後の精算があるため、この精算は取り消せません</div>}
                  </div>
                </details>
              );
            })}
          </>
        )}
      </Card>

      {/* 設定 */}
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
        <p className="note" style={{marginTop:0}}>
          ログイン中：{authUser.email}（{role === "A" ? "Aさん" : "Bさん"}）。二人で同じ支払いデータを共有しています。
        </p>
        <div className="acts">
          <Button variant="secondary" onClick={signOutGoogle}>Googleからログアウト</Button>
        </div>
        <div style={{marginTop:16}}>
          <Button variant="danger" block onClick={resetAll} disabled={items.length === 0 && settlements.length === 0}>全データを削除</Button>
        </div>
      </Card>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")).render(<App />);
