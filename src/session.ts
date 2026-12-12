import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import treeKill = require('tree-kill');
import { MIObject, MIParser, MIRecord, MIValue } from './mi';
import { DebugViewSink, RegisterEntry, VariableEntry } from './tree';

export type DisassemblyMode = 'side' | 'bottom' | 'off';

type Config = vscode.DebugConfiguration & {
  elfFile?: string;
  qemuPath?: string;
  gdbPath?: string;
  gdbPort?: number;
  machine?: string;
  buildCommand?: string;
  ledRegister?: string;
  stopOnEntry?: boolean;
  disassembly?: boolean | DisassemblyMode;
  memoryRows?: number;
  memoryColumns?: number;
};

interface DAPRequest {
  seq: number;
  type: string;
  command: string;
  arguments?: any;
}

interface DAPDisassembledInstruction {
  address: string;
  instruction: string;
  symbol?: string;
  location?: { name: string; path: string };
  line?: number;
  endLine?: number;
}

interface DisassembleChunk {
  insns: DAPDisassembledInstruction[];
  trailingPending?: { path: string; startLine: number };
}

interface GlobalSymbolInfo {
  name: string;
  fullname?: string;
  isStatic: boolean;
}

const MACHINE_CODE_MAX_WIDTH = 11;

const LOCALS_SCOPE_REF = 1;

/**
 * Debug Adapter for QEMU Cortex-M3 targets driven over GDB/MI2.
 */
export class QemuDebugAdapter implements vscode.DebugAdapter {
  private readonly emitter = new vscode.EventEmitter<vscode.DebugProtocolMessage>();
  readonly onDidSendMessage = this.emitter.event;

  private gdb?: cp.ChildProcessWithoutNullStreams;
  private qemu?: cp.ChildProcess;
  private qmpSocket?: net.Socket;
  private qmpTimer?: NodeJS.Timeout;
  private lastLedValue?: number;
  private parser = new MIParser();
  private seq = 1;
  private token = 1;
  private pending = new Map<number, { resolve: (r: MIRecord) => void; reject: (err: Error) => void }>();
  private cfg!: Config;
  private root = process.cwd();
  private status: 'Disconnected' | 'Building' | 'Attaching' | 'Running' | 'Stopped' = 'Disconnected';
  private suppressStopped = false;
  private stopWaiters: Array<() => void> = [];
  private breakpointsByFile = new Map<string, number[]>();
  private instructionBreakpointIds: number[] = [];
  private registerNames: string[] = [];
  private globalSymbols?: GlobalSymbolInfo[];
  private frameLocations = new Map<number, { path: string; line: number; func?: string }>();
  private stopSeq = 0;
  private stopNotifyTimer?: NodeJS.Timeout;
  private activeFrameId = 0;
  private varsRefreshSeq = 0;
  private terminated = false;
  private disposed = false;

  constructor(
    private readonly views?: DebugViewSink,
    private readonly onDispose?: () => void,
    private readonly onStopped?: () => void,
    private readonly onTerminated?: () => void
  ) { }

  handleMessage(message: vscode.DebugProtocolMessage) {
    const req = message as DAPRequest;
    if (req.type === 'request') void this.request(req);
  }

  dispose() {
    this.disposed = true;
    this.end();
    this.onDispose?.();
    this.emitter.dispose();
  }

  private send(type: string, payload: Record<string, any> = {}) {
    if (this.disposed) return;
    this.emitter.fire({ type, seq: this.seq++, ...payload } as unknown as vscode.DebugProtocolMessage);
  }

  private sendEvent(event: string, body?: Record<string, any>) {
    this.send('event', body ? { event, body } : { event });
  }

  private reply(m: DAPRequest, body: Record<string, any> = {}) {
    this.send('response', { request_seq: m.seq, success: true, command: m.command, body });
  }

  private logOutput(text: string, category: 'stdout' | 'stderr' | 'console' = 'console') {
    if (!text) return;
    this.sendEvent('output', { category, output: text });
  }

