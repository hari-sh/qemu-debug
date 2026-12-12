import * as crypto from 'crypto';
import * as vscode from 'vscode';

export interface RegisterEntry {
  name: string;
  value: string;
}

export interface LedState {
  address: string;
  rawValue?: number;
}

export interface VariableEntry {
  name: string;
  value: string;
  scope: 'local' | 'global';
  funcName?: string;
  type?: string;
  expr?: string;
  children?: VariableEntry[];
}

export interface DebugViewSink {
  setRegisters(registers: RegisterEntry[]): void;
  setVariables(variables: VariableEntry[]): void;
  setLeds(leds: LedState): void;
  setMemoryLayout(rows?: number, columns?: number): void;
  setMemoryHex(address: string, hexBytes: string): void;
  setMemoryError(address: string, error: string): void;
  getMemoryRequest(): { address: string; byteCount: number; followRegister?: string };
  clearSession(): void;
}

export interface ViewActionHandler {
  onWriteRegister(name: string, value: string): Promise<void>;
  onWriteVariable(name: string, value: string): Promise<void>;
  onReadMemory(address: string): Promise<void>;
  onFollowRegister(register?: string): Promise<void>;
  onWriteMemory(address: string, value: string): Promise<void>;
}

const DEFAULT_MEMORY_ADDRESS = '0x00000000';
const DEFAULT_MEMORY_ROWS = 10;
const DEFAULT_MEMORY_COLUMNS = 2;
const FOLLOW_REGISTERS = [
  'sp', 'pc', 'lr', 'msp', 'psp',
  'r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8', 'r9', 'r10', 'r11', 'r12',
] as const;

const REGISTER_DISPLAY_NAMES: Record<string, string> = {
  control: 'ctrl',
  primask: 'pmask',
  faultmask: 'fmask',
  basepri: 'bpri',
};

const LED_PALETTE = [
  { name: 'Red', color: '#ff4d4f' },
  { name: 'Blue', color: '#3b82f6' },
  { name: 'Green', color: '#22c55e' },
  { name: 'Amber', color: '#f59e0b' },
  { name: 'Cyan', color: '#06b6d4' },
  { name: 'Purple', color: '#a855f7' },
  { name: 'Pink', color: '#ec4899' },
  { name: 'Lime', color: '#84cc16' },
];

const BULK_COPY_SCRIPT = `
  document.addEventListener('copy', (e) => {
    const active = document.activeElement;
    if (active && active.tagName === 'INPUT') return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    if (!range.intersectsNode(root)) return;
    const rows = Array.from(root.querySelectorAll('.row')).filter((r) => range.intersectsNode(r));
    if (rows.length <= 1 && range.startContainer === range.endContainer) return;
    const lines = [];
    for (const r of rows) {
      const parts = [];
      for (const child of r.querySelectorAll('.name, .value, .addr, .val')) {
        if (!range.intersectsNode(child)) continue;
        let text = child.textContent || '';
        if (child.classList.contains('name') || child.classList.contains('addr')) text += ':';
        parts.push(text);
      }
      if (parts.length) lines.push(parts.join('  '));
    }
    if (lines.length && e.clipboardData) {
      e.clipboardData.setData('text/plain', lines.join('\\n'));
      e.preventDefault();
    }
  });
`;

/**
 * Webview view rendering CPU registers styled like VS Code Variables with inline editing.
 */
