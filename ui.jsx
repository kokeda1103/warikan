// 共通UIコンポーネント（ロジックを持たない表示部品）
// 読み込み順：components/ui.jsx → app.jsx。window.UI 経由で公開する。
(function(){

  // ---- アイコン（Lucide準拠のSVG・線の太さ2・24×24を基準） ----
  const ICON_PATHS = {
    utensils:["M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2","M7 2v20","M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7"],
    coffee:["M17 8h1a4 4 0 1 1 0 8h-1","M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4Z"],
    basket:["m15 11-1 9","m19 11-4-7","M2 11h20","m3.5 11 1.6 7.4a2 2 0 0 0 2 1.6h9.8a2 2 0 0 0 2-1.6l1.7-7.4","M4.5 15.5h15","m5 11 4-7","m9 11 1 9"],
    train:["M8 3.1V7a4 4 0 0 0 8 0V3.1","m9 15-1-1","m15 15 1-1","M9 19c-2.8 0-5-2.2-5-5v-4a8 8 0 0 1 16 0v4c0 2.8-2.2 5-5 5Z","m8 19-2 3","m16 19 2 3"],
    bed:["M2 20v-8a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v8","M4 10V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v4","M12 4v6","M2 18h20"],
    ticket:["M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z"],
    bag:["M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z","M3 6h18","M16 10a4 4 0 0 1-8 0"],
    ellipsis:["M5 12h.01","M12 12h.01","M19 12h.01"],
    bell: ["M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9","M10.3 21a1.94 1.94 0 0 0 3.4 0"],
    bookmark: ["M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"],
    checkCircle: ["M22 11.08V12a10 10 0 1 1-5.93-9.14","M22 4L12 14.01l-3-3"],
    sparkles: ["M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z","M19 17l.6 1.6L21 19l-1.4.4L19 21l-.6-1.6L17 19l1.4-.4z"],
    calendar: ["M8 2v4","M16 2v4","M3 10h18","M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z"],
    clock: ["M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z","M12 6v6l4 2"],
    x: ["M18 6L6 18","M6 6l12 12"],
    route: ["M3 17a2 2 0 1 0 0-4 2 2 0 0 0 0 4","M21 7a2 2 0 1 0 0-4 2 2 0 0 0 0 4","M6 15h8a4 4 0 0 0 0-8H10a4 4 0 0 1 0-8h8"],
    plus:    ["M5 12h14", "M12 5v14"],
    pencil:  ["M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"],
    trash:   ["M3 6h18", "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6", "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"],
    undo:    ["M9 14 4 9l5-5", "M4 9h10.5a5.5 5.5 0 0 1 0 11H11"],
    check:   ["M20 6 9 17l-5-5"],
    chevron: ["m6 9 6 6 6-6"],
    camera:  ["M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z",
              "M12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z"]
  };

  function Icon({name, size = 16}){
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none"
        stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
        aria-hidden="true" focusable="false">
        {(ICON_PATHS[name] || []).map((d, i) => <path key={i} d={d} />)}
      </svg>
    );
  }

  // ---- ボタン：variant は primary / secondary / danger ----
  function Button({variant = "secondary", block = false, small = false, className = "", children, ...rest}){
    const cls = ["btn", "btn-" + variant, block ? "btn-block" : "", small ? "btn-sm" : "", className].filter(Boolean).join(" ");
    return <button type="button" className={cls} {...rest}>{children}</button>;
  }

  // ---- チップ：tone は solid（黒塗り）/ outline（白地に枠）/ muted（グレー） ----
  function Chip({tone = "outline", children}){
    return <span className={"chip chip-" + tone}>{children}</span>;
  }

  // ---- カード ----
  function Card({title, className = "", children}){
    return (
      <section className={"card " + className}>
        {title && <h2 className="card-title">{title}</h2>}
        {children}
      </section>
    );
  }

  // ---- 選択ボタン：options = [{value, label}] ----
  function Segment({options, value, onChange, columns = 2}){
    return (
      <div className={"seg seg-" + columns} role="group">
        {options.map(o => (
          <button key={o.value} type="button"
            className="seg-btn"
            aria-pressed={value === o.value}
            onClick={() => onChange(o.value)}>
            {o.label}
          </button>
        ))}
      </div>
    );
  }

  // ---- 入力欄のまとまり（ラベル・入力・エラー） ----
  function Field({label, htmlFor, error, children}){
    return (
      <div className="field">
        {label && (htmlFor
          ? <label className="label" htmlFor={htmlFor}>{label}</label>
          : <span className="label">{label}</span>)}
        {children}
        {error && <div className="err" role="alert">{error}</div>}
      </div>
    );
  }

  // ---- 通知（クリックで閉じる。action を渡すと操作ボタンを表示） ----
  function Notice({children, onDismiss, action}){
    if(action){
      return (
        <div className="notice notice-row" role="status">
          <span>{children}</span>
          {action}
        </div>
      );
    }
    return <div className="notice" role="status" onClick={onDismiss}>{children}</div>;
  }

  window.UI = {Icon, Button, Chip, Card, Segment, Field, Notice};
})();
