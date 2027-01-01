import { deleteMemories, type Writer } from './api.ts';

// Delete confirmation flow. The view renders the confirm/cancel pair while
// `pending` is set, and `confirmDelete` only issues the (hard) delete request
// for a resolved confirmation — a cancelled or already-consumed flow sends
// nothing, so a misclick can never destroy memory.
export type DeleteConfirmation = { pending: string | null };

export const idleConfirmation: DeleteConfirmation = { pending: null };
export const askDelete = (id: string): DeleteConfirmation => ({ pending: id });
export const cancelDelete = (): DeleteConfirmation => idleConfirmation;

export const resolveDelete = (state: DeleteConfirmation): { id: string | null; next: DeleteConfirmation } =>
  state.pending ? { id: state.pending, next: idleConfirmation } : { id: null, next: state };

// Resolve one confirmation and delete the memory. Returns false when the flow
// was cancelled or already consumed, in which case no request is sent.
export async function confirmDelete(write: Writer, state: DeleteConfirmation, onDeleted: (id: string) => void): Promise<boolean> {
  const { id } = resolveDelete(state);
  if (!id) return false;
  await deleteMemories(write, [id]);
  onDeleted(id);
  return true;
}