export class QemuRegistersViewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private registers: RegisterEntry[] = [];
  private error?: string;

  constructor(private readonly getHandler: () => ViewActionHandler | undefined) {}

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.renderHtml();
    webviewView.webview.onDidReceiveMessage(async (msg) => {
      if (!msg) return;
      if (msg.type === 'ready') {
        this.postState();
        return;
      }
      if (msg.type !== 'writeRegister') return;
      const handler = this.getHandler();
      if (!handler) {
        this.setError('Start debugging and pause target to edit registers.');
        return;
      }
      try {
        this.error = undefined;
        await handler.onWriteRegister(String(msg.name), String(msg.value));
      } catch (err) {
        this.setError(err instanceof Error ? err.message : String(err));
      }
    });
    webviewView.onDidDispose(() => {
      if (this.view === webviewView) this.view = undefined;
    });
    this.postState();
  }

  update(registers: RegisterEntry[]) {
    this.registers = registers;
    this.error = undefined;
    this.postState();
  }

  setError(error: string) {
    this.error = error;
    this.postState();
  }

  private postState() {
    void this.view?.webview.postMessage({
      type: 'state',
      registers: this.registers.map((r) => ({
        name: r.name,
        label: REGISTER_DISPLAY_NAMES[r.name] || r.name,
        value: formatHexWord(r.value),
      })),
      error: this.error,
    });
  }

  private renderHtml(): string {
    const nonce = crypto.randomBytes(16).toString('hex');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      color: var(--vscode-foreground);
      font-family: var(--vscode-font-family);
      font-size: 13px;
    }
    .error {
      display: none;
      margin: 4px 8px;
      padding: 4px 8px;
      border-radius: 3px;
      font-size: 11px;
      color: var(--vscode-errorForeground);
      background: var(--vscode-inputValidation-errorBackground, rgba(255, 77, 79, 0.12));
      border: 1px solid var(--vscode-inputValidation-errorBorder, #f14c4c);
    }
    .error.visible { display: block; }
    .empty {
      grid-column: 1 / -1;
      padding: 8px 8px;
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
    }
    .list {
      display: grid;
      grid-template-columns: repeat(3, minmax(max-content, 1fr));
      align-items: start;
      column-gap: 6px;
      padding: 2px 6px;
      overflow-x: auto;
      user-select: text;
    }
    .col {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    .row {
      display: flex;
      align-items: center;
      height: 22px;
      padding: 0 6px;
      gap: 4px;
      min-width: 0;
      border-radius: 2px;
      cursor: text;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11.5px;
    }
    .row:hover {
      background: var(--vscode-list-hoverBackground);
    }
    .name {
      color: var(--vscode-debugTokenExpression-name, #9cdcfe);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .name::after {
      content: ':';
      color: var(--vscode-foreground);
    }
    .value {
      color: var(--vscode-debugTokenExpression-number, #b5cea8);
      cursor: text;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      padding: 1px 3px;
      border-radius: 2px;
    }
    .value:hover {
      background: var(--vscode-editor-selectionBackground, rgba(128, 128, 128, 0.2));
    }
    .edit-input {
      flex: 1;
      min-width: 0;
      height: 19px;
      padding: 0 4px;
      border: 1px solid var(--vscode-focusBorder, #007fd4);
      border-radius: 2px;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11.5px;
      outline: none;
    }
  </style>
</head>
<body>
  <div id="error" class="error"></div>
  <div id="root" class="list"></div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const root = document.getElementById('root');
    const errEl = document.getElementById('error');
    let current = [];
    let editingName = null;

    function buildRow(reg) {
      const displayName = reg.label || reg.name;
      const row = document.createElement('div');
      row.className = 'row';
      const parsed = parseInt(reg.value, 16);
      row.title = Number.isNaN(parsed)
        ? reg.name + ': ' + reg.value
        : reg.name + ': ' + reg.value + ' (' + (parsed >>> 0) + ') — click value to edit';

      const nameEl = document.createElement('span');
      nameEl.className = 'name';
      nameEl.textContent = displayName;
      row.appendChild(nameEl);

      if (editingName === reg.name) {
        const input = document.createElement('input');
        input.className = 'edit-input';
        input.value = reg.value;
        let finished = false;
        const commit = () => {
          if (finished) return;
          finished = true;
          const val = input.value.trim();
          editingName = null;
          if (val && val !== reg.value) {
            vscode.postMessage({ type: 'writeRegister', name: reg.name, value: val });
          }
          render();
        };
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            commit();
          } else if (e.key === 'Escape') {
            finished = true;
            editingName = null;
            render();
          }
        });
        input.addEventListener('blur', commit);
        row.appendChild(input);
        setTimeout(() => { input.focus(); input.select(); }, 0);
      } else {
        const valEl = document.createElement('span');
        valEl.className = 'value';
        valEl.textContent = reg.value;
        valEl.addEventListener('click', () => {
          const sel = window.getSelection();
          if (sel && sel.toString().length > 0) return;
          editingName = reg.name;
          render();
        });
        row.appendChild(valEl);
      }
      return row;
    }

    function render() {
      if (!current.length) {
        root.innerHTML = '<div class="empty">Start debugging and pause target to view registers.</div>';
        return;
      }
      root.innerHTML = '';
      const base = Math.floor(current.length / 3);
      const rem = current.length % 3;
      let offset = 0;
      for (let c = 0; c < 3; c++) {
        const count = base + (c < rem ? 1 : 0);
        const colEl = document.createElement('div');
        colEl.className = 'col';
        for (let i = 0; i < count; i++) {
          colEl.appendChild(buildRow(current[offset + i]));
        }
        offset += count;
        root.appendChild(colEl);
      }
    }

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || msg.type !== 'state') return;
      if (msg.error) {
        errEl.textContent = msg.error;
        errEl.classList.add('visible');
      } else {
        errEl.classList.remove('visible');
      }
      current = Array.isArray(msg.registers) ? msg.registers : [];
      if (!editingName) render();
    });

    ${BULK_COPY_SCRIPT}
    vscode.postMessage({ type: 'ready' });
    render();
  </script>
