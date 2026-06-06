const { contextBridge, ipcRenderer } = require('electron');
const marked = require('marked');
const hljs = require('highlight.js');

marked.setOptions({
  highlight: function (code, lang) {
    if (lang && hljs.getLanguage(lang)) {
      try { return hljs.highlight(code, { language: lang }).value; }
      catch (e) { /* fall through */ }
    }
    return hljs.highlightAuto(code).value;
  },
  langPrefix: 'hljs language-',
});

contextBridge.exposeInMainWorld('electronAPI', {
  platform: process.platform,
  marked: { parse: (text) => marked.parse(text) },
  hljs: { highlightElement: (el) => hljs.highlightElement(el) },

  // Assistants
  assistantsList: () => ipcRenderer.invoke('assistants:list'),
  assistantsSave: (a) => ipcRenderer.invoke('assistants:save', a),
  assistantsDelete: (id) => ipcRenderer.invoke('assistants:delete', id),

  // Threads
  threadsList: () => ipcRenderer.invoke('threads:list'),
  threadsSave: (t) => ipcRenderer.invoke('threads:save', t),
  threadsDelete: (id) => ipcRenderer.invoke('threads:delete', id),

  // Attachments
  attachmentsSave: (d) => ipcRenderer.invoke('attachments:save', d),
  attachmentsGet: (p) => ipcRenderer.invoke('attachments:get', p),

  // Dialog
  dialogOpenFile: (opts) => ipcRenderer.invoke('dialog:openFile', opts),

  // Settings
  settingsGet: () => ipcRenderer.invoke('settings:get'),
  settingsSave: (s) => ipcRenderer.invoke('settings:save', s),
  settingsSetOllamaHost: (host) => ipcRenderer.invoke('settings:set-ollama-host', host),
  settingsGetBaseUrls: () => ipcRenderer.invoke('settings:get-base-urls'),
  settingsSaveBaseUrl: (opts) => ipcRenderer.invoke('settings:save-base-url', opts),

  // Ollama
  ollamaList: () => ipcRenderer.invoke('ollama:list'),
  ollamaGenerateStream: (opts) => ipcRenderer.invoke('ollama:generate-stream', opts),
  onOllamaChunk: (cb) => {
    ipcRenderer.removeAllListeners('ollama:chunk');
    ipcRenderer.removeAllListeners('ollama:done');
    ipcRenderer.removeAllListeners('ollama:error');
    ipcRenderer.on('ollama:chunk', (e, d) => cb(d));
    ipcRenderer.on('ollama:done', (e, d) => cb(null, d));
    ipcRenderer.on('ollama:error', (e, err) => cb(err));
  },

  // Cloud API
  cloudGenerateStream: (opts) => ipcRenderer.invoke('cloud:generate-stream', opts),
  cloudTestConnection: (opts) => ipcRenderer.invoke('cloud:test-connection', opts),
  onCloudChunk: (cb) => {
    ipcRenderer.removeAllListeners('cloud:chunk');
    ipcRenderer.removeAllListeners('cloud:done');
    ipcRenderer.removeAllListeners('cloud:error');
    ipcRenderer.on('cloud:chunk', (e, d) => cb(d));
    ipcRenderer.on('cloud:done', (e, d) => cb(null, d));
    ipcRenderer.on('cloud:error', (e, err) => cb(err));
  },

  // File System
  fsReadFile: (filePath) => ipcRenderer.invoke('fs:readFile', filePath),
  fsWriteFile: (filePath, content) => ipcRenderer.invoke('fs:writeFile', filePath, content),
  fsReadDir: (dirPath, opts) => ipcRenderer.invoke('fs:readDir', dirPath, opts),

  // Ruflo
  rufloExecute: (cmd) => ipcRenderer.invoke("ruflo:execute", cmd),
  rufloSpawnAgent: (opts) => ipcRenderer.invoke("ruflo:spawn-agent", opts),
  rufloListAgents: () => ipcRenderer.invoke("ruflo:list-agents"),
  rufloSwarmInit: () => ipcRenderer.invoke("ruflo:swarm-init"),
  rufloSwarmStatus: () => ipcRenderer.invoke("ruflo:swarm-status"),

  // Terminal
  termSpawn: (opts) => ipcRenderer.invoke('term:spawn', opts),
  termWrite: (data) => ipcRenderer.invoke('term:write', data),
  termResize: (cols, rows) => ipcRenderer.invoke('term:resize', { cols, rows }),
  termKill: () => ipcRenderer.invoke('term:kill'),
  termInterrupt: () => ipcRenderer.invoke('term:interrupt'),
  onTermData: (cb) => {
    ipcRenderer.removeAllListeners('term:data');
    ipcRenderer.on('term:data', (e, d) => cb(d));
  },
  offTermData: () => {
    ipcRenderer.removeAllListeners('term:data');
  },

  // File Search
  fsSearch: (opts) => ipcRenderer.invoke('fs:search', opts),

  // OMP ACP
  ompStart: () => ipcRenderer.invoke('omp:start'),
  ompStop: () => ipcRenderer.invoke('omp:stop'),
  ompInitialize: () => ipcRenderer.invoke('omp:initialize'),
  ompNewSession: (opts) => ipcRenderer.invoke('omp:newSession', opts),
  ompPrompt: (opts) => ipcRenderer.invoke('omp:prompt', opts),
  ompPromptStream: (opts) => ipcRenderer.invoke('omp:prompt-stream', opts),
  ompCancel: () => ipcRenderer.invoke('omp:cancel'),
  ompListSessions: () => ipcRenderer.invoke('omp:listSessions'),
  ompSetModel: (model) => ipcRenderer.invoke('omp:setModel', { model }),
  ompGetConfig: () => ipcRenderer.invoke('omp:getConfig'),
  ompRefreshModels: () => ipcRenderer.invoke('omp:refreshModels'),
  ompStatus: () => ipcRenderer.invoke('omp:status'),
  ompReconnect: () => ipcRenderer.invoke('omp:reconnect'),
  ompCheckBinary: () => ipcRenderer.invoke('omp:checkBinary'),
  onOmpChunk: (cb) => {
    ipcRenderer.removeAllListeners('omp:chunk');
    ipcRenderer.removeAllListeners('omp:done');
    ipcRenderer.removeAllListeners('omp:error');
    ipcRenderer.on('omp:chunk', (e, d) => cb(d));
    ipcRenderer.on('omp:done', (e, d) => cb(null, d));
    ipcRenderer.on('omp:error', (e, err) => cb(err));
  },
  offOmpChunk: () => {
    ipcRenderer.removeAllListeners('omp:chunk');
    ipcRenderer.removeAllListeners('omp:done');
    ipcRenderer.removeAllListeners('omp:error');
  },
  onOmpReady: (cb) => {
    ipcRenderer.removeAllListeners('omp:ready');
    ipcRenderer.on('omp:ready', (e, d) => cb(d));
  },
  onOmpClosed: (cb) => {
    ipcRenderer.removeAllListeners('omp:closed');
    ipcRenderer.on('omp:closed', (e, code) => cb(code));
  },
});
