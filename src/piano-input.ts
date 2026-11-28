import type { PianoNote } from './protocol.ts';

export type PendingPianoNotes = Map<number, (NonNullable<PianoNote> & { release?: true }) | null>;

export function stagePianoNote(pending: PendingPianoNotes, channel: number, note: PianoNote) {
  const previous = pending.get(channel);
  // Keep the newest hit only. If it is released before rendering, give that
  // quick tap one slice, then release it without replaying earlier hits.
  pending.set(channel, note ?? (previous ? { ...previous, release: true } : null));
}
