export type CheckState = boolean | null; // null = not checked yet
export type ChecklistId = 'confluence' | 'decisions' | 'ai' | 'twg';
export interface ChecklistInput {
  confluence: CheckState;
  decisions: number | null;
  ai: CheckState;
  twg: CheckState;
}

export const buildChecklist = (i: ChecklistInput): { id: ChecklistId; ok: CheckState }[] => [
  { id: 'confluence', ok: i.confluence },
  { id: 'decisions', ok: i.decisions === null ? null : i.decisions > 0 },
  { id: 'ai', ok: i.ai },
  { id: 'twg', ok: i.twg },
];

/** 'full' at or over the cap (or a zero cap), 'warn' from 80 %. */
export const spendLevel = (spentMicros: number, capMicros: number): 'ok' | 'warn' | 'full' =>
  capMicros <= 0 || spentMicros >= capMicros ? 'full' : spentMicros >= capMicros * 0.8 ? 'warn' : 'ok';
