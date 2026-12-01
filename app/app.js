"use strict";
/* AgentOdds dashboard — live devnet reads (raw JSON-RPC + hand-rolled
 * borsh decoding against the program IDL), event stream decoded from
 * transaction logs, and Phantom-powered writes via web3.js (CDN).
 * The IDL is injected by build.mjs between the markers below. */
/*__IDL_START__*/
const IDL = null;
/*__IDL_END__*/

const PROGRAM_ID_STR = "Ed9JNSRgwcUXDjkrBQAf2d5N61MNShCeStvtYFUoqUoE";
const RPC =
  new URLSearchParams(location.search).get("rpc") ||
  "https://api.devnet.solana.com";
const SOL_USD_FEED_HEX =
  "ef0d8b6fda2ceba41da15d4095d1da11addf02cbc41db55be7c8c5d514f4424f";
const LAMPORTS = 1_000_000_000;

// ---------------------------------------------------------------- utils
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58encode(bytes) {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = "";
  while (n > 0n) {
    s = B58[Number(n % 58n)] + s;
    n /= 58n;
  }
  return "1".repeat(zeros) + s;
}
function hexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++)
    out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}
function short(addr) {
  return addr.slice(0, 4) + "…" + addr.slice(-4);
}
function explorerTx(sig) {
  return `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
}
function explorerAddr(a) {
  return `https://explorer.solana.com/address/${a}?cluster=devnet`;
}
function fmtSol(lamports) {
  return (Number(lamports) / LAMPORTS).toFixed(4) + " SOL";
}

// ------------------------------------------------------- borsh reading
class Reader {
  constructor(buf) {
    this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.buf = buf;
    this.off = 0;
  }
  u8() { return this.dv.getUint8(this.off++); }
  bool() { return this.u8() !== 0; }
  u32() { const v = this.dv.getUint32(this.off, true); this.off += 4; return v; }
  i32() { const v = this.dv.getInt32(this.off, true); this.off += 4; return v; }
  u64() { const v = this.dv.getBigUint64(this.off, true); this.off += 8; return v; }
  i64() { const v = this.dv.getBigInt64(this.off, true); this.off += 8; return v; }
  bytes(n) { const v = this.buf.slice(this.off, this.off + n); this.off += n; return v; }
  pubkey() { return b58encode(this.bytes(32)); }
  string() {
    const len = this.u32();
    return new TextDecoder().decode(this.bytes(len));
  }
}

// ------------------------------------------------------------- RPC
let rpcId = 1;
async function rpc(method, params) {
  const res = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method, params }),
  });
  const j = await res.json();
  if (j.error) throw new Error(method + ": " + JSON.stringify(j.error));
  return j.result;
}

const MARKET_DISC = IDL.accounts.find((a) => a.name === "Market").discriminator;
const EVENT_DISC = {};
for (const e of IDL.events) EVENT_DISC[e.name] = e.discriminator;
const IX_DISC = {};
for (const i of IDL.instructions) IX_DISC[i.name] = i.discriminator;

function discEq(data, disc) {
  return disc.every((b, i) => data[i] === b);
}

function decodeMarket(data) {
  const r = new Reader(data);
  r.bytes(8);
  const m = {
    authority: r.pubkey(),
    marketId: Number(r.u64()),
    question: r.string(),
    pythFeedId: [...r.bytes(32)].map((b) => b.toString(16).padStart(2, "0")).join(""),
    threshold: Number(r.i64()),
    expiryTs: Number(r.i64()),
    state: ["Open", "Resolved", "Refunded"][r.u8()],
    winningSide: r.u8(),
    yesPool: r.u64(),
    noPool: r.u64(),
    totalClaimed: r.u64(),
    unclaimedWinningStake: r.u64(),
    bump: r.u8(),
  };
  return m;
}

