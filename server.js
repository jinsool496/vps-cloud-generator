// VPS Cloud Generator — backend
// Melayani frontend statis (public/index.html) dan API:
//   POST /api/verify            {provider, token}
//   POST /api/ssh-key/generate  {label, wokku_token}
//   POST /api/vps/create        {provider, token, image, name, password}
//   POST /api/vps/list          {provider, token}
//   POST /api/vps/delete        {provider, token, id}
// Token Railway/Wokku milik pengunjung sendiri; tidak disimpan di server.
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');

const PORT = process.env.PORT || 8080;
const RW_URL = process.env.RAILWAY_API_URL || 'https://backboard.railway.com/graphql/v2';
const WK_URL = (process.env.WOKKU_API_URL || 'https://wokku.cloud/api/v1').replace(/\/$/, '');
const TERMINAL_REPO = process.env.TERMINAL_REPO || 'jinsool496/wokku-vps-terminal';
const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'public', 'index.html'));

function genPassword() {
  const chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const b = crypto.randomBytes(16);
  let s = '';
  for (let i = 0; i < 16; i++) s += chars[b[i] % chars.length];
  return s;
}
function randSuffix() { return crypto.randomBytes(3).toString('hex'); }
function slugify(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '');
}
async function fetchT(url, opts, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms || 60000);
  try { return await fetch(url, { ...opts, signal: ctl.signal }); }
  finally { clearTimeout(t); }
}

// ---------------- Railway (GraphQL) ----------------
async function rwGql(token, query, variables) {
  const r = await fetchT(RW_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ query, variables }),
  });
  const d = await r.json().catch(() => null);
  if (!d) throw new Error('Railway tidak merespons (HTTP ' + r.status + ')');
  if (d.errors && d.errors.length) throw new Error('Railway: ' + (d.errors[0].message || 'error'));
  return d.data;
}
// Perintah start container: pasang OpenSSH, set password root dari env
// ROOT_PASSWORD, lalu jalankan sshd di depan. $ROOT_PASSWORD memang
// literal — di-expand oleh shell container saat runtime.
const RW_SSH_BOOT = 'apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y openssh-server && mkdir -p /var/run/sshd && ssh-keygen -A && printf "PermitRootLogin yes\\nPasswordAuthentication yes\\nUsePAM no\\n" > /etc/ssh/sshd_config && echo "root:$ROOT_PASSWORD" | chpasswd && exec /usr/sbin/sshd -D -e';

