/**
 * Per-day escalation (docs/ESCALATION.md). The beats stay identical every
 * loop; this table decides what goes wrong. loop index → variant.
 */
export interface DayVariant {
  day: number;
  /** number of working TV videos (the remote half works from day 2) */
  videos: number;
  /** TV is off at the start and switches itself on */
  tvTurnsOnBySelf: boolean;
  /** short power cut while watching TV (seconds, 0 = none) */
  powerCut: number;
  /** the glass slips and shatters at the tap */
  glassBreaks: boolean;
  /** brown water from the tap */
  brownWater: boolean;
  /** doorbell keeps ringing until you look */
  doorbellNonstop: boolean;
  /** he smiles through the peephole */
  peepholeSmile: boolean;
  /** back door actually opens a crack after the rattle */
  backDoorCrack: boolean;
  /** rain in the morning, soaked package */
  rainMorning: boolean;
  /** where the package is in the morning */
  packageAt: 'porch' | 'kitchen';
  /** front door locked and the key gone → back garden route */
  frontDoorLocked: boolean;
  /** attempts needed to start the car */
  carStartTries: number;
  /** hours missing from the countdown */
  timerLessHours: number;
  /** he is inside the house when you get water */
  manInside: boolean;
  /** extra darkness (exposure multiplier) */
  exposure: number;
  /** lamp intensity multiplier */
  lampScale: number;
}

const BASE: DayVariant = {
  day: 1,
  videos: 5,
  tvTurnsOnBySelf: false,
  powerCut: 0,
  glassBreaks: false,
  brownWater: false,
  doorbellNonstop: false,
  peepholeSmile: false,
  backDoorCrack: false,
  rainMorning: false,
  packageAt: 'porch',
  frontDoorLocked: false,
  carStartTries: 1,
  timerLessHours: 0,
  manInside: false,
  exposure: 1,
  lampScale: 1,
};

/** Each day inherits everything from the day before (the day keeps getting worse). */
const DAYS: Partial<DayVariant>[] = [
  {},
  // 2 · small bad luck
  { videos: 3, glassBreaks: true, rainMorning: true },
  // 3 · uneasy
  { powerCut: 4, brownWater: true, peepholeSmile: true, backDoorCrack: true, carStartTries: 3 },
  // 4 · scary
  { tvTurnsOnBySelf: true, doorbellNonstop: true, packageAt: 'kitchen', timerLessHours: 3 },
  // 5 · wrong
  { manInside: true, frontDoorLocked: true, packageAt: 'porch', timerLessHours: 6, exposure: 0.9 },
  // 6 · climax placeholder: day 5, darker
  // TODO(climax): design the day-6 climax (ESCALATION.md "6. Climax") – for now the worst version of day 5.
  { exposure: 0.72, lampScale: 0.6, timerLessHours: 9, powerCut: 6 },
];

export function dayVariant(loop: number): DayVariant {
  const day = Math.max(1, Math.min(DAYS.length, loop));
  let v: DayVariant = { ...BASE };
  for (let i = 0; i < day; i++) v = { ...v, ...DAYS[i] };
  v.day = day;
  return v;
}

export const MAX_DAY = DAYS.length;