  private async request(m: DAPRequest) {
    try {
      switch (m.command) {
        case 'initialize':
          this.reply(m, {
            supportsConfigurationDoneRequest: true,
            supportsEvaluateForHovers: true,
            supportsDisassembleRequest: true,
            supportsInstructionBreakpoints: true,
            supportsSteppingGranularity: true,
          });
          break;
        case 'launch':
          this.cfg = m.arguments;
          await this.start(false);
          this.reply(m);
          this.sendEvent('initialized');
          break;
        case 'attach':
          this.cfg = m.arguments;
          await this.start(true);
          this.reply(m);
          this.sendEvent('initialized');
          break;
        case 'configurationDone':
          this.reply(m);
          if (this.cfg.stopOnEntry === false) {
            await this.mi('exec-continue');
            this.status = 'Running';
          } else {
            this.stop('entry');
          }
          break;
        case 'disconnect':
          this.reply(m);
          this.end();
          break;
        case 'threads':
          this.reply(m, { threads: [{ id: 1, name: 'Cortex-M3' }] });
          break;
        case 'continue':
          await this.mi('exec-continue');
          this.status = 'Running';
          this.reply(m, { allThreadsContinued: true });
          break;
        case 'pause':
          this.interruptTarget();
          this.reply(m);
          break;
        case 'next': {
          const cmd = m.arguments?.granularity === 'instruction' ? 'exec-next-instruction' : 'exec-next';
          await this.mi(cmd);
          this.status = 'Running';
          this.reply(m);
          break;
        }
        case 'stepIn': {
          const cmd = m.arguments?.granularity === 'instruction' ? 'exec-step-instruction' : 'exec-step';
          await this.mi(cmd);
          this.status = 'Running';
          this.reply(m);
          break;
        }
        case 'stepOut':
          await this.mi('exec-finish');
          this.status = 'Running';
          this.reply(m);
          break;
        case 'setBreakpoints':
          await this.handleSetBreakpoints(m);
          break;
        case 'setInstructionBreakpoints':
          await this.handleSetInstructionBreakpoints(m);
          break;
        case 'stackTrace':
          await this.handleStackTrace(m);
          break;
        case 'scopes':
          this.activeFrameId = m.arguments?.frameId ?? 0;
          this.reply(m, {
            scopes: [
              { name: 'Locals', variablesReference: LOCALS_SCOPE_REF, expensive: false },
            ],
          });
          void this.refreshVariablesView();
          break;
        case 'variables':
          await this.handleVariables(m);
          break;
        case 'evaluate':
          await this.handleEvaluate(m);
          break;
        case 'disassemble':
          await this.handleDisassemble(m);
          break;
        default:
          this.reply(m);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logOutput(`${msg}\n`, 'stderr');
      this.send('response', {
        request_seq: m.seq,
        success: false,
        command: m.command,
        message: msg,
      });
    }
  }

  private async start(attach: boolean) {
    this.terminated = false;
    this.instructionBreakpointIds = [];
    this.root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
    const baseEnv = this.buildEnv();
    let makeVars: Record<string, string> | undefined;

    const resolveWorkspace = (s?: string) => s?.replace(/\$\{workspaceFolder\}/g, this.root);
    const resolve = (s?: string) => {
      if (s === undefined) return undefined;
      let out = resolveWorkspace(s)!;
      if (/\$\{make:[A-Za-z_][A-Za-z0-9_]*\}/.test(out)) {
        if (!makeVars) {
          const buildCmd = resolveWorkspace(this.cfg.buildCommand);
          const dirMatch = buildCmd?.match(/(?:^|\s)-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
          const makeDir = dirMatch ? path.resolve(this.root, dirMatch[1] || dirMatch[2] || dirMatch[3]) : this.root;
          makeVars = this.loadMakefileVars(makeDir, baseEnv);
        }
        out = out.replace(/\$\{make:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
          const val = makeVars![name];
          if (val === undefined || val === '') {
            throw new Error(`Makefile variable '${name}' is not defined (referenced as \${make:${name}}).`);
          }
          return val;
        });
      }
      return out;
    };

    const resolveBin = (raw: string | undefined, fallbackName: string) => {
      const val = resolve(raw);
      if (!val) return this.findBinary(fallbackName);
      return val.includes('/') || val.includes('\\') ? val : this.findBinary(val);
    };

    const resolvedElf = resolve(this.cfg.elfFile);
    this.cfg.elfFile = resolvedElf ? path.resolve(this.root, resolvedElf) : undefined;
    this.cfg.qemuPath = resolveBin(this.cfg.qemuPath, 'qemu-system-arm');
    this.cfg.gdbPath = resolveBin(this.cfg.gdbPath, 'arm-none-eabi-gdb');
    this.cfg.gdbPort = Number(resolve(this.cfg.gdbPort !== undefined ? String(this.cfg.gdbPort) : undefined)) || 3333;
    this.cfg.machine = resolve(this.cfg.machine) || 'mps2-an385';
    this.cfg.ledRegister = resolve(this.cfg.ledRegister) || '0x40028000';

    const env = this.buildEnv();
    this.views?.setLeds({ address: this.cfg.ledRegister });
    this.views?.setMemoryLayout(this.cfg.memoryRows, this.cfg.memoryColumns);

    if (!attach && this.cfg.buildCommand) {
      this.status = 'Building';
      const cmd = resolve(this.cfg.buildCommand)!;
      this.logOutput(`Building: ${cmd}\n`, 'console');
      await this.runBuild(cmd, env);
    }

    if (this.cfg.elfFile && !fs.existsSync(this.cfg.elfFile)) {
      throw new Error(`ELF file not found: ${this.cfg.elfFile}`);
    }

    if (!attach) {
      const qmpPort = await this.findFreePort().catch(() => undefined);
      const qemuArgs = [
        '-M', this.cfg.machine,
        '-cpu', 'cortex-m3',
        '-display', 'none',
        '-serial', 'null',
        '-monitor', 'none',
        '-S',
        '-gdb', `tcp:127.0.0.1:${this.cfg.gdbPort}`,
      ];
      if (qmpPort) {
        qemuArgs.push('-qmp', `tcp:127.0.0.1:${qmpPort},server,nowait`);
      }
      if (this.cfg.elfFile) {
        qemuArgs.push('-kernel', this.cfg.elfFile);
      }
      await this.spawnQemu(this.cfg.qemuPath, qemuArgs, env);
      if (qmpPort) {
        this.startQmpLedMonitor(qmpPort);
      }
    } else {
      this.status = 'Attaching';
    }

    this.spawnGdb(this.cfg.gdbPath, env);
    this.suppressStopped = true;
    try {
      if (this.cfg.elfFile) {
        await this.mi(`file-exec-and-symbols "${this.escapeMI(this.cfg.elfFile)}"`);
      }
      await this.mi(`target-select remote 127.0.0.1:${this.cfg.gdbPort}`);
    } finally {
      this.suppressStopped = false;
    }

    this.status = 'Stopped';
  }

  private buildEnv(): NodeJS.ProcessEnv {
    const extraDirs = ['/opt/homebrew/bin', '/usr/local/bin'];
    for (const bin of [this.cfg.qemuPath, this.cfg.gdbPath]) {
      if (bin && path.isAbsolute(bin)) extraDirs.push(path.dirname(bin));
    }
    const existing = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    const merged = [...new Set([...extraDirs, ...existing])];
    return { ...process.env, PATH: merged.join(path.delimiter) };
  }

  private findBinary(name: string): string {
    for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) return candidate;
    }
    return name;
  }

  private loadMakefileVars(makeDir: string, env: NodeJS.ProcessEnv): Record<string, string> {
    let stdout = '';
    try {
      stdout = cp.execFileSync('make', ['-C', makeDir, '-pn'], {
        cwd: makeDir,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err: unknown) {
      const execErr = err as { stdout?: string; message?: string };
      if (typeof execErr?.stdout === 'string' && execErr.stdout.length > 0) {
        stdout = execErr.stdout;
      } else {
        throw new Error(`Failed to read Makefile in ${makeDir}: ${execErr?.message || String(err)}`);
      }
    }

    const raw: Record<string, string> = {};
    for (const line of stdout.split(/\r?\n/)) {
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*[:+?]?=\s*(.*)$/);
      if (m) {
        raw[m[1]] = m[2].trim();
      }
    }

    const expand = (value: string, seen = new Set<string>()): string =>
      value.replace(/\$[({]([A-Za-z_][A-Za-z0-9_]*)[)}]/g, (_, name: string) => {
        if (seen.has(name) || !(name in raw)) return '';
        seen.add(name);
        const expanded = expand(raw[name], seen);
        seen.delete(name);
        return expanded;
      });

    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      out[k] = expand(v);
    }
    return out;
  }

  private runBuild(command: string, env: NodeJS.ProcessEnv): Promise<void> {
    return new Promise((resolve, reject) => {
      const proc = cp.exec(command, { cwd: this.root, env }, (err) => {
        if (err) reject(new Error(`Build failed: ${err.message}`));
        else resolve();
      });
      proc.stdout?.on('data', (d) => this.logOutput(d.toString(), 'stdout'));
      proc.stderr?.on('data', (d) => this.logOutput(d.toString(), 'stderr'));
    });
  }

