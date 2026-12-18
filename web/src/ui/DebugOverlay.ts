import type { HouseGame } from '../game/house/HouseGame';
import { MAX_DAY } from '../game/house/days';

/**
 * ?debug – jump to any day/beat and force Director decisions.
 * Toggle with the backquote key (`) – this also releases the mouse.
 */
export class DebugOverlay {
  private el = document.createElement('div');
  private info: HTMLPreElement;
  private acc = 0;

  constructor(private h: HouseGame) {
    const el = this.el;
    el.style.cssText =
      'position:fixed;right:8px;top:56px;z-index:40;background:rgba(0,0,0,.82);border:1px solid #333;color:#bbb;font:11px ui-monospace,monospace;padding:10px;width:270px;max-height:80vh;overflow:auto;touch-action:auto';
    const steps = h.seq.stepIds();
    const spots = h.director.spotIds();
    el.innerHTML = `
      <div style="color:#d9a;margin-bottom:6px">DEBUG · \` to hide</div>
      <div>day <select data-day>${Array.from({ length: MAX_DAY }, (_, i) => `<option>${i + 1}</option>`).join('')}</select>
      beat <select data-step>${steps.map((s) => `<option>${s}</option>`).join('')}</select>
      <button data-jump>jump</button></div>
      <div style="margin-top:8px">man <select data-spot>${spots.map((s) => `<option>${s}</option>`).join('')}</select>
      <button data-place>place now</button></div>
      <div style="margin-top:4px"><button data-vanish>vanish</button> <button data-skip>skip next beat</button> <button data-force>force spot next beat</button>
      <button data-ambient>ambient on/off</button> <button data-outfit>outfit</button></div>
      <div style="margin-top:4px"><button data-midnight>→ midnight</button> <button data-wave>wave</button> <button data-smile>smile</button></div>
      <pre data-info style="white-space:pre-wrap;margin:8px 0 0;color:#8a8"></pre>`;
    document.body.appendChild(el);
    for (const t of ['touchstart', 'touchmove', 'touchend', 'mousedown']) el.addEventListener(t, (e) => e.stopPropagation());
    this.info = el.querySelector('[data-info]') as HTMLPreElement;
    const q = <T extends HTMLElement>(s: string) => el.querySelector(s) as T;
    const day = q<HTMLSelectElement>('[data-day]');
    const step = q<HTMLSelectElement>('[data-step]');
    const spot = q<HTMLSelectElement>('[data-spot]');
    day.value = String(Math.min(MAX_DAY, h.seq.ctx.loop));
    q('[data-jump]').onclick = () => void h.jump(Number(day.value), step.value);
    q('[data-place]').onclick = () => {
      const s = h.director.spots.find((x) => x.id === spot.value);
      if (s) {
        h.director.request(s);
        h.director.forceApply();
      }
    };
    q('[data-vanish]').onclick = () => {
      h.director.requestHide();
      h.director.forceApply();
    };
    q('[data-skip]').onclick = () => (h.director.forceNext = { skip: true });
    q('[data-force]').onclick = () => (h.director.forceNext = { spot: spot.value });
    q('[data-ambient]').onclick = () => (h.director.ambient = !h.director.ambient);
    q('[data-outfit]').onclick = () => h.director.setOutfit(h.director.outfit === 'casual' ? 'suit' : 'casual');
    q('[data-midnight]').onclick = () => h.seq.emit('midnight');
    q('[data-wave]').onclick = () => h.director.actor.wave(3);
    q('[data-smile]').onclick = () => h.director.actor.setSmile(1, true);
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Backquote') {
        el.style.display = el.style.display === 'none' ? 'block' : 'none';
        if (el.style.display === 'block') document.exitPointerLock?.();
      }
    });
  }

  refresh() {
    this.acc = 1;
  }

  tick() {
    this.acc += 1 / 30;
    if (this.acc < 0.25) return;
    this.acc = 0;
    const d = this.h.director;
    const a = d.actor;
    this.info.textContent = [
      `seed ${d.seed} · day ${d.day} (loop ${this.h.seq.ctx.loop})`,
      `step ${this.h.seq.current?.id}`,
      `man ${d.outfit} @ ${d.current?.id ?? '—'} · visible ${d.visible} · ambient ${d.ambient}`,
      `gaze ${a.faceGaze.toFixed(1)} s · wrongness ${a.wrongness.toFixed(2)} · smile morph ${a.canSmile ? 'yes' : 'no'}`,
      `force next: ${JSON.stringify(d.forceNext)}`,
      '— log —',
      ...d.history.slice(-8),
    ].join('\n');
  }
}
