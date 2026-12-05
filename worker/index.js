/*
  HERinONE Backend (Cloudflare Worker + D1)

  Öffentlich
    GET  /api/posts           veröffentlichte Bescheinigungen
    GET  /api/img/:id         Bild einer veröffentlichten Bescheinigung
    POST /api/submit          anonyme Einreichung (multipart), landet in der Warteschlange
    GET  /api/reviews         veröffentlichte Rezensionen samt Durchschnitt
    POST /api/review          anonyme Rezension (JSON), landet in der Warteschlange

  Nur mit Admin-Token (Header "Authorization: Bearer <ADMIN_TOKEN>")
    GET    /api/admin/posts
    GET    /api/admin/img/:id
    POST   /api/admin/posts            anlegen oder ändern (multipart, optional id)
    POST   /api/admin/posts/:id/status {"status":"published"|"pending"|"hidden"}
    DELETE /api/admin/posts/:id
    GET    /api/admin/reviews
    POST   /api/admin/reviews/:id/status {"status":"published"|"pending"|"hidden"}
    DELETE /api/admin/reviews/:id

  Bewusst nicht gespeichert: IP-Adressen, User-Agent, Absender. Es gibt kein Logging im Code.
*/

const MAX_IMG = 1_200_000;          // Bytes pro Bild (Base64 muss in eine D1-Zeile von 2 MB passen)
const MAX_REQ = 1_500_000;          // Bytes pro Anfrage
const MAX_PENDING = 50;             // volle Warteschlange: keine neuen Einreichungen
const MAX_PER_HOUR = 10;            // Einreichungen pro Stunde insgesamt (Schutz vor Flut)
const MAX_REVIEWS_PENDING = 100;    // volle Rezensions-Warteschlange: keine neuen
const MAX_REVIEWS_PER_HOUR = 20;    // Rezensionen pro Stunde insgesamt (Schutz vor Flut)
const STATUSES = ['pending', 'published', 'hidden'];