</body>
</html>`;
  }
}

interface MemoryWord {
  address: string;
  wordHex: string;
}

interface MemoryRow {
  address: string;
  words: MemoryWord[];
}

/**
 * Webview view rendering configurable rows and 4-byte word columns (default 10 rows x 2 columns) with inline editing.
 */
export class QemuMemoryViewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private manualAddress = DEFAULT_MEMORY_ADDRESS;
  private address = DEFAULT_MEMORY_ADDRESS;
  private followRegister?: string;
  private rowCount = DEFAULT_MEMORY_ROWS;
  private columns = DEFAULT_MEMORY_COLUMNS;
  private rows: MemoryRow[] = [];
  private error?: string;

  constructor(private readonly getHandler: () => ViewActionHandler | undefined) {}

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.renderHtml();
    webviewView.webview.onDidReceiveMessage(async (msg) => {
      if (!msg) return;
      if (msg.type === 'ready') {
        this.postState();
        return;
      }
      const handler = this.getHandler();
      if (msg.type === 'readMemory') {
        await this.readAddress(String(msg.address || DEFAULT_MEMORY_ADDRESS));
      } else if (msg.type === 'followRegister') {
        await this.setFollowRegister(String(msg.register ?? ''));
      } else if (msg.type === 'writeMemory') {
        if (!handler) {
          this.setError('Start debugging and pause target to edit memory.');
          return;
        }
        try {
          this.error = undefined;
          await handler.onWriteMemory(String(msg.address), String(msg.value));
        } catch (err) {
          this.setError(err instanceof Error ? err.message : String(err));
        }
      }
    });
    webviewView.onDidDispose(() => {
      if (this.view === webviewView) this.view = undefined;
    });
    this.postState();
  }

  async readAddress(rawAddress: string): Promise<void> {
    const addr = normalizeAddress(String(rawAddress || DEFAULT_MEMORY_ADDRESS));
    if (!addr) {
      this.setError(`Invalid address: ${rawAddress}`);
      return;
    }
    this.followRegister = undefined;
    this.manualAddress = addr;
    this.address = addr;
    this.error = undefined;
    const handler = this.getHandler();
    if (!handler) {
      this.rows = [];
      this.postState();
      return;
    }
    this.postState();
    try {
      await handler.onReadMemory(addr);
    } catch (err) {
      this.setError(err instanceof Error ? err.message : String(err));
    }
  }

  async setFollowRegister(rawRegister: string): Promise<void> {
    const reg = rawRegister.trim().toLowerCase();
    if (!reg) {
      this.followRegister = undefined;
      this.address = this.manualAddress;
      this.error = undefined;
      const handler = this.getHandler();
      if (!handler) {
        this.rows = [];
        this.postState();
        return;
      }
      this.postState();
      try {
        await handler.onReadMemory(this.address);
      } catch (err) {
        this.setError(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (!(FOLLOW_REGISTERS as readonly string[]).includes(reg)) {
      this.setError(`Unsupported register: ${rawRegister}`);
      return;
    }
    this.followRegister = reg;
    this.error = undefined;
    const handler = this.getHandler();
    if (!handler) {
      this.rows = [];
      this.postState();
      return;
    }
    this.postState();
    try {
      await handler.onFollowRegister(reg);
    } catch (err) {
      this.setError(err instanceof Error ? err.message : String(err));
    }
  }

  setLayout(rows?: number, columns?: number) {
    this.rowCount = toPositiveInt(rows, DEFAULT_MEMORY_ROWS);
    this.columns = toPositiveInt(columns, DEFAULT_MEMORY_COLUMNS);
    this.postState();
  }

  getRequest(): { address: string; byteCount: number; followRegister?: string } {
    return {
      address: this.address,
      byteCount: this.rowCount * this.columns * 4,
      followRegister: this.followRegister,
    };
  }

  setMemoryHex(address: string, hexBytes: string) {
    this.address = address;
    if (!this.followRegister) {
      this.manualAddress = address;
    }
    this.error = undefined;
    this.rows = formatMemoryRows(address, hexBytes, this.columns);
    this.postState();
  }

  setError(error: string) {
    this.error = error;
    this.postState();
  }

  clear() {
    this.rows = [];
    this.rowCount = DEFAULT_MEMORY_ROWS;
    this.columns = DEFAULT_MEMORY_COLUMNS;
    this.error = undefined;
    this.postState();
  }

  private postState() {
    void this.view?.webview.postMessage({
      type: 'state',
      address: this.address,
      followRegister: this.followRegister ?? '',
      rows: this.rows,
      rowCount: this.rowCount,
      columns: this.columns,
      error: this.error,
    });
  }

  private renderHtml(): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    const regOptions = FOLLOW_REGISTERS
      .map((r) => `<option value="${r}">${r.toUpperCase()}</option>`)
      .join('');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      color: var(--vscode-foreground);
      font-family: var(--vscode-font-family);
      font-size: 12px;
    }
    .bar {
      display: flex;
      flex-wrap: nowrap;
      align-items: center;
      gap: 4px;
      padding: 4px 8px;
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.2));
    }
    .mode-select {
      user-select: none;
      flex-shrink: 0;
      height: 22px;
      padding: 0 4px;
      border: 1px solid var(--vscode-dropdown-border, transparent);
      border-radius: 2px;
      background: var(--vscode-dropdown-background);
      color: var(--vscode-dropdown-foreground);
      font-family: var(--vscode-font-family);
      font-size: 11px;
      outline: none;
      cursor: pointer;
    }
    .mode-select:focus {
      border-color: var(--vscode-focusBorder, #007fd4);
    }
    .addr-input {
      flex: 1;
      min-width: 0;
      height: 22px;
      padding: 0 6px;
      border: 1px solid var(--vscode-input-border, transparent);
      border-radius: 2px;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px;
      outline: none;
    }
    .addr-input:focus {
      border-color: var(--vscode-focusBorder, #007fd4);
    }
    .go-btn {
      user-select: none;
      flex-shrink: 0;
      height: 22px;
      padding: 0 8px;
      border: none;
      border-radius: 2px;
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      font-size: 11px;
      cursor: pointer;
    }
    .go-btn:hover {
      background: var(--vscode-button-hoverBackground);
    }
    .error {
      display: none;
      margin: 4px 10px;
      padding: 4px 8px;
      border-radius: 3px;
      font-size: 11px;
      color: var(--vscode-errorForeground);
      background: var(--vscode-inputValidation-errorBackground, rgba(255, 77, 79, 0.12));
      border: 1px solid var(--vscode-inputValidation-errorBorder, #f14c4c);
    }
    .error.visible { display: block; }
    .empty {
      padding: 8px 12px;
      color: var(--vscode-descriptionForeground);
    }
    .list {
      padding: 2px 0;
      overflow-x: auto;
      user-select: text;
    }
    .row {
      display: flex;
      align-items: center;
      height: 22px;
      padding: 0 8px;
      gap: 6px;
      cursor: text;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11.5px;
    }
    .row:hover {
      background: var(--vscode-list-hoverBackground);
    }
    .addr {
      color: var(--vscode-debugTokenExpression-name, #9cdcfe);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .addr::after {
      content: ':';
      color: var(--vscode-foreground);
    }
    .words {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 6px;
      flex: 1;
      min-width: 0;
    }
    .val {
      color: var(--vscode-debugTokenExpression-number, #b5cea8);
      cursor: text;
      padding: 1px 3px;
      border-radius: 2px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .val:hover {
      background: var(--vscode-editor-selectionBackground, rgba(128, 128, 128, 0.2));
    }
    .edit-input {
      width: 100%;
      min-width: 0;
      height: 19px;
      padding: 0 4px;
      border: 1px solid var(--vscode-focusBorder, #007fd4);
      border-radius: 2px;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11.5px;
      outline: none;
    }
  </style>
</head>
<body>
  <div class="bar">
    <select id="modeSelect" class="mode-select" title="Follow register or use custom address">
      <option value="">Addr</option>
      ${regOptions}
    </select>
    <input id="addrInput" class="addr-input" type="text" value="${DEFAULT_MEMORY_ADDRESS}" placeholder="0x00000000" title="Start address (shows 10 rows of 8 bytes)" />
    <button id="goBtn" class="go-btn">Read</button>
  </div>
  <div id="error" class="error"></div>
  <div id="root" class="list"></div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const modeSelect = document.getElementById('modeSelect');
    const addrInput = document.getElementById('addrInput');
    const goBtn = document.getElementById('goBtn');
    const root = document.getElementById('root');
    const errEl = document.getElementById('error');
    let currentRows = [];
    let currentColumns = ${DEFAULT_MEMORY_COLUMNS};
    let currentFollow = '';
    let lastStateAddr = '${DEFAULT_MEMORY_ADDRESS}';
    let editingAddr = null;

    function submitAddress() {
      const addr = addrInput.value.trim() || '${DEFAULT_MEMORY_ADDRESS}';
      if (currentFollow && addr.toLowerCase() === lastStateAddr.toLowerCase()) {
        vscode.postMessage({ type: 'followRegister', register: currentFollow });
        return;
      }
      modeSelect.value = '';
      vscode.postMessage({ type: 'readMemory', address: addr });
    }

    modeSelect.addEventListener('change', () => {
      vscode.postMessage({ type: 'followRegister', register: modeSelect.value });
    });
    goBtn.addEventListener('click', submitAddress);
    addrInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        modeSelect.value = '';
        vscode.postMessage({ type: 'readMemory', address: addrInput.value.trim() || '${DEFAULT_MEMORY_ADDRESS}' });
      }
    });

    function render() {
      if (!currentRows.length) {
        root.innerHTML = '<div class="empty">Start debugging and pause target to view memory.</div>';
        return;
      }
      root.innerHTML = '';
      for (const rowData of currentRows) {
        const row = document.createElement('div');
        row.className = 'row';

        const addrEl = document.createElement('span');
        addrEl.className = 'addr';
        addrEl.textContent = rowData.address;
        row.appendChild(addrEl);

        const wordsEl = document.createElement('div');
        wordsEl.className = 'words';
        wordsEl.style.gridTemplateColumns = currentColumns <= 2
          ? 'repeat(' + currentColumns + ', minmax(0, 1fr))'
          : 'repeat(' + currentColumns + ', minmax(max-content, 1fr))';

        for (const word of rowData.words) {
          if (editingAddr === word.address) {
            const input = document.createElement('input');
            input.className = 'edit-input';
            input.value = word.wordHex;
            let finished = false;
            const commit = () => {
              if (finished) return;
              finished = true;
              const val = input.value.trim();
              editingAddr = null;
              if (val && val !== word.wordHex) {
                vscode.postMessage({ type: 'writeMemory', address: word.address, value: val });
              }
              render();
            };
            input.addEventListener('keydown', (e) => {
              if (e.key === 'Enter') {
                commit();
              } else if (e.key === 'Escape') {
                finished = true;
                editingAddr = null;
                render();
              }
            });
            input.addEventListener('blur', commit);
            wordsEl.appendChild(input);
            setTimeout(() => { input.focus(); input.select(); }, 0);
          } else {
            const valEl = document.createElement('span');
            valEl.className = 'val';
            valEl.textContent = word.wordHex;
            valEl.title = word.address + ': ' + word.wordHex + ' — click to edit';
            valEl.addEventListener('click', () => {
              const sel = window.getSelection();
              if (sel && sel.toString().length > 0) return;
              editingAddr = word.address;
              render();
            });
            wordsEl.appendChild(valEl);
          }
        }
        row.appendChild(wordsEl);
        root.appendChild(row);
      }
    }

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'leds') {
        ledStrip.classList.toggle('active', Boolean(msg.active));
        const val = typeof msg.rawValue === 'number' ? (msg.rawValue >>> 0) : null;
        for (const el of leds) {
          const idx = Number(el.dataset.index);
          const name = el.dataset.name;
          const on = val !== null && ((val & (1 << idx)) !== 0);
          el.classList.toggle('on', on);
          el.title = 'LED ' + idx + ' (' + name + '): ' + (on ? 'ON' : 'OFF');
        }
        return;
      }
      if (msg.type !== 'state') return;
      currentFollow = msg.followRegister || '';
      if (document.activeElement !== modeSelect) {
        modeSelect.value = currentFollow;
      }
      if (msg.address) {
        lastStateAddr = msg.address;
        if (document.activeElement !== addrInput) {
          addrInput.value = msg.address;
        }
      }
      if (msg.error) {
        errEl.textContent = msg.error;
        errEl.classList.add('visible');
      } else {
        errEl.classList.remove('visible');
      }
      if (msg.columns) currentColumns = msg.columns;
      if (msg.rowCount && msg.columns) {
        addrInput.title = 'Start address (shows ' + msg.rowCount + ' rows of ' + (msg.columns * 4) + ' bytes)';
      }
      currentRows = Array.isArray(msg.rows) ? msg.rows : [];
      if (!editingAddr) render();
    });

    ${BULK_COPY_SCRIPT}
    vscode.postMessage({ type: 'ready' });
    render();
  </script>
</body>
</html>`;
  }
}