  private spawnQemu(qemuPath: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let stderrBuf = '';
      const qemu = cp.spawn(qemuPath, args, { cwd: this.root, env, stdio: ['ignore', 'pipe', 'pipe'] });
      this.qemu = qemu;

      qemu.stdout?.on('data', (d) => this.logOutput(d.toString(), 'stdout'));
      qemu.stderr?.on('data', (d) => {
        const text = d.toString();
        stderrBuf += text;
        this.logOutput(text, 'stderr');
      });
      qemu.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(new Error(`Failed to start QEMU (${qemuPath}): ${err.message}`));
        }
      });
      qemu.on('exit', (code, signal) => {
        if (!settled) {
          settled = true;
          const detail = stderrBuf.trim() || `code=${code} signal=${signal}`;
          reject(new Error(`QEMU exited unexpectedly: ${detail}`));
        } else if (!this.terminated) {
          this.logOutput(`QEMU exited (${code ?? signal})\n`, 'stderr');
          this.end();
        }
      });

      this.waitForPort(this.cfg.gdbPort!, 5000)
        .then(() => {
          if (!settled) {
            settled = true;
            resolve();
          }
        })
        .catch((err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
    });
  }

  private waitForPort(port: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve, reject) => {
      const attempt = () => {
        if (!this.qemu || this.qemu.exitCode !== null) {
          reject(new Error('QEMU terminated before opening GDB port.'));
          return;
        }
        const sock = net.createConnection({ host: '127.0.0.1', port });
        sock.once('connect', () => {
          sock.destroy();
          resolve();
        });
        sock.once('error', () => {
          sock.destroy();
          if (Date.now() >= deadline) {
            reject(new Error(`Timed out waiting for QEMU GDB server on port ${port}.`));
          } else {
            setTimeout(attempt, 50);
          }
        });
      };
      attempt();
    });
  }

  private spawnGdb(gdbPath: string, env: NodeJS.ProcessEnv) {
    const gdb = cp.spawn(gdbPath, ['--quiet', '--nx', '--interpreter=mi2'], { cwd: this.root, env });
    this.gdb = gdb;
    gdb.stdout.on('data', (d) => this.onMI(d.toString()));
    gdb.stderr.on('data', (d) => this.logOutput(d.toString(), 'stderr'));
    gdb.on('error', (err) => {
      this.rejectAllPending(new Error(`Failed to start GDB (${gdbPath}): ${err.message}`));
    });
    gdb.on('exit', (code, signal) => {
      this.rejectAllPending(new Error(`GDB exited (${code ?? signal})`));
      if (!this.terminated) this.end();
    });
  }

  private rejectAllPending(err: Error) {
    for (const [, waiter] of this.pending) waiter.reject(err);
    this.pending.clear();
  }

  private onMI(text: string) {
    for (const r of this.parser.feed(text)) {
      if (r.kind === 'result' && r.token && this.pending.has(r.token)) {
        const waiter = this.pending.get(r.token)!;
        this.pending.delete(r.token);
        if (r.command === 'error') {
          waiter.reject(new Error(this.asString(r.results.msg) || 'GDB error'));
        } else {
          waiter.resolve(r);
        }
      } else if (r.kind === 'exec') {
        if (r.command === 'stopped') {
          this.status = 'Stopped';
          const waiters = this.stopWaiters.splice(0);
          for (const w of waiters) w();
          if (!this.suppressStopped) {
            this.stop(this.mapStopReason(r.results));
          }
        } else if (r.command === 'running') {
          this.status = 'Running';
        }
      } else if (r.kind === 'stream' && r.text) {
        if (r.command === '&') {
          this.logOutput(r.text, 'stderr');
        } else if (r.command === '~' || r.command === '@') {
          this.logOutput(r.text, 'console');
        }
      }
    }
  }

  private mapStopReason(results: MIObject): string {
    const reason = this.asString(results.reason);
    switch (reason) {
      case 'breakpoint-hit': return 'breakpoint';
      case 'end-stepping-range':
      case 'function-finished': return 'step';
      case 'signal-received':
        return this.asString(results['signal-name']) === 'SIGINT' ? 'pause' : 'exception';
      default:
        return 'pause';
    }
  }

  private mi(command: string): Promise<MIRecord> {
    if (!this.gdb || this.gdb.killed || this.gdb.exitCode !== null) {
      return Promise.reject(new Error(`GDB is not running (command: ${command})`));
    }
    return new Promise((resolve, reject) => {
      const t = this.token++;
      this.pending.set(t, { resolve, reject });
      this.gdb!.stdin.write(`${t}-${command}\n`);
      setTimeout(() => {
        if (this.pending.delete(t)) {
          reject(new Error(`GDB timeout: ${command}`));
        }
      }, 10000);
    });
  }

  private interruptTarget() {
    if (this.gdb?.pid) {
      try {
        process.kill(this.gdb.pid, 'SIGINT');
      } catch {
        // Ignore if process already exited
      }
    }
  }

  private waitForStop(timeoutMs = 2000): Promise<void> {
    if (this.status === 'Stopped') return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.stopWaiters.indexOf(onStop);
        if (idx >= 0) this.stopWaiters.splice(idx, 1);
        reject(new Error('Timed out waiting for target to halt.'));
      }, timeoutMs);
      const onStop = () => {
        clearTimeout(timer);
        resolve();
      };
      this.stopWaiters.push(onStop);
    });
  }

  private async withTargetHalted<T>(fn: () => Promise<T>): Promise<T> {
    const wasRunning = this.status === 'Running';
    if (wasRunning) {
      this.suppressStopped = true;
      try {
        this.interruptTarget();
        await this.waitForStop();
      } finally {
        this.suppressStopped = false;
      }
    }
    try {
      return await fn();
    } finally {
      if (wasRunning && this.status === 'Stopped') {
        await this.mi('exec-continue');
        this.status = 'Running';
      }
    }
  }

  private async handleSetBreakpoints(m: DAPRequest) {
    const sourcePath: string | undefined = m.arguments?.source?.path;
    const requested: Array<{ line: number; condition?: string }> = m.arguments?.breakpoints || [];
    if (!sourcePath) {
      this.reply(m, { breakpoints: requested.map((b) => ({ line: b.line, verified: false })) });
      return;
    }

    const resultBreakpoints = await this.withTargetHalted(async () => {
      const prevIds = this.breakpointsByFile.get(sourcePath) || [];
      if (prevIds.length > 0) {
        try {
          await this.mi(`break-delete ${prevIds.join(' ')}`);
        } catch {
          // Ignore already-deleted breakpoints
        }
      }

      const newIds: number[] = [];
      const out: Array<{ id?: number; line: number; verified: boolean; message?: string }> = [];
      for (const b of requested) {
        try {
          const condFlag = b.condition ? `-c "${this.escapeMI(b.condition)}" ` : '';
          const rec = await this.mi(`break-insert ${condFlag}"${this.escapeMI(sourcePath)}:${b.line}"`);
          const bkpt = this.asObject(rec.results.bkpt);
          const id = bkpt?.number ? Number(this.asString(bkpt.number)) : undefined;
          const line = bkpt?.line ? Number(this.asString(bkpt.line)) : b.line;
          if (id !== undefined && !Number.isNaN(id)) newIds.push(id);
          out.push({ id, line, verified: true });
        } catch (err) {
          out.push({
            line: b.line,
            verified: false,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
      this.breakpointsByFile.set(sourcePath, newIds);
      return out;
    });

    this.reply(m, { breakpoints: resultBreakpoints });
  }

  private async handleSetInstructionBreakpoints(m: DAPRequest) {
    const requested: Array<{ instructionReference: string; offset?: number; condition?: string }> =
      m.arguments?.breakpoints || [];

    const resultBreakpoints = await this.withTargetHalted(async () => {
      if (this.instructionBreakpointIds.length > 0) {
        try {
          await this.mi(`break-delete ${this.instructionBreakpointIds.join(' ')}`);
        } catch {
          // Ignore already-deleted breakpoints
        }
      }

      const newIds: number[] = [];
      const out: Array<{ id?: number; verified: boolean; instructionReference?: string; message?: string }> = [];
      for (const b of requested) {
        const base = Number(b.instructionReference);
        if (!Number.isFinite(base)) {
          out.push({ verified: false, message: `Invalid instruction reference: ${b.instructionReference}` });
          continue;
        }
        const targetAddr = ((base + (b.offset || 0)) >>> 0);
        const addrHex = `0x${targetAddr.toString(16).padStart(8, '0')}`;
        try {
          const condFlag = b.condition ? `-c "${this.escapeMI(b.condition)}" ` : '';
          const rec = await this.mi(`break-insert ${condFlag}*${addrHex}`);
          const bkpt = this.asObject(rec.results.bkpt);
          const id = bkpt?.number ? Number(this.asString(bkpt.number)) : undefined;
          if (id !== undefined && !Number.isNaN(id)) newIds.push(id);
          out.push({ id, verified: true, instructionReference: addrHex });
        } catch (err) {
          out.push({
            verified: false,
            instructionReference: addrHex,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
      this.instructionBreakpointIds = newIds;
      return out;
    });

    this.reply(m, { breakpoints: resultBreakpoints });
  }

  private async handleStackTrace(m: DAPRequest) {
    const rec = await this.mi('stack-list-frames');
    const stackList = this.asArray(rec.results.stack);
    const stackFrames = stackList.map((entry, idx) => {
      const raw = this.asObject(entry);
      const frame = raw?.frame ? this.asObject(raw.frame) : raw;
      const fullname = this.asString(frame?.fullname) || this.asString(frame?.file);
      const lineStr = this.asString(frame?.line);
      const addr = this.asString(frame?.addr);
      return {
        id: frame?.level ? Number(this.asString(frame.level)) : idx,
        name: this.asString(frame?.func) || addr || `frame #${idx}`,
        source: fullname ? { name: path.basename(fullname), path: fullname } : undefined,
        line: lineStr ? Number(lineStr) : 0,
        column: 0,
        instructionPointerReference: addr || undefined,
      };
    });
    this.frameLocations.clear();
    for (const sf of stackFrames) {
      if (sf.source?.path && fs.existsSync(sf.source.path)) {
        this.frameLocations.set(sf.id, { path: sf.source.path, line: Math.max(1, sf.line || 1), func: sf.name });
      }
    }
    if (this.stopNotifyTimer) clearTimeout(this.stopNotifyTimer);
    this.reply(m, { stackFrames, totalFrames: stackFrames.length });
    const seq = this.stopSeq;
    // Give VS Code a brief tick to finish processing stackFrames so onDidChangeActiveStackItem
    // runs once focusedInstructionReference is updated; fall back if no UI stack listener fires.
    this.stopNotifyTimer = setTimeout(() => {
      this.stopNotifyTimer = undefined;
      if (!this.terminated && this.status === 'Stopped' && this.stopSeq === seq) {
        this.onStopped?.();
      }
    }, 250);
    this.stopNotifyTimer.unref?.();
  }

  private async handleVariables(m: DAPRequest) {
    if (m.arguments?.variablesReference !== LOCALS_SCOPE_REF) {
      this.reply(m, { variables: [] });
      return;
    }

    const varsRec = await this.mi(`stack-list-variables --thread 1 --frame ${this.activeFrameId} --simple-values`);
    const vars = this.asArray(varsRec.results.variables).map((item) => {
      const obj = this.asObject(item);
      return {
        name: this.asString(obj?.name),
        value: this.asString(obj?.value) || '{...}',
        type: this.asString(obj?.type) || undefined,
        variablesReference: 0,
      };
    });
    this.reply(m, { variables: vars });
  }

  /**
   * Refreshes the dedicated Target, Registers, LEDs, and Memory sidebar views when stopped.
   */
  async refreshPeripheralViews(): Promise<void> {
    if (!this.views || this.status !== 'Stopped' || this.terminated) return;

    try {
      const regs = await this.readRegisters();
      if (this.status === 'Stopped') this.views.setRegisters(regs);
    } catch {
      // Ignore transient read errors while stepping/resuming
    }

    try {
      const addr = this.cfg.ledRegister || '0x40028000';
      const hex = await this.readMemoryHex(addr, 4);
      if (this.status === 'Stopped' && hex.length >= 8) {
        const val = this.parseLittleEndianWord(hex);
        this.lastLedValue = val;
        this.views.setLeds({ address: addr, rawValue: val });
      }
    } catch {
      // Ignore if target cannot read LED register
    }

    await this.refreshVariablesView();
    await this.refreshMemoryView();
  }

  async refreshVariablesView(): Promise<void> {
    if (!this.views || this.status !== 'Stopped' || this.terminated) return;
    const seq = ++this.varsRefreshSeq;
    try {
      const frameId = this.activeFrameId;
      await this.mi(`stack-select-frame ${frameId}`);
      const varsRec = await this.mi(`stack-list-variables --thread 1 --frame ${frameId} --simple-values`);
      let frameInfo = this.frameLocations.get(frameId);
      if (!frameInfo) {
        const framesRec = await this.mi('stack-list-frames');
        for (const entry of this.asArray(framesRec.results.stack)) {
          const raw = this.asObject(entry);
          const frame = raw?.frame ? this.asObject(raw.frame) : raw;
          const level = frame?.level ? Number(this.asString(frame.level)) : 0;
          const fullname = this.asString(frame?.fullname) || this.asString(frame?.file);
          const line = Number(this.asString(frame?.line)) || 1;
          const func = this.asString(frame?.func) || undefined;
          if (fullname) {
            this.frameLocations.set(level, { path: fullname, line: Math.max(1, line), func });
          }
        }
        frameInfo = this.frameLocations.get(frameId);
      }

      const funcName = frameInfo?.func;
      const locals: VariableEntry[] = [];
      const localNames = new Set<string>();
      for (const item of this.asArray(varsRec.results.variables)) {
        if (this.status !== 'Stopped' || this.terminated || seq !== this.varsRefreshSeq) return;
        const obj = this.asObject(item);
        const name = this.asString(obj?.name);
        if (!name) continue;
        localNames.add(name);
        const fallbackVal = this.asString(obj?.value) || '{...}';
        const fallbackType = this.asString(obj?.type) || undefined;
        const entry = await this.inspectVariable(name, 'local', funcName, fallbackVal, fallbackType);
        locals.push(entry);
      }

      const globals: VariableEntry[] = [];
      if (frameInfo?.path) {
        const symTable = await this.getGlobalSymbols();
        const usedIds = extractFunctionIdentifiers(frameInfo.path, frameInfo.line);
        const candidates = new Map<string, GlobalSymbolInfo>();
        for (const sym of symTable) {
          if (localNames.has(sym.name) || !usedIds.has(sym.name)) continue;
          if (sym.isStatic) {
            if (sym.fullname && path.resolve(this.root, sym.fullname) === path.resolve(this.root, frameInfo.path)) {
              candidates.set(sym.name, sym);
            }
          } else if (!candidates.has(sym.name)) {
            candidates.set(sym.name, sym);
          }
        }

        for (const id of usedIds) {
          if (this.status !== 'Stopped' || this.terminated || seq !== this.varsRefreshSeq) return;
          const sym = candidates.get(id);
          if (!sym) continue;
          try {
            const entry = await this.inspectVariable(sym.name, 'global', funcName);
            globals.push(entry);
          } catch {
            // Skip symbols that are not value expressions (e.g. types or optimized-out labels)
          }
        }
      }

      if (this.status === 'Stopped' && !this.terminated && seq === this.varsRefreshSeq) {
        this.views.setVariables([...locals, ...globals]);
      }
    } catch {
      // Ignore transient read errors while stepping/resuming
    }
  }

  private async inspectVariable(
    exprName: string,
    scope: 'local' | 'global',
    funcName?: string,
    fallbackVal?: string,
    fallbackType?: string
  ): Promise<VariableEntry> {
    let created: MIRecord;
    try {
      created = await this.mi(`var-create - @ "${this.escapeMI(exprName)}"`);
    } catch (err) {
      if (fallbackVal !== undefined) {
        return {
          name: exprName,
          value: normalizeVariableValue(fallbackVal, fallbackType),
          scope,
          funcName,
          type: fallbackType,
          expr: exprName,
        };
      }
      throw err;
    }

    const rootVar = this.asString(created.results.name);
    try {
      const rootType = this.asString(created.results.type) || fallbackType;
      const rootVal = this.asString(created.results.value) || fallbackVal || '{...}';
      const rootNumChild = Number(this.asString(created.results.numchild) || '0');
      return await this.readVarNode(rootVar, exprName, exprName, rootType, rootVal, rootNumChild, 0, scope, funcName);
    } finally {
      if (rootVar) {
        await this.mi(`var-delete "${this.escapeMI(rootVar)}"`).catch(() => {});
      }
    }
  }

  private async readVarNode(
    varName: string,
    displayName: string,
    expr: string,
    rawType: string | undefined,
    rawVal: string,
    numChild: number,
    depth: number,
    scope: 'local' | 'global',
    funcName?: string
  ): Promise<VariableEntry> {
    let value = normalizeVariableValue(rawVal, rawType);
    if (isCharArrayType(rawType)) {
      try {
        const strRec = await this.mi(`data-evaluate-expression "${this.escapeMI(expr)}"`);
        const strVal = this.asString(strRec.results.value).trim();
        if (strVal && !value.includes(strVal)) {
          value = `${value} ${strVal}`;
        }
      } catch {
        // Keep array length summary if string evaluation fails
      }
    }

    const MAX_VAR_DEPTH = 6;
    const MAX_VAR_CHILDREN = 64;
    let children: VariableEntry[] | undefined;

    if (numChild > 0 && !isPointerType(rawType) && depth < MAX_VAR_DEPTH) {
      try {
        const listRec = await this.mi(`var-list-children --all-values "${this.escapeMI(varName)}" 0 ${MAX_VAR_CHILDREN}`);
        children = [];
        for (const entry of this.asArray(listRec.results.children)) {
          const rawObj = this.asObject(entry);
          const child = rawObj?.child ? this.asObject(rawObj.child) : rawObj;
          const cVar = this.asString(child?.name);
          const cExp = this.asString(child?.exp);
          const cType = this.asString(child?.type) || undefined;
          const cVal = this.asString(child?.value);
          const cNum = Number(this.asString(child?.numchild) || '0');
          if (!cVar || !cExp) continue;

          if (!cType && !cVal && (cExp === 'public' || cExp === 'private' || cExp === 'protected')) {
            continue;
          }

          const isAnon = cExp.startsWith('<anonymous');
          const isIndex = /^\d+$/.test(cExp);
          const childName = isIndex ? `[${cExp}]` : cExp;
          const childExpr = isAnon ? expr : isIndex ? `${expr}[${cExp}]` : `${expr}.${cExp}`;
          children.push(
            await this.readVarNode(
              cVar,
              childName,
              childExpr,
              cType,
              cVal || '{...}',
              cNum,
              depth + 1,
              scope,
              funcName
            )
          );
        }
        if (numChild > MAX_VAR_CHILDREN) {
          children.push({
            name: '...',
            value: `(${numChild - MAX_VAR_CHILDREN} more items)`,
            scope,
            funcName,
          });
        }
      } catch {
        children = undefined;
      }
    }

    return {
      name: displayName,
      value,
      scope,
      funcName,
      type: rawType,
      expr,
      children,
    };
  }

  private async getGlobalSymbols(): Promise<GlobalSymbolInfo[]> {
    if (this.globalSymbols) return this.globalSymbols;
    const out: GlobalSymbolInfo[] = [];
    try {
      const rec = await this.mi('symbol-info-variables');
      const symsObj = this.asObject(rec.results.symbols);
      for (const fileEntry of this.asArray(symsObj?.debug)) {
        const fObj = this.asObject(fileEntry);
        const fullname = this.asString(fObj?.fullname) || this.asString(fObj?.filename) || undefined;
        for (const symItem of this.asArray(fObj?.symbols)) {
          const sObj = this.asObject(symItem);
          const name = this.asString(sObj?.name);
          if (!name) continue;
          const desc = this.asString(sObj?.description).trim();
          out.push({ name, fullname, isStatic: desc.startsWith('static ') });
        }
      }
      for (const symItem of this.asArray(symsObj?.nondebug)) {
        const sObj = this.asObject(symItem);
        const name = this.asString(sObj?.name);
        if (name) out.push({ name, isStatic: false });
      }
    } catch {
      // Older GDB builds without -symbol-info-variables gracefully show locals only
    }
    this.globalSymbols = out;
    return out;
  }

  async refreshMemoryView(throwOnError = false): Promise<void> {
    if (!this.views || this.status !== 'Stopped' || this.terminated) {
      if (throwOnError) {
        throw new Error('Target must be stopped before reading memory.');
      }
      return;
    }
    const req = this.views.getMemoryRequest();
    let targetAddr = req.address;
    if (req.followRegister) {
      try {
        targetAddr = await this.readRegisterAddress(req.followRegister);
      } catch (err) {
        if (throwOnError) throw err;
        if (this.status === 'Stopped') {
          this.views.setMemoryError(targetAddr, err instanceof Error ? err.message : String(err));
        }
        return;
      }
    }
    try {
      const hex = await this.readMemoryHex(targetAddr, req.byteCount);
      if (this.status === 'Stopped') {
        this.views.setMemoryHex(targetAddr, hex);
      }
    } catch (err) {
      if (throwOnError) throw err;
      if (this.status === 'Stopped') {
        this.views.setMemoryError(targetAddr, err instanceof Error ? err.message : String(err));
      }
    }
  }

  async readMemoryToView(address: string): Promise<void> {
    if (this.status !== 'Stopped') {
      throw new Error('Target must be stopped before reading memory.');
    }
    const req = this.views?.getMemoryRequest();
    const hex = await this.readMemoryHex(address, req?.byteCount ?? 80);
    this.views?.setMemoryHex(address, hex);
  }

  async writeRegister(name: string, rawValue: string): Promise<void> {
    if (this.status !== 'Stopped') {
      throw new Error('Target must be stopped before editing registers.');
    }
    const aliases: Record<string, string> = {
      ctrl: 'control',
      pmask: 'primask',
      fmask: 'faultmask',
      bpri: 'basepri',
    };
    const trimmed = name.trim();
    const cleanName = aliases[trimmed] || trimmed;
    if (!/^[a-zA-Z0-9_]+$/.test(cleanName)) {
      throw new Error(`Invalid register name: ${name}`);
    }
    const num = Number(rawValue.trim());
    if (!Number.isFinite(num)) {
      throw new Error(`Invalid value: ${rawValue}`);
    }
    const valHex = `0x${(num >>> 0).toString(16)}`;
    await this.mi(`interpreter-exec console "set $${cleanName} = ${valHex}"`);
    await this.refreshPeripheralViews();
  }

  async writeMemoryWord(address: string, value: number): Promise<void> {
    if (this.status !== 'Stopped') {
      throw new Error('Target must be stopped before writing memory.');
    }
    const addrNum = Number(address);
    if (!Number.isFinite(addrNum)) {
      throw new Error(`Invalid address: ${address}`);
    }
    const addrHex = `0x${(addrNum >>> 0).toString(16)}`;
    const valHex = `0x${(value >>> 0).toString(16)}`;
    await this.mi(`interpreter-exec console "set {unsigned int}${addrHex} = ${valHex}"`);
    await this.refreshPeripheralViews();
  }

  async writeVariable(name: string, rawValue: string): Promise<void> {
    if (this.status !== 'Stopped') {
      throw new Error('Target must be stopped before writing variables.');
    }
    const cleanName = name.trim();
    if (!cleanName || !/^[a-zA-Z_$(][a-zA-Z0-9_$.[\]>()-]*$/.test(cleanName)) {
      throw new Error(`Invalid variable name: ${name}`);
    }
    const trimmed = rawValue.trim();
    if (!trimmed) {
      throw new Error(`Invalid value: ${rawValue}`);
    }
    await this.mi(`stack-select-frame ${this.activeFrameId}`);
    await this.mi(`interpreter-exec console "set variable ${cleanName} = ${this.escapeMI(trimmed)}"`);
    await this.refreshPeripheralViews();
  }

  private async readRegisters(): Promise<RegisterEntry[]> {
    if (this.registerNames.length === 0) {
      const namesRec = await this.mi('data-list-register-names');
      this.registerNames = this.asArray(namesRec.results['register-names']).map((v) => this.asString(v));
    }
    const valsRec = await this.mi('data-list-register-values x');
    return this.asArray(valsRec.results['register-values'])
      .map((item) => {
        const obj = this.asObject(item);
        const num = Number(this.asString(obj?.number));
        const name = this.registerNames[num] || '';
        const value = this.asString(obj?.value);
        return { name, value };
      })
      .filter((r) => r.name.length > 0);
  }

  private async readRegisterAddress(regName: string): Promise<string> {
    const clean = regName.trim().toLowerCase();
    if (!/^[a-z0-9_]+$/.test(clean)) {
      throw new Error(`Invalid register: ${regName}`);
    }
    const rec = await this.mi(`data-evaluate-expression "(unsigned int)$${clean}"`);
    const num = Number(this.asString(rec.results.value));
    if (!Number.isFinite(num)) {
      throw new Error(`Could not read $${clean}`);
    }
    return `0x${(num >>> 0).toString(16).padStart(8, '0')}`;
  }

  private async readMemoryHex(addr: string, byteCount: number): Promise<string> {
    const rec = await this.mi(`data-read-memory-bytes ${addr} ${byteCount}`);
    const mem = this.asObject(this.asArray(rec.results.memory)[0]);
    return this.asString(mem?.contents);
  }

  private parseLittleEndianWord(hex: string): number {
    const bytes = hex.slice(0, 8).match(/.{2}/g)!.map((b) => parseInt(b, 16));
    return ((bytes[3] << 24) | (bytes[2] << 16) | (bytes[1] << 8) | bytes[0]) >>> 0;
  }

  private async handleEvaluate(m: DAPRequest) {
    const expr = String(m.arguments?.expression ?? '').trim();
    const frameId = m.arguments?.frameId ?? this.activeFrameId;
    const context = m.arguments?.context;

    if (context === 'repl' && expr.startsWith('>')) {
      const cmd = expr.slice(1).trim();
      await this.mi(`interpreter-exec console "${this.escapeMI(cmd)}"`);
      this.reply(m, { result: '', variablesReference: 0 });
      return;
    }

    try {
      const rec = await this.mi(`data-evaluate-expression --thread 1 --frame ${frameId} "${this.escapeMI(expr)}"`);
      this.reply(m, { result: this.asString(rec.results.value), variablesReference: 0 });
    } catch (err) {
      if (context === 'repl') {
        await this.mi(`interpreter-exec console "${this.escapeMI(expr)}"`);
        this.reply(m, { result: '', variablesReference: 0 });
      } else {
        throw err;
      }
    }
  }

  private async handleDisassemble(m: DAPRequest) {
    const baseRef = String(m.arguments?.memoryReference || '$pc');
    const byteOffset = Number(m.arguments?.offset || 0);
    const insnOffset = Number(m.arguments?.instructionOffset || 0);
    const count = Math.max(1, Number(m.arguments?.instructionCount || 32));

    let baseAddr = Number(baseRef);
    if (!Number.isFinite(baseAddr)) {
      try {
        const pcRec = await this.mi(`data-evaluate-expression "(unsigned int)${this.escapeMI(baseRef)}"`);
        baseAddr = Number(this.asString(pcRec.results.value));
      } catch {
        baseAddr = NaN;
      }
    }
    if (!Number.isFinite(baseAddr)) {
      this.reply(m, { instructions: [] });
      return;
    }

    const targetAddr = Math.max(0, (baseAddr + byteOffset) >>> 0) & ~1;
    const forwardCount = insnOffset > 0 ? insnOffset + count : count;
    const endAddr = (targetAddr + forwardCount * 4) >>> 0;

    const afterChunk = await this.disassembleBounded(targetAddr, endAddr, false);
    const after = afterChunk.insns;

    let before: DAPDisassembledInstruction[] = [];
    if (insnOffset < 0 && targetAddr > 0) {
      const startAddr = Math.max(0, targetAddr - Math.abs(insnOffset) * 4) & ~1;
      let beforeChunk = await this.disassembleBounded(startAddr, targetAddr, true);
      before = beforeChunk.insns;
      // If startAddr landed in unmapped/vector data, GDB omits src_and_asm_line for the whole chunk;
      // re-disassemble from the first function entry inside [startAddr, targetAddr) to restore source lines.
      if (before.length > 0 && !before.some((i) => i.location)) {
        const firstSym = before[0].symbol;
        const codeEntry = before.find((i) => i.symbol && i.symbol !== firstSym);
        if (codeEntry) {
          const codeStart = Number(codeEntry.address);
          if (Number.isFinite(codeStart) && codeStart < targetAddr) {
            const withSrc = await this.disassembleBounded(codeStart, targetAddr, true);
            const prefix = before.filter((i) => Number(i.address) < codeStart);
            before = [...prefix, ...withSrc.insns];
            beforeChunk = { insns: before, trailingPending: withSrc.trailingPending };
          }
        }
      }
      before = before.filter((i) => Number(i.address) < targetAddr);

      // Carry pending multi-line header lines across the before/after boundary at targetAddr.
      const pending = beforeChunk.trailingPending;
      const firstAfter = after[0];
      if (
        pending &&
        firstAfter?.location?.path === pending.path &&
        firstAfter.line !== undefined &&
        pending.startLine < firstAfter.line &&
        firstAfter.line - pending.startLine <= 20
      ) {
        const origLine = firstAfter.line;
        const origEnd = firstAfter.endLine ?? origLine;
        for (const insn of after) {
          if (insn.location?.path !== pending.path || insn.line !== origLine) break;
          insn.line = pending.startLine;
          insn.endLine = origEnd;
        }
      }
    }

    // Guarantee strictly ascending, duplicate-free addresses so VS Code's binary search locates targetAddr accurately.
    const byAddr = new Map<number, DAPDisassembledInstruction>();
    for (const insn of [...before, ...after]) {
      const num = Number(insn.address);
      if (Number.isFinite(num)) byAddr.set(num, insn);
    }
    const allInsns = [...byAddr.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]);

    // Fill any consecutive non-blank lines (e.g. declarations, comments, multi-line statements)
    // omitted between consecutive same-file source groups across GDB or before/after boundaries.
    this.fillMissingSourceLines(allInsns);

    let sliced: DAPDisassembledInstruction[];
    if (insnOffset < 0) {
      const lookbackCount = Math.abs(insnOffset);
      const targetIdx = allInsns.findIndex((i) => Number(i.address) >= targetAddr);
      const anchor = targetIdx >= 0 ? targetIdx : allInsns.length;
      if (anchor < lookbackCount) {
        // VS Code indexes result[-instructionOffset] as memoryReference + offset (R = 0).
        // When near 0x0 with fewer than lookbackCount prior instructions, pad leading slots
        // with address "-1" (ignored by VS Code's list) so R = 0 still lands on targetAddr.
        const padCount = lookbackCount - anchor;
        const pad: DAPDisassembledInstruction[] = Array.from({ length: padCount }, () => ({
          address: '-1',
          instruction: '',
        }));
        sliced = [...pad, ...allInsns.slice(0, Math.max(0, count - padCount))];
      } else {
        const startIdx = anchor - lookbackCount;
        sliced = allInsns.slice(startIdx, startIdx + count);
      }
    } else {
      const startIdx = Math.min(allInsns.length, insnOffset);
      sliced = allInsns.slice(startIdx, startIdx + count);
    }

    this.reply(m, { instructions: sliced });
  }

  private fillMissingSourceLines(insns: DAPDisassembledInstruction[]) {
    const cache = new Map<string, string[] | null>();
    const getLines = (filePath: string): string[] | null => {
      if (!cache.has(filePath)) {
        try {
          cache.set(filePath, fs.readFileSync(filePath, 'utf8').split(/\r?\n/));
        } catch {
          cache.set(filePath, null);
        }
      }
      return cache.get(filePath)!;
    };

    let prevGroupEnd: { path: string; line: number } | undefined;
    for (let idx = 0; idx < insns.length; idx++) {
      const cur = insns[idx];
      if (!cur.location?.path || cur.line === undefined) continue;

      const curPath = cur.location.path;
      const curLine = cur.line;
      const curEnd = cur.endLine ?? curLine;

      if (prevGroupEnd && prevGroupEnd.path === curPath && curLine > prevGroupEnd.line + 1) {
        const lines = getLines(curPath);
        if (lines && curLine - prevGroupEnd.line <= 20) {
          let startLine = curLine;
          for (let l = curLine - 1; l > prevGroupEnd.line; l--) {
            const trimmed = (lines[l - 1] ?? '').trim();
            if (!trimmed || trimmed === '}') break;
            startLine = l;
          }
          if (startLine < curLine) {
            for (let j = idx; j < insns.length; j++) {
              const item = insns[j];
              if (item.location?.path !== curPath || item.line !== curLine) break;
              item.line = startLine;
              item.endLine = curEnd;
            }
          }
        }
      }

      prevGroupEnd = { path: curPath, line: Math.max(curEnd, cur.endLine ?? cur.line) };
      while (
        idx + 1 < insns.length &&
        insns[idx + 1].location?.path === curPath &&
        insns[idx + 1].line === cur.line
      ) {
        idx++;
      }
    }
  }

  private async disassembleBounded(
    startAddr: number,
    endAddr: number,
    alignFromEnd: boolean
  ): Promise<DisassembleChunk> {
    if (endAddr <= startAddr) return { insns: [] };
    try {
      return await this.disassembleRange(startAddr, endAddr);
    } catch (err) {
      if (!alignFromEnd) {
        const msg = err instanceof Error ? err.message : String(err);
        const match = msg.match(/0x[0-9a-fA-F]+/);
        const failAddr = match ? (Number(match[0]) >>> 0) & ~1 : NaN;
        if (Number.isFinite(failAddr) && failAddr > startAddr && failAddr < endAddr) {
          try {
            return await this.disassembleRange(startAddr, failAddr);
          } catch {
            // Fall through to binary search
          }
        }
        let lo = 1;
        let hi = Math.floor((endAddr - startAddr) / 2);
        let best: DisassembleChunk = { insns: [] };
        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2);
          try {
            best = await this.disassembleRange(startAddr, (startAddr + mid * 2) >>> 0);
            lo = mid + 1;
          } catch {
            hi = mid - 1;
          }
        }
        return best;
      }

      let lo = 0;
      let hi = Math.floor((endAddr - startAddr) / 2) - 1;
      let best: DisassembleChunk = { insns: [] };
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        try {
          best = await this.disassembleRange((startAddr + mid * 2) >>> 0, endAddr);
          hi = mid - 1;
        } catch {
          lo = mid + 1;
        }
      }
      return best;
    }
  }

  private async disassembleRange(startAddr: number, endAddr: number): Promise<DisassembleChunk> {
    const startHex = `0x${(startAddr >>> 0).toString(16)}`;
    const endHex = `0x${(endAddr >>> 0).toString(16)}`;
    const rec = await this.mi(`data-disassemble -s "${startHex}" -e "${endHex}" -- 5`);
    const out: DAPDisassembledInstruction[] = [];
    const sourceLinesCache = new Map<string, string[] | null>();

    const readSourceLine = (filePath: string, lineNo: number): string | undefined => {
      if (!sourceLinesCache.has(filePath)) {
        try {
          sourceLinesCache.set(filePath, fs.readFileSync(filePath, 'utf8').split(/\r?\n/));
        } catch {
          sourceLinesCache.set(filePath, null);
        }
      }
      return sourceLinesCache.get(filePath)?.[lineNo - 1];
    };

    const pushInsn = (
      asm: MIObject,
      location?: { name: string; path: string },
      line?: number,
      endLine?: number
    ) => {
      const addr = this.asString(asm.address);
      const inst = this.asString(asm.inst).replace(/\t+/g, ' ').trim();
      if (!addr || !inst) return;
      const opcodes = this.asString(asm.opcodes);
      const instruction = opcodes
        ? `${opcodes.padEnd(MACHINE_CODE_MAX_WIDTH, ' ')}    ${inst}`
        : inst;
      const symbol = this.asString(asm['func-name']) || undefined;
      const entry: DAPDisassembledInstruction = {
        address: addr,
        instruction,
        symbol,
        location,
        line,
      };
      if (endLine !== undefined && line !== undefined && endLine > line) {
        entry.endLine = endLine;
      }
      out.push(entry);
    };

    let pending: { path: string; startLine: number } | undefined;

    for (const entry of this.asArray(rec.results.asm_insns)) {
      const group = this.asObject(entry);
      const src = group?.src_and_asm_line ? this.asObject(group.src_and_asm_line) : undefined;
      if (src) {
        const rawFile = this.asString(src.fullname) || this.asString(src.file);
        const lineNo = Number(this.asString(src.line));
        const filePath = rawFile ? path.resolve(this.root, rawFile) : '';
        const location = filePath ? { name: path.basename(filePath), path: filePath } : undefined;
        const line = Number.isFinite(lineNo) && lineNo > 0 ? lineNo : undefined;
        const asmItems = this.asArray(src.line_asm_insn)
          .map((item) => this.asObject(item))
          .filter((item): item is MIObject => Boolean(item));

        if (asmItems.length === 0) {
          if (filePath && line !== undefined) {
            const text = readSourceLine(filePath, line);
            const trimmed = text?.trim() ?? '';
            // Preserve preceding declarations, comments, and multi-line statement headers
            // that produced no standalone opcodes, while skipping blank lines and lone closing braces.
            const isAttachable = text === undefined || (trimmed.length > 0 && trimmed !== '}');
            if (isAttachable) {
              if (
                !pending ||
                pending.path !== filePath ||
                line < pending.startLine ||
                line - pending.startLine > 20
              ) {
                pending = { path: filePath, startLine: line };
              }
            }
          }
          continue;
        }

        let startLine = line;
        let endLine: number | undefined;
        if (
          pending &&
          filePath &&
          line !== undefined &&
          pending.path === filePath &&
          pending.startLine < line &&
          line - pending.startLine <= 20
        ) {
          startLine = pending.startLine;
          endLine = line;
        }
        pending = undefined;

        for (const asm of asmItems) {
          pushInsn(asm, location, startLine, endLine);
        }
      } else if (group) {
        pending = undefined;
        pushInsn(group);
      }
    }

    return { insns: out, trailingPending: pending };
  }

  getDisassemblyMode(): DisassemblyMode {
    const mode = this.cfg?.disassembly;
    if (mode === false || mode === 'off') return 'off';
    if (mode === 'bottom') return 'bottom';
    return 'side';
  }

  getStopSeq(): number {
    return this.stopSeq;
  }

  markStopSynced(): void {
    if (this.stopNotifyTimer) {
      clearTimeout(this.stopNotifyTimer);
      this.stopNotifyTimer = undefined;
    }
  }

  getSourceLocation(frameId = 0): { path: string; line: number } | undefined {
    return this.frameLocations.get(frameId) ?? this.frameLocations.values().next().value;
  }

  private stop(reason: string) {
    this.status = 'Stopped';
    this.stopSeq++;
    this.frameLocations.clear();
    if (this.stopNotifyTimer) clearTimeout(this.stopNotifyTimer);
    const seq = this.stopSeq;
    void this.refreshPeripheralViews();
    this.sendEvent('stopped', { reason, threadId: 1, allThreadsStopped: true });
    // Defer pane sync briefly so VS Code's stackTrace supplies instructionPointerReference
    // before DisassemblyView initializes and centers at 50%; handleStackTrace cancels this immediately.
    this.stopNotifyTimer = setTimeout(() => {
      this.stopNotifyTimer = undefined;
      if (!this.terminated && this.status === 'Stopped' && this.stopSeq === seq) {
        this.onStopped?.();
      }
    }, 50);
    this.stopNotifyTimer.unref?.();
  }

  private end() {
    if (this.terminated) return;
    this.terminated = true;
    this.globalSymbols = undefined;
    if (this.stopNotifyTimer) {
      clearTimeout(this.stopNotifyTimer);
      this.stopNotifyTimer = undefined;
    }
    this.frameLocations.clear();
    this.stopQmpLedMonitor();
    this.rejectAllPending(new Error('Debug session terminated'));
    if (this.gdb?.pid) treeKill(this.gdb.pid, 'SIGTERM', () => undefined);
    if (this.qemu?.pid) treeKill(this.qemu.pid, 'SIGTERM', () => undefined);
    this.gdb = undefined;
    this.qemu = undefined;
    this.status = 'Disconnected';
    this.views?.clearSession();
    this.onTerminated?.();
    this.sendEvent('terminated');
  }

  private findFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.unref();
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const port = addr && typeof addr === 'object' ? addr.port : 0;
        srv.close(() => (port ? resolve(port) : reject(new Error('No free port'))));
      });
    });
  }

  private startQmpLedMonitor(port: number) {
    if (!this.views || this.terminated) return;
    const rawAddr = this.cfg.ledRegister || '0x40028000';
    const addrNum = Number(rawAddr);
    if (!Number.isFinite(addrNum)) return;
    const addrHex = `0x${(addrNum >>> 0).toString(16)}`;

    const sock = net.createConnection({ host: '127.0.0.1', port });
    this.qmpSocket = sock;
    let buf = '';
    let capSent = false;
    let ready = false;
    let inFlight = false;
    let qmpId = 2;

    sock.on('data', (chunk) => {
      buf += chunk.toString();
      for (; ;) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.QMP && !capSent) {
          capSent = true;
          sock.write(JSON.stringify({ execute: 'qmp_capabilities', id: 1 }) + '\n');
        } else if (msg.id === 1 && !ready) {
          ready = true;
          this.qmpTimer = setInterval(() => {
            if (this.terminated || sock.destroyed || inFlight) return;
            inFlight = true;
            sock.write(
              JSON.stringify({
                execute: 'human-monitor-command',
                arguments: { 'command-line': `xp /1wx ${addrHex}` },
                id: qmpId++,
              }) + '\n'
            );
          }, 60);
        } else if (typeof msg.id === 'number' && msg.id >= 2) {
          inFlight = false;
          if (typeof msg.return === 'string') {
            const match = msg.return.match(/:\s*0x([0-9a-fA-F]+)/);
            if (match) {
              const val = parseInt(match[1], 16) >>> 0;
              if (val !== this.lastLedValue) {
                this.lastLedValue = val;
                this.views?.setLeds({ address: rawAddr, rawValue: val });
              }
            }
          }
        }
      }
    });

    sock.on('error', () => this.stopQmpLedMonitor());
    sock.on('close', () => this.stopQmpLedMonitor());
  }

  private stopQmpLedMonitor() {
    if (this.qmpTimer) {
      clearInterval(this.qmpTimer);
      this.qmpTimer = undefined;
    }
    if (this.qmpSocket) {
      this.qmpSocket.destroy();
      this.qmpSocket = undefined;
    }
    this.lastLedValue = undefined;
  }

  private escapeMI(s: string): string {
    return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  private asString(v: MIValue | undefined): string {
    return typeof v === 'string' ? v : '';
  }

  private asObject(v: MIValue | undefined): MIObject | undefined {
    return v && typeof v === 'object' && !Array.isArray(v) ? v : undefined;
  }

  private asArray(v: MIValue | undefined): MIValue[] {
    return Array.isArray(v) ? v : [];
  }
}

