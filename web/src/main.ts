import { Game } from './game/Game';
import { HouseGame } from './game/house/HouseGame';
import { StartScreen } from './ui/UI';

/**
 * Entry. Default: the story ("Can This Day Get Any Worse").
 * `?level=corridor` loads the corridor tech-demo level (renderer test bed).
 * Debug: `?step=<id>&loop=<n>` jumps into the story, `?timescale=<n>` speeds up game time,
 * `?tier=low|medium|high`, `?webgl` forces the WebGL2 backend, `?nopost`, `?debug`.
 */
async function main() {
  const q = new URLSearchParams(location.search);
  const corridor = q.get('level') === 'corridor';
  const start = new StartScreen(corridor ? 'UNTITLED HORROR' : 'CAN THIS DAY GET ANY WORSE');

  const house = corridor ? null : new HouseGame();
  const game = house ? house.game : new Game();
  (window as any).__game = game; // debug / test hook

  // Load and compile behind the black start screen while the player reads the title.
  const container = document.getElementById('app')!;
  const status = (s: string) => start.setStatus(s);
  const ready = (house ? house.init(container, status) : game.init(container, status)).catch((e) => {
    console.error(e);
    start.setStatus(`error: ${e?.message ?? e}`);
    throw e;
  });

  await start.waitForClick(() => {
    // must run synchronously inside the gesture (iOS audio unlock, pointer lock)
    void game.audio.start().catch((e) => console.warn('[audio]', e));
    game.input?.requestPointerLock();
  });
  start.setStatus('…');
  await ready;
  if (house) await house.start();
  else await game.start();
  start.hide();
}

main();
