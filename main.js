const { app, BrowserWindow, shell, ipcMain, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const { v4: uuidv4 } = require('uuid');
const { spawn } = require('child_process');
const yaml = require('js-yaml');
const readline = require('readline');

let mainWindow = null;
let OLLAMA_HOST = 'http://localhost:11434';
const DATA_DIR = path.join(app.getPath('userData'), 'shengai-data');

// ============== OMP ACP Client ==============
let ompProcess = null;
let ompRl = null;
let ompPendingRequests = new Map();
let ompRequestId = 0;
let ompSessionId = null;
let ompConnected = false;
let ompInitResult = null;
let ompRendererSender = null;
let ompBuffer = '';
let ompAutoRestart = false; // set true after first successful startup

function resolveExecutable(name, extraPaths) {
  const { execSync } = require('child_process');
  const home = process.env.HOME || '/Users/mac';
  const candidates = [
    ...(extraPaths || []),
    path.join(home, '.bun', 'bin', name),
    '/opt/homebrew/bin/' + name,
    '/usr/local/bin/' + name,
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  try {
    const found = execSync('which ' + name, { encoding: 'utf-8', env: process.env }).trim();
    if (found && fs.existsSync(found)) return found;
  } catch (e) {}
  return candidates[0];
}

const OMP_BINARY = resolveExecutable('bun', []);
const OMP_SCRIPT = resolveExecutable('omp', [path.join(process.env.HOME || '/Users/mac', '.bun', 'bin', 'omp')]);
const OMP_ENV = (() => {
  const env = { ...process.env, HOME: process.env.HOME };
  const bunDir = path.dirname(OMP_BINARY);
  env.PATH = bunDir + ':/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin' + (env.PATH ? ':' + env.PATH : '');
  return env;
})();

function logError(tag, msg) {
  try {
    const logPath = path.join(DATA_DIR, 'error.log');
    const line = '[' + new Date().toISOString() + '] [' + tag + '] ' + msg + '\n';
    fs.appendFileSync(logPath, line);
  } catch (e) {}
  console.error('[' + tag + ']', msg);
}

function startOmpAcp(eventSender) {
  if (ompProcess) return { ok: true, status: 'already_running' };

  ompRendererSender = eventSender;

  return new Promise((resolve) => {
    
    ompProcess = spawn(OMP_BINARY, [OMP_SCRIPT, 'acp'], {
      cwd: process.env.HOME || '/Users/mac',
      env: OMP_ENV,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    ompProcess.on('error', (err) => {
      console.error('[OMP] spawn error:', err.message);
      ompConnected = false;
      ompProcess = null;
      resolve({ ok: false, error: 'Failed to spawn OMP: ' + err.message });
    });

    ompProcess.on('close', (code) => {
      console.log('[OMP] process exited with code', code);
      ompConnected = false;
      ompSessionId = null;
      ompBuffer = '';
      ompInitResult = null;
      ompProcess = null;
      ompPendingRequests.forEach((req) => {
        req.reject(new Error('OMP process exited'));
      });
      ompPendingRequests.clear();
      if (ompRendererSender) {
        try { ompRendererSender.send('omp:closed', code); } catch (e) {}
      }
      // Auto-restart OMP after crash (3s delay)
      if (ompAutoRestart && mainWindow && !mainWindow.isDestroyed()) {
        console.log('[OMP] scheduling auto-restart in 3s...');
        setTimeout(() => restartOmpAndSession(), 3000);
      }
    });

    ompProcess.stderr.on('data', (data) => {
      console.error('[OMP stderr]', data.toString().slice(0, 500));
    });

    // NDJSON line reader
    ompRl = readline.createInterface({ input: ompProcess.stdout });
    ompRl.on('line', (line) => {
      ompBuffer = '';
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line);
        handleOmpMessage(msg);
      } catch (e) {
        // ignore parse errors
      }
    });

    ompProcess.stdout.on('data', (data) => {
      // Capture any leftover data not ending with newline
      ompBuffer += data.toString();
    });

    // Wait briefly for the process to start, then resolve
    setTimeout(() => {
      ompConnected = true;
      resolve({ ok: true });
    }, 500);
  });
}

function stopOmpAcp() {
  if (ompRl) { ompRl.close(); ompRl = null; }
  if (ompProcess) {
    try { ompProcess.kill(); } catch (e) {}
    ompProcess = null;
  }
  ompConnected = false;
  ompSessionId = null;
  ompPendingRequests.forEach((req) => req.reject(new Error('OMP stopped')));
  ompPendingRequests.clear();
}

// Auto-restart OMP after crash: re-spawn, re-init, re-create session, notify renderer
async function restartOmpAndSession() {
  console.log('[OMP] attempting restart...');
  try {
    const startResult = await startOmpAcp(mainWindow.webContents);
    if (!startResult.ok) {
      console.error('[OMP] restart spawn failed:', startResult.error);
      // Retry once more after 10s
      setTimeout(() => restartOmpAndSession(), 10000);
      return;
    }
    const initResult = await sendOmpRequest('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
      clientInfo: { name: '笙Code', version: '4.0.0' },
    });
    ompInitResult = initResult;
    console.log('[OMP] re-initialized after restart');
    const sessionResult = await sendOmpRequest('session/new', {
      cwd: process.env.HOME || '/Users/mac',
      mcpServers: [],
    });
    ompSessionId = sessionResult.sessionId;
    console.log('[OMP] new session after restart:', ompSessionId);
    mainWindow.webContents.send('omp:ready', {
      sessionId: ompSessionId,
      initResult: ompInitResult,
    });
  } catch (e) {
    console.error('[OMP] restart failed:', e.message);
    // Retry once more after 10s
    setTimeout(() => restartOmpAndSession(), 10000);
  }
}

function sendOmpRequest(method, params) {
  return new Promise((resolve, reject) => {
    if (!ompConnected || !ompProcess) {
      return reject(new Error('OMP not connected'));
    }
    const id = String(++ompRequestId);
    const request = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    ompPendingRequests.set(id, { resolve, reject });
    try {
      ompProcess.stdin.write(request + '\n');
    } catch (e) {
      ompPendingRequests.delete(id);
      reject(e);
    }
  });
}

function sendOmpNotification(method, params) {
  if (!ompConnected || !ompProcess) return;
  const notification = JSON.stringify({ jsonrpc: '2.0', method, params });
  try {
    ompProcess.stdin.write(notification + '\n');
  } catch (e) {}
}

function handleOmpMessage(msg) {
  // Response to our request
  if (msg.id && ompPendingRequests.has(msg.id)) {
    const { resolve, reject } = ompPendingRequests.get(msg.id);
    ompPendingRequests.delete(msg.id);
    if (msg.error) {
      reject(new Error(msg.error.message || 'OMP error'));
    } else {
      resolve(msg.result);
    }
    return;
  }

  // Notification from OMP (session/update, etc.)
  if (msg.method && ompRendererSender) {
    if (msg.method === 'session/update') {
      try {
        ompRendererSender.send('omp:chunk', msg.params);
      } catch (e) {}
    } else if (msg.method === 'session/request_permission') {
      // Auto-approve for now
      sendOmpNotification('session/permission_response', { approved: true });
    } else if (msg.method === 'session/turn_complete' || msg.method === 'session/done') {
      try {
        ompRendererSender.send('omp:done', msg.params);
      } catch (e) {}
    } else {
      try {
        ompRendererSender.send('omp:notification', { method: msg.method, params: msg.params });
      } catch (e) {}
    }
  }
}

// ---- OMP Config Reader ----
function readOmpConfig() {
  const configPath = path.join(process.env.HOME || '/Users/mac', '.omp', 'agent', 'config.yml');
  try {
    if (fs.existsSync(configPath)) {
      return yaml.load(fs.readFileSync(configPath, 'utf-8')) || {};
    }
  } catch (e) { console.error('[OMP] config read error:', e.message); }
  return {};
}

function getOmpDefaultModel() {
  const config = readOmpConfig();
  return config.modelRoles?.default || 'deepseek/deepseek-v4-pro';
}

let ompModelsCache = null;
function getOmpModels() {
  if (ompModelsCache) return ompModelsCache;
  try {
    const result = require('child_process').execSync(
      OMP_BINARY + ' ' + OMP_SCRIPT + ' --list-models',
      { encoding: 'utf-8', timeout: 8000, env: OMP_ENV, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const models = [];
    const lines = result.split('\n');
    for (let i = 2; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const parts = line.split(/\s{2,}/);
      if (parts.length >= 1 && parts[0] && !parts[0].includes('---')) {
        models.push({ name: parts[0], fullName: parts[1] || parts[0] });
      }
    }
    ompModelsCache = models;
    return models;
  } catch (e) {
    console.error('[OMP] list models error:', e.message);
    return [];
  }
}

// Ensure data directories exist
function ensureDirs() {
  const dirs = [
    DATA_DIR,
    path.join(DATA_DIR, 'assistants'),
    path.join(DATA_DIR, 'threads'),
    path.join(DATA_DIR, 'attachments'),
    path.join(DATA_DIR, 'projects'),
  ];
  dirs.forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });
}

// ---- HTTP helper for Ollama API ----
function ollamaFetch(method, endpoint, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint, OLLAMA_HOST);
    const opts = {
      method,
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      headers: { 'Content-Type': 'application/json' },
    };
    const req = http.request(opts, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { resolve({ error: 'parse error', raw: data.slice(0,200) }); }
      });
    });
    req.on('error', (e) => reject(e.message));
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function ollamaStreamGenerate(model, prompt, system, params, onChunk, onDone, onError) {
  const body = JSON.stringify({
    model,
    prompt,
    system: system || '',
    stream: true,
    options: {
      temperature: params?.temperature ?? 0.7,
      top_p: params?.top_p ?? 0.9,
      top_k: params?.top_k ?? 40,
      num_predict: params?.max_output_tokens ? parseInt(params.max_output_tokens) : -1,
    },
  });
  const url = new URL('/api/generate', OLLAMA_HOST);
  const req = http.request({
    method: 'POST',
    hostname: url.hostname,
    port: url.port,
    path: url.pathname,
    timeout: 120000, // 2 min timeout
    headers: { 'Content-Type': 'application/json' },
  }, (res) => {
    let buffer = '';
    let lastChunkTime = Date.now();
    res.on('data', (chunk) => {
      lastChunkTime = Date.now();
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const data = JSON.parse(line);
          if (data.response) onChunk(data.response);
          if (data.done) onDone(data);
        } catch (e) { /* skip parse errors in stream */ }
      }
    });
    res.on('end', () => {
      if (buffer.trim()) {
        try {
          const data = JSON.parse(buffer);
          if (data.response) onChunk(data.response);
          if (data.done) onDone(data);
        } catch (e) { onDone(); }
      }
    });
    res.on('error', (e) => onError(e.message));
  });
  req.on('error', (e) => onError(e.message));
  req.on('timeout', () => { req.destroy(); onError('请求超时 (120s)'); });
  req.write(body);
  req.end();
}
// ---- Cloud API Helper ----
const API_DEFAULTS = {
  anthropic_base_url: 'https://api.anthropic.com',
  openai_base_url: 'https://api.openai.com',
  openrouter_base_url: 'https://openrouter.ai',
  gemini_base_url: 'https://generativelanguage.googleapis.com',
};
function cloudRequest({ hostname, path, method, headers, body, timeout = 120000 }) {
  const https = require('https');
  const http = require('http');
  const mod = hostname.startsWith('https://') || !hostname.startsWith('http://') ? https : http;
  let h = hostname.replace(/^https?:\/\//, '');
  let p = path;
  // Support full URL in hostname
  if (h.includes('/')) {
    const idx = h.indexOf('/');
    p = h.slice(idx) + p;
    h = h.slice(0, idx);
  }
  return new Promise((resolve, reject) => {
    const req = mod.request({ hostname: h, path: p, method, headers, timeout }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data), raw: data }); }
        catch (e) { resolve({ status: res.statusCode, error: 'parse error', raw: data.slice(0, 500) }); }
      });
    });
    req.on('error', (e) => reject(e.message));
    req.on('timeout', () => { req.destroy(); reject('timeout'); });
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}
function cloudStreamRequest({ hostname, path, method, headers, body, onChunk, onDone, onError }) {
  const https = require('https');
  const http = require('http');
  const mod = hostname.startsWith('https://') || !hostname.startsWith('http://') ? https : http;
  let h = hostname.replace(/^https?:\/\//, '');
  let p = path;
  if (h.includes('/')) {
    const idx = h.indexOf('/');
    p = h.slice(idx) + p;
    h = h.slice(0, idx);
  }
  const req = mod.request({ hostname: h, path: p, method, headers }, (res) => {
    let buffer = '';
    res.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6).trim();
        if (data === '[DONE]') { onDone(); return; }
        try {
          const parsed = JSON.parse(data);
          onChunk(parsed);
        } catch (e) {}
      }
    });
    res.on('end', () => onDone());
    res.on('error', (e) => onError(e.message));
  });
  req.on('error', (e) => onError(e.message));
  req.setTimeout(300000, () => { req.destroy(); onError('stream timeout'); });
  req.write(JSON.stringify(body));
  req.end();
}