function marketStatus(m) {
  const now = Math.floor(Date.now() / 1000);
  if (m.state === "Refunded") return ["REFUNDED", "refunded"];
  if (m.state === "Resolved")
    return ["RESOLVED · " + (m.winningSide === 2 ? "YES WON" : "NO WON"), "resolved"];
  if (now < m.expiryTs) return ["OPEN", "open"];
  if (m.yesPool === 0n || m.noPool === 0n)
    return ["REFUNDABLE · ONE-SIDED", "refundable"];
  return ["AWAITING RESOLUTION", "awaiting"];
}

function impliedBps(yes, no) {
  const total = yes + no;
  if (total === 0n) return [5000, 5000];
  const y = Number((yes * 10000n) / total);
  return [y, 10000 - y];
}
function estimate(yes, no, side, amountLamports) {
  const totalAfter = yes + no + amountLamports;
  const winAfter = (side === 1 ? yes : no) + amountLamports;
  if (winAfter === 0n || amountLamports === 0n) return 0;
  const payout =
    winAfter === amountLamports
      ? totalAfter
      : (totalAfter * amountLamports) / winAfter;
  return Number(payout) / Number(amountLamports);
}

let marketsCache = [];

async function loadMarkets() {
  const res = await rpc("getProgramAccounts", [
    PROGRAM_ID_STR,
    {
      encoding: "base64",
      filters: [{ memcmp: { offset: 0, bytes: b58encode(new Uint8Array(MARKET_DISC)) } }],
    },
  ]);
  marketsCache = res
    .map((a) => {
      const raw = Uint8Array.from(atob(a.account.data[0]), (c) => c.charCodeAt(0));
      return { address: a.pubkey, ...decodeMarket(raw) };
    })
    .sort((x, y) => x.marketId - y.marketId);
  renderMarkets();
  renderMarketSelect();
}

function renderMarkets() {
  const el = document.getElementById("markets");
  if (!marketsCache.length) {
    el.innerHTML = '<p class="hint">No markets found on devnet yet.</p>';
    return;
  }
  el.innerHTML = marketsCache
    .map((m) => {
      const [label, cls] = marketStatus(m);
      const [yBps, nBps] = impliedBps(m.yesPool, m.noPool);
      const total = m.yesPool + m.noPool;
      const yesPct = total === 0n ? 50 : Number((m.yesPool * 100n) / total);
      const mult1 = estimate(m.yesPool, m.noPool, 1, 10_000_000n);
      const mult0 = estimate(m.yesPool, m.noPool, 0, 10_000_000n);
      return `<article class="market-card">
        <h3>${escapeHtml(m.question)}</h3>
        <span class="badge ${cls}">${label}</span>
        <div class="poolbar"><div class="yes" style="width:${yesPct}%"></div><div class="no" style="width:${100 - yesPct}%"></div></div>
        <div class="pool-meta"><span>YES ${fmtSol(m.yesPool)}</span><span>pool ${fmtSol(total)}</span><span>NO ${fmtSol(m.noPool)}</span></div>
        <div class="odds">
          <span>YES <b>${(yBps / 100).toFixed(1)}%</b> · pays <b>${mult1 ? mult1.toFixed(2) + "×" : "—"}</b></span>
          <span>NO <b>${(nBps / 100).toFixed(1)}%</b> · pays <b>${mult0 ? mult0.toFixed(2) + "×" : "—"}</b></span>
        </div>
        <p class="kv">threshold $${(m.threshold / 1e8).toFixed(2)} (Pyth SOL/USD) · expires ${new Date(m.expiryTs * 1000).toLocaleString()}<br/>
        market <a href="${explorerAddr(m.address)}" target="_blank" rel="noopener">${short(m.address)}</a> · #${m.marketId} · claimed ${fmtSol(m.totalClaimed)}</p>
      </article>`;
    })
    .join("");
}

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// ------------------------------------------------------- event stream
function decodeEvent(data) {
  for (const [name, disc] of Object.entries(EVENT_DISC)) {
    if (!discEq(data, disc)) continue;
    const r = new Reader(data);
    r.bytes(8);
    switch (name) {
      case "MarketCreated":
        return { kind: name, text: `market #${Number(r.u64())} created` , actor: null};
      case "BetPlaced": {
        const market = r.pubkey(); const trader = r.pubkey();
        const side = r.u8(); const amount = r.u64();
        const yes = r.u64(); const no = r.u64();
        const [yBps] = impliedBps(yes, no);
        return {
          kind: name, actor: trader,
          text: `${side === 1 ? "YES" : "NO"} ${fmtSol(amount)} on ${short(market)} · pool now ${(yBps / 100).toFixed(1)}% YES`,
        };
      }
      case "MarketResolved": {
        const market = r.pubkey(); const win = r.u8();
        const price = Number(r.i64()); r.i64();
        return { kind: name, actor: null, text: `${short(market)} resolved — ${win === 2 ? "YES" : "NO"} won @ $${(price / 1e8).toFixed(2)}` };
      }
      case "MarketRefunded": {
        const market = r.pubkey(); const reason = r.u8();
        return { kind: name, actor: null, text: `${short(market)} refunded (${reason === 0 ? "one-sided" : "stale oracle"})` };
      }
      case "PayoutClaimed": {
        const market = r.pubkey(); const trader = r.pubkey();
        const payout = r.u64(); const refund = r.bool();
        return { kind: name, actor: trader, text: `${refund ? "refund" : "payout"} ${fmtSol(payout)} from ${short(market)}` };
      }
    }
  }
  return null;
}

