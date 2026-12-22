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
 * Rattrapage périodique de l'index : ce qui s'est passé pendant un arrêt du bot
 * (ou une coupure du gateway) n'arrive par aucun événement. Un passage raté se
 * retente après `retryMs`, un passage réussi revient après `everyMs`.
 */
export interface CatchUpDeps {
  catchUp: () => Promise<unknown>;
  onError: (e: unknown) => void;
  everyMs: number;
  retryMs: number;
}

export async function startCatchUpLoop(deps: CatchUpDeps): Promise<void> {
  let delay = deps.everyMs;
  try {
    await deps.catchUp();
  } catch (e) {
    deps.onError(e);
    delay = deps.retryMs;
  }
  setTimeout(() => void startCatchUpLoop(deps), delay);
}
