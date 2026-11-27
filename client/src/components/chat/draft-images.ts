const DB_NAME = 'arcremote';
const STORE = 'draft-images';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = work(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** The images of a draft, kept in IndexedDB because a phone photo does not fit in localStorage. Storage that is blocked reads as empty. */
export async function loadDraftImages(key: string): Promise<File[]> {
  try {
    const stored: unknown = await run('readonly', (store) => store.get(key));
    return Array.isArray(stored) ? stored.filter((item): item is File => item instanceof File) : [];
  } catch {
    return [];
  }
}

export async function saveDraftImages(key: string, files: File[]): Promise<void> {
  try {
    if (files.length > 0) await run('readwrite', (store) => store.put(files, key));
    else await run('readwrite', (store) => store.delete(key));
  } catch {
    // Storage can be blocked entirely (private mode); the images then stay in memory only.
  }
}
