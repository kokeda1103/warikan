const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const crypto = require("crypto");
admin.initializeApp();
const db = admin.firestore();
const INGEST_TOKEN = defineSecret("INGEST_TOKEN");
const KINDS = ["観光", "食事", "カフェ", "買い物", "宿泊", "移動", "体験・予約", "休憩", "その他"];
const URL_RE = /^https:\/\/www\.instagram\.com\/(p|reel)\/([A-Za-z0-9_-]+)\/?$/;
const REQ_ID_RE = /^[A-Za-z0-9_-]{8,40}$/;
const TRIP_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const MAX_BODY = 16 * 1024;
const MAX_BATCHES_PER_DAY = 5;
const MAX_CANDIDATES = 3;
const MAX_STOPS_JSON = 20000;
const safeEqual = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const clean = (s, max) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
const normName = s => s.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
const normUrl = u => { const m = URL_RE.exec(String(u ?? "").trim()); return m ? `https://www.instagram.com/${m[1]}/${m[2]}/` : null; };
const jstDay = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const sha256 = buf => crypto.createHash("sha256").update(buf).digest("hex");
exports.ingestTripCandidates = onRequest({ region: "asia-northeast1", secrets: [INGEST_TOKEN], maxInstances: 2, memory: "256MiB", timeoutSeconds: 30, cors: false }, async (req, res) => {
  if (req.method !== "POST") return res.status(405).json({ error: "method" });
  const expected = "Bearer " + INGEST_TOKEN.value();
  if (!safeEqual(req.get("authorization") || "", expected)) return res.status(401).json({ error: "unauthorized" });
  const raw = req.rawBody || Buffer.alloc(0);
  if (raw.length === 0 || raw.length > MAX_BODY) return res.status(413).json({ error: "body_size" });
  let body;
  try { body = JSON.parse(raw.toString("utf8")); } catch { return res.status(400).json({ error: "bad_json" }); }
  const requestId = String(body.requestId ?? "");
  const tripId = String(body.tripId ?? "");
  if (!REQ_ID_RE.test(requestId) || !TRIP_ID_RE.test(tripId)) return res.status(400).json({ error: "bad_ids" });
  if (!Array.isArray(body.candidates) || body.candidates.length < 1 || body.candidates.length > MAX_CANDIDATES) return res.status(400).json({ error: "bad_count" });
  const incoming = [];
  for (const c of body.candidates) {
    const url = normUrl(c && c.url);
    const name = clean(c && c.name, 60);
    if (!url || !name) return res.status(400).json({ error: "bad_item" });
    incoming.push({ name, url, memo: clean(c.memo, 100), kind: KINDS.includes(c.kind) ? c.kind : "その他" });
  }
  const seenNames = new Set(); const seenUrls = new Set(); const unique = [];
  for (const c of incoming) { const n = normName(c.name); if (seenNames.has(n) || seenUrls.has(c.url)) continue; seenNames.add(n); seenUrls.add(c.url); unique.push(c); }
  const contentHash = sha256(JSON.stringify({ tripId, candidates: incoming }));
  const ctlRef = db.doc("rooms/main/meta/ingestControl");
  const tripRef = db.doc(`rooms/main/trips/${tripId}`);
  const quotaRef = db.doc("rooms/main/meta/ingestQuota");
  const logRef = db.doc(`rooms/main/ingestLog/${requestId}`);
  const today = jstDay();
  try {
    const result = await db.runTransaction(async tx => {
      const [ctlSnap, logSnap, quotaSnap, tripSnap] = await Promise.all([tx.get(ctlRef), tx.get(logRef), tx.get(quotaRef), tx.get(tripRef)]);
      if (!ctlSnap.exists || ctlSnap.get("enabled") !== true) return { status: 503, body: { error: "disabled" } };
      if (logSnap.exists) {
        if (logSnap.get("contentHash") === contentHash) return { status: 200, body: { ok: true, duplicate: true } };
        return { status: 409, body: { error: "request_conflict" } };
      }
      if (!tripSnap.exists) return { status: 404, body: { error: "no_trip" } };
      const used = quotaSnap.exists && quotaSnap.get("day") === today ? quotaSnap.get("count") : 0;
      if (used >= MAX_BATCHES_PER_DAY) return { status: 429, body: { error: "daily_limit" } };
      let stops;
      try { stops = JSON.parse(tripSnap.get("stopsJson") || "[]"); } catch { return { status: 409, body: { error: "bad_stops" } }; }
      if (!Array.isArray(stops)) return { status: 409, body: { error: "bad_stops" } };
      const names = new Set(stops.map(s => normName(String(s.name ?? ""))));
      const urls = new Set(stops.map(s => normUrl(s.url || "")).filter(Boolean));
      const added = [];
      for (const c of unique) {
        if (names.has(normName(c.name)) || urls.has(c.url)) continue;
        names.add(normName(c.name)); urls.add(c.url);
        added.push({ name: c.name, time: "", day: 1, memo: c.memo, transport: "", stay: "", url: c.url, kind: c.kind, src: "AI提案", status: "candidate" });
      }
      const nextJson = JSON.stringify([...stops, ...added]);
      if (nextJson.length > MAX_STOPS_JSON) return { status: 409, body: { error: "too_large" } };
      if (added.length > 0) tx.update(tripRef, { stopsJson: nextJson, updatedAt: Date.now() });
      tx.set(quotaRef, { day: today, count: used + 1 }, { merge: true });
      tx.set(logRef, { contentHash, tripId, added: added.length, at: Date.now() });
      return { status: 200, body: { ok: true, added: added.length } };
    });
    console.log("ingest", result.status, result.body.error || (result.body.duplicate ? "duplicate" : "ok"));
    return res.status(result.status).json(result.body);
  } catch (e) {
    console.error("ingest_failed", e && e.code ? e.code : "unknown");
    return res.status(500).json({ error: "internal" });
  }
});
