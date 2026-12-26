/**
 * #8827 (#6382 W1, D-2026-12-11-005): what a surface shows for a Worker. A Worker may have no name; it is then shown
 * by its URN (`hrn:worker:<root>:<app-slug>:<slug>`), as it signs with it. Where the App's URN is not at hand or cannot
 * carry the fixed arity, the slug stands in, and with no slug the id. Nothing writes a nameless Worker before W3, so
 * every caller still sees the name today.
 */
import { composeWorkerUrn } from '../../../shared/lib/entityRef/workerUrn.js';
import { normalizeUrnForLookup } from '../../../shared/lib/urn.js';

export function workerDisplayName(
  worker: { id: string; name: string | null; slug?: string | null },
  // Required, so each caller decides: pass the App's stored URN, or null only where none can be had.
  appUrn: string | null,
): string {
  if (worker.name != null) return worker.name;
  if (appUrn && worker.slug) {
    try {
      return composeWorkerUrn(normalizeUrnForLookup(appUrn), worker.slug);
    } catch {
      /* an App URN the fixed arity cannot take: fall through to the slug */
    }
  }
  return worker.slug ?? worker.id;
}