/**
 * Webview view rendering local variables and function-accessed globals with
 * drag-copy support and per-variable Hex/Decimal toggling on name click.
 */
export class QemuVariablesViewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private variables: VariableEntry[] = [];
  private decimalKeys = new Set<string>();
  private expandOverrides = new Map<string, boolean>();
  private hasSession = false;
  private ledsRaw?: number;
  private ledsActive = false;
  private error?: string;

  constructor(private readonly getHandler: () => ViewActionHandler | undefined) {}

  resolveWebviewView(webviewView: vscode.WebviewView) {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = this.renderHtml();
    webviewView.webview.onDidReceiveMessage(async (msg) => {
      if (!msg) return;
      if (msg.type === 'ready') {
        this.postState();
      } else if (msg.type === 'toggleBase' && typeof msg.key === 'string') {
        if (this.decimalKeys.has(msg.key)) {
          this.decimalKeys.delete(msg.key);
        } else {
          this.decimalKeys.add(msg.key);
        }
        this.postState();
      } else if (msg.type === 'toggleExpand' && typeof msg.key === 'string') {
        const current = typeof msg.expanded === 'boolean' ? msg.expanded : true;
        this.expandOverrides.set(msg.key, !current);
        this.postState();
      } else if (msg.type === 'writeVariable' && typeof msg.name === 'string') {
        const handler = this.getHandler();
        if (!handler) {
          this.setError('Start debugging and pause target to edit variables.');
          return;
        }
        try {
          this.error = undefined;
          await handler.onWriteVariable(String(msg.name), String(msg.value ?? ''));
        } catch (err) {
          this.setError(err instanceof Error ? err.message : String(err));
        }
      }
    });
    webviewView.onDidDispose(() => {
      if (this.view === webviewView) this.view = undefined;
    });
    this.postState();
  }

  update(variables: VariableEntry[]) {
    this.hasSession = true;
    this.variables = variables;
    this.error = undefined;
    this.postState();
  }

  clear() {
    this.hasSession = false;
    this.variables = [];
    this.decimalKeys.clear();
    this.expandOverrides.clear();
    this.ledsRaw = undefined;
    this.ledsActive = false;
    this.error = undefined;
    this.postState();
  }

  updateLeds(rawValue?: number, active = true) {
    this.ledsRaw = rawValue;
    this.ledsActive = active;
    this.postLeds();
  }

  setError(error: string) {
    this.error = error;
    this.postState();
  }

  private postState() {
    const flat: Array<{
      key: string;
      name: string;
      editExpr: string;
      scope: 'local' | 'global';
      type?: string;
      value: string;
      editValue: string;
      depth: number;
      hasChildren: boolean;
      expanded: boolean;
      toggleable: boolean;
      isDecimal: boolean;
      editable: boolean;
    }> = [];

    const visit = (entries: VariableEntry[], parentPath: string, depth: number) => {
      for (const v of entries) {
        const nodePath = parentPath ? `${parentPath}.${v.name}` : `${v.funcName || ''}:${v.scope}:${v.name}`;
        const children = v.children || [];
        const hasChildren = children.length > 0;
        const isLargeArray = Boolean(v.type && /\[\d*\]/.test(v.type)) && children.length > 16;
        const defaultExpanded = hasChildren && !isLargeArray;
        const expanded = this.expandOverrides.has(nodePath)
          ? this.expandOverrides.get(nodePath)!
          : defaultExpanded;

        const formatted = hasChildren ? undefined : formatNumericVariable(v.value, v.type);
        const toggleable = Boolean(formatted);
        const isDecimal = toggleable && this.decimalKeys.has(nodePath);
        const displayValue = formatted ? (isDecimal ? formatted.dec : formatted.hex) : v.value;
        const editable =
          !hasChildren &&
          !v.value.trim().startsWith('{') &&
          !v.value.trim().startsWith('[') &&
          v.name !== '...';

        flat.push({
          key: nodePath,
          name: v.name,
          editExpr: v.expr || v.name,
          scope: v.scope,
          type: v.type,
          value: displayValue,
          editValue: formatEditableVariableValue(displayValue),
          depth,
          hasChildren,
          expanded,
          toggleable,
          isDecimal,
          editable,
        });

        if (hasChildren && expanded) {
          visit(children, nodePath, depth + 1);
        }
      }
    };

    visit(this.variables, '', 0);

    void this.view?.webview.postMessage({
      type: 'state',
      hasSession: this.hasSession,
      error: this.error,
      variables: flat,
    });
    this.postLeds();
  }

  private postLeds() {
    void this.view?.webview.postMessage({
      type: 'leds',
      active: this.ledsActive,
      rawValue: this.ledsRaw,
    });
  }

  private renderHtml(): string {
    const nonce = crypto.randomBytes(16).toString('hex');
    const ledsHtml = LED_PALETTE.map((led, i) => {
      const isOn = this.ledsRaw !== undefined && ((this.ledsRaw >>> 0) & (1 << i)) !== 0;
      const cls = isOn ? 'led on' : 'led';
      const title = `LED ${i} (${led.name}): ${isOn ? 'ON' : 'OFF'}`;
      return `<span class="${cls}" data-index="${i}" data-name="${led.name}" style="--led:${led.color}" title="${title}"></span>`;
    }).join('');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      color: var(--vscode-foreground);
      font-family: var(--vscode-font-family);
      font-size: 13px;
    }
    .led-strip {
      user-select: none;
      display: none;
      position: sticky;
      top: 0;
      z-index: 1;
      align-items: center;
      justify-content: space-between;
      flex-wrap: nowrap;
      gap: 6px;
      height: 26px;
      padding: 0 14px;
      background: var(--vscode-sideBar-background);
      border-bottom: 1px solid var(--vscode-sideBarSectionHeader-border, rgba(128, 128, 128, 0.2));
    }
    .led-strip.active {
      display: flex;
    }
    .led {
      width: 13px;
      height: 13px;
      min-width: 10px;
      aspect-ratio: 1;
      border-radius: 50%;
      background: color-mix(in srgb, var(--led) 15%, transparent);
      border: 1.5px solid color-mix(in srgb, var(--led) 45%, transparent);
      transition: background 100ms ease, border-color 100ms ease;
    }
    .led.on {
      background: var(--led);
      border-color: var(--led);
      box-shadow: none;
    }
    .error {
      display: none;
      margin: 4px 8px;
      padding: 4px 8px;
      border-radius: 3px;
      font-size: 11px;
      color: var(--vscode-errorForeground);
      background: var(--vscode-inputValidation-errorBackground, rgba(255, 77, 79, 0.12));
      border: 1px solid var(--vscode-inputValidation-errorBorder, #f14c4c);
    }
    .error.visible { display: block; }
    .empty {
      padding: 8px 12px;
      color: var(--vscode-descriptionForeground);
      font-size: 12px;
    }
    .list {
      padding: 2px 6px;
      overflow-x: auto;
      user-select: text;
    }
    .row {
      display: flex;
      align-items: center;
      height: 22px;
      padding: 0 6px;
      gap: 6px;
      min-width: 0;
      border-radius: 2px;
      cursor: text;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11.5px;
    }
    .row:hover {
      background: var(--vscode-list-hoverBackground);
    }
    .name {
      color: var(--vscode-debugTokenExpression-name, #9cdcfe);
      white-space: nowrap;
      flex-shrink: 0;
    }
    .twisty {
      width: 12px;
      text-align: center;
      flex-shrink: 0;
      color: var(--vscode-descriptionForeground);
      user-select: none;
    }
    .twisty.expandable {
      cursor: pointer;
    }
    .twisty.expandable:hover {
      color: var(--vscode-foreground);
    }
    .name.toggleable,
    .name.expandable {
      cursor: pointer;
    }
    .name.toggleable:hover {
      text-decoration: underline;
    }
    .name::after {
      content: ':';
      color: var(--vscode-foreground);
    }
    .value {
      color: var(--vscode-debugTokenExpression-number, #b5cea8);
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      padding: 1px 3px;
      border-radius: 2px;
      flex: 1;
    }
    .value.summary {
      color: var(--vscode-descriptionForeground);
    }
    .value.editable {
      cursor: text;
    }
    .value.editable:hover {
      background: var(--vscode-editor-selectionBackground, rgba(128, 128, 128, 0.2));
    }
    .edit-input {
      flex: 1;
      min-width: 0;
      height: 19px;
      padding: 0 4px;
      border: 1px solid var(--vscode-focusBorder, #007fd4);
      border-radius: 2px;
      background: var(--vscode-input-background);
      color: var(--vscode-input-foreground);
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11.5px;
      outline: none;
    }
    .tag {
      color: var(--vscode-descriptionForeground);
      font-size: 10px;
      opacity: 0.75;
      white-space: nowrap;
      flex-shrink: 0;
      user-select: none;
    }
  </style>
</head>
<body>
  <div id="ledStrip" class="led-strip${this.ledsActive ? ' active' : ''}">${ledsHtml}</div>
  <div id="error" class="error"></div>
  <div id="root" class="list"></div>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const ledStrip = document.getElementById('ledStrip');
    const leds = Array.from(ledStrip.querySelectorAll('.led'));
    const errEl = document.getElementById('error');
    const root = document.getElementById('root');
    let current = [];
    let activeSession = false;
    let editingKey = null;

    function render() {
      if (!current.length) {
        const msg = activeSession
          ? 'No local or accessed global variables in this function.'
          : 'Start debugging and pause target to inspect active scope.';
        root.innerHTML = '<div class="empty">' + msg + '</div>';
        return;
      }
      root.innerHTML = '';
      const showTwisty = current.some((x) => x.hasChildren || x.depth > 0);
      for (const item of current) {
        const row = document.createElement('div');
        row.className = 'row';
        if (item.depth > 0) {
          row.style.paddingLeft = (6 + item.depth * 14) + 'px';
        }

        if (showTwisty) {
          const twisty = document.createElement('span');
          twisty.className = item.hasChildren ? 'twisty expandable' : 'twisty';
          twisty.textContent = item.hasChildren ? (item.expanded ? '▾' : '▸') : '';
          if (item.hasChildren) {
            twisty.addEventListener('click', () => {
              const sel = window.getSelection();
              if (sel && sel.toString().length > 0) return;
              vscode.postMessage({ type: 'toggleExpand', key: item.key, expanded: item.expanded });
            });
          }
          row.appendChild(twisty);
        }

        const nameEl = document.createElement('span');
        nameEl.className = item.toggleable
          ? 'name toggleable'
          : (item.hasChildren ? 'name expandable' : 'name');
        nameEl.textContent = item.name;
        if (item.toggleable) {
          nameEl.title = item.isDecimal
            ? 'Decimal — click name to switch to hex'
            : 'Hex — click name to switch to decimal';
          nameEl.addEventListener('click', () => {
            const sel = window.getSelection();
            if (sel && sel.toString().length > 0) return;
            vscode.postMessage({ type: 'toggleBase', key: item.key });
          });
        } else if (item.hasChildren) {
          nameEl.title = (item.type ? item.type + ' — ' : '') + (item.expanded ? 'click to collapse' : 'click to expand');
          nameEl.addEventListener('click', () => {
            const sel = window.getSelection();
            if (sel && sel.toString().length > 0) return;
            vscode.postMessage({ type: 'toggleExpand', key: item.key, expanded: item.expanded });
          });
        } else if (item.type) {
          nameEl.title = item.type;
        }
        row.appendChild(nameEl);

        if (editingKey === item.key && item.editable) {
          const input = document.createElement('input');
          input.className = 'edit-input';
          input.value = item.editValue;
          let finished = false;
          const commit = () => {
            if (finished) return;
            finished = true;
            const val = input.value.trim();
            editingKey = null;
            if (val && val !== item.editValue) {
              vscode.postMessage({ type: 'writeVariable', name: item.editExpr || item.name, value: val });
            }
            render();
          };
          input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
              commit();
            } else if (e.key === 'Escape') {
              finished = true;
              editingKey = null;
              render();
            }
          });
          input.addEventListener('blur', commit);
          row.appendChild(input);
          setTimeout(() => { input.focus(); input.select(); }, 0);
        } else {
          const valEl = document.createElement('span');
          valEl.className = item.hasChildren
            ? 'value summary'
            : (item.editable ? 'value editable' : 'value');
          valEl.textContent = item.value;
          const typeSuffix = item.type ? ' (' + item.type + ')' : '';
          valEl.title = item.editable
            ? item.name + typeSuffix + ': ' + item.value + ' — click value to edit'
            : item.name + typeSuffix + ': ' + item.value;
          if (item.editable) {
            valEl.addEventListener('click', () => {
              const sel = window.getSelection();
              if (sel && sel.toString().length > 0) return;
              editingKey = item.key;
              render();
            });
          }
          row.appendChild(valEl);
        }

        if (item.depth === 0 && item.scope === 'global') {
          const tagEl = document.createElement('span');
          tagEl.className = 'tag';
          tagEl.textContent = 'global';
          row.appendChild(tagEl);
        }

        root.appendChild(row);
      }
    }

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'leds') {
        ledStrip.classList.toggle('active', Boolean(msg.active));
        const val = typeof msg.rawValue === 'number' ? (msg.rawValue >>> 0) : null;
        for (const el of leds) {
          const idx = Number(el.dataset.index);
          const name = el.dataset.name;
          const on = val !== null && ((val & (1 << idx)) !== 0);
          el.classList.toggle('on', on);
          el.title = 'LED ' + idx + ' (' + name + '): ' + (on ? 'ON' : 'OFF');
        }
        return;
      }
      if (msg.type !== 'state') return;
      if (msg.error) {
        errEl.textContent = msg.error;
        errEl.classList.add('visible');
      } else {
        errEl.classList.remove('visible');
      }
      activeSession = Boolean(msg.hasSession);
      if (!activeSession) editingKey = null;
      current = Array.isArray(msg.variables) ? msg.variables : [];
      if (!editingKey) render();
    });

    ${BULK_COPY_SCRIPT}
    vscode.postMessage({ type: 'ready' });
    render();
  </script>