async function rwVerify(token) {
  await rwGql(token, 'query { projects(first: 1) { edges { node { id } } } }');
  return { ok: true };
}
async function rwCreate(token, image, name, password) {
  const projName = name || ('vps-' + randSuffix());
  const pass = password || genPassword();
  const pc = await rwGql(token,
    'mutation($input: ProjectCreateInput!) { projectCreate(input: $input) { id name } }',
    { input: { name: projName } });
  const projectId = pc.projectCreate.id;
  const pj = await rwGql(token,
    'query($id: String!) { project(id: $id) { environments { edges { node { id name } } } } }',
    { id: projectId });
  const envs = pj.project.environments.edges.map(e => e.node);
  const envId = (envs.find(e => e.name === 'production') || envs[0]).id;
  const sc = await rwGql(token,
    'mutation($input: ServiceCreateInput!) { serviceCreate(input: $input) { id } }',
    { input: { projectId, environmentId: envId, name: 'vps', source: { image: image || 'ubuntu:22.04' } } });
  const serviceId = sc.serviceCreate.id;
  await rwGql(token,
    'mutation($input: VariableCollectionUpsertInput!) { variableCollectionUpsert(input: $input) }',
    { input: { projectId, environmentId: envId, serviceId, variables: { ROOT_PASSWORD: pass }, skipDeploys: true } });
  await rwGql(token,
    'mutation($sid: String!, $eid: String, $input: ServiceInstanceUpdateInput!) { serviceInstanceUpdate(serviceId: $sid, environmentId: $eid, input: $input) }',
    { sid: serviceId, eid: envId, input: { startCommand: RW_SSH_BOOT } });
  const tp = await rwGql(token,
    'mutation($input: TCPProxyCreateInput!) { tcpProxyCreate(input: $input) { domain proxyPort } }',
    { input: { serviceId, environmentId: envId, applicationPort: 22 } });
  // Picu deploy dengan konfigurasi final (upaya terbaik; abaikan bila gagal,
  // karena serviceCreate dari image biasanya sudah memicu deploy pertama).
  for (const m of ['serviceInstanceDeployV2', 'serviceInstanceDeploy', 'serviceInstanceRedeploy']) {
    try {
      await rwGql(token,
        'mutation($sid: String!, $eid: String!) { ' + m + '(serviceId: $sid, environmentId: $eid) }',
        { sid: serviceId, eid: envId });
      break;
    } catch { /* coba metode berikutnya */ }
  }
  return { ok: true, host: tp.tcpProxyCreate.domain, port: tp.tcpProxyCreate.proxyPort, password: pass };
}
async function rwList(token) {
  const data = await rwGql(token,
    'query { projects(first: 50) { edges { node { id name environments { edges { node { id name } } } services { edges { node { id name } } } } } } }');
  const items = [];
  for (const pe of data.projects.edges) {
    const p = pe.node;
    const envs = p.environments.edges.map(e => e.node);
    const envId = (envs.find(e => e.name === 'production') || envs[0] || {}).id;
    if (!envId) continue;
    for (const se of p.services.edges) {
      try {
        const tp = await rwGql(token,
          'query($eid: String!, $sid: String!) { tcpProxies(environmentId: $eid, serviceId: $sid) { domain proxyPort applicationPort } }',
          { eid: envId, sid: se.node.id });
        const px = (tp.tcpProxies || [])[0];
        if (px) {
          items.push({ id: p.id, name: p.name, access: 'ssh root@' + px.domain + ' -p ' + px.proxyPort });
          break;
        }
      } catch { /* layanan tanpa proxy dilewati */ }
    }
  }
  return { ok: true, items };
}
async function rwDelete(token, id) {
  await rwGql(token, 'mutation($id: String!) { projectDelete(id: $id) }', { id });
  return { ok: true };
}

// ---------------- Wokku (REST) ----------------
async function wkApi(token, method, p, body) {
  const r = await fetchT(WK_URL + p, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const d = await r.json().catch(() => null);
  if (!r.ok) {
    const msg = (d && (d.error || (d.errors && d.errors[0] && d.errors[0].message))) || ('HTTP ' + r.status);
    throw new Error('Wokku: ' + msg);
  }
  return d;
}
async function wkVerify(token) {
  await wkApi(token, 'GET', '/auth/whoami');
  return { ok: true };
}
async function wkCreate(token, name, password) {
  const appName = slugify(name) || ('vps-' + randSuffix());
  const pass = password || genPassword();
  const servers = await wkApi(token, 'GET', '/servers');
  const sArr = Array.isArray(servers) ? servers : (servers.servers || servers.data || []);
  if (!sArr.length) throw new Error('Tidak ada server Wokku yang tersedia untuk akun ini');
  const server = sArr.find(s => s.status === 'connected') || sArr[0];
  const app = await wkApi(token, 'POST', '/apps', { name: appName, server_id: server.id });
  const appId = app.id, finalName = app.name || appName;
  await wkApi(token, 'PATCH', '/apps/' + appId + '/config', { vars: { ROOT_PASSWORD: pass } });
  let auto = false;
  try {
    await wkApi(token, 'POST', '/apps/' + appId + '/github_connect', { repo: TERMINAL_REPO, branch: 'main' });
    await wkApi(token, 'POST', '/apps/' + appId + '/deploy');
    auto = true;
  } catch { auto = false; }
  return {
    ok: true,
    url: 'https://' + finalName + '.wokku.app',
    password: pass,
    app_name: finalName,
    repo: TERMINAL_REPO,
    auto_deployed: auto,
  };
}
async function wkList(token) {
  const d = await wkApi(token, 'GET', '/apps');
  const arr = Array.isArray(d) ? d : (d.apps || d.data || []);
  const items = arr.map(a => ({ id: a.id, name: a.name, access: 'https://' + a.name + '.wokku.app' }));
  return { ok: true, items };
}
async function wkDelete(token, id) {
  await wkApi(token, 'DELETE', '/apps/' + encodeURIComponent(id));
  return { ok: true };
}
async function wkUploadKey(token, label, publicKey) {
  await wkApi(token, 'POST', '/ssh_keys', { name: label, public_key: publicKey });
}

// ---------------- SSH key (ssh-keygen lokal) ----------------
function genKeyPair(label) {
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sshkey-'));
    const file = path.join(dir, 'id_ed25519');
    execFile('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', label, '-f', file], (err) => {
      if (err) { fs.rmSync(dir, { recursive: true, force: true }); return reject(new Error('Gagal membuat key SSH: ' + err.message)); }
      const pub = fs.readFileSync(file + '.pub', 'utf8').trim();
      const priv = fs.readFileSync(file, 'utf8');
      fs.rmSync(dir, { recursive: true, force: true });
      resolve({ public_key: pub, private_key: priv });
    });
  });
}