let ready = null;
function init(env) {
  if (!ready) {
    ready = env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS posts (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        teaser TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        source TEXT NOT NULL DEFAULT 'submit',
        has_img INTEGER NOT NULL DEFAULT 0,
        img_v INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )`),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS images (
        post_id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        data TEXT NOT NULL
      )`),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS posts_status_date ON posts (status, date)'),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS reviews (
        id TEXT PRIMARY KEY,
        rating INTEGER NOT NULL,
        headline TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT '',
        author TEXT NOT NULL DEFAULT 'Anonym',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL
      )`),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS reviews_status_created ON reviews (status, created_at)'),
    ]).catch((e) => { ready = null; throw e; });
  }
  return ready;
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...extra },
  });
}
const fail = (status, error) => json({ error }, status);

function toB64(buf) {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(s) {
  const bin = atob(s);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
function ascii(u, a, b) { return String.fromCharCode(...u.subarray(a, b)); }
function sniff(u) {
  if (u.length > 12 && u[0] === 0xff && u[1] === 0xd8 && u[2] === 0xff) return 'image/jpeg';
  if (u.length > 12 && u[0] === 0x89 && ascii(u, 1, 4) === 'PNG') return 'image/png';
  if (u.length > 12 && ascii(u, 0, 4) === 'RIFF' && ascii(u, 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function clean(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim().slice(0, max);
}
function newId() {
  const a = new Uint8Array(8);
  crypto.getRandomValues(a);
  return [...a].map((x) => x.toString(16).padStart(2, '0')).join('');
}
const today = () => new Date().toISOString().slice(0, 10);
const validDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d));

async function readImage(file) {
  if (!file || typeof file === 'string' || !file.size) return { none: true };
  if (file.size > MAX_IMG) return { error: 'Das Bild ist zu groß.' };
  const u = new Uint8Array(await file.arrayBuffer());
  const type = sniff(u);
  if (!type) return { error: 'Nur JPEG, PNG oder WebP.' };
  return { type, data: toB64(u) };
}

async function sha(s) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
}
async function isAdmin(req, env) {
  const token = env.ADMIN_TOKEN;
  if (!token || token.length < 24) return 'unconfigured';
  const m = /^Bearer (.+)$/.exec(req.headers.get('Authorization') || '');
  if (!m) return false;
  const [a, b] = await Promise.all([sha(m[1]), sha(token)]);
  return crypto.subtle.timingSafeEqual(a, b);
}

const publicPost = (r) => ({
  slug: r.id,
  title: r.title,
  date: r.date,
  teaser: r.teaser,
  body: r.body,
  poster: r.has_img ? `/api/img/${r.id}?v=${r.img_v}` : '',
});
const adminPost = (r) => ({
  id: r.id,
  title: r.title,
  date: r.date,
  teaser: r.teaser,
  body: r.body,
  status: r.status,
  source: r.source,
  created_at: r.created_at,
  hasImage: !!r.has_img,
  imgV: r.img_v,
});

const publicReview = (r) => ({ id: r.id, rating: r.rating, headline: r.headline, text: r.text, author: r.author, date: r.created_at.slice(0, 10) });
const adminReview = (r) => ({ id: r.id, rating: r.rating, headline: r.headline, text: r.text, author: r.author, status: r.status, created_at: r.created_at });

function imageResponse(img, immutable) {
  return new Response(fromB64(img.data), {
    headers: {
      'Content-Type': img.type,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-store',
    },
  });
}

async function handle(req, env) {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '');
  const method = req.method;

  if (method !== 'GET' && method !== 'HEAD') {
    const origin = req.headers.get('Origin');
    if (origin && origin !== url.origin) return fail(403, 'Falsche Herkunft.');
    const len = Number(req.headers.get('Content-Length') || 0);
    if (len > MAX_REQ) return fail(413, 'Die Anfrage ist zu groß.');
  }

  await init(env);

  /* ---------- öffentlich ---------- */
  if (path === '/api/posts' && method === 'GET') {
    const { results } = await env.DB.prepare(
      "SELECT id,title,teaser,body,date,has_img,img_v FROM posts WHERE status='published' ORDER BY date DESC, created_at DESC",
    ).all();
    return json(results.map(publicPost), 200, { 'Cache-Control': 'public, max-age=20' });
  }

  let m = /^\/api\/img\/([0-9a-f]{16})$/.exec(path);
  if (m && method === 'GET') {
    const img = await env.DB.prepare(
      "SELECT i.type,i.data FROM images i JOIN posts p ON p.id=i.post_id WHERE i.post_id=? AND p.status='published'",
    ).bind(m[1]).first();
    return img ? imageResponse(img, true) : fail(404, 'Nicht gefunden.');
  }

  if (path === '/api/reviews' && method === 'GET') {
    const { results } = await env.DB.prepare(
      "SELECT id,rating,headline,text,author,created_at FROM reviews WHERE status='published' ORDER BY created_at DESC LIMIT 200",
    ).all();
    const stat = await env.DB.prepare("SELECT COUNT(*) AS n, AVG(rating) AS avg FROM reviews WHERE status='published'").first();
    return json(
      { count: stat.n, average: stat.n ? Math.round(stat.avg * 10) / 10 : null, items: results.map(publicReview) },
      200,
      { 'Cache-Control': 'public, max-age=20' },
    );
  }

  if (path === '/api/review' && method === 'POST') {
    let body;
    try { body = await req.json(); } catch { return fail(400, 'Ungültige Anfrage.'); }
    if (!body || typeof body !== 'object') return fail(400, 'Ungültige Anfrage.');
    if (clean(body.website, 100)) return json({ ok: true }); // Honeypot: Bots bekommen ein "Danke"
    const rating = Number(body.rating);
    if (!Number.isInteger(rating) || rating < 0 || rating > 5) return fail(400, 'Bitte 0 bis 5 Sterne vergeben.');
    const headline = clean(body.headline, 80);
    if (!headline) return fail(400, 'Bitte eine Überschrift schreiben.');
    const text = clean(body.text, 1500);
    let author = clean(body.author, 40);
    if (!/^[\p{L}\p{N} .'&+\-]{1,40}$/u.test(author)) author = 'Anonym';
    const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM reviews WHERE status='pending'").first('n');
    if (pending >= MAX_REVIEWS_PENDING) return fail(503, 'Die Warteschlange ist gerade voll.');
    const since = new Date(Date.now() - 3600_000).toISOString();
    const recent = await env.DB.prepare('SELECT COUNT(*) AS n FROM reviews WHERE created_at>?').bind(since).first('n');
    if (recent >= MAX_REVIEWS_PER_HOUR) return fail(429, 'Gerade zu viele Rezensionen. Bitte später nochmal.');
    await env.DB.prepare('INSERT INTO reviews (id,rating,headline,text,author,status,created_at) VALUES (?,?,?,?,?,?,?)')
      .bind(newId(), rating, headline, text, author, 'pending', new Date().toISOString()).run();
    return json({ ok: true });
  }

  if (path === '/api/submit' && method === 'POST') {
    let form;
    try { form = await req.formData(); } catch { return fail(400, 'Ungültige Anfrage.'); }
    if (clean(form.get('website'), 100)) return json({ ok: true }); // Honeypot: Bots bekommen ein "Danke"
    const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM posts WHERE status='pending'").first('n');
    if (pending >= MAX_PENDING) return fail(503, 'Die Warteschlange ist gerade voll.');
    const since = new Date(Date.now() - 3600_000).toISOString();
    const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM posts WHERE source='submit' AND created_at>?").bind(since).first('n');
    if (recent >= MAX_PER_HOUR) return fail(429, 'Gerade zu viele Einreichungen. Bitte später nochmal.');
    const img = await readImage(form.get('image'));
    if (img.none) return fail(400, 'Es fehlt ein Bild.');
    if (img.error) return fail(400, img.error);
    const id = newId();
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO posts (id,title,teaser,body,date,status,source,has_img,img_v,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .bind(id, clean(form.get('title'), 80) || 'Bescheinigung ohne Titel', '', clean(form.get('text'), 4000), today(), 'pending', 'submit', 1, Date.now(), now),
      env.DB.prepare('INSERT INTO images (post_id,type,data) VALUES (?,?,?)').bind(id, img.type, img.data),
    ]);
    return json({ ok: true });
  }

  /* ---------- Admin ---------- */
  if (path.startsWith('/api/admin/')) {
    const auth = await isAdmin(req, env);
    if (auth === 'unconfigured') return fail(503, 'Admin ist nicht eingerichtet (ADMIN_TOKEN fehlt).');
    if (!auth) return fail(401, 'Falsches Token.');

    if (path === '/api/admin/posts' && method === 'GET') {
      const { results } = await env.DB.prepare(
        'SELECT id,title,teaser,body,date,status,source,has_img,img_v,created_at FROM posts ORDER BY (status=\'pending\') DESC, date DESC, created_at DESC',
      ).all();
      return json(results.map(adminPost));
    }

    m = /^\/api\/admin\/img\/([0-9a-f]{16})$/.exec(path);
    if (m && method === 'GET') {
      const img = await env.DB.prepare('SELECT type,data FROM images WHERE post_id=?').bind(m[1]).first();
      return img ? imageResponse(img, false) : fail(404, 'Nicht gefunden.');
    }

    if (path === '/api/admin/posts' && method === 'POST') {
      let form;
      try { form = await req.formData(); } catch { return fail(400, 'Ungültige Anfrage.'); }
      const id = clean(form.get('id'), 20);
      const title = clean(form.get('title'), 120);
      if (!title) return fail(400, 'Titel fehlt.');
      const date = clean(form.get('date'), 10) || today();
      if (!validDate(date)) return fail(400, 'Datum bitte als JJJJ-MM-TT.');
      const status = clean(form.get('status'), 20) || 'published';
      if (!STATUSES.includes(status)) return fail(400, 'Unbekannter Status.');
      const teaser = clean(form.get('teaser'), 300);
      const body = clean(form.get('body'), 20000);
      const img = await readImage(form.get('image'));
      if (img.error) return fail(400, img.error);

      if (id) {
        if (!/^[0-9a-f]{16}$/.test(id)) return fail(400, 'Ungültige ID.');
        const exists = await env.DB.prepare('SELECT 1 AS x FROM posts WHERE id=?').bind(id).first();
        if (!exists) return fail(404, 'Nicht gefunden.');
        const stmts = [env.DB.prepare('UPDATE posts SET title=?,teaser=?,body=?,date=?,status=? WHERE id=?').bind(title, teaser, body, date, status, id)];
        if (!img.none) {
          stmts.push(env.DB.prepare('INSERT OR REPLACE INTO images (post_id,type,data) VALUES (?,?,?)').bind(id, img.type, img.data));
          stmts.push(env.DB.prepare('UPDATE posts SET has_img=1,img_v=? WHERE id=?').bind(Date.now(), id));
        }
        await env.DB.batch(stmts);
        return json({ ok: true, id });
      }
      const nid = newId();
      const stmts = [
        env.DB.prepare('INSERT INTO posts (id,title,teaser,body,date,status,source,has_img,img_v,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
          .bind(nid, title, teaser, body, date, status, 'admin', img.none ? 0 : 1, Date.now(), new Date().toISOString()),
      ];
      if (!img.none) stmts.push(env.DB.prepare('INSERT INTO images (post_id,type,data) VALUES (?,?,?)').bind(nid, img.type, img.data));
      await env.DB.batch(stmts);
      return json({ ok: true, id: nid });
    }

    if (path === '/api/admin/reviews' && method === 'GET') {
      const { results } = await env.DB.prepare(
        "SELECT id,rating,headline,text,author,status,created_at FROM reviews ORDER BY (status='pending') DESC, created_at DESC",
      ).all();
      return json(results.map(adminReview));
    }

    m = /^\/api\/admin\/reviews\/([0-9a-f]{16})\/status$/.exec(path);
    if (m && method === 'POST') {
      let body;
      try { body = await req.json(); } catch { return fail(400, 'Ungültige Anfrage.'); }
      if (!STATUSES.includes(body && body.status)) return fail(400, 'Unbekannter Status.');
      const r = await env.DB.prepare('UPDATE reviews SET status=? WHERE id=?').bind(body.status, m[1]).run();
      return r.meta.changes ? json({ ok: true }) : fail(404, 'Nicht gefunden.');
    }

    m = /^\/api\/admin\/reviews\/([0-9a-f]{16})$/.exec(path);
    if (m && method === 'DELETE') {
      await env.DB.prepare('DELETE FROM reviews WHERE id=?').bind(m[1]).run();
      return json({ ok: true });
    }

    m = /^\/api\/admin\/posts\/([0-9a-f]{16})\/status$/.exec(path);
    if (m && method === 'POST') {
      let body;
      try { body = await req.json(); } catch { return fail(400, 'Ungültige Anfrage.'); }
      if (!STATUSES.includes(body && body.status)) return fail(400, 'Unbekannter Status.');
      const r = await env.DB.prepare('UPDATE posts SET status=? WHERE id=?').bind(body.status, m[1]).run();
      return r.meta.changes ? json({ ok: true }) : fail(404, 'Nicht gefunden.');
    }

    m = /^\/api\/admin\/posts\/([0-9a-f]{16})$/.exec(path);
    if (m && method === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM images WHERE post_id=?').bind(m[1]),
        env.DB.prepare('DELETE FROM posts WHERE id=?').bind(m[1]),
      ]);
      return json({ ok: true });
    }
  }

  return fail(404, 'Nicht gefunden.');
}

export default {
  async fetch(req, env) {
    try {
      return await handle(req, env);
    } catch (e) {
      return fail(500, 'Da ist etwas schiefgegangen.');
    }
  },
};
