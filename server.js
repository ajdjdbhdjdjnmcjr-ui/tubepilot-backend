#!/usr/bin/env node
/**
 * TubePilot AI — application server.
 *
 * Serves the PWA client from ./public and exposes a small JSON API:
 *   GET    /api/health
 *   GET    /api/settings          (API key is always masked)
 *   PUT    /api/settings
 *   POST   /api/generate          (tool + input -> generated content)
 *   GET    /api/projects
 *   POST   /api/projects
 *   DELETE /api/projects/:id
 *   GET    /api/stats
 *   POST   /api/reset
 *
 * Zero external dependencies: runs with plain `node server.js`.
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const store = require('./lib/store');
const engine = require('./public/js/engine.js');

const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const VERSION = '1.0.0';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.woff2': 'font/woff2'
};

const TOOL_CREDITS = { ideas: 1, script: 3, editing: 2, growth: 2, kit: 5 };

/* ---------------------------------------------------------------- helpers */

function sendJSON(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*'
  });
  res.end(body);
}

function sendText(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('payload_too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJSONBody(req) {
  const raw = await readBody(req);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('invalid_json');
  }
}

function hashPassword(password, salt) {
  return crypto.createHash('sha256').update(salt + ':' + password).digest('hex');
}

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    plan: user.plan,
    credits: user.credits,
    trialEndsAt: user.trialEndsAt,
    referralCode: user.referralCode,
    referrals: (user.referrals || []).length
  };
}

function maskKey(key) {
  if (!key) return '';
  if (key.length <= 8) return '•'.repeat(key.length);
  return key.slice(0, 4) + '•'.repeat(Math.max(6, key.length - 8)) + key.slice(-4);
}

function publicSettings() {
  const s = store.getSettings();
  return {
    language: s.language,
    theme: s.theme,
    provider: s.provider,
    model: s.model,
    hasApiKey: Boolean(s.apiKey),
    apiKeyMasked: maskKey(s.apiKey),
    savedAt: s.savedAt
  };
}

function buildStats() {
  const usage = store.getUsage();
  const projects = store.getProjects();
  const days = [];
  const today = new Date();
  for (let i = 6; i >= 0; i -= 1) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    const key = d.toISOString().slice(0, 10);
    days.push({ date: key, count: usage.byDay[key] || 0 });
  }
  const total = usage.generations || 0;
  const credits = usage.creditsUsed || 0;
  return {
    generations: total,
    creditsUsed: credits,
    creditsLimit: 500,
    projects: projects.length,
    averageScore: projects.length
      ? Math.round(projects.reduce((sum, p) => sum + (p.score || 0), 0) / projects.length)
      : 0,
    byTool: usage.byTool,
    days,
    updatedAt: usage.updatedAt
  };
}

/* --------------------------------------------------------- provider adapters */

const PROVIDER_PROMPTS = {
  ideas: 'Generate 8 YouTube content ideas with competitor gaps. Return JSON {"items":[{"title":string,"score":number,"hook":string,"why":string,"gap":string}],"competitors":[string]}',
  editing: 'Generate an editing blueprint and 3 Shorts. Return JSON {"blueprint":[{"t":string,"action":string,"why":string}],"shorts":[{"title":string,"hook":string,"length":string,"cta":string,"hashtags":[string]}]}',
  growth: 'Generate YouTube growth assets. Return JSON {"seo":{"metaTitle":string,"metaDescription":string,"tags":[string],"hashtags":[string],"chapters":[string],"slug":string},"plan":[{"week":string,"focus":string,"action":string,"kpi":string}],"benchmarks":[{"metric":string,"target":string}]}',
  kit: 'Generate a full video kit. Return JSON {"title":{"best":string,"alternatives":[string]},"thumbnail":{"best":{"concept":string,"overlay":string,"emotion":string,"palette":[string]}},"script":{"hook":string,"chapters":[{"t":string,"title":string,"points":[string]}],"cta":string},"seo":{"metaTitle":string,"metaDescription":string,"tags":[string],"hashtags":[string]},"shorts":[{"title":string,"hook":string,"length":string}]}',
  titles: 'Generate 10 viral YouTube titles. Return JSON {"items":[{"title":string,"score":number,"pattern":string,"why":string}]}',
  seo: 'Generate YouTube SEO metadata. Return JSON {"metaTitle":string,"metaDescription":string,"tags":[string],"hashtags":[string],"chapters":[string],"slug":string}',
  script: 'Generate a video script outline. Return JSON {"hook":string,"chapters":[{"t":string,"title":string,"points":[string]}],"broll":[string],"cta":string,"retentionTips":[string]}',
  thumbnail: 'Generate thumbnail concepts. Return JSON {"items":[{"concept":string,"overlay":string,"palette":[string],"composition":string,"emotion":string,"ctr":string}]}'
};

