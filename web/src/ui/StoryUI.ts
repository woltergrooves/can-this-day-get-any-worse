import './story.css';

/** HTML overlays for the story layer: reticle, prompts, subtitles, choices, note, fades, timer HUD. */
export class StoryUI {
  private reticle = div('reticle');
  private prompt = div('prompt');
  private subtitle = div('subtitle');
  private objective = div('objective');
  private choices = div('choices');
  private note = div('note-overlay');
  private fadeEl = div('fade');
  private title = div('title-card');
  private timer = div('timer-hud');
  private subTimer = 0;
  private touch = matchMedia('(pointer: coarse)').matches;

  constructor() {
    for (const el of [this.reticle, this.prompt, this.subtitle, this.objective, this.choices, this.note, this.fadeEl, this.title, this.timer]) document.body.appendChild(el);
    this.fadeEl.style.opacity = '0';
  }

  setReticle(active: boolean, visible = true) {
    this.reticle.classList.toggle('active', active);
    this.reticle.style.display = visible ? 'block' : 'none';
  }

  /** contextual interaction prompt under the reticle; null hides it */
  setPrompt(text: string | null) {
    if (!text) {
      this.prompt.classList.remove('show');
      return;
    }
    const key = this.touch ? 'TAP' : 'E';
    const html = `<span class="key">${key}</span>${escapeHtml(text)}`;
    if (this.prompt.innerHTML !== html) this.prompt.innerHTML = html;
    this.prompt.classList.add('show');
  }

  /** inner-monologue line at the bottom of the screen */
  say(text: string, seconds = 4) {
    this.subtitle.textContent = text;
    this.subtitle.classList.add('show');
    clearTimeout(this.subTimer);
    this.subTimer = window.setTimeout(() => this.subtitle.classList.remove('show'), seconds * 1000);
  }

  setObjective(text: string | null) {
    this.objective.textContent = text ?? '';
    this.objective.classList.toggle('show', !!text);
  }

  /** list of choice buttons (also selectable with number keys by the caller) */
  showChoices(labels: string[], onPick: (i: number) => void, active = -1) {
    this.choices.innerHTML = '';
    labels.forEach((l, i) => {
      const b = document.createElement('button');
      b.textContent = this.touch ? l : `${i + 1} · ${l}`;
      if (i === active) b.classList.add('active');
      const pick = (e: Event) => {
        e.preventDefault();
        e.stopPropagation();
        onPick(i);
      };
      b.addEventListener('click', pick);
      b.addEventListener('touchstart', pick, { passive: false });
      this.choices.appendChild(b);
    });
    this.choices.classList.add('show');
  }

  hideChoices() {
    this.choices.classList.remove('show');
  }

  /** readable close-up of a handwritten note; resolves when dismissed */
  showNote(lines: string[], signature: string): Promise<void> {
    this.note.innerHTML = `<div class="paper"><div class="ink">${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('')}<p class="sig">${escapeHtml(signature)}</p></div></div><div class="dismiss">${this.touch ? 'tap' : 'E / click'} to put it down</div>`;
    this.note.classList.add('show');
    return new Promise((resolve) => {
      const close = () => {
        this.note.classList.remove('show');
        window.removeEventListener('keydown', onKey);
        this.note.removeEventListener('pointerup', close);
        document.removeEventListener('mousedown', close);
        resolve();
      };
      const onKey = (e: KeyboardEvent) => {
        if (['KeyE', 'Space', 'Enter', 'Escape'].includes(e.code)) close();
      };
      // small delay so the interaction that opened it doesn't close it
      setTimeout(() => {
        window.addEventListener('keydown', onKey);
        this.note.addEventListener('pointerup', close);
        document.addEventListener('mousedown', close);
      }, 400);
    });
  }

  get noteOpen() {
    return this.note.classList.contains('show');
  }

  /** fade the whole screen (CSS layer above the canvas) */
  fade(to: 0 | 1, seconds = 1.5): Promise<void> {
    this.fadeEl.style.transition = `opacity ${seconds}s ease`;
    this.fadeEl.style.opacity = String(to);
    return new Promise((r) => setTimeout(r, seconds * 1000));
  }

  async titleCard(lines: string[], seconds = 3) {
    this.title.innerHTML = lines.map((l, i) => `<div class="l${i}">${escapeHtml(l)}</div>`).join('');
    this.title.classList.add('show');
    await new Promise((r) => setTimeout(r, seconds * 1000));
    this.title.classList.remove('show');
    await new Promise((r) => setTimeout(r, 900));
  }

  setTimer(text: string | null, urgent = false) {
    this.timer.textContent = text ?? '';
    this.timer.classList.toggle('show', !!text);
    this.timer.classList.toggle('urgent', urgent);
  }
}

function div(cls: string) {
  const d = document.createElement('div');
  d.className = cls;
  return d;
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}