async function loadStream() {
  const el = document.getElementById("stream");
  try {
    const sigs = await rpc("getSignaturesForAddress", [
      PROGRAM_ID_STR,
      { limit: 40 },
    ]);
    const rows = [];
    for (const s of sigs) {
      if (s.err) continue;
      const tx = await rpc("getTransaction", [
        s.signature,
        { encoding: "json", maxSupportedTransactionVersion: 0 },
      ]);
      const logs = tx?.meta?.logMessages ?? [];
      for (const line of logs) {
        if (!line.startsWith("Program data: ")) continue;
        const raw = Uint8Array.from(atob(line.slice(14)), (c) => c.charCodeAt(0));
        const ev = decodeEvent(raw);
        if (!ev) continue;
        rows.push(
          `<div class="stream-row"><span class="kind">${ev.kind}</span>` +
            (ev.actor ? `<span class="mono">${short(ev.actor)}</span>` : "") +
            `<span>${escapeHtml(ev.text)}</span>` +
            `<a href="${explorerTx(s.signature)}" target="_blank" rel="noopener">tx ↗</a>` +
            `<span class="when">${new Date((s.blockTime ?? 0) * 1000).toLocaleTimeString()}</span></div>`
        );
      }
    }
    el.innerHTML = rows.length ? rows.join("") : '<p class="hint">No program events yet.</p>';
  } catch (e) {
    el.innerHTML = `<p class="hint">Stream unavailable: ${escapeHtml(String(e.message ?? e))}</p>`;
  }
}

