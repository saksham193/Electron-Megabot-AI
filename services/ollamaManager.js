const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const EventEmitter = require('events');
const http = require('http');
const { checkOllama } = require('./ollamaService');
let app;
try { app = require('electron').app; } catch (e) { app = null; }

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isChildAlive(child) {
  return !!child && child.exitCode === null && !child.killed;
}

class OllamaManager extends EventEmitter {
  constructor() {
    super();
    this.installPath = null;
    this.managed = false; // whether we started the process
    this.child = null;
    this.healthy = false; // appReady
    this.starting = false;
    this.pid = null;
    this.lastError = null;
    this.restarts = [];
    this.maxRestarts = 5;
    this.restartWindowMs = 10 * 60 * 1000; // 10 minutes
    this.unrecoverable = false;
    this.shuttingDown = false;
    this._restartTimer = null;

    // Start-serialization and recovery helpers
    this._startPromise = null; // serializes start attempts
    this._inStartRecover = false; // true while performing forced shutdown recovery

    // Timeouts and probes (configurable if needed)
    this.startTimeoutMs = 30000;
    this.killTimeoutMs = 5000;
    this.startPollIntervalMs = 500;
    this.probeEndpoints = ['/api/tags', '/api/models', '/api/version', '/api/versions'];
    this.probeTimeoutMs = 2000;

    // Phase 10B in-memory reliability diagnostics
    this.startedAt = Date.now();
    this.metrics = {
      requests: 0,
      success: 0,
      failures: 0,
      timeouts: 0,
      restarts: 0,
      circuitOpens: 0
    };
    this.circuitState = 'closed';
    this.circuitFailures = [];
    this.circuitFailureThreshold = 5;
    this.circuitWindowMs = 60 * 1000;
    this.circuitCooldownMs = 30 * 1000;
    this.circuitOpenedAt = 0;
  }

  // Note: PID file persistence removed — manager keeps state in-memory.

  findInstallation() {
    if (this.installPath) return this.installPath;

    const candidates = [];
    const env = process.env;

    if (process.platform === 'win32') {
      if (env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, 'Programs', 'Ollama', 'ollama.exe'));
      if (env.PROGRAMFILES) candidates.push(path.join(env.PROGRAMFILES, 'Ollama', 'ollama.exe'));
      if (env['PROGRAMFILES(X86)']) candidates.push(path.join(env['PROGRAMFILES(X86)'], 'Ollama', 'ollama.exe'));
    } else {
      candidates.push('/usr/local/bin/ollama', '/usr/bin/ollama', '/opt/ollama/ollama');
    }

    if (env.PATH) {
      const parts = env.PATH.split(path.delimiter);
      for (const p of parts) {
        if (!p) continue;
        const bin = process.platform === 'win32' ? path.join(p, 'ollama.exe') : path.join(p, 'ollama');
        candidates.push(bin);
      }
    }

    for (const c of candidates) {
      try {
        if (fs.existsSync(c)) {
          this.installPath = c;
          return this.installPath;
        }
      } catch (e) {
        // ignore
      }
    }