async function callProvider(provider, model, apiKey, tool, input, lang) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    if (provider === 'openai') {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify({
          model: model || 'gpt-4o-mini',
          temperature: 0.85,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: 'You are a senior YouTube growth strategist. Reply ONLY with valid JSON. Language of all text fields: ' + lang + '.' },
            { role: 'user', content: PROVIDER_PROMPTS[tool] + '\n\nInput: ' + JSON.stringify(input) }
          ]
        })
      });
      if (!res.ok) throw new Error('provider_http_' + res.status);
      const json = await res.json();
      return JSON.parse(json.choices[0].message.content);
    }
    if (provider === 'anthropic') {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: model || 'claude-3-5-sonnet-latest',
          max_tokens: 2000,
          messages: [{ role: 'user', content: PROVIDER_PROMPTS[tool] + '\n\nInput: ' + JSON.stringify(input) + '\n\nLanguage of all text fields: ' + lang }]
        })
      });
      if (!res.ok) throw new Error('provider_http_' + res.status);
      const json = await res.json();
      return JSON.parse(json.content.map((b) => b.text).join(''));
    }
    throw new Error('unknown_provider');
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------- static files */

function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath);
  if (rel === '/' || rel === '') rel = '/index.html';
  if (rel === '/manifest.webmanifest') rel = '/manifest.json';

  const filePath = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!filePath.startsWith(PUBLIC_DIR)) return sendText(res, 403, 'Forbidden');

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      // SPA fallback for client-side routes
      if (!path.extname(rel)) {
        return fs.readFile(path.join(PUBLIC_DIR, 'index.html'), (e2, html) => {
          if (e2) return sendText(res, 404, 'Not found');
          res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
          res.end(html);
        });
      }
      return sendText(res, 404, 'Not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    const etag = '"' + stat.size + '-' + Number(stat.mtimeMs).toString(36) + '"';
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag });
      return res.end();
    }
    const isHTML = ext === '.html';
    const isAsset = /\.(js|css|svg|png|jpg|webp|woff2|ico)$/.test(filePath);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      ETag: etag,
      'Cache-Control': isHTML ? 'no-cache' : isAsset ? 'public, max-age=3600, must-revalidate' : 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff'
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