// --------------------------------------------------- wallet & writes
let walletPk = null;
function status(msg) {
  document.getElementById("demo-status").textContent = msg;
}
function provider() {
  const p = window.solana;
  if (!p?.isPhantom) throw new Error("Phantom not found — install it and set it to devnet");
  return p;
}
async function connectWallet() {
  const p = provider();
  const r = await p.connect();
  walletPk = r.publicKey;
  document.getElementById("connect-btn").textContent = short(walletPk.toBase58());
  status("wallet connected: " + walletPk.toBase58());
  return walletPk;
}
function w3() {
  if (!window.solanaWeb3) throw new Error("web3.js failed to load (CDN) — reads still work, writes unavailable");
  return window.solanaWeb3;
}
function conn() {
  return new (w3().Connection)(RPC, "confirmed");
}
function pda(seeds) {
  return w3().PublicKey.findProgramAddressSync(seeds, new (w3().PublicKey)(PROGRAM_ID_STR))[0];
}
function marketPda(authority, marketId) {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setBigUint64(0, BigInt(marketId), true);
  return pda([new TextEncoder().encode("market"), authority.toBuffer(), new Uint8Array(buf)]);
}
function positionPda(market, trader) {
  return pda([new TextEncoder().encode("position"), market.toBuffer(), trader.toBuffer()]);
}
class Writer {
  constructor() { this.parts = []; }
  raw(b) { this.parts.push(new Uint8Array(b)); return this; }
  u8(v) { return this.raw([v]); }
  u64(v) { const b = new ArrayBuffer(8); new DataView(b).setBigUint64(0, BigInt(v), true); return this.raw(new Uint8Array(b)); }
  i64(v) { const b = new ArrayBuffer(8); new DataView(b).setBigInt64(0, BigInt(v), true); return this.raw(new Uint8Array(b)); }
  string(s) { const e = new TextEncoder().encode(s); const b = new ArrayBuffer(4); new DataView(b).setUint32(0, e.length, true); this.raw(new Uint8Array(b)); return this.raw(e); }
  done() { const out = new Uint8Array(this.parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of this.parts) { out.set(p, o); o += p.length; } return out; }
}
async function sendIx(ix) {
  const p = provider();
  if (!walletPk) await connectWallet();
  const c = conn();
  const tx = new (w3().Transaction)().add(ix);
  tx.feePayer = walletPk;
  tx.recentBlockhash = (await c.getLatestBlockhash()).blockhash;
  const { signature } = await p.signAndSendTransaction(tx);
  await c.confirmTransaction(signature, "confirmed");
  return signature;
}
function ix(name, keys, data) {
  return new (w3().TransactionInstruction)({
    programId: new (w3().PublicKey)(PROGRAM_ID_STR),
    keys, data: Buffer.from(data),
  });
}
const SYS = () => new (w3().PublicKey)("11111111111111111111111111111111");
const meta = (pubkey, isSigner, isWritable) => ({ pubkey, isSigner, isWritable });

