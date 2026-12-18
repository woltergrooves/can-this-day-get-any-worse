import type { Step, SeqContext, Action } from '../sequence/Sequence';

/**
 * "Can This Day Get Any Worse" — loop 1 script (evening → morning → timer),
 * written as data for the Sequence state machine. Every step can read
 * ctx.loop for escalation; the hooks used now are marked "escalation".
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

const L = (ctx: SeqContext) => ctx.loop;

export const STORY: Step[] = [
  // ───────────────────────────── NIGHT ─────────────────────────────
  {
    id: 'intro',
    objective: 'Watch something',
    enter: (ctx) => [
      { do: 'reset' },
      { do: 'lighting', preset: 'night' },
      { do: 'clock', h: 22, m: 47, running: true, scale: 1 },
      { do: 'seat', node: 'Sofa_Seat', yawRange: 3.14, pitchRange: 0.7 },
      { do: 'tv', on: true, menu: true, channel: -1, glitch: Math.min(1, (L(ctx) - 1) * 0.3) },
      { do: 'fade', to: 0, seconds: 2.5 },
      { do: 'say', text: L(ctx) === 1 ? 'Finally. Something mindless to watch.' : 'Wait… I have watched this before.', seconds: 4 },
    ],
    triggers: [{ on: 'event', name: 'tvPicked', next: 'tv' }],
  },
  {
    id: 'tv',
    objective: 'Watch TV',
    triggers: (ctx) => [{ on: 'timer', seconds: L(ctx) === 1 ? 18 : 10, next: 'feelWatched' }],
  },
  {
    id: 'feelWatched',
    objective: 'Look away from the TV',
    enter: (ctx) => [
      // escalation: each loop he stands a little closer to the glass
      { do: 'actor', who: 'casual', show: true, at: 'Stalker_Garden', approach: Math.min(4.5, (L(ctx) - 1) * 1.8), look: true },
      { do: 'tv', glitch: 0.25 + (L(ctx) - 1) * 0.3, menu: false },
      { do: 'wait', seconds: 1.5 },
      { do: 'say', text: '…why do I feel like someone is watching me?', seconds: 5 },
    ],
    triggers: [{ on: 'lookAt', target: 'actor:casual', seconds: 1.0, maxAngle: 11, next: 'stalkerSeen' }],
  },
  {
    id: 'stalkerSeen',
    objective: null,
    enter: [
      { do: 'sound', name: 'sting', strength: 1 },
      { do: 'stress', value: 0.8, seconds: 6 },
      { do: 'say', text: 'Who the hell is that?', seconds: 4 },
    ],
    triggers: [{ on: 'lookAway', target: 'actor:casual', seconds: 1.4, maxAngle: 45, next: 'stalkerGone' }],
  },
  {
    id: 'stalkerGone',
    enter: [{ do: 'actor', who: 'casual', show: false }],
    triggers: [{ on: 'lookAt', target: 'Stalker_Garden', seconds: 1.0, maxAngle: 16, next: 'gone' }],
  },
  {
    id: 'gone',
    enter: [
      { do: 'say', text: "He's gone.", seconds: 3 },
      { do: 'wait', seconds: 3 },
      { do: 'tv', menu: false },
      { do: 'say', text: 'My throat is dry. I need a glass of water.', seconds: 4 },
      { do: 'walk', at: 'Stand_Living' },
    ],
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
    enter: [
      { do: 'sound', name: 'water', at: 'Tap', seconds: 3 },
      { do: 'wait', seconds: 3.2 },
      { do: 'say', text: 'Better.', seconds: 2 },
    ],
    triggers: [{ on: 'timer', seconds: 3, next: 'doorbell' }],
  },
  {
    id: 'doorbell',
    objective: 'Check the front door',
    enter: (ctx) => {
      const a: Action[] = [
        { do: 'sound', name: 'doorbell', at: 'FrontDoor' },
        { do: 'wait', seconds: 1.4 },
        { do: 'say', text: "It's nearly eleven. Who rings at this hour?", seconds: 4 },
      ];
      // escalation: he keeps ringing on later loops
      for (let i = 1; i < L(ctx); i++) a.push({ do: 'wait', seconds: 2.5 }, { do: 'sound', name: 'doorbell', at: 'FrontDoor' });
      return a;
    },
    triggers: [{ on: 'interact', target: 'FrontDoor', prompt: 'Look through the peephole', range: 1.8, next: 'peephole' }],
  },
  {
    id: 'peephole',
    objective: null,
    enter: (ctx) => [
      { do: 'actor', who: 'suit', show: true, at: 'Visitor_Spot', approach: Math.min(0.45, (L(ctx) - 1) * 0.25), look: true },
      { do: 'peephole', on: true },
      { do: 'wait', seconds: 1.2 },
      { do: 'sound', name: 'sting', strength: 0.5 },
      { do: 'say', text: "It's him. The man from the garden…", seconds: 4 },
    ],
    triggers: [{ on: 'timer', seconds: 8, next: 'visitorLeaves' }],
  },
  {
    id: 'visitorLeaves',
    enter: [
      { do: 'say', text: 'In a suit?', seconds: 3 },
      { do: 'wait', seconds: 2 },
      { do: 'walkActor', who: 'suit', to: [3.2, 0.1, 8], speed: 0.8, wait: true },
      { do: 'actor', who: 'suit', show: false },
      { do: 'peephole', on: false },
      { do: 'say', text: 'He left. Good.', seconds: 3 },
    ],
    triggers: [{ on: 'timer', seconds: 3, next: 'backDoor' }],
  },
  {
    id: 'backDoor',
    enter: (ctx) => [
      { do: 'sound', name: 'rattle', at: 'BackDoor_Handle', seconds: 4 + L(ctx), violence: Math.min(2, 0.7 + L(ctx) * 0.3) },
      { do: 'jiggle', target: 'BackDoor_Handle', seconds: 4 + L(ctx), amount: 0.6 },
      { do: 'stress', value: 0.7, seconds: 6 },
      { do: 'say', text: 'The back door… he is trying the back door!', seconds: 4 },
    ],
    triggers: (ctx) => [{ on: 'timer', seconds: 5 + L(ctx), next: 'silence' }],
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
    enter: (ctx) => [
      { do: 'fade', to: 1, seconds: 3 },
      { do: 'hold', item: null },
      { do: 'place', item: 'Glass', at: 'Glass_Home' },
      { do: 'lighting', preset: 'dawn' },
      { do: 'clock', h: 6, m: 58, running: true, scale: 60 },
      { do: 'show', target: 'Package_Box', visible: true },
      { do: 'place', item: 'Package_Box', at: 'Package_Spot' },
      { do: 'walk', at: 'Spawn_Day' },
      { do: 'title', lines: [`DAY ${L(ctx)}`, '06:58'], seconds: 3 },
      { do: 'fade', to: 0, seconds: 2 },
      { do: 'say', text: "Overslept. I'm going to be late for work.", seconds: 4 },
    ],
    triggers: [{ on: 'interact', target: 'FrontDoor', prompt: 'Open the door', range: 2.0, next: 'frontDoorOpen' }],
  },
  {
    id: 'frontDoorOpen',
    objective: 'Leave for work',
    enter: [{ do: 'door', name: 'FrontDoor', open: true, speed: 1.2 }],
    triggers: [{ on: 'lookAt', target: 'Package_Box', seconds: 0.5, maxAngle: 14, next: 'packageSeen' }],
  },
  {
    id: 'packageSeen',
    enter: [{ do: 'say', text: 'A package? There is a note on it.', seconds: 3 }],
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
    enter: [
      { do: 'hold', item: 'Package_Box' },
      { do: 'say', text: 'No time. I will open it in the car.', seconds: 3 },
    ],
    triggers: [{ on: 'interact', target: 'Car_DriverDoor', prompt: 'Get in the car', range: 2.6, next: 'inCar' }],
  },
  {
    id: 'inCar',
    objective: null,
    enter: [
      { do: 'animate', target: 'Car_DriverDoor', rotY: -1.1, duration: 0.6 },
      { do: 'fade', to: 1, seconds: 0.5 },
      { do: 'hold', item: null },
      { do: 'place', item: 'Package_Box', at: 'Car_PassengerSeat' },
      { do: 'seat', node: 'Car_DriverSeat', yawRange: 1.5, pitchRange: 0.8 },
      { do: 'animate', target: 'Car_DriverDoor', rotY: 0, duration: 0.01 },
      { do: 'sound', name: 'thud', level: 0.6, freq: 90 },
      { do: 'fade', to: 0, seconds: 0.8 },
      { do: 'say', text: 'Still half dark out. What could he possibly want to return?', seconds: 4 },
    ],
    triggers: [{ on: 'interact', target: 'Package_Box', prompt: 'Open the box', range: 1.6, next: 'openBox' }],
  },
  {
    id: 'openBox',
    enter: [
      { do: 'sound', name: 'rustle', seconds: 0.8 },
      { do: 'openLid', duration: 1.0 },
      { do: 'wait', seconds: 0.6 },
      { do: 'timer', start: true },
      { do: 'sound', name: 'beep' },
      { do: 'stress', value: 0.6, seconds: 4 },
      { do: 'wait', seconds: 1.5 },
      { do: 'say', text: "A timer. It's counting down… to midnight.", seconds: 5 },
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
      { do: 'title', lines: ['00:00', `it starts again · loop ${L(ctx) + 1}`], seconds: 3.5 },
      { do: 'loop' },
    ],
    triggers: [{ on: 'timer', seconds: 0, next: 'intro' }],
  },
];