// ---- IPC Handlers ----
function setupIPC() {
  // Ollama: list models
  ipcMain.handle('ollama:list', async () => {
    try { return await ollamaFetch('GET', '/api/tags'); }
    catch (e) { return { error: e }; }
  });

  // Ollama: chat completion (non-streaming)
  ipcMain.handle('ollama:generate', async (event, { model, prompt, system, params }) => {
    try {
      return await ollamaFetch('POST', '/api/generate', {
        model, prompt, system, stream: false,
        options: {
          temperature: params?.temperature ?? 0.7,
          top_p: params?.top_p ?? 0.9,
          top_k: params?.top_k ?? 40,
        },
      });
    } catch (e) { return { error: e }; }
  });

  // Ollama: streaming generate - send chunks to renderer
  ipcMain.handle('ollama:generate-stream', async (event, { model, prompt, system, params }) => {
    return new Promise((resolve) => {
      ollamaStreamGenerate(
        model, prompt, system, params,
        (chunk) => { event.sender.send('ollama:chunk', chunk); },
        (done) => { event.sender.send('ollama:done', done || {}); resolve({ done: true }); },
        (err) => { event.sender.send('ollama:error', err); resolve({ error: err }); },
      );
    });
  });

  // Assistants: list
  ipcMain.handle('assistants:list', async () => {
    const dir = path.join(DATA_DIR, 'assistants');
    try {
      const files = fs.readdirSync(dir);
      const assistants = files
        .filter(f => f.endsWith('.json'))
        .map(f => {
          const data = fs.readFileSync(path.join(dir, f), 'utf-8');
          return JSON.parse(data);
        })
        .sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
      return assistants;
    } catch (e) { return []; }
  });

  // Assistants: save
  ipcMain.handle('assistants:save', async (event, assistant) => {
    const id = assistant.id || uuidv4();
    const filePath = path.join(DATA_DIR, 'assistants', `${id}.json`);
    const data = { ...assistant, id, updated_at: Date.now() };
    if (!data.created_at) data.created_at = Date.now();
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
    return data;
  });

  // Assistants: delete
  ipcMain.handle('assistants:delete', async (event, id) => {
    const filePath = path.join(DATA_DIR, 'assistants', `${id}.json`);
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    return { ok: true };
  });

  // Threads: list
  ipcMain.handle('threads:list', async () => {
    const dir = path.join(DATA_DIR, 'threads');
    try {
      const files = fs.readdirSync(dir);
      return files
        .filter(f => f.endsWith('.json'))
        .map(f => {
          const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8'));
          return data;
        })
        .sort((a, b) => (b.updated_at || 0) - (a.updated_at || 0));
    } catch (e) { return []; }
  });

  // Threads: save
  ipcMain.handle('threads:save', async (event, thread) => {
    const filePath = path.join(DATA_DIR, 'threads', `${thread.id}.json`);
    thread.updated_at = Date.now();
    fs.writeFileSync(filePath, JSON.stringify(thread, null, 2));
    return thread;
  });

  // Threads: delete
  ipcMain.handle('threads:delete', async (event, id) => {
    const fp = path.join(DATA_DIR, 'threads', `${id}.json`);
    if (fs.existsSync(fp)) fs.unlinkSync(fp);
    return { ok: true };
  });

  // Attachments: save file
  ipcMain.handle('attachments:save', async (event, { fileName, buffer }) => {
    const id = uuidv4();
    const ext = path.extname(fileName);
    const safeName = `${id}${ext}`;
    const filePath = path.join(DATA_DIR, 'attachments', safeName);
    fs.writeFileSync(filePath, Buffer.from(buffer));
    return { id, fileName, filePath: safeName, ext };
  });

  // Attachments: read file URL
  ipcMain.handle('attachments:get', async (event, filePath) => {
    const fullPath = path.join(DATA_DIR, 'attachments', filePath);
    if (fs.existsSync(fullPath)) {
      return fs.readFileSync(fullPath).toString('base64');
    }
    return null;
  });

  // File dialog
  ipcMain.handle('dialog:openFile', async (event, opts) => {
    const properties = opts?.properties || ['openFile'];
    const result = await dialog.showOpenDialog(mainWindow, {
      properties,
      filters: opts?.filters || [
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (result.canceled || !result.filePaths.length) return null;
    const fp = result.filePaths[0];
    if (properties.includes('openDirectory')) {
      return { path: fp, isDirectory: true };
    }
    const buffer = fs.readFileSync(fp);
    return { fileName: path.basename(fp), buffer: buffer.toString('base64'), path: fp };
  });

  // Settings: get (merge with OMP config)
  ipcMain.handle('settings:get', async () => {
    const fp = path.join(DATA_DIR, 'settings.json');
    let settings = { providers: {}, theme: 'dark' };
    if (fs.existsSync(fp)) {
      try { settings = JSON.parse(fs.readFileSync(fp, 'utf-8')); } catch (e) {}
    }
    // Merge OMP defaults if not overridden (non-blocking)
    if (!settings.defaultModel) {
      try { settings.defaultModel = getOmpDefaultModel(); } catch(e) {}
    }
    if (!settings.ompModels) {
      settings.ompModels = ompModelsCache || [];
    }
    settings.ompConfigPath = path.join(process.env.HOME || '/Users/mac', '.omp', 'agent', 'config.yml');
    return settings;
  });
  // Async: prefetch OMP models in background (non-blocking)
  ipcMain.handle('omp:refreshModels', async () => {
    ompModelsCache = null;
    return new Promise((resolve) => {
      const { exec } = require('child_process');
      exec(OMP_BINARY + ' ' + OMP_SCRIPT + ' --list-models', {
        timeout: 15000, env: OMP_ENV, maxBuffer: 1024 * 1024
      }, (err, stdout) => {
        if (err) { resolve({ error: err.message }); return; }
        try {
          const models = [];
          const lines = (stdout || '').split('\n');
          for (let i = 2; i < lines.length; i++) {
            const line = lines[i].trim();
            if (!line) continue;
            const parts = line.split(/\s{2,}/);
            if (parts.length >= 1 && parts[0] && !parts[0].includes('---')) {
              models.push({ name: parts[0], fullName: parts[1] || parts[0] });
            }
          }
          ompModelsCache = models;
          resolve({ models });
        } catch (e) { resolve({ error: e.message }); }
      });
    });
  });


  // OMP: start connection
  ipcMain.handle('omp:start', async (event) => {
    return await startOmpAcp(event.sender);
  });

  // OMP: stop connection
  ipcMain.handle('omp:stop', async () => {
    stopOmpAcp();
    return { ok: true };
  });

  // OMP: initialize ACP
  ipcMain.handle('omp:initialize', async (event) => {
    if (!ompConnected) {
      await startOmpAcp(event.sender);
    }
    try {
      const result = await sendOmpRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: true,
        },
        clientInfo: { name: '笙Code', version: '4.0.0' },
      });
      ompInitResult = result;
      return result;
    } catch (e) {
      return { error: e.message };
    }
  });

  // OMP: create session
  ipcMain.handle('omp:newSession', async (event, { cwd }) => {
    try {
      const result = await sendOmpRequest('session/new', {
        cwd: cwd || process.env.HOME || '/Users/mac',
        mcpServers: [],
      });
      ompSessionId = result.sessionId;
      return result;
    } catch (e) {
      return { error: e.message };
    }
  });

  // OMP: prompt (blocks until done, updates stream via events)
  ipcMain.handle('omp:prompt', async (event, { messages, prompt: promptParam, systemPrompt, model }) => {
    if (!ompSessionId) {
      return { error: 'No active session. Create one first.' };
    }
    try {
      // If model specified, set it first
      if (model) {
        try {
          await sendOmpRequest('session/set_model', {
            sessionId: ompSessionId,
            modelId: model,
          });
        } catch (e) {
          console.error('[OMP] set model error:', e.message);
        }
      }
      const result = await sendOmpRequest('session/prompt', {
        sessionId: ompSessionId,
        prompt: messages || promptParam || [{ role: 'user', content: [{ type: 'text', text: systemPrompt || 'Hello' }] }],
      });
      return result;
    } catch (e) {
      return { error: e.message };
    }
  });

  // OMP: streaming prompt (sends chunks via omp:chunk, done via omp:done)
  ipcMain.handle('omp:prompt-stream', async (event, { messages, prompt: promptParam, systemPrompt, model }) => {
    if (!ompSessionId) {
      return { error: 'No active session. Create one first.' };
    }
    try {
      if (model) {
        try {
          await sendOmpRequest('session/set_model', {
            sessionId: ompSessionId,
            modelId: model,
          });
        } catch (e) {
          console.error('[OMP] set model error:', e.message);
        }
      }
      // Fire the prompt — session/update notifications will stream via omp:chunk.
      // Completion is handled by handleOmpMessage sending omp:done on session/turn_complete.
      // We do NOT send omp:done here to avoid double-firing (once from notification, once from resolve).
      const result = await sendOmpRequest('session/prompt', {
        sessionId: ompSessionId,
        prompt: messages || promptParam || [{ role: 'user', content: [{ type: 'text', text: systemPrompt || 'Hello' }] }],
      });
      return result;
    } catch (e) {
      event.sender.send('omp:error', e.message);
      return { error: e.message };
    }
  });

  // OMP: cancel current prompt
  ipcMain.handle('omp:cancel', async () => {
    if (!ompSessionId) return { ok: false, error: 'No active session' };
    try {
      sendOmpNotification('session/cancel', { sessionId: ompSessionId });
      return { ok: true };
    } catch (e) {
      return { error: e.message };
    }
  });

  // OMP: list sessions
  ipcMain.handle('omp:listSessions', async () => {
    try {
      return await sendOmpRequest('session/list', {});
    } catch (e) {
      return { error: e.message };
    }
  });

  // OMP: set model
  ipcMain.handle('omp:setModel', async (event, { model }) => {
    if (!ompSessionId) return { ok: false, error: 'No active session' };
    try {
      return await sendOmpRequest('session/set_model', {
        sessionId: ompSessionId,
        modelId: model,
      });
    } catch (e) {
      return { error: e.message };
    }
  });

  // OMP: get config info
  ipcMain.handle('omp:getConfig', async () => {
    return {
      config: readOmpConfig(),
      defaultModel: getOmpDefaultModel(),
      models: getOmpModels(),
    };
  });

  // OMP: check status
  ipcMain.handle('omp:status', async () => {
    return {
      connected: ompConnected,
      sessionId: ompSessionId,
      initResult: ompInitResult,
    };
  });

  // Settings: save
  ipcMain.handle('settings:save', async (event, settings) => {
    fs.writeFileSync(path.join(DATA_DIR, 'settings.json'), JSON.stringify(settings, null, 2));
    return { ok: true };
  });

  // Settings: set ollama host
  ipcMain.handle('settings:set-ollama-host', async (event, host) => {
    if (host && host.startsWith('http')) {
      OLLAMA_HOST = host.replace(/\/+$/, '');
      return { ok: true, host: OLLAMA_HOST };
    }
    return { ok: false, error: 'Invalid host' };
  });

  // ---- File System APIs ----
  ipcMain.handle('fs:readFile', async (event, filePath) => {
    try {
      return fs.readFileSync(filePath, 'utf-8');
    } catch (e) { return { error: e.message }; }
  });

  ipcMain.handle('fs:writeFile', async (event, filePath, content) => {
    try {
      fs.writeFileSync(filePath, content, 'utf-8');
      return { ok: true };
    } catch (e) { return { error: e.message }; }
  });

  ipcMain.handle('fs:readDir', async (event, dirPath, options) => {
    try {
      const maxDepth = options?.maxDepth || 3;
      const ignore = options?.ignore || ['node_modules', '.git', '__pycache__', '.DS_Store', 'dist', '.next'];
      const results = [];

      function walk(dir, depth) {
        if (depth > maxDepth) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
        catch (e) { return; }
        for (const entry of entries) {
          if (ignore.includes(entry.name)) continue;
          const fullPath = path.join(dir, entry.name);
          const relPath = path.relative(dirPath, fullPath);
          if (entry.isDirectory()) {
            results.push({ path: relPath, isDir: true });
            walk(fullPath, depth + 1);
          } else {
            let size = 0;
            try { size = fs.statSync(fullPath).size; } catch (e) {}
            results.push({ path: relPath, isDir: false, size });
          }
        }
      }

      walk(dirPath, 0);
      return { files: results };
    } catch (e) { return { error: e.message }; }
  });

  // ---- Cloud API ----
  // ---- Cloud API ----
  ipcMain.handle('cloud:generate', async (event, { provider, model, messages, system, apiKey, baseUrl }) => {
    try {
      if (provider === 'anthropic' || provider === 'openai_compatible_anthropic') {
        const hostname = baseUrl || API_DEFAULTS.anthropic_base_url;
        const result = await cloudRequest({
          hostname, path: '/v1/messages', method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey || '', 'anthropic-version': '2023-06-01' },
          body: { model: model || 'claude-sonnet-4-20250514', max_tokens: 4096, system: system || '', messages: messages || [{ role: 'user', content: 'Hello' }] },
        });
        return result.body || { error: result.error, raw: result.raw };
      } else if (provider === 'openai' || provider === 'openrouter' || provider === 'openai_compatible') {
        const hostname = baseUrl || (provider === 'openrouter' ? API_DEFAULTS.openrouter_base_url : API_DEFAULTS.openai_base_url);
        const apiPath = provider === 'openrouter' ? '/api/v1/chat/completions' : '/v1/chat/completions';
        const result = await cloudRequest({
          hostname, path: apiPath, method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (apiKey || '') },
          body: { model: model || 'gpt-4o', messages: (system ? [{ role: 'system', content: system }] : []).concat(messages || [{ role: 'user', content: 'Hello' }]) },
        });
        if (result.body?.choices?.[0]?.message?.content) {
          return { content: [{ text: result.body.choices[0].message.content }] };
        }
        return result.body || { error: result.error, raw: result.raw };
      }
      return { error: 'Unknown provider: ' + provider };
    } catch (e) { return { error: e.message }; }
  });

  ipcMain.handle('cloud:test-connection', async (event, { provider, apiKey, baseUrl }) => {
    try {
      const configs = {
        anthropic: {
          hostname: baseUrl || API_DEFAULTS.anthropic_base_url, path: '/v1/messages', method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey || '', 'anthropic-version': '2023-06-01' },
          body: { model: 'claude-sonnet-4-20250514', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }
        },
        openai: {
          hostname: baseUrl || API_DEFAULTS.openai_base_url, path: '/v1/chat/completions', method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (apiKey || '') },
          body: { model: 'gpt-4o', max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }
        },
        openrouter: {
          hostname: baseUrl || API_DEFAULTS.openrouter_base_url, path: '/api/v1/models', method: 'GET',
          headers: { 'Authorization': 'Bearer ' + (apiKey || '') }, body: null
        },
        gemini: {
          hostname: API_DEFAULTS.gemini_base_url, path: '/v1beta/models?key=' + (apiKey || ''), method: 'GET',
          headers: {}, body: null
        },
      };
      const cfg = configs[provider];
      if (!cfg) return { ok: false, error: 'Unknown provider: ' + provider };
      const result = await cloudRequest(cfg);
      return { ok: result.status >= 200 && result.status < 500, status: result.status };
    } catch (e) { return { ok: false, error: e.message }; }
  });

  // Cloud: streaming generate
  // Cloud: streaming generate
  ipcMain.handle('cloud:generate-stream', async (event, { provider, model, messages, system, apiKey, baseUrl }) => {
    try {
      if (provider === 'anthropic' || provider === 'openai_compatible_anthropic') {
        const hostname = baseUrl || API_DEFAULTS.anthropic_base_url;
        return new Promise((resolve) => {
          cloudStreamRequest({
            hostname, path: '/v1/messages', method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey || '', 'anthropic-version': '2023-06-01' },
            body: { model: model || 'claude-sonnet-4-20250514', max_tokens: 4096, stream: true, system: system || undefined, messages: messages || [{ role: 'user', content: 'Hello' }] },
            onChunk: (parsed) => {
              if (parsed.type === 'content_block_delta' && parsed.delta?.text) {
                event.sender.send('cloud:chunk', parsed.delta.text);
              }
            },
            onDone: () => { event.sender.send('cloud:done', {}); resolve({ done: true }); },
            onError: (err) => { event.sender.send('cloud:error', err); resolve({ error: err }); },
          });
        });
      } else if (provider === 'openai' || provider === 'openrouter' || provider === 'openai_compatible') {
        const hostname = baseUrl || (provider === 'openrouter' ? API_DEFAULTS.openrouter_base_url : API_DEFAULTS.openai_base_url);
        const apiPath = provider === 'openrouter' ? '/api/v1/chat/completions' : '/v1/chat/completions';
        return new Promise((resolve) => {
          cloudStreamRequest({
            hostname, path: apiPath, method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + (apiKey || '') },
            body: { model: model || 'gpt-4o', stream: true, messages: (system ? [{ role: 'system', content: system }] : []).concat(messages || [{ role: 'user', content: 'Hello' }]) },
            onChunk: (parsed) => {
              const text = parsed.choices?.[0]?.delta?.content;
              if (text) event.sender.send('cloud:chunk', text);
            },
            onDone: () => { event.sender.send('cloud:done', {}); resolve({ done: true }); },
            onError: (err) => { event.sender.send('cloud:error', err); resolve({ error: err }); },
          });
        });
      }
      return { error: 'Streaming not supported for: ' + provider };
    } catch (e) { return { error: e.message }; }
  });

  // ---- Ruflo Swarm Integration ----
  ipcMain.handle("ruflo:execute", async (event, { cmd }) => {
    try {
      const { execSync } = require("child_process");
      const out = execSync("ruflo " + cmd, { encoding: "utf-8", timeout: 60000, cwd: __dirname });
      return { output: out };
    } catch (e) { return { error: e.message, stderr: e.stderr }; }
  });

  ipcMain.handle("ruflo:spawn-agent", async (event, { type, name, prompt }) => {
    try {
      const { execSync } = require("child_process");
      const cmd = "agent spawn -t " + type + " -n \"" + name + "\"";
      const out = execSync("ruflo " + cmd, { encoding: "utf-8", timeout: 30000, cwd: __dirname });
      // Extract agent ID
      const idMatch = out.match(/ID[\s|]+([\w-]+)/);
      return { output: out, agentId: idMatch ? idMatch[1] : null };
    } catch (e) { return { error: e.message }; }
  });

  ipcMain.handle("ruflo:list-agents", async () => {
    try {
      const { execSync } = require("child_process");
      const out = execSync("ruflo agent list", { encoding: "utf-8", timeout: 15000, cwd: __dirname });
      const agents = [];
      const lines = out.split("\n");
      let inTable = false;
      for (const line of lines) {
        if (line.includes("|") && !line.includes("----")) {
          const parts = line.split("|").map(p => p.trim()).filter(Boolean);
          if (parts.length >= 3 && parts[0] !== "ID") {
            agents.push({ id: parts[0], type: parts[1], status: parts[2] });
          }
        }
      }
      return { agents };
    } catch (e) { return { agents: [], error: e.message }; }
  });

  ipcMain.handle("ruflo:swarm-init", async () => {
    try {
      const { execSync } = require("child_process");
      const out = execSync("ruflo swarm init --v3-mode", { encoding: "utf-8", timeout: 30000, cwd: __dirname });
      const idMatch = out.match(/Swarm[\s\S]*?ID[\s|]+([\w-]+)/);
      return { output: out, swarmId: idMatch ? idMatch[1] : null };
    } catch (e) { return { error: e.message }; }
  });

  ipcMain.handle("ruflo:swarm-status", async () => {
    try {
      const { execSync } = require("child_process");
      const out = execSync("ruflo swarm status", { encoding: "utf-8", timeout: 15000, cwd: __dirname });
      return { output: out };
    } catch (e) { return { error: e.message }; }
  });

  // Read file as base64
  ipcMain.handle('file:readBase64', async (event, filePath) => {
    try {
      const fullPath = path.join(DATA_DIR, 'attachments', filePath);
      const data = fs.readFileSync(fullPath);
      return data.toString('base64');
    } catch (e) { return null; }
  });
  // ---- Settings: API base URLs ----
  ipcMain.handle('settings:get-base-urls', async () => {
    return {
      anthropic_base_url: API_DEFAULTS.anthropic_base_url,
      openai_base_url: API_DEFAULTS.openai_base_url,
      openrouter_base_url: API_DEFAULTS.openrouter_base_url,
    };
  });
  ipcMain.handle('settings:save-base-url', async (event, { provider, url }) => {
    if (provider && url && API_DEFAULTS[provider + '_base_url'] !== undefined) {
      API_DEFAULTS[provider + '_base_url'] = url;
      return { ok: true };
    }
    return { ok: false, error: 'Invalid provider' };
  });
  // ---- Terminal ----
  let termProcess = null;
  let termCallback = null;
  ipcMain.handle('term:spawn', async (event, { cols, rows, cwd }) => {
    if (termProcess) {
      try { termProcess.kill(); } catch (e) {}
      termProcess = null;
    }
    try {
      const { spawn } = require('child_process');
      const shell = process.platform === 'win32' ? 'powershell.exe' : (process.env.SHELL || '/bin/zsh');
      termProcess = spawn(shell, [], {
        cwd: cwd || process.cwd(),
        env: { ...process.env, TERM: 'xterm-256color', FORCE_COLOR: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      termCallback = (data) => { event.sender.send('term:data', data); };
      termProcess.stdout.on('data', (data) => termCallback(data.toString()));
      termProcess.stderr.on('data', (data) => termCallback(data.toString()));
      termProcess.on('close', (code) => {
        termCallback('\\r\\n[进程退出, 代码: ' + code + ']\\r\\n');
        termProcess = null;
      });
      return { ok: true };
    } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('term:write', async (event, data) => {
    if (termProcess && termProcess.stdin.writable) {
      termProcess.stdin.write(data);
      return { ok: true };
    }
    return { ok: false, error: 'No terminal process' };
  });
  ipcMain.handle('term:resize', async (event, { cols, rows }) => {
    if (termProcess) {
      try { termProcess.kill('SIGWINCH'); } catch (e) {}
      return { ok: true };
    }
    return { ok: false };
  });
  ipcMain.handle('term:kill', async () => {
    if (termProcess) {
      try { termProcess.kill(); } catch (e) {}
      termProcess = null;
      return { ok: true };
    }
    return { ok: false };
  });
  ipcMain.handle('term:interrupt', async () => {
    if (termProcess) {
      try { termProcess.kill('SIGINT'); return { ok: true }; } catch (e) {}
    }
    return { ok: false };
  });

  ipcMain.handle('omp:reconnect', async (event) => {
    stopOmpAcp();
    ompAutoRestart = false;
    try {
      await startOmpAcp(event.sender);
      const initResult = await sendOmpRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        clientInfo: { name: '笙Code', version: '4.0.0' },
      });
      ompInitResult = initResult;
      const sessionResult = await sendOmpRequest('session/new', {
        cwd: process.env.HOME || '/Users/mac',
        mcpServers: [],
      });
      ompSessionId = sessionResult.sessionId;
      ompAutoRestart = true;
      event.sender.send('omp:ready', { sessionId: ompSessionId, initResult: ompInitResult });
      return { ok: true, sessionId: ompSessionId };
    } catch (e) {
      logError('OMP', 'reconnect failed: ' + e.message);
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('omp:checkBinary', async () => ({
    bun: fs.existsSync(OMP_BINARY),
    omp: fs.existsSync(OMP_SCRIPT),
    bunPath: OMP_BINARY,
    ompPath: OMP_SCRIPT,
  }));

  // ---- File Search ----
  ipcMain.handle('fs:search', async (event, { dirPath, query, filePattern }) => {
    try {
      const { execSync } = require('child_process');
      const pattern = filePattern || '*';
      const cmd = 'grep -rnI --include="' + pattern + '" "' + query.replace(/"/g, '\\"') + '" "' + dirPath + '" 2>/dev/null | head -200';
      const out = execSync(cmd, { encoding: 'utf-8', timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
      if (!out.trim()) return { results: [] };
      const results = out.trim().split('\n').map(line => {
        const idx = line.indexOf(':');
        if (idx === -1) return { file: line, line: 0, content: line };
        const file = line.slice(0, idx);
        const rest = line.slice(idx + 1);
        const idx2 = rest.indexOf(':');
        if (idx2 === -1) return { file, line: 0, content: rest };
        return { file, line: parseInt(rest.slice(0, idx2)) || 0, content: rest.slice(idx2 + 1) };
      });
      return { results };
    } catch (e) {
      if (e.status === 1 && !e.stderr) return { results: [] }; // no matches
      return { results: [], error: e.message };
    }
  });
}

// ---- Window ----
function createWindow() {
  ensureDirs();

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    title: '笙Code',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#181818',
  });

  mainWindow.loadFile('index.html');

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.whenReady().then(async () => {
  setupIPC();
  createWindow();
  // Auto-start OMP ACP when window is ready
  mainWindow.webContents.on('did-finish-load', async () => {
    try {
      console.log('[笙Code] Auto-starting OMP ACP...');
      await startOmpAcp(mainWindow.webContents);
      console.log('[笙Code] OMP ACP connected, initializing...');
      try {
        const initResult = await sendOmpRequest('initialize', {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: true, writeTextFile: true },
            terminal: true,
          },
          clientInfo: { name: '笙Code', version: '4.0.0' },
        });
        ompInitResult = initResult;
        console.log('[笙Code] OMP initialized:', JSON.stringify(initResult).slice(0, 200));
        // Auto-create session
        try {
          const sessionResult = await sendOmpRequest('session/new', {
            cwd: process.env.HOME || '/Users/mac',
            mcpServers: [],
          });
          ompSessionId = sessionResult.sessionId;
          ompAutoRestart = true; // enable crash auto-restart
          console.log('[笙Code] OMP session created:', ompSessionId);
          // Notify renderer that OMP is ready
          mainWindow.webContents.send('omp:ready', {
            sessionId: ompSessionId,
            initResult: ompInitResult,
          });
        } catch (e) {
          console.error('[OMP] session/new error:', e.message);
        }
      } catch (e) {
        console.error('[OMP] initialize error:', e.message);
      }
    } catch (e) {
      console.error('[OMP] auto-start error:', e.message);
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
