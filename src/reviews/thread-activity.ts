/**
 * Fils touchés pendant un resync. Le listener y note chaque fil où quelque chose
 * vient de se passer ; le resync relit ces fils avant d'écrire, sinon ce qui est
 * arrivé après leur lecture serait effacé par la réécriture de l'index.
 *
 * Un seul resync à la fois (cf. index-lock.ts) : un seul relevé suffit.
 */
let recording: Set<string> | null = null;

/** Note un fil touché ; sans effet hors d'un resync. */
export function noteThreadActivity(threadId: string): void {
  recording?.add(threadId);
}

/** Exécute `fn` avec le relevé, vivant, des fils touchés depuis son début. */
export async function withThreadActivity<T>(fn: (touched: Set<string>) => Promise<T>): Promise<T> {
  const touched = new Set<string>();
  recording = touched;
  try {
    return await fn(touched);
  } finally {
    recording = null;
  }
}