function isCharType(rawType?: string): boolean {
  if (!rawType) return false;
  const t = rawType.replace(/\b(const|volatile|restrict)\b/g, ' ').replace(/\s+/g, ' ').trim();
  return /^char(?:\s*(?:\*|\[[^\]]*\]))*$/.test(t);
}

function isCharArrayType(rawType?: string): boolean {
  if (!rawType) return false;
  const t = rawType.replace(/\b(const|volatile|restrict)\b/g, ' ').replace(/\s+/g, ' ').trim();
  return /^char\s*\[[^\]]*\]$/.test(t);
}

function isPointerType(rawType?: string): boolean {
  if (!rawType) return false;
  const t = rawType.replace(/\b(const|volatile|restrict)\b/g, ' ').replace(/\s+/g, ' ').trim();
  return /\*$/.test(t) || /\(\*\)/.test(t);
}

function normalizeVariableValue(rawValue: string, rawType?: string): string {
  let val = rawValue.trim();
  if (!isCharType(rawType)) {
    val = val.replace(/^(-?\d+|0x[0-9a-fA-F]+)\s+'(?:\\.|[^'])*'$/, '$1');
    val = val.replace(/\s+"(?:\\.|[^"])*"$/, '');
  }
  return val;
}

function stripCCommentsAndLiterals(src: string): string {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      out += '  ';
      i += 2;
      while (i < src.length && src[i] !== '\n') {
        out += ' ';
        i++;
      }
    } else if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < src.length) {
        out += '  ';
        i += 2;
      }
    } else if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ' ';
      i++;
      while (i < src.length && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < src.length) {
          out += src[i + 1] === '\n' ? '\n' : '  ';
          i += 2;
        } else {
          out += src[i] === '\n' ? '\n' : ' ';
          i++;
        }
      }
      if (i < src.length) {
        out += ' ';
        i++;
      }
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

