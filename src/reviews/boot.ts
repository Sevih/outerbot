/**
 * Démarrage du forum-sync et rattrapage de l'index — logique PURE (dépendances injectées, testée à sec).
 *
 * Le forum-sync crée un post pour chaque perso absent de l'index : parti sur
 * une base vide, il doublerait tous les posts du forum. Sur base vide, l'index
 * se reconstruit donc d'abord depuis Discord (resync) ; un resync raté (site
 * pas encore prêt au redémarrage de la stack…) se retente après `retryMs`, tant
 * que la base reste vide.
 */
export interface IndexThenStartDeps {
  isEmpty: () => boolean;
  resync: () => Promise<unknown>;
  start: () => void;
  onError: (e: unknown) => void;
  retryMs: number;
}

export async function indexThenStart(deps: IndexThenStartDeps): Promise<void> {
  if (deps.isEmpty()) {
    try {
      await deps.resync();
    } catch (e) {
      deps.onError(e);
      setTimeout(() => void indexThenStart(deps), deps.retryMs);
      return;
    }
  }
  deps.start();
}

/**
 * Passage répété : un passage raté se retente après `retryMs`, un passage réussi
 * revient après `everyMs`. Rend de quoi en lancer un tout de suite ; demandé
 * pendant un passage, il part juste après (celui en cours a pu lire trop tôt).
 */
export interface RetryLoopDeps {
  run: () => Promise<unknown>;
  onError: (e: unknown) => void;
  everyMs: number;
  retryMs: number;
}

export function startRetryLoop(deps: RetryLoopDeps): () => void {
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let again = false;
  const pass = async (): Promise<void> => {
    if (running) {
      again = true;
      return;
    }
    clearTimeout(timer);
    running = true;
    let delay = deps.everyMs;
    try {
      await deps.run();
    } catch (e) {
      deps.onError(e);
      delay = deps.retryMs;
    }
    running = false;
    if (again) delay = 0;
    again = false;
    timer = setTimeout(() => void pass(), delay);
  };
  void pass();
  return () => void pass();
}
