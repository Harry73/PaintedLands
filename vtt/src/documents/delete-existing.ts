/**
 * Delete embedded documents safely even when concurrent cleanups (undo + combat end) race on the same IDs.
 */
type EmbeddedType = "ActiveEffect" | "Token" | "Item";

interface Parent {
    uuid?: string | null;
    getEmbeddedCollection(type: EmbeddedType): { has(id: string): boolean };
    deleteEmbeddedDocuments(type: EmbeddedType, ids: string[]): Promise<unknown>;
}

const inFlight = new Map<string, Promise<unknown>>();

export async function deleteExisting(parent: unknown, type: EmbeddedType, ids: string[]): Promise<void> {
    const p = parent as Parent | null;
    if (!p) return;
    const key = (id: string) => `${p.uuid ?? ""}/${type}/${id}`;
    const waiting = [...new Set(ids)].map((id) => inFlight.get(key(id))).filter((w): w is Promise<unknown> => !!w);
    const mine = [...new Set(ids)].filter((id) => !inFlight.has(key(id)) && p.getEmbeddedCollection(type).has(id));
    if (mine.length) {
        const request = p.deleteEmbeddedDocuments(type, mine);
        for (const id of mine) inFlight.set(key(id), request);
        try {
            await request;
        } finally {
            for (const id of mine) inFlight.delete(key(id));
        }
    }
    await Promise.allSettled(waiting);
}
