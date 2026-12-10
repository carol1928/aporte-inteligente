// Servidor de cotações + site. Requer Node 18+ (sem dependências).
// Uso: node server.js   →  http://localhost:3000
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const BRAPI_TOKEN = process.env.BRAPI_TOKEN || ''; // opcional: fonte principal dos ativos BR
const FINNHUB_TOKEN = process.env.FINNHUB_TOKEN || ''; // opcional: fonte principal dos ativos dos EUA
const TTL = 60 * 1000; // cache de 1 minuto
const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; AporteInteligente/1.0)' };
const cache = new Map();

async function cached(key, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.t < TTL) return hit.v;
  const v = await fn();
  cache.set(key, { t: Date.now(), v });
  return v;
}

async function getJSON(url) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

async function yahoo(symbol) {
  let err;
  for (const host of ['query1', 'query2']) {
    try {
      const d = await getJSON(`https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=1d`);
      const p = d.chart.result[0].meta.regularMarketPrice;
      if (p > 0) return p;
    } catch (e) { err = e; }
  }
  throw err || new Error('sem preço');
}

// Stooq: fonte alternativa para ativos dos EUA (CSV simples)
async function stooq(t) {
  const r = await fetch(`https://stooq.com/q/l/?s=${encodeURIComponent(t.toLowerCase())}.us&f=sd2t2ohlcv&h&e=csv`, { headers: UA, signal: AbortSignal.timeout(8000) });
  const linha = ((await r.text()).trim().split('\n')[1] || '').split(',');
  const p = parseFloat(linha[6]);
  if (!(p > 0)) throw new Error('sem preço');
  return p;
}

async function brapi(ticker) {
  const d = await getJSON(`https://brapi.dev/api/quote/${encodeURIComponent(ticker)}${BRAPI_TOKEN ? '?token=' + BRAPI_TOKEN : ''}`);
  const p = d.results[0].regularMarketPrice;
  if (!(p > 0)) throw new Error('sem preço');
  return p;
}

const priceBR = (t) => cached('br:' + t, async () => {
  // com token, a brapi é a fonte principal (o Yahoo costuma bloquear IPs de hospedagem)
  if (BRAPI_TOKEN) { try { return await brapi(t); } catch (e) { return yahoo(t + '.SA'); } }
  try { return await yahoo(t + '.SA'); } catch (e) { return brapi(t); }
});
async function finnhub(t) {
  const d = await getJSON(`https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(t)}&token=${FINNHUB_TOKEN}`);
  if (!(d.c > 0)) throw new Error('sem preço');
  return d.c;
}

const priceEX = (t) => cached('ex:' + t, async () => {
  if (FINNHUB_TOKEN) { try { return await finnhub(t); } catch (e) { /* tenta as outras */ } }
  try { return await yahoo(t); } catch (e) { return stooq(t); }
});
const getFx = () => cached('fx', async () => {
  const fontes = [
    async () => +(await getJSON('https://api.frankfurter.app/latest?from=USD&to=BRL')).rates.BRL,
    async () => +(await getJSON('https://open.er-api.com/v6/latest/USD')).rates.BRL,
    async () => +(await getJSON('https://economia.awesomeapi.com.br/json/last/USD-BRL')).USDBRL.bid,
    () => yahoo('USDBRL=X'),
  ];
  for (const f of fontes) {
    try { const v = await f(); if (v > 0) return v; } catch (e) { /* tenta a próxima */ }
  }
  throw new Error('sem cotação do dólar');
});

async function quotes(url) {
  const list = (k) => (url.searchParams.get(k) || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean).slice(0, 60);
  const jobs = [
    ...list('br').map((t) => ['br:' + t, () => priceBR(t)]),
    ...list('ex').map((t) => ['ex:' + t, () => priceEX(t)]),
  ];
  const out = { fx: 0, prices: {}, errors: [], updatedAt: new Date().toISOString() };
  const [fx, ...res] = await Promise.allSettled([getFx(), ...jobs.map(([, f]) => f())]);
  if (fx.status === 'fulfilled') out.fx = fx.value; else out.errors.push('dólar');
  res.forEach((r, i) => {
    const key = jobs[i][0];
    if (r.status === 'fulfilled') out.prices[key] = r.value; else out.errors.push(key.split(':')[1]);
  });
  return out;
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (url.pathname === '/api/quotes') {
    try {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(await quotes(url)));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(e) }));
    }
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return fs.createReadStream(path.join(__dirname, 'carteira.html')).pipe(res);
  }
  res.writeHead(404); res.end('Not found');
}).listen(PORT, () => console.log(`Aporte Inteligente rodando em http://localhost:${PORT}`));
