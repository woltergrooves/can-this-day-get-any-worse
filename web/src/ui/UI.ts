import type { Settings, Tier } from '../engine/Quality';

export class StartScreen {
  readonly el: HTMLDivElement;
  private status: HTMLDivElement;

  constructor(title = 'UNTITLED HORROR') {
    this.el = document.createElement('div');
    this.el.className = 'start';
    this.el.innerHTML = `
      <h1>${title}</h1>
      <p>tap / click to enter</p>
      <div class="status"></div>
      <div class="hint">headphones recommended · WASD + mouse · F torch · E use · O settings</div>`;
    this.status = this.el.querySelector('.status') as HTMLDivElement;
    document.body.appendChild(this.el);
  }

  setStatus(s: string) {
    this.status.textContent = s;
  }

  /** `inGesture` runs synchronously inside the click handler (audio unlock, pointer lock). */
  waitForClick(inGesture?: () => void): Promise<void> {
    return new Promise((resolve) => {
      const go = (e: Event) => {
        e.preventDefault();
        inGesture?.();
        this.el.removeEventListener('pointerup', go);
        resolve();
      };
      this.el.addEventListener('pointerup', go);
    });
  }

  hide() {
    this.el.classList.add('hidden');
    setTimeout(() => (this.el.style.display = 'none'), 1700);
  }
}

type Change = (s: Settings, key: keyof Settings) => void;

export class SettingsOverlay {
  readonly el: HTMLDivElement;
  readonly gear: HTMLButtonElement;
  open = false;
  onToggle: ((open: boolean) => void) | null = null;
  private info: HTMLDivElement;

  constructor(private settings: Settings, private onChange: Change) {
    this.el = document.createElement('div');
    this.el.className = 'settings';
    const tiers: Tier[] = ['low', 'medium', 'high'];
    const checks: [keyof Settings, string][] = [
      ['ao', 'Ambient occlusion (GTAO)'],
      ['bloom', 'Bloom'],
      ['chromatic', 'Chromatic aberration'],
      ['grain', 'Film grain'],
      ['vignette', 'Vignette'],
      ['fxaa', 'FXAA'],
      ['volumetric', 'Volumetric beam'],
      ['dust', 'Dust particles'],
      ['showFps', 'Show FPS'],
    ];
    this.el.innerHTML = `
      <h2>SETTINGS</h2>
      <div class="row"><label>Quality</label><select data-k="tier">${tiers.map((t) => `<option value="${t}">${t}</option>`).join('')}</select></div>
      <div class="row"><label>Resolution <span data-v="resolutionScale"></span></label><input type="range" min="0.4" max="1" step="0.05" data-k="resolutionScale"></div>
      <div class="row"><label>Exposure <span data-v="exposure"></span></label><input type="range" min="0.3" max="3" step="0.05" data-k="exposure"></div>
      <div class="row"><label>Tone mapping</label><select data-k="toneMapping"><option value="agx">AgX</option><option value="aces">ACES</option></select></div>
      ${checks.map(([k, l]) => `<div class="row"><label>${l}</label><input type="checkbox" data-k="${k}"></div>`).join('')}
      <div class="info"></div>
      <button data-close>RESUME</button>`;
    this.info = this.el.querySelector('.info') as HTMLDivElement;
    document.body.appendChild(this.el);
    this.sync();

    this.el.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-k]').forEach((input) => {
      const key = input.dataset.k as keyof Settings;
      const ev = input instanceof HTMLInputElement && input.type === 'range' ? 'input' : 'change';
      input.addEventListener(ev, () => {
        const s = this.settings as any;
        if (input instanceof HTMLInputElement && input.type === 'checkbox') s[key] = input.checked;
        else if (input instanceof HTMLInputElement && input.type === 'range') s[key] = parseFloat(input.value);
        else s[key] = input.value;
        this.onChange(this.settings, key);
        this.sync();
      });
    });
    this.el.querySelector('[data-close]')!.addEventListener('click', () => this.toggle(false));
    // stop touches inside the panel from steering the camera
    for (const t of ['touchstart', 'touchmove', 'touchend']) this.el.addEventListener(t, (e) => e.stopPropagation(), { passive: true });

    this.gear = document.createElement('button');
    this.gear.className = 'gear';
    this.gear.textContent = '⚙';
    this.gear.addEventListener('click', () => this.toggle());
    this.gear.addEventListener('touchstart', (e) => e.stopPropagation(), { passive: true });
    document.body.appendChild(this.gear);
  }

  setInfo(text: string) {
    this.info.textContent = text;
  }

  sync() {
    const s = this.settings as any;
    this.el.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-k]').forEach((input) => {
      const v = s[input.dataset.k!];
      if (input instanceof HTMLInputElement && input.type === 'checkbox') input.checked = !!v;
      else input.value = String(v);
    });
    this.el.querySelectorAll<HTMLSpanElement>('[data-v]').forEach((span) => {
      span.textContent = Number(s[span.dataset.v!]).toFixed(2);
    });
  }

  toggle(force?: boolean) {
    this.open = force ?? !this.open;
    this.el.classList.toggle('show', this.open);
    this.onToggle?.(this.open);
  }
}

export class Hud {
  readonly fps: HTMLDivElement;
  readonly toastEl: HTMLDivElement;
  private frames = 0;
  private acc = 0;
  private toastTimer = 0;
  extra = '';

  constructor() {
    this.fps = document.createElement('div');
    this.fps.className = 'hud-fps';
    document.body.appendChild(this.fps);
    this.toastEl = document.createElement('div');
    this.toastEl.className = 'toast';
    document.body.appendChild(this.toastEl);
  }

  tick(dt: number, visible: boolean) {
    this.fps.style.display = visible ? 'block' : 'none';
    this.frames++;
    this.acc += dt;
    if (this.acc >= 0.5) {
      const fps = this.frames / this.acc;
      this.fps.textContent = `${fps.toFixed(0)} fps  ${(1000 / fps).toFixed(1)} ms\n${this.extra}`;
      this.frames = 0;
      this.acc = 0;
    }
  }

  toast(msg: string, seconds = 2) {
    this.toastEl.textContent = msg;
    this.toastEl.classList.add('show');
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.toastEl.classList.remove('show'), seconds * 1000);
  }
}