/* ----------------------------------------------------------------- router */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const p = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE', 'Access-Control-Allow-Headers': 'Content-Type' });
    return res.end();
  }

  try {
    if (p === '/api/health') {
      return sendJSON(res, 200, { ok: true, version: VERSION, time: new Date().toISOString() });
    }

    if (p === '/api/settings' && req.method === 'GET') {
      return sendJSON(res, 200, { ok: true, settings: publicSettings() });
    }

    if (p === '/api/settings' && req.method === 'PUT') {
      const body = await readJSONBody(req);
      const patch = {};
      if (body.language === 'ar' || body.language === 'en') patch.language = body.language;
      if (body.theme === 'dark' || body.theme === 'light') patch.theme = body.theme;
      if (typeof body.provider === 'string') patch.provider = body.provider;
      if (typeof body.model === 'string') patch.model = body.model.slice(0, 80);
      if (typeof body.apiKey === 'string') patch.apiKey = body.apiKey.trim().slice(0, 200);
      if (body.clearApiKey === true) patch.apiKey = '';
      store.saveSettings(patch);
      return sendJSON(res, 200, { ok: true, settings: publicSettings() });
    }

    if (p === '/api/generate' && req.method === 'POST') {
      const body = await readJSONBody(req);
      const tool = String(body.tool || '');
      if (!engine.TOOLS.includes(tool)) return sendJSON(res, 400, { ok: false, error: 'unknown_tool' });
      const input = body.input && typeof body.input === 'object' ? body.input : {};
      const started = Date.now();
      const settings = store.getSettings();
      const lang = body.lang === 'ar' || body.lang === 'en' ? body.lang : engine.detectLang(String(input.topic || ''));

      let output = null;
      let source = 'demo';
      let note = null;
      if (settings.provider !== 'demo' && settings.apiKey) {
        try {
          const raw = await callProvider(settings.provider, settings.model, settings.apiKey, tool, input, lang);
          output = engine.normalizeProviderOutput(tool, raw, lang);
          source = settings.provider;
        } catch (err) {
          note = 'provider_failed_fallback';
        }
      }
      if (!output) output = engine.generate(tool, input, lang);

      const credits = TOOL_CREDITS[tool] || 1;
      const user = store.currentUser();
      let creditsLeft = null;
      if (user) {
        const spend = store.spendCredits(user, credits);
        if (!spend.ok) {
          return sendJSON(res, 402, { ok: false, error: 'no_credits', required: credits, remaining: spend.remaining });
        }
        creditsLeft = spend.remaining;
      }
      store.recordUsage(tool, credits);
      return sendJSON(res, 200, {
        ok: true,
        tool,
        lang: output.lang,
        source,
        note,
        credits,
        creditsLeft,
        latencyMs: Date.now() - started,
        output
      });
    }

    if (p === '/api/projects' && req.method === 'GET') {
      return sendJSON(res, 200, { ok: true, projects: store.getProjects() });
    }

    if (p === '/api/projects' && req.method === 'POST') {
      const body = await readJSONBody(req);
      const project = {
        id: crypto.randomUUID(),
        tool: String(body.tool || 'titles'),
        title: String(body.title || 'Untitled').slice(0, 160),
        topic: String(body.topic || '').slice(0, 200),
        lang: body.lang === 'ar' ? 'ar' : 'en',
        owner: (store.currentUser() || {}).email || null,
        score: Number(body.score) || 0,
        payload: body.payload || {},
        createdAt: new Date().toISOString()
      };
      store.addProject(project);
      return sendJSON(res, 201, { ok: true, project });
    }

    if (p.startsWith('/api/projects/') && req.method === 'DELETE') {
      const id = p.slice('/api/projects/'.length);
      store.deleteProject(id);
      return sendJSON(res, 200, { ok: true });
    }

    if (p === '/api/stats' && req.method === 'GET') {
      return sendJSON(res, 200, { ok: true, stats: buildStats() });
    }

    if (p === '/api/reset' && req.method === 'POST') {
      store.resetAll();
      return sendJSON(res, 200, { ok: true });
    }

    if (p === '/api/config' && req.method === 'GET') {
      return sendJSON(res, 200, {
        ok: true,
        authMode: process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY ? 'supabase' : 'local',
        supabaseUrl: process.env.SUPABASE_URL || '',
        supabaseAnonKey: process.env.SUPABASE_ANON_KEY || '',
        plans: store.PLANS,
        referralBonus: store.REFERRAL_BONUS
      });
    }

    if (p === '/api/me' && req.method === 'GET') {
      const user = store.currentUser();
      if (!user) return sendJSON(res, 200, { ok: true, user: null });
      return sendJSON(res, 200, { ok: true, user: publicUser(user), plan: store.PLANS[user.plan], referralBonus: store.REFERRAL_BONUS });
    }

    if (p === '/api/me' && req.method === 'PATCH') {
      const user = store.currentUser();
      if (!user) return sendJSON(res, 401, { ok: false, error: 'no_session' });
      const body = await readJSONBody(req);
      const patch = {};
      if (body.plan && store.PLANS[body.plan]) patch.plan = body.plan;
      if (typeof body.name === 'string' && body.name.trim()) patch.name = body.name.trim().slice(0, 60);
      const next = store.upsertUser(user.email, patch);
      return sendJSON(res, 200, { ok: true, user: publicUser(next), plan: store.PLANS[next.plan] });
    }

    if (p === '/api/auth/session' && req.method === 'POST') {
      const body = await readJSONBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      if (email.indexOf('@') < 1 || email.indexOf('.') < 2) return sendJSON(res, 400, { ok: false, error: 'invalid_email' });
      const existing = store.getUser(email);
      if (body.mode === 'signup' && existing) return sendJSON(res, 409, { ok: false, error: 'email_exists' });
      const password = String(body.password || '');
      if (!existing && password.length < 6) return sendJSON(res, 400, { ok: false, error: 'weak_password' });
      let user = existing || store.upsertUser(email, { name: String(body.name || '').trim() || email.split('@')[0], plan: 'pro' });
      if (password) {
        if (!user.salt) {
          const salt = crypto.randomBytes(16).toString('hex');
          user = store.upsertUser(email, { salt, passwordHash: hashPassword(password, salt) });
        } else if (user.passwordHash !== hashPassword(password, user.salt)) {
          return sendJSON(res, 401, { ok: false, error: 'bad_credentials' });
        }
      }
      store.setSession(user);
      return sendJSON(res, 200, { ok: true, user: publicUser(user), plan: store.PLANS[user.plan] });
    }

    if (p === '/api/auth/supabase' && req.method === 'POST') {
      const body = await readJSONBody(req);
      const token = String(body.access_token || '');
      const url = process.env.SUPABASE_URL;
      const key = process.env.SUPABASE_ANON_KEY;
      if (!url || !key || !token) return sendJSON(res, 400, { ok: false, error: 'supabase_not_configured' });
      try {
        const res = await fetch(url + '/auth/v1/user', { headers: { Authorization: 'Bearer ' + token, apikey: key } });
        if (!res.ok) return sendJSON(res, 401, { ok: false, error: 'invalid_token' });
        const profile = await res.json();
        const meta = profile.user_metadata || {};
        const user = store.upsertUser(profile.email, { name: meta.full_name || meta.name || profile.email.split('@')[0] });
        store.setSession(user);
        return sendJSON(res, 200, { ok: true, user: publicUser(user), plan: store.PLANS[user.plan] });
      } catch (e) {
        return sendJSON(res, 502, { ok: false, error: 'supabase_unreachable' });
      }
    }

    if (p === '/api/auth/logout' && req.method === 'POST') {
      store.clearSession();
      return sendJSON(res, 200, { ok: true });
    }

    if (p === '/api/referral' && req.method === 'POST') {
      const user = store.currentUser();
      if (!user) return sendJSON(res, 401, { ok: false, error: 'no_session' });
      const body = await readJSONBody(req);
      const result = store.applyReferral(body.code, user);
      if (!result.ok) return sendJSON(res, 400, { ok: false, error: result.error });
      const fresh = store.getUser(user.email);
      return sendJSON(res, 200, { ok: true, credits: fresh.credits, bonus: result.bonus, user: publicUser(fresh) });
    }

    if (p === '/api/voice' && req.method === 'GET') {
      const user = store.currentUser();
      return sendJSON(res, 200, { ok: true, voices: store.getVoices(user ? user.id : null) });
    }

    if (p === '/api/voice' && req.method === 'POST') {
      const user = store.currentUser();
      if (!user) return sendJSON(res, 401, { ok: false, error: 'no_session' });
      const body = await readJSONBody(req);
      const voice = store.addVoice({
        userId: user.id,
        name: String(body.name || 'My voice').slice(0, 60),
        language: body.language === 'ar' ? 'ar' : 'en',
        sampleText: String(body.sampleText || '').slice(0, 400),
        status: 'ready'
      });
      return sendJSON(res, 201, { ok: true, voice });
    }

    if (p.startsWith('/api/voice/') && req.method === 'DELETE') {
      store.deleteVoice(p.slice('/api/voice/'.length));
      return sendJSON(res, 200, { ok: true });
    }
    if (p.startsWith('/api/')) return sendJSON(res, 404, { ok: false, error: 'not_found' });

    return serveStatic(req, res, p);
  } catch (err) {
    const msg = err && err.message === 'invalid_json' ? 'invalid_json' : 'server_error';
    return sendJSON(res, 500, { ok: false, error: msg });
  }
});

server.listen(PORT, HOST, () => {
  console.log('\n  TubePilot AI (توب ستوديو)');
  console.log('  ------------------------------------------------');
  console.log('  Server ready on http://localhost:' + PORT);
  console.log('  Data directory: ' + store.DATA_DIR);
  console.log('  ------------------------------------------------\n');
});