function extractFunctionIdentifiers(filePath: string, targetLine: number): Set<string> {
  const result = new Set<string>();
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return result;
  }

  const stripped = stripCCommentsAndLiterals(raw);
  let depth = 0;
  let line = 1;
  let stmtStartLine = 1;
  let stmtStartOffset = 0;
  let seenTopToken = false;
  let inPreproc = false;
  let openStartLine = 1;
  let openStartOffset = 0;
  let funcSlice = '';

  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '\n') {
      line++;
      inPreproc = false;
      continue;
    }
    if (inPreproc) continue;
    if (depth === 0 && ch === '#' && (i === 0 || stripped[i - 1] === '\n' || /^\s+$/.test(stripped.slice(stmtStartOffset, i)))) {
      inPreproc = true;
      seenTopToken = false;
      continue;
    }

    if (depth === 0) {
      if (!seenTopToken && !/\s/.test(ch)) {
        seenTopToken = true;
        stmtStartLine = line;
        stmtStartOffset = i;
      }
      if (ch === ';') {
        seenTopToken = false;
        stmtStartLine = line;
        stmtStartOffset = i + 1;
      } else if (ch === '{') {
        openStartLine = stmtStartLine;
        openStartOffset = stmtStartOffset;
        depth = 1;
      }
    } else {
      if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          if (openStartLine <= targetLine && targetLine <= line) {
            funcSlice = stripped.slice(openStartOffset, i + 1);
            break;
          }
          seenTopToken = false;
          stmtStartLine = line;
          stmtStartOffset = i + 1;
        }
      }
    }
  }

  if (!funcSlice && depth > 0 && openStartLine <= targetLine) {
    funcSlice = stripped.slice(openStartOffset);
  }
  if (!funcSlice) return result;

  const re = /(?:\.|->)\s*[A-Za-z_][A-Za-z0-9_]*|\b([A-Za-z_][A-Za-z0-9_]*)\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(funcSlice)) !== null) {
    if (m[1]) result.add(m[1]);
  }
  return result;
}