</body>
</html>`;
  }
}

/**
 * Coordinates the Registers, Memory, and Active Scope (with pinned LED strip) sidebar views.
 */
export class QemuDebugViews implements DebugViewSink, vscode.Disposable {
  private actionHandler?: ViewActionHandler;

  readonly registersProvider = new QemuRegistersViewProvider(() => this.actionHandler);
  readonly variablesProvider = new QemuVariablesViewProvider(() => this.actionHandler);
  readonly memoryProvider = new QemuMemoryViewProvider(() => this.actionHandler);

  setActionHandler(handler?: ViewActionHandler) {
    this.actionHandler = handler;
  }

  setRegisters(registers: RegisterEntry[]) {
    this.registersProvider.update(registers);
  }

  setVariables(variables: VariableEntry[]) {
    this.variablesProvider.update(variables);
  }

  setLeds(leds: LedState) {
    this.variablesProvider.updateLeds(leds.rawValue, true);
  }

  setMemoryLayout(rows?: number, columns?: number) {
    this.memoryProvider.setLayout(rows, columns);
  }

  setMemoryHex(address: string, hexBytes: string) {
    this.memoryProvider.setMemoryHex(address, hexBytes);
  }

  setMemoryError(_address: string, error: string) {
    this.memoryProvider.setError(error);
  }

  getMemoryRequest(): { address: string; byteCount: number; followRegister?: string } {
    return this.memoryProvider.getRequest();
  }

  clearSession() {
    this.registersProvider.update([]);
    this.variablesProvider.clear();
    this.memoryProvider.clear();
  }

  dispose() {}
}

export function normalizeAddress(input: string): string | undefined {
  const num = Number(input.trim());
  if (!Number.isFinite(num) || num < 0) return undefined;
  return `0x${(num >>> 0).toString(16).padStart(8, '0')}`;
}

function typeBitWidth(rawType?: string): number | undefined {
  if (!rawType) return undefined;
  const t = rawType.replace(/\b(const|volatile|restrict)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (/\b(uint8_t|int8_t|u8|s8|unsigned char|signed char|char)\b/.test(t) && !/[*[]/.test(t)) return 8;
  if (/\b(uint16_t|int16_t|u16|s16|unsigned short|signed short|short)\b/.test(t) && !/[*[]/.test(t)) return 16;
  if (/\b(uint64_t|int64_t|u64|s64|unsigned long long|long long)\b/.test(t) && !/[*[]/.test(t)) return 64;
  return undefined;
}

function formatNumericVariable(rawValue: string, rawType?: string): { hex: string; dec: string } | undefined {
  const trimmed = rawValue.trim();
  const intMatch = trimmed.match(/^(-?\d+)(\s+'[^']*')?$/);
  if (intMatch) {
    const dec = intMatch[1];
    const suffix = intMatch[2] || '';
    const n = BigInt(dec);
    const hintBits = typeBitWidth(rawType);
    const bits = hintBits ?? (n >= -0x80000000n && n <= 0xffffffffn ? 32 : 64);
    const hex = `0x${BigInt.asUintN(bits, n).toString(16).padStart(bits / 4, '0')}`;
    return { hex: `${hex}${suffix}`, dec: `${dec}${suffix}` };
  }
  const hexMatch = trimmed.match(/^(0x[0-9a-fA-F]+)(\s+'[^']*')?$/);
  if (hexMatch) {
    const suffix = hexMatch[2] || '';
    const n = BigInt(hexMatch[1]);
    const hintBits = typeBitWidth(rawType);
    const bits = hintBits ?? (n <= 0xffffffffn ? 32 : 64);
    const hex = `0x${BigInt.asUintN(bits, n).toString(16).padStart(bits / 4, '0')}`;
    return { hex: `${hex}${suffix}`, dec: `${n.toString(10)}${suffix}` };
  }
  return undefined;
}

function formatEditableVariableValue(displayValue: string): string {
  const trimmed = displayValue.trim();
  const charSuffix = trimmed.match(/^(-?\d+|0x[0-9a-fA-F]+)\s+'[^']*'$/);
  if (charSuffix) return charSuffix[1];
  const ptrSuffix = trimmed.match(/^(0x[0-9a-fA-F]+)\s+<[^>]+>$/);
  if (ptrSuffix) return ptrSuffix[1];
  return trimmed;
}

function formatHexWord(value: string): string {
  if (!value.startsWith('0x') && !value.startsWith('0X')) return value;
  const num = parseInt(value, 16);
  if (Number.isNaN(num)) return value;
  return `0x${(num >>> 0).toString(16).padStart(8, '0')}`;
}

function toPositiveInt(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
}

function formatMemoryRows(baseAddress: string, hexBytes: string, columns = DEFAULT_MEMORY_COLUMNS): MemoryRow[] {
  const base = parseInt(baseAddress, 0) >>> 0;
  const cols = toPositiveInt(columns, DEFAULT_MEMORY_COLUMNS);
  const hexCharsPerRow = cols * 8;
  const rows: MemoryRow[] = [];
  for (let offset = 0; offset + hexCharsPerRow <= hexBytes.length; offset += hexCharsPerRow) {
    const rowBase = (base + offset / 2) >>> 0;
    const words: MemoryWord[] = [];
    for (let w = 0; w < cols; w++) {
      const chunk = hexBytes.slice(offset + w * 8, offset + (w + 1) * 8);
      const bytes = chunk.match(/.{2}/g)!.map((b) => parseInt(b, 16));
      const word = ((bytes[3] << 24) | (bytes[2] << 16) | (bytes[1] << 8) | bytes[0]) >>> 0;
      words.push({
        address: `0x${((rowBase + w * 4) >>> 0).toString(16).padStart(8, '0')}`,
        wordHex: `0x${word.toString(16).padStart(8, '0')}`,
      });
    }
    rows.push({
      address: `0x${rowBase.toString(16).padStart(8, '0')}`,
      words,
    });
  }
  return rows;
}