    return null;
  }

  init() {
    this.findInstallation();
    return { installed: !!this.installPath, installPath: this.installPath };
  }

  // High-level ensure-running API
  async ensureRunning({ startIfMissing = true, wait = true } = {}) {
    if (this.unrecoverable) return false;

    try {
      const tcpOk = await checkOllama();
      if (tcpOk) {
        // perform app-level probe to decide healthy
        const probe = await this._probeAppReady();
        this.healthy = !!probe.appReady;
        if (!isChildAlive(this.child)) this.managed = false;
        if (probe.appReady) {
          this.emit('healthy');
          return true;
        }

        this.emit('unhealthy', { reason: probe.apiResponding ? 'api_not_ready' : 'api_not_responding' });
        if (!startIfMissing) return false;

        if (this._startPromise) {
          if (wait) return this._startPromise;
          return true;
        }

        if (isChildAlive(this.child) && this.managed) {
          this._startPromise = (async () => {
            try { return await this._monitorStartupReadiness(); } finally { this._startPromise = null; }
          })();
          if (wait) return this._startPromise;
          return true;
        }

        return false;
      }
    } catch (e) {
      // ignore here and attempt start
    }

    if (!startIfMissing) return false;

    const binary = this.installPath || this.findInstallation();
    if (!binary) {
      this.lastError = 'ollama binary not found';
      this.emit('not-installed');
      return false;
    }

    // If wait is true, return the start promise (blocks until ready). If wait
    // is false, initiate background start but still serialize using _startPromise.
    const startResultPromise = this.start(binary, { waitForReady: wait });
    if (wait) return startResultPromise;
    // return quickly for background start, but start is serialized by _startPromise
    try { return true; } catch (e) { return false; }
  }

  // Internal helper: perform application-level probes and return appReady/apiResponding
  async _probeAppReady() {
    const host = '127.0.0.1';
    const port = 11434;

    // Try configured metadata endpoints first (model-independent)
    for (const ep of this.probeEndpoints) {
      try {
        const ok = await new Promise((resolve) => {
          const opts = { method: 'GET', hostname: host, port, path: ep, timeout: this.probeTimeoutMs };
          const req = http.request(opts, (res) => {
            let data = '';
            res.on('data', (c) => { data += c; });
            res.on('end', () => {
              if (res.statusCode === 200) {
                try { JSON.parse(data || '{}'); return resolve(true); } catch (e) { return resolve(false); }
              }
              return resolve(false);
            });
          });
          req.on('error', () => resolve(false));
          req.on('timeout', () => { try { req.destroy(); } catch (e) {} resolve(false); });
          req.end();
        });

        if (ok) return { appReady: true, apiResponding: true };
      } catch (e) {
        // ignore and try next
      }
    }

    // Fallback: OPTIONS/HEAD to /api/generate to check server presence
    try {
      const apiResponding = await new Promise((resolve) => {
        const opts = { method: 'OPTIONS', hostname: host, port, path: '/api/generate', timeout: this.probeTimeoutMs };
        const req = http.request(opts, (res) => {
          // any response < 500 indicates the HTTP server is present
          resolve(typeof res.statusCode === 'number' ? res.statusCode < 500 : false);
        });
        req.on('error', () => resolve(false));
        req.on('timeout', () => { try { req.destroy(); } catch (e) {} resolve(false); });
        req.end();
      });

      return { appReady: false, apiResponding: !!apiResponding };
    } catch (e) {
      return { appReady: false, apiResponding: false };
    }
  }

  async _monitorStartupReadiness() {
    const startTs = Date.now();
    const timeoutAt = startTs + this.startTimeoutMs;

    while (Date.now() < timeoutAt) {
      if (!isChildAlive(this.child)) return false;

      try {
        const tcpOk = await checkOllama();
        if (!tcpOk) {
          await sleep(this.startPollIntervalMs);
          continue;
        }

        const probe = await this._probeAppReady();
        if (probe.appReady) {
          this.healthy = true;
          this.starting = false;
          this.emit('healthy');
          return true;
        }
      } catch (e) {
        // ignore and retry
      }

      await sleep(this.startPollIntervalMs);
    }

    this.lastError = 'start_timeout';
    this.emit('unhealthy', { reason: 'start_timeout' });

    if (this.child) {
      try {
        this._inStartRecover = true;
        try { this.child.kill('SIGTERM'); } catch (e) { try { this.child.kill(); } catch (e) {} }

        const killWaitUntil = Date.now() + this.killTimeoutMs;
        while (Date.now() < killWaitUntil) {
          if (!isChildAlive(this.child)) break;
          await sleep(200);
        }

        if (isChildAlive(this.child)) {
          try { this.child.kill('SIGKILL'); } catch (e) { try { this.child.kill(); } catch (e) {} }
        }

        const forceKillWaitUntil = Date.now() + this.killTimeoutMs;
        while (Date.now() < forceKillWaitUntil) {
          if (!isChildAlive(this.child)) break;
          await sleep(200);
        }
      } catch (e) {
        // swallow
      } finally {
        try { this.starting = false; } catch (e) {}
        if (this.child && !isChildAlive(this.child)) {
          this.child = null;
          this.managed = false;
          this.healthy = false;
          this.pid = null;
        }
        this._inStartRecover = false;
      }
    }

    try { this.starting = false; } catch (e) {}
    if (!this.shuttingDown) this._handleCrash();
    return false;
  }

  // Start logic with serialized attempts and forced recovery on timeout
  start(binaryPath, { waitForReady = true } = {}) {
    // Serialize start attempts
    if (this._startPromise) return this._startPromise;
    if (this.unrecoverable) return Promise.resolve(false);
    if (isChildAlive(this.child)) {
      if (this.healthy) return Promise.resolve(true);
      this._startPromise = (async () => {
        try { return await this._monitorStartupReadiness(); } finally { this._startPromise = null; }
      })();
      if (waitForReady) return this._startPromise;
      return Promise.resolve(true);
    }

    const startAttempt = (async () => {
      this.starting = true;
      this.emit('starting');

      let child;
      try {
        child = spawn(binaryPath, ['serve'], { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        this.starting = false;
        this._inStartRecover = false;
        this.lastError = String(e);
        this.emit('error', e);
        return false;
      }

      // record child
      this.child = child;
      this.managed = true;
      this.pid = child.pid;

      child.stdout.on('data', (d) => { try { console.log(`[Ollama] ${d.toString().trim()}`); } catch (e) {} });
      child.stderr.on('data', (d) => { try { console.error(`[Ollama] ${d.toString().trim()}`); } catch (e) {} });

      let exitHandled = false;

      child.on('error', (e) => {
        if (this.child === child) {
          this.starting = false;
          this.child = null;
          this.managed = false;
          this.healthy = false;
          this.pid = null;
        }
        this.lastError = String(e);
        this.emit('error', e);
      });

      child.on('exit', (code, sig) => {
        exitHandled = true;
        console.log('Ollama process exited', code, sig);

        // Clear start state to allow future attempts
        try {
          this.starting = false;
        } catch (e) {}

        const isCurrentChild = this.child === child;
        if (isCurrentChild) {
          this.child = null;
          this.managed = false;
          this.healthy = false;
          this.pid = null;
        }
        this.emit('stopped', { code, sig });

        // If we are in a start-timeout recovery, do not schedule a duplicate restart
        if (isCurrentChild && !this.shuttingDown && !this._inStartRecover) this._handleCrash();
      });

      return this._monitorStartupReadiness();
    })();

    // Save the promise to serialize future start attempts
    this._startPromise = (async () => {
      try { return await startAttempt; } finally { this._startPromise = null; }
    })();

    // If caller expects immediate non-blocking result (background), let them
    // receive early success. Otherwise return the full promise.
    if (waitForReady) return this._startPromise;
    return Promise.resolve(true);
  }

  async waitUntilReady(timeoutMs = this.startTimeoutMs, intervalMs = this.startPollIntervalMs) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        const tcpOk = await checkOllama();
        if (!tcpOk) { await sleep(intervalMs); continue; }
        const probe = await this._probeAppReady();
        if (probe.appReady) return true;
      } catch (e) {
        // ignore
      }
      await sleep(intervalMs);
    }
    return false;
  }

  _handleCrash() {
    if (this.shuttingDown || this.unrecoverable) return;

    const now = Date.now();
    this.restarts.push(now);
    this.restarts = this.restarts.filter((t) => now - t <= this.restartWindowMs);

    if (this.restarts.length > this.maxRestarts) {
      this.unrecoverable = true;
      this.emit('unrecoverable', { attempts: this.restarts.length });
      return;
    }

    const attempt = this.restarts.length;
    const delay = Math.min(60000, Math.pow(2, attempt) * 1000) + Math.floor(Math.random() * 1000);
    this.metrics.restarts += 1;

    console.log(`OllamaManager: scheduling restart in ${delay}ms (attempt ${attempt})`);

    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }

    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      if (this.shuttingDown || this.unrecoverable) return;
      if (!this.installPath) this.findInstallation();
      if (this.installPath) {
        // attempt start; start() is serialized via _startPromise
        this.start(this.installPath).catch((e) => {
          console.log('Ollama restart failed', e);
        });
      } else {
        this.emit('not-installed');
      }
    }, delay);
  }

  recordRequestStart() {
    this.metrics.requests += 1;
  }

  recordRequestSuccess() {
    this.metrics.success += 1;
    if (this.circuitState !== 'closed') {
      this.circuitState = 'closed';
      this.circuitOpenedAt = 0;
    }
    this.circuitFailures = [];
  }

  recordRequestFailure({ timeout = false, countForCircuit = true } = {}) {
    this.metrics.failures += 1;
    if (timeout) this.metrics.timeouts += 1;
    if (countForCircuit) this._recordCircuitFailure();
  }

  canUseBackend() {
    if (this.circuitState !== 'open') return true;

    if (Date.now() - this.circuitOpenedAt >= this.circuitCooldownMs) {
      this.circuitState = 'half-open';
      return true;
    }

    return false;
  }

  _recordCircuitFailure() {
    const now = Date.now();

    if (this.circuitState === 'half-open') {
      this._openCircuit(now);
      return;
    }

    this.circuitFailures.push(now);
    this.circuitFailures = this.circuitFailures.filter((t) => now - t <= this.circuitWindowMs);

    if (this.circuitFailures.length >= this.circuitFailureThreshold) {
      this._openCircuit(now);
    }
  }

  _openCircuit(now = Date.now()) {
    if (this.circuitState !== 'open') {
      this.metrics.circuitOpens += 1;
      this.emit('unhealthy', { reason: 'circuit_open' });
    }

    this.circuitState = 'open';
    this.circuitOpenedAt = now;
  }

  getDiagnostics() {
    this.canUseBackend();

    return {
      healthy: !!this.healthy,
      starting: !!this.starting,
      running: !!this.child,
      circuitState: this.circuitState,
      restartCount: this.metrics.restarts,
      requests: this.metrics.requests,
      success: this.metrics.success,
      failures: this.metrics.failures,
      timeouts: this.metrics.timeouts,
      circuitOpens: this.metrics.circuitOpens,
      uptime: Date.now() - this.startedAt,
      lastError: this.lastError
    };
  }

  async health({ probe = false } = {}) {
    if (probe) {
      try {
        const tcpOk = await checkOllama();
        if (!tcpOk) {
          this.healthy = false;
          return {
            installed: !!this.installPath,
            installPath: this.installPath,
            running: false,
            healthy: false,
            apiResponding: false,
            appReady: false,
            managed: this.managed,
            pid: this.pid,
            lastError: this.lastError
          };
        }

        const probe = await this._probeAppReady();
        this.healthy = !!probe.appReady;
        return {
          installed: !!this.installPath,
          installPath: this.installPath,
          running: !!tcpOk,
          healthy: !!probe.appReady,
          apiResponding: !!probe.apiResponding,
          appReady: !!probe.appReady,
          managed: this.managed,
          pid: this.pid,
          lastError: this.lastError
        };
      } catch (e) {
        return {
          installed: !!this.installPath,
          installPath: this.installPath,
          running: false,
          healthy: false,
          apiResponding: false,
          appReady: false,
          managed: this.managed,
          pid: this.pid,
          lastError: String(e)
        };
      }
    }

    return {
      installed: !!this.installPath,
      installPath: this.installPath,
      running: !!this.child,
      healthy: !!this.healthy,
      managed: this.managed,
      pid: this.pid,
      lastError: this.lastError
    };
  }

  markUnhealthy(reason) {
    this.healthy = false;
    this.lastError = reason || 'unhealthy';
    this.emit('unhealthy', { reason });
  }

  _persistPidFile() {
    // PID persistence removed — placeholder retained intentionally.
  }

  stop() {
    this.shuttingDown = true;
    this.starting = false;
    this._inStartRecover = false;
    this.healthy = false;

    try {
      if (this._restartTimer) {
        clearTimeout(this._restartTimer);
        this._restartTimer = null;
      }
    } catch (e) {}

    if (this._startPromise) {
      // let current start attempt finish; but mark shuttingDown so no restarts
    }

    if (this.child && this.managed) {
      try { this.child.kill(); } catch (e) {}
      this.child = null;
      this.managed = false;
      this.pid = null;
    }
  }
}

module.exports = new OllamaManager();
