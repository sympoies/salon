import type { ConversationOutbox, QueuedReply } from "../../src/conversationOutbox.ts";
import type { Session } from "../../src/types.ts";

/** Seed a row written by the retired browser sender. */
export async function seedLegacyOutbox(store: ConversationOutbox, session: Session, item: QueuedReply): Promise<void> {
  await store.ready;
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("agent-console-conversation-outbox", 1);
    request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction("queues", "readwrite");
      tx.objectStore("queues").put({ key: JSON.stringify([store.namespace, session.machine, session.id]), namespace: store.namespace,
        machine: session.machine, session: session.id, items: [item] });
      tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
    });
  } finally { db.close(); }
  await store.verifyQueuedReplies(session.machine, session.id);
}
