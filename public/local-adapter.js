// Gives the CodeLens page the same `window.claude.use(name)` interface it has on claude.ai,
// backed by the local server: files on disk instead of the artifact database, and your
// Anthropic API key (kept on the server) instead of the claude.ai account.
(() => {
  "use strict";
  window.__CODELENS_LOCAL = true;
  const json = async (res) => {
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw { code: body.code || "upstream_error", message: body.message || `HTTP ${res.status}` };
    return body;
  };
  const call = (method, url, body) => fetch(url, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined }).then(json);

  // ---- live updates ----
  const subs = new Map(); // collection -> Set<fn>
  let es = null;
  const ensureEvents = () => {
    if (es) return;
    es = new EventSource("/api/events");
    es.onmessage = (e) => { try { const { col } = JSON.parse(e.data); (subs.get(col) || []).forEach(fn => fn()); } catch (_) {} };
  };
  const watch = (col, fn) => { ensureEvents(); if (!subs.has(col)) subs.set(col, new Set()); subs.get(col).add(fn); return () => subs.get(col).delete(fn); };

  // ---- db (same shape as the artifact db capability, for the calls CodeLens uses) ----
  const split = (p) => { const s = String(p).split("/").filter(Boolean); return { col: s[0], id: s[1] }; };
  const snapDoc = (id, exists, data) => ({ id, exists, data: () => (data ? JSON.parse(JSON.stringify(data)) : undefined), metadata: { fromCache: false, hasPendingWrites: false } });
  const docRef = (p) => {
    const { col, id } = split(p);
    const get = async () => { const r = await call("GET", `/api/db/${col}/${id}`); return snapDoc(id, r.exists, r.data); };
    return {
      id, path: p, get,
      set: (data) => call("PUT", `/api/db/${col}/${id}`, data).then(() => {}),
      update: (data) => call("PATCH", `/api/db/${col}/${id}`, data).then(() => {}),
      delete: () => call("DELETE", `/api/db/${col}/${id}`).then(() => {}),
      onSnapshot(next, error) { const run = () => get().then(next, e => error && error(e)); run(); return watch(col, run); },
    };
  };
  const collectionRef = (col) => {
    const get = async () => { const rows = await call("GET", `/api/db/${col}`); const docs = rows.map(r => snapDoc(r.id, true, r.data)); return { docs, size: docs.length, empty: !docs.length, docChanges: () => [], metadata: { fromCache: false, hasPendingWrites: false } }; };
    return {
      path: col, get,
      doc: (id) => docRef(`${col}/${id || Math.random().toString(36).slice(2, 12)}`),
      add: async (data) => { const ref = docRef(`${col}/${Math.random().toString(36).slice(2, 12)}`); await ref.set(data); return ref; },
      onSnapshot(next, error) { const run = () => get().then(next, e => error && error(e)); run(); return watch(col, run); },
    };
  };
  const db = { doc: docRef, collection: collectionRef };

  // ---- sample: Claude through the local server (API key) ----
  // Long scripts (algorithm clips: code and step lists) sometimes come back as almost-JSON: a raw line break or tab
  // inside a string, a stray backslash in code, a trailing comma, or prose around the object. Mend those before giving up.
  const repairJson = (t) => {
    const start = t.indexOf("{"); if (start < 0) return null;
    let out = "", inStr = false, depth = 0;
    for (let i = start; i < t.length; i++) {
      const c = t[i];
      if (inStr) {
        if (c === "\\") {
          const n = t[i + 1];
          if (n !== undefined && '"\\/bfnrtu'.includes(n)) { out += c + n; i++; } else out += "\\\\";
        } else if (c === '"') { inStr = false; out += c; }
        else if (c === "\n") out += "\\n"; else if (c === "\r") out += "\\r"; else if (c === "\t") out += "\\t";
        else if (c < " ") out += "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0");
        else out += c;
        continue;
      }
      if (c === '"') { inStr = true; out += c; continue; }
      if (c === "{" || c === "[") depth++;
      if (c === "}" || c === "]") { out = out.replace(/,\s*$/, ""); depth--; }
      out += c;
      if (depth === 0) return out;
    }
    return null; // cut off before the object closed
  };
  const parseJson = (text, truncated) => {
    let t = String(text || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
    try { return JSON.parse(t); } catch (_) {}
    const a = t.indexOf("{"), b = t.lastIndexOf("}");
    if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch (_) {} }
    const fixed = repairJson(t);
    if (fixed) { try { return JSON.parse(fixed); } catch (_) {} }
    throw { code: "invalid_json", message: truncated ? "Claude trả lời quá dài nên bị cắt giữa chừng." : "Claude trả về kết quả không phải JSON hợp lệ." };
  };
  // With onText the answer is read as it is written (one JSON object per line from the server), like on claude.ai.
  const sampleStream = async (body, opts) => {
    let text = "";
    const stopped = () => ({ code: "cancelled", message: "Đã dừng.", text });
    let res;
    try { res = await fetch("/api/ai", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, stream: true }), signal: opts.signal }); }
    catch (e) { throw opts.signal && opts.signal.aborted ? stopped() : { code: "upstream_error", message: "Không gọi được server CodeLens." }; }
    if (!res.ok || !res.body) return json(res);
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = ""; let done = null;
    const take = (row) => {
      if (!row.trim()) return;
      const o = JSON.parse(row);
      if (o.error) throw { code: o.error.code || "upstream_error", message: o.error.message || "Lỗi AI", text };
      if (o.done) { done = o; return; }
      if (typeof o.delta === "string" && o.delta) { text += o.delta; try { opts.onText({ text, delta: o.delta }); } catch (_) {} }
    };
    try {
      for (;;) {
        const { value, done: end } = await reader.read();
        buf += dec.decode(value || new Uint8Array(), { stream: !end });
        let k; while ((k = buf.indexOf("\n")) >= 0) { const row = buf.slice(0, k); buf = buf.slice(k + 1); take(row); }
        if (end) { take(buf); break; }
      }
    } catch (e) {
      if (e && e.code) throw e;
      throw opts.signal && opts.signal.aborted ? stopped() : { code: "upstream_error", message: "Mất kết nối khi AI đang trả lời.", text };
    }
    if (!done) throw { code: "upstream_error", message: "AI dừng giữa chừng.", text };
    return { text: done.text || text, truncated: !!done.truncated, model: done.model };
  };
  const sample = async (input, opts = {}) => {
    const body = { input, modelTier: opts.modelTier || "default", model: opts.model || "" };
    const r = opts.onText ? await sampleStream(body, opts)
      : await fetch("/api/ai", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: opts.signal }).then(json, (e) => { throw opts.signal && opts.signal.aborted ? { code: "cancelled", message: "Đã dừng." } : { code: "upstream_error", message: "Không gọi được server CodeLens." }; });
    return { text: r.text, truncated: r.truncated, modelTierApplied: opts.modelTier || "default", modelApplied: r.model };
  };
  sample.json = async (input, opts = {}) => {
    const r = await sample(typeof input === "string" ? input + "\n\nChỉ trả về JSON hợp lệ, không kèm giải thích hay markdown." : input, opts);
    return parseJson(r.text, r.truncated);
  };
  sample.limits = async () => ({ maxPromptBytes: 2 * 1024 * 1024 });

  // ---- assets ----
  const assets = {
    upload: (blob, options = {}) => fetch("/api/assets", { method: "POST", headers: { "content-type": options.type || blob.type || "application/octet-stream" }, body: blob }).then(json),
    list: () => call("GET", "/api/assets"),
    delete: (id) => call("DELETE", `/api/assets/${id}`),
  };

  // ---- downloads: a normal browser download works outside claude.ai ----
  const downloads = {
    async save({ filename, data }) {
      const blob = data instanceof Blob ? data : new Blob([data]);
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = filename;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      return { status: "saved" };
    },
  };

  // ---- voice: Vietnamese voice-over generated on the local server (free Edge neural voices) ----
  let status = null;
  const voice = {
    async info() { status = await call("GET", "/api/status"); return { voices: status.voices || {}, defaultVoice: status.defaultVoice, tts: status.tts || {} }; },
    async synthesize(text, opts = {}) {
      const res = await fetch("/api/tts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text, voice: opts.voice, rate: opts.rate }) });
      if (!res.ok) { const b = await res.json().catch(() => ({})); throw { code: b.code || "tts_failed", message: b.message || `HTTP ${res.status}` }; }
      return res.arrayBuffer();
    },
  };

  const caps = { db, sample, assets, downloads, voice };
  window.claude = { use: async (name) => caps[name] || null };
})();