async function demoCreate() {
  const q = document.getElementById("d-question").value;
  const threshold = Math.round(Number(document.getElementById("d-threshold").value) * 1e8);
  const minutes = Number(document.getElementById("d-minutes").value);
  const marketId = Date.now() % 1_000_000_000;
  const expiry = Math.floor(Date.now() / 1000) + minutes * 60;
  if (!walletPk) await connectWallet();
  const market = marketPda(walletPk, marketId);
  const data = new Writer().raw(IX_DISC.create_market).u64(marketId).string(q).raw(hexToBytes(SOL_USD_FEED_HEX)).i64(threshold).i64(expiry).done();
  const sig = await sendIx(ix("create_market", [meta(market, false, true), meta(walletPk, true, true), meta(SYS(), false, false)], data));
  status(`market #${marketId} created — ${explorerTx(sig)}`);
  await loadMarkets();
  document.getElementById("d-market").value = market.toBase58();
}
function selectedMarket() {
  const v = document.getElementById("d-market").value;
  return marketsCache.find((m) => m.address === v) || null;
}
async function demoBuy(side) {
  const m = selectedMarket();
  if (!m) throw new Error("select a market first");
  if (!walletPk) await connectWallet();
  const amount = Math.round(Number(document.getElementById("d-amount").value) * LAMPORTS);
  const market = new (w3().PublicKey)(m.address);
  const data = new Writer().raw(IX_DISC.buy).u8(side).u64(amount).done();
  const sig = await sendIx(ix("buy", [meta(market, false, true), meta(positionPda(market, walletPk), false, true), meta(walletPk, true, true), meta(SYS(), false, false)], data));
  status(`bet placed (${side === 1 ? "YES" : "NO"}) — ${explorerTx(sig)}`);
  await loadMarkets(); await loadStream();
}
async function demoResolve() {
  const m = selectedMarket();
  if (!m) throw new Error("select a market first");
  if (!walletPk) await connectWallet();
  const input = document.getElementById("d-price-update").value.trim();
  const priceUpdate = input ? new (w3().PublicKey)(input) : walletPk; // junk acct is fine for one-sided markets
  const market = new (w3().PublicKey)(m.address);
  const data = new Writer().raw(IX_DISC.resolve).done();
  const sig = await sendIx(ix("resolve", [meta(market, false, true), meta(priceUpdate, false, false)], data));
  status(`resolve sent — ${explorerTx(sig)}`);
  await loadMarkets(); await loadStream();
}
async function demoRefund() {
  const m = selectedMarket();
  if (!m) throw new Error("select a market first");
  const market = new (w3().PublicKey)(m.address);
  const data = new Writer().raw(IX_DISC.refund_stale).done();
  const sig = await sendIx(ix("refund_stale", [meta(market, false, true)], data));
  status(`refund_stale sent — ${explorerTx(sig)}`);
  await loadMarkets(); await loadStream();
}
async function demoClaim() {
  const m = selectedMarket();
  if (!m) throw new Error("select a market first");
  if (!walletPk) await connectWallet();
  const market = new (w3().PublicKey)(m.address);
  const data = new Writer().raw(IX_DISC.claim).done();
  const sig = await sendIx(ix("claim", [meta(market, false, true), meta(positionPda(market, walletPk), false, true), meta(walletPk, true, true), meta(SYS(), false, false)], data));
  status(`claim sent — ${explorerTx(sig)}`);
  await loadMarkets(); await loadStream();
}
function renderMarketSelect() {
  const sel = document.getElementById("d-market");
  const prev = sel.value;
  sel.innerHTML = marketsCache.map((m) => `<option value="${m.address}">#${m.marketId} — ${escapeHtml(m.question.slice(0, 44))}</option>`).join("");
  if (prev && marketsCache.some((m) => m.address === prev)) sel.value = prev;
  updateEstimate();
}
function updateEstimate() {
  const m = selectedMarket();
  const el = document.getElementById("d-estimate");
  if (!m) { el.textContent = ""; return; }
  const amount = BigInt(Math.round(Number(document.getElementById("d-amount").value || 0) * LAMPORTS));
  const my = estimate(m.yesPool, m.noPool, 1, amount);
  const mn = estimate(m.yesPool, m.noPool, 0, amount);
  el.textContent = amount > 0n ? `estimate: YES pays ${my ? my.toFixed(2) + "×" : "—"} · NO pays ${mn ? mn.toFixed(2) + "×" : "—"} if that side wins` : "";
}
function guard(fn) {
  return async () => {
    try { await fn(); } catch (e) { status("error: " + (e.message ?? e)); }
  };
}
document.getElementById("connect-btn").addEventListener("click", guard(connectWallet));
document.getElementById("refresh-btn").addEventListener("click", guard(async () => { await loadMarkets(); await loadStream(); }));
document.getElementById("d-create").addEventListener("click", guard(demoCreate));
document.getElementById("d-buy-yes").addEventListener("click", guard(() => demoBuy(1)));
document.getElementById("d-buy-no").addEventListener("click", guard(() => demoBuy(0)));
document.getElementById("d-resolve").addEventListener("click", guard(demoResolve));
document.getElementById("d-refund").addEventListener("click", guard(demoRefund));
document.getElementById("d-claim").addEventListener("click", guard(demoClaim));
document.getElementById("d-market").addEventListener("change", updateEstimate);
document.getElementById("d-amount").addEventListener("input", updateEstimate);
document.getElementById("program-link").innerHTML =
  `program <a href="${explorerAddr(PROGRAM_ID_STR)}" target="_blank" rel="noopener">${short(PROGRAM_ID_STR)}</a> · devnet`;

(async () => {
  try { await loadMarkets(); } catch (e) { document.getElementById("markets").innerHTML = `<p class="hint">RPC error: ${escapeHtml(String(e.message ?? e))}</p>`; }
  loadStream();
  setInterval(() => { loadMarkets().catch(() => {}); }, 30000);
})();
