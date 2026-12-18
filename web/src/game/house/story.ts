import type { Step, SeqContext, Action, Trigger } from '../sequence/Sequence';
import { dayVariant } from './days';

/**
 * "Can This Day Get Any Worse" – the day as data for the Sequence state
 * machine. The beats are the same every loop; `V(ctx)` (days.ts) decides what
 * goes wrong today, and the Director decides where the man is.
 *
 * Action vocabulary is interpreted by HouseGame.runAction().
 */

export const NOTE_LINES = [
  'Sorry about last night.',
  "I didn't mean to frighten you. I knocked, but you didn't come to the door, so I tried the back. Old habit.",
  'I only wanted to return something. You left it with me a long time ago, and I have kept it safe for you all this while.',
  'Please open it today. It is already late.',
  "I'll see you tonight.",
];
export const NOTE_SIGNATURE = '— your neighbour';

const V = (ctx: SeqContext) => dayVariant(ctx.loop);
const D = (ctx: SeqContext) => V(ctx).day;
/** pick a line by day (last entry repeats) */
const byDay = (ctx: SeqContext, lines: string[]) => lines[Math.min(lines.length, D(ctx)) - 1];

export const STORY: Step[] = [
  // ───────────────────────────── NIGHT ─────────────────────────────
  {
    id: 'intro',
    objective: 'Watch something',
    enter: (ctx) => {
      const v = V(ctx);
      const a: Action[] = [
        { do: 'reset' },
        { do: 'day' },
        { do: 'lighting', preset: 'night' },
        { do: 'clock', h: 22, m: 47, running: true, scale: 1 },
        { do: 'seat', node: 'Sofa_Seat', yawRange: 3.14, pitchRange: 0.7 },
        { do: 'director', ambient: false },
      ];
      if (v.tvTurnsOnBySelf) {
        a.push(
          { do: 'tv', on: false, menu: false },
          { do: 'fade', to: 0, seconds: 2.5 },
          { do: 'say', text: 'Quiet tonight.', seconds: 3 },
          { do: 'wait', seconds: 3.5 },
          { do: 'tvSelfOn' },
          { do: 'stress', value: 0.4, seconds: 3 },
          { do: 'wait', seconds: 1.2 },
          { do: 'say', text: "I didn't touch the remote.", seconds: 4 },
          { do: 'tv', menu: true, channel: -1 },
        );
      } else {
        a.push(
          { do: 'tv', on: true, menu: true, channel: -1, glitch: Math.min(1, (D(ctx) - 1) * 0.25) },
          { do: 'fade', to: 0, seconds: 2.5 },
          { do: 'say', text: byDay(ctx, ['Finally. Something mindless to watch.', 'This remote is dying. Half the buttons do nothing.', 'Wait… I have watched this before.']), seconds: 4 },
        );
      }
      return a;
    },
    triggers: [{ on: 'event', name: 'tvPicked', next: 'tv' }],
  },
  {
    id: 'tv',
    objective: 'Watch TV',
    enter: (ctx) => {
      const v = V(ctx);
      if (!v.powerCut) return [];
      return [
        { do: 'wait', seconds: 5 },
        { do: 'powerCut' },
        // the black screen can show more than the room behind you
        { do: 'director', beat: 'tv', outfit: 'casual' },
        { do: 'say', text: 'Power cut. Great.', seconds: 3 },
        { do: 'wait', seconds: v.powerCut },
        { do: 'powerRestore' },
        { do: 'director', vanish: true },
      ];
    },
    triggers: (ctx) => [{ on: 'timer', seconds: D(ctx) === 1 ? 18 : 10, next: 'feelWatched' }],
  },
  {
    id: 'feelWatched',
    objective: 'Look away from the TV',
    enter: (ctx) => [
      { do: 'director', beat: 'garden', outfit: 'casual' },
      { do: 'tv', glitch: 0.25 + (D(ctx) - 1) * 0.25, menu: false },
      { do: 'wait', seconds: 1.5 },
      { do: 'say', text: byDay(ctx, ['…why do I feel like someone is watching me?', 'That feeling again. Like someone is behind me.', 'Someone is behind me. I know it.']), seconds: 5 },
    ],
    triggers: [
      { on: 'lookAt', target: 'actor:man', seconds: 1.0, maxAngle: 11, next: 'stalkerSeen' },
      { on: 'timer', seconds: 16, next: 'nothing' },
    ],
  },
  {
    id: 'nothing',
    objective: null,
    enter: [
      { do: 'director', release: true },
      { do: 'say', text: '…nothing. Just nerves.', seconds: 3 },
    ],
    triggers: [{ on: 'timer', seconds: 3, next: 'gone' }],
  },
  {
    id: 'stalkerSeen',
    objective: null,
    enter: (ctx) => [
      { do: 'sound', name: 'sting', strength: 0.8 + D(ctx) * 0.1 },
      { do: 'stress', value: 0.8, seconds: 6 },
      { do: 'say', text: byDay(ctx, ['Who the hell is that?', "He's closer than yesterday. Yesterday…?", 'Him. Again. Just standing there.', "He's right at the glass.", "Don't look at him. Don't look."]), seconds: 4 },
    ],
    triggers: [{ on: 'lookAway', target: 'actor:man', seconds: 1.4, maxAngle: 45, next: 'stalkerGone' }],
  },
  {
    id: 'stalkerGone',
    enter: [{ do: 'director', vanish: true }],
    triggers: [
      { on: 'lookAt', target: 'Stalker_Garden', seconds: 1.0, maxAngle: 16, next: 'gone' },
      { on: 'timer', seconds: 8, next: 'gone' },
    ],
  },
  {
    id: 'gone',
    enter: (ctx) => {
      const v = V(ctx);
      const a: Action[] = [
        { do: 'say', text: "He's gone.", seconds: 3 },
        { do: 'wait', seconds: 3 },
        { do: 'tv', menu: false },
        { do: 'say', text: 'My throat is dry. I need a glass of water.', seconds: 4 },
        { do: 'walk', at: 'Stand_Living' },
        { do: 'director', ambient: v.day >= 3 },
      ];
      if (v.manInside) a.push({ do: 'director', beat: 'inside', outfit: 'casual', must: true });
      return a;
    },
    objective: 'Get a glass of water',
    triggers: [{ on: 'interact', target: 'Glass', prompt: 'Take glass', next: 'gotGlass' }],
  },
  {
    id: 'gotGlass',
    enter: [{ do: 'hold', item: 'Glass' }],
    triggers: [{ on: 'interact', target: 'Tap', prompt: 'Fill glass', next: 'water' }],
  },
  {
    id: 'water',
    objective: null,
    enter: (ctx) => {
      const v = V(ctx);
      const a: Action[] = [
        { do: 'tapStream', on: true, brown: v.brownWater },
        { do: 'sound', name: 'water', at: 'Tap', seconds: v.brownWater ? 3.5 : v.glassBreaks ? 2.2 : 3 },
        { do: 'wait', seconds: v.brownWater ? 3.5 : v.glassBreaks ? 2.2 : 3.2 },
        { do: 'tapStream', on: false },
      ];
      if (v.brownWater) a.push({ do: 'say', text: "…brown? That's not water.", seconds: 3 }, { do: 'wait', seconds: 1.5 });
      if (v.glassBreaks) {
        a.push(
          { do: 'shatter' },
          { do: 'stress', value: 0.5, seconds: 2 },
          { do: 'say', text: byDay(ctx, ['', 'Great. Just great.', 'It slipped. It just… slipped.']), seconds: 3 },
        );
      } else a.push({ do: 'say', text: 'Better.', seconds: 2 });
      return a;
    },
    triggers: [{ on: 'timer', seconds: 3, next: 'doorbell' }],
  },
  {
    id: 'doorbell',
    objective: 'Check the front door',
    enter: (ctx) => {
      const v = V(ctx);
      const a: Action[] = [
        { do: 'director', ambient: false },
        { do: 'director', vanish: true },
        { do: 'sound', name: 'doorbell', at: 'FrontDoor' },
      ];
      if (v.doorbellNonstop) a.push({ do: 'doorbellLoop', on: true });
      a.push({ do: 'wait', seconds: 1.4 }, { do: 'say', text: byDay(ctx, ["It's nearly eleven. Who rings at this hour?", 'Again? At this hour?', 'Not again.', 'Stop. STOP ringing.']), seconds: 4 });
      return a;
    },
    triggers: [{ on: 'interact', target: 'FrontDoor', prompt: 'Look through the peephole', range: 1.8, next: 'peephole' }],
  },
  {
    id: 'peephole',
    objective: null,
    enter: (ctx) => {
      const v = V(ctx);
      const a: Action[] = [
        { do: 'doorbellLoop', on: false },
        { do: 'director', beat: 'porch', outfit: 'suit', must: true, now: true },
        { do: 'peephole', on: true },
        { do: 'wait', seconds: 1.0 },
        { do: 'sound', name: 'sting', strength: 0.5 },
        { do: 'gesture', kind: 'nod' },
        { do: 'say', text: byDay(ctx, ["It's him. The man from the garden…", 'Him again. In that suit.', 'He knows I am looking.']), seconds: 4 },
        { do: 'wait', seconds: 1.6 },
        { do: 'gesture', kind: 'wave', seconds: 3 },
      ];
      // polite smile, held far too long
      if (v.peepholeSmile) a.push({ do: 'wait', seconds: 2.5 }, { do: 'gesture', kind: 'smile', amount: 1, teeth: v.day >= 4 });
      return a;
    },
    triggers: (ctx) => [{ on: 'timer', seconds: V(ctx).peepholeSmile ? 9 : 5, next: 'visitorLeaves' }],
  },
  {
    id: 'visitorLeaves',
    enter: [
      { do: 'gesture', kind: 'smile', amount: 0 },
      // the porch light stutters – when it comes back he is gone (he never visibly moves)
      { do: 'lampFlicker', id: 'porch', seconds: 0.9, vanish: true },
      { do: 'wait', seconds: 2.2 },
      { do: 'peephole', on: false },
      { do: 'say', text: 'Gone. Just like that.', seconds: 3 },
    ],
    triggers: [{ on: 'timer', seconds: 2.5, next: 'backDoor' }],
  },
  {
    id: 'backDoor',
    enter: (ctx) => {
      const v = V(ctx);
      const secs = 3.5 + v.day;
      const a: Action[] = [
        { do: 'sound', name: 'rattle', at: 'BackDoor_Handle', seconds: secs, violence: Math.min(2, 0.7 + v.day * 0.3) },
        { do: 'jiggle', target: 'BackDoor_Handle', seconds: secs, amount: 0.6 },
        { do: 'stress', value: 0.7, seconds: 6 },
        { do: 'say', text: 'The back door… he is trying the back door!', seconds: 4 },
      ];
      if (v.backDoorCrack) {
        a.push(
          { do: 'wait', seconds: secs },
          { do: 'sound', name: 'thud', level: 0.25, freq: 140, at: 'BackDoor' },
          { do: 'door', name: 'BackDoor', open: 0.07, speed: 0.15 },
          { do: 'stress', value: 0.9, seconds: 5 },
          { do: 'say', text: 'It opened. I locked it. I KNOW I locked it.', seconds: 4 },
        );
      }
      return a;
    },
    triggers: (ctx) => [{ on: 'timer', seconds: V(ctx).backDoorCrack ? 4 : 5 + D(ctx), next: 'silence' }],
  },
  {
    id: 'silence',
    enter: [
      { do: 'say', text: '…', seconds: 3 },
      { do: 'wait', seconds: 5 },
      { do: 'say', text: 'Silence. I think he is gone.', seconds: 4 },
      { do: 'wait', seconds: 4 },
      { do: 'say', text: "I'm not going out there. I'll lock everything and go to bed.", seconds: 4 },
    ],
    triggers: [{ on: 'timer', seconds: 4, next: 'morning' }],
  },
  // ───────────────────────────── MORNING ─────────────────────────────
  {
    id: 'morning',
    objective: null,
    enter: (ctx) => {
      const v = V(ctx);
      const a: Action[] = [
        { do: 'fade', to: 1, seconds: 3 },
        { do: 'director', ambient: false },
        { do: 'director', vanish: true, now: true },
        { do: 'hold', item: null },
        { do: 'morningReset' },
        { do: 'lighting', preset: 'dawn' },
        { do: 'clock', h: 6, m: 58, running: true, scale: 60 },
        { do: 'rain', on: v.rainMorning },
        { do: 'placePackage', at: v.packageAt, soaked: v.rainMorning && v.packageAt === 'porch' },
        { do: 'walk', at: 'Spawn_Day' },
        { do: 'title', lines: [`DAY ${ctx.loop}`, '06:58'], seconds: 3 },
        { do: 'fade', to: 0, seconds: 2 },
        { do: 'say', text: v.rainMorning ? "Rain. Of course. And I'm late." : "Overslept. I'm going to be late for work.", seconds: 4 },
      ];
      if (v.day >= 2) a.push({ do: 'director', beat: 'morning', outfit: 'suit' });
      if (v.day >= 3) a.push({ do: 'director', ambient: true });
      return a;
    },
    triggers: (ctx) => {
      const t: Trigger[] = [{ on: 'interact', target: 'FrontDoor', prompt: 'Open the door', range: 2.0, next: V(ctx).frontDoorLocked ? 'frontLocked' : 'frontDoorOpen' }];
      if (V(ctx).packageAt === 'kitchen') t.push({ on: 'lookAt', target: 'Package_Box', seconds: 0.6, maxAngle: 14, los: true, next: 'packageSeen' });
      return t;
    },
  },
  {
    id: 'frontDoorOpen',
    objective: 'Leave for work',
    enter: [{ do: 'door', name: 'FrontDoor', open: true, speed: 1.2 }],
    triggers: (ctx) =>
      V(ctx).packageAt === 'kitchen'
        ? [{ on: 'lookAt', target: 'Package_Box', seconds: 0.5, maxAngle: 14, los: true, next: 'packageSeen' }]
        : [{ on: 'lookAt', target: 'Package_Box', seconds: 0.5, maxAngle: 14, los: true, next: 'packageSeen' }],
  },
  {
    id: 'frontLocked',
    objective: 'Find another way out',
    enter: [
      { do: 'sound', name: 'rattle', at: 'FrontDoor', seconds: 1.2, violence: 0.6 },
      { do: 'hideKeys' },
      { do: 'say', text: 'Locked. Where are my keys? They were right here.', seconds: 4 },
      { do: 'wait', seconds: 2 },
      { do: 'say', text: 'The back door, then. Through the garden.', seconds: 4 },
    ],
    triggers: [{ on: 'interact', target: 'BackDoor', prompt: 'Go out the back', range: 2.0, next: 'backOut' }],
  },
  {
    id: 'backOut',
    objective: 'Get to the car (around the house)',
    enter: [
      { do: 'door', name: 'BackDoor', open: true, speed: 0.8 },
      { do: 'director', ambient: true },
    ],
    triggers: [{ on: 'lookAt', target: 'Package_Box', seconds: 0.5, maxAngle: 14, los: true, next: 'packageSeen' }],
  },
  {
    id: 'packageSeen',
    enter: (ctx) => [
      {
        do: 'say',
        text: V(ctx).packageAt === 'kitchen' ? "That wasn't there last night. Was it?" : V(ctx).rainMorning ? 'A package. Soaked. There is a note on it.' : 'A package? There is a note on it.',
        seconds: 3,
      },
    ],
    triggers: [{ on: 'interact', target: 'Note', prompt: 'Read the note', range: 1.8, next: 'note' }],
  },
  {
    id: 'note',
    enter: [
      { do: 'sound', name: 'rustle' },
      { do: 'note' },
      { do: 'show', target: 'Note', visible: false },
      { do: 'say', text: "Return something? I've never even spoken to him.", seconds: 4 },
    ],
    objective: 'Take the package to the car',
    triggers: [{ on: 'interact', target: 'Package_Box', prompt: 'Pick up the package', range: 2.0, next: 'carry' }],
  },
  {
    id: 'carry',
    enter: [{ do: 'hold', item: 'Package_Box' }],
    triggers: (ctx) => [
      { on: 'interact', target: 'Car_DriverDoor', prompt: 'Get in the car', range: 2.6, next: 'inCar' },
      { on: 'interact', target: 'FrontDoor', prompt: 'Open the door', range: 2.0, next: 'carryDoor', when: () => !ctx.vars.frontOpen && !V(ctx).frontDoorLocked },
    ],
  },
  {
    id: 'carryDoor',
    enter: [{ do: 'door', name: 'FrontDoor', open: true, speed: 1.2 }],
    triggers: [{ on: 'timer', seconds: 0.1, next: 'carry' }],
  },
  {
    id: 'inCar',
    objective: 'Start the car',
    enter: [
      { do: 'director', ambient: false },
      { do: 'animate', target: 'Car_DriverDoor', rotY: -1.1, duration: 0.6 },
      { do: 'fade', to: 1, seconds: 0.5 },
      { do: 'hold', item: null },
      { do: 'place', item: 'Package_Box', at: 'Car_PassengerSeat' },
      { do: 'seat', node: 'Car_DriverSeat', yawRange: 1.5, pitchRange: 0.8 },
      { do: 'carFill', on: true },
      { do: 'animate', target: 'Car_DriverDoor', rotY: 0, duration: 0.01 },
      { do: 'sound', name: 'thud', level: 0.6, freq: 90 },
      { do: 'fade', to: 0, seconds: 0.8 },
      { do: 'say', text: 'Still half dark out.', seconds: 3 },
    ],
    triggers: [{ on: 'interact', target: 'Car_SteeringWheel', prompt: 'Start the car', range: 1.5, next: 'crank' }],
  },
  {
    id: 'crank',
    enter: [{ do: 'crank' }, { do: 'wait', seconds: 2.2 }],
    triggers: [{ on: 'timer', seconds: 0, next: (ctx) => (ctx.vars.engine ? 'engineOn' : 'crankFail') }],
  },
  {
    id: 'crankFail',
    enter: (ctx) => [{ do: 'say', text: Number(ctx.vars.tries) > 1 ? 'Please. Not today.' : 'Come on…', seconds: 3 }],
    triggers: [{ on: 'interact', target: 'Car_SteeringWheel', prompt: 'Try again', range: 1.5, next: 'crank' }],
  },
  {
    id: 'engineOn',
    objective: 'Open the box',
    enter: [{ do: 'say', text: 'What could he possibly want to return?', seconds: 4 }],
    triggers: [{ on: 'interact', target: 'Package_Box', prompt: 'Open the box', range: 1.6, next: 'openBox' }],
  },
  {
    id: 'openBox',
    objective: null,
    enter: (ctx) => [
      { do: 'sound', name: 'rustle', seconds: 0.8 },
      { do: 'openLid', duration: 1.0 },
      { do: 'wait', seconds: 0.6 },
      { do: 'timer', start: true, lessHours: V(ctx).timerLessHours },
      { do: 'sound', name: 'beep' },
      { do: 'stress', value: 0.6, seconds: 4 },
      { do: 'wait', seconds: 1.5 },
      { do: 'say', text: V(ctx).timerLessHours ? 'It is counting down. Less time than yesterday.' : "A timer. It's counting down… to midnight.", seconds: 5 },
    ],
    triggers: [{ on: 'timer', seconds: 6, next: 'timerRunning' }],
  },
  {
    id: 'timerRunning',
    objective: 'Get through the day',
    enter: [{ do: 'say', text: '(End of the current build. Press T to skip to midnight.)', seconds: 6 }],
    triggers: [{ on: 'event', name: 'midnight', next: 'midnight' }],
  },
  {
    id: 'midnight',
    objective: null,
    enter: (ctx) => [
      { do: 'sound', name: 'sting', strength: 1.3 },
      { do: 'stress', value: 1, seconds: 2 },
      { do: 'fade', to: 1, seconds: 1.5 },
      { do: 'timer', start: false },
      { do: 'title', lines: ['00:00', `it starts again · day ${ctx.loop + 1}`], seconds: 3.5 },
      { do: 'loop' },
    ],
    triggers: [{ on: 'timer', seconds: 0, next: 'intro' }],
  },
];

/** steps that happen at night (used by the debug jump to set the scene) */
export const NIGHT_STEPS = ['intro', 'tv', 'feelWatched', 'nothing', 'stalkerSeen', 'stalkerGone', 'gone', 'gotGlass', 'water', 'doorbell', 'peephole', 'visitorLeaves', 'backDoor', 'silence'];