// ---------------- HTTP server ----------------
function sendJson(res, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch { reject(new Error('Body JSON tidak valid')); } });
    req.on('error', reject);
  });
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(INDEX_HTML);
  }
  if (req.method === 'GET' && url.pathname === '/healthz') return sendJson(res, { ok: true });
  if (req.method !== 'POST') { res.writeHead(404); return res.end('Not found'); }
  let b;
  try { b = await readBody(req); } catch (e) { return sendJson(res, { ok: false, error: e.message }); }
  try {
    switch (url.pathname) {
      case '/api/verify': {
        if (!b.provider || !b.token) return sendJson(res, { ok: false, error: 'Provider/token kosong' });
        return sendJson(res, b.provider === 'wokku' ? await wkVerify(b.token) : await rwVerify(b.token));
      }
      case '/api/ssh-key/generate': {
        const label = (b.label || 'termux-hp').trim() || 'termux-hp';
        const pair = await genKeyPair(label);
        const out = { ok: true, public_key: pair.public_key, private_key: pair.private_key };
        if (b.wokku_token) {
          try { await wkUploadKey(b.wokku_token, label, pair.public_key); out.wokku_uploaded = true; }
          catch (e) { out.wokku_uploaded = false; out.wokku_error = e.message; }
        }
        return sendJson(res, out);
      }
      case '/api/vps/create': {
        if (!b.token) return sendJson(res, { ok: false, error: 'Token kosong' });
        if (b.provider === 'wokku') return sendJson(res, await wkCreate(b.token, b.name, b.password));
        return sendJson(res, await rwCreate(b.token, b.image, b.name, b.password));
      }
      case '/api/vps/list': {
        if (!b.token) return sendJson(res, { ok: false, error: 'Token kosong' });
        return sendJson(res, b.provider === 'wokku' ? await wkList(b.token) : await rwList(b.token));
      }
      case '/api/vps/delete': {
        if (!b.token || !b.id) return sendJson(res, { ok: false, error: 'Token/id kosong' });
        return sendJson(res, b.provider === 'wokku' ? await wkDelete(b.token, b.id) : await rwDelete(b.token, b.id));
      }
      default:
        return sendJson(res, { ok: false, error: 'Endpoint tidak dikenal' });
    }
  } catch (e) {
    return sendJson(res, { ok: false, error: e.message || String(e) });
  }
});
server.listen(PORT, '0.0.0.0', () => console.log('VPS Cloud Generator listening on :' + PORT));
