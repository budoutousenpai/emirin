const http = require('node:http');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createHash, timingSafeEqual } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const password = process.env.STATS_PASSWORD;
if (!password || password.length < 20) throw new Error('Set STATS_PASSWORD to a random password of at least 20 characters.');
const html = readFileSync(join(__dirname, 'index.html'));
const db = new DatabaseSync(process.env.STATS_DB || join(__dirname, 'stats.sqlite'));
db.exec(`CREATE TABLE IF NOT EXISTS visits (
  id TEXT PRIMARY KEY, browser TEXT NOT NULL, started INTEGER NOT NULL, seconds INTEGER NOT NULL
) STRICT`);
const upsert = db.prepare(`INSERT INTO visits VALUES (?, ?, ?, 0)
  ON CONFLICT(id) DO UPDATE SET seconds=max(visits.seconds,min(?,max(0,(excluded.started-visits.started)/1000)+15))
  WHERE visits.browser=excluded.browser`);
const summary = db.prepare('SELECT count(*) AS visits, count(DISTINCT browser) AS browsers, coalesce(sum(seconds),0) AS total_seconds, coalesce(round(avg(seconds),1),0) AS mean_seconds FROM visits');
const daily = db.prepare(`SELECT date(started/1000,'unixepoch','+9 hours') AS date_jst,
  count(*) AS visits, count(DISTINCT browser) AS browsers, sum(seconds) AS total_seconds,
  round(avg(seconds),1) AS mean_seconds FROM visits GROUP BY date_jst ORDER BY date_jst DESC`);
const rows = db.prepare("SELECT strftime('%Y-%m-%d %H:%M:%S',started/1000,'unixepoch','+9 hours') AS started_jst, seconds FROM visits ORDER BY started DESC");
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const hash = value => createHash('sha256').update(value).digest();
const adminAuth = hash('Basic '+Buffer.from('admin:'+password).toString('base64'));
const send = (res,status,type,body) => {
 res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
 res.end(body);
};
const json = (res,status,body) => send(res,status,'application/json; charset=utf-8',JSON.stringify(body));

http.createServer(async (req,res) => {
 const path = req.url.split('?')[0];
 if (req.method === 'GET' && (path === '/' || path === '/index.html')) return send(res,200,'text/html; charset=utf-8',html);
 if (req.method === 'GET' && path === '/stats/status') return json(res,200,{enabled:true});
 if (req.method === 'GET' && (path === '/stats/admin' || path === '/stats/visits.csv')) {
  if (!timingSafeEqual(adminAuth,hash(req.headers.authorization || ''))) {
   res.setHeader('WWW-Authenticate','Basic realm="Emi Relax statistics"');
   return json(res,401,{error:'Authentication required'});
  }
  if (path.endsWith('.csv')) {
   res.setHeader('Content-Disposition','attachment; filename="visits-jst.csv"');
   return send(res,200,'text/csv; charset=utf-8','started_jst,seconds\n'+rows.all().map(r=>r.started_jst+','+r.seconds).join('\n'));
  }
  const totals = summary.get();
  const table = daily.all().map(r=>`<tr><td>${r.date_jst}</td><td>${r.browsers}</td><td>${r.visits}</td><td>${r.total_seconds}</td><td>${r.mean_seconds}</td></tr>`).join('');
  return send(res,200,'text/html; charset=utf-8',`<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>えみりんさん経由の利用統計</title><h1>えみりんさん経由の利用統計</h1><p>全期間の利用ブラウザー数 ${totals.browsers}、利用回数 ${totals.visits}、合計 ${totals.total_seconds} 秒、平均 ${totals.mean_seconds} 秒</p><table border="1"><thead><tr><th>開始日（日本時間）</th><th>ブラウザー数</th><th>回数</th><th>合計秒</th><th>平均秒</th></tr></thead><tbody>${table}</tbody></table><p><a href="/stats/visits.csv">利用開始日時と表示秒数のCSV</a></p></html>`);
 }
 if (req.method !== 'POST' || path !== '/stats/visit') return json(res,404,{error:'Not found'});
 if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') return json(res,403,{error:'Same origin required'});
 if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return json(res,415,{error:'JSON required'});
 try {
  let body = '';
  for await (const chunk of req) {
   body += chunk;
   if (body.length > 1024) return json(res,413,{error:'Request too large'});
  }
  const {source,browserId,visitId,seconds} = JSON.parse(body);
  if (source !== 'emirin' || typeof browserId !== 'string' || !uuid.test(browserId) ||
      typeof visitId !== 'string' || !uuid.test(visitId) || !Number.isSafeInteger(seconds) || seconds < 0) {
   return json(res,400,{error:'Invalid visit'});
  }
  upsert.run(visitId,browserId,Date.now(),seconds);
  return send(res,204,'text/plain','');
 } catch (error) {
  return json(res,error instanceof SyntaxError || error instanceof TypeError ? 400 : 500,{error:'Could not record visit'});
 }
}).listen(Number(process.env.PORT || 8080),process.env.HOST || '127.0.0.1');
