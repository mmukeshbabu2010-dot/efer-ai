import type { ChatMessage, Conversation } from '../types/workspace';

const DATABASE_NAME = 'efer-ai-local-workspace';
const DATABASE_VERSION = 1;
const SNAPSHOT_STORE = 'snapshots';
const SNAPSHOT_ID = 'primary-workspace';

export type LocalPersistenceStatus =
  | 'loading'
  | 'ready'
  | 'saving'
  | 'unavailable'
  | 'error';

export interface WorkspacePersistence {
  load(): Promise<Conversation[] | null>;
  save(conversations: Conversation[]): Promise<void>;
}

export class LocalPersistenceUnavailableError extends Error {
  constructor() {
    super('IndexedDB is not available in this browser context.');
    this.name = 'LocalPersistenceUnavailableError';
  }
}

interface WorkspaceSnapshot {
  id: string;
  schemaVersion: number;
  updatedAt: string;
  conversations: Conversation[];
}

const VALID_REACTION_SET = new Set<string>(['👍', '❤️', '💡', '🎯']);
const VALID_TRACE_STAGES = new Set<string>([
  'intent',
  'context',
  'route',
  'fallback',
  'stream',
  'complete',
  'error',
]);

function isMessageAttachmentSummary(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const att = value as { name?: unknown; kind?: unknown; sizeBytes?: unknown };
  return (
    typeof att.name === 'string' &&
    att.name.length > 0 &&
    (att.kind === 'file' || att.kind === 'image') &&
    typeof att.sizeBytes === 'number' &&
    Number.isFinite(att.sizeBytes) &&
    att.sizeBytes >= 0
  );
}

function isBrainTraceStep(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const step = value as { timestamp?: unknown; stage?: unknown; detail?: unknown };
  return (
    typeof step.timestamp === 'string' &&
    typeof step.stage === 'string' &&
    VALID_TRACE_STAGES.has(step.stage) &&
    typeof step.detail === 'string'
  );
}

function isChatMessage(value: unknown): value is ChatMessage {
  if (!value || typeof value !== 'object') return false;
  const msg = value as Partial<ChatMessage>;
  if (
    typeof msg.id !== 'string' ||
    !msg.id ||
    typeof msg.content !== 'string' ||
    typeof msg.timestamp !== 'string'
  ) {
    return false;
  }
  if (msg.role !== 'user' && msg.role !== 'assistant' && msg.role !== 'notice') {
    return false;
  }
  if (
    msg.reactions !== undefined &&
    (!Array.isArray(msg.reactions) ||
      !msg.reactions.every((r) => typeof r === 'string' && VALID_REACTION_SET.has(r)))
  ) {
    return false;
  }
  if (
    msg.attachments !== undefined &&
    (!Array.isArray(msg.attachments) ||
      !msg.attachments.every(isMessageAttachmentSummary))
  ) {
    return false;
  }
  if (
    msg.agentSteps !== undefined &&
    (!Array.isArray(msg.agentSteps) || !msg.agentSteps.every(isBrainTraceStep))
  ) {
    return false;
  }
  return true;
}

function isConversation(value: unknown): value is Conversation {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<Conversation>;
  return (
    typeof item.id === 'string' &&
    item.id.length > 0 &&
    typeof item.title === 'string' &&
    typeof item.capabilityId === 'string' &&
    typeof item.createdAt === 'string' &&
    typeof item.updatedAt === 'string' &&
    Array.isArray(item.messages) &&
    item.messages.every(isChatMessage) &&
    item.isIncognito !== true
  );
}

export function prepareConversationsForLocalStorage(
  conversations: Conversation[],
): Conversation[] {
  return conversations
    .filter((item) => !item.isIncognito)
    .map((conversation) => ({
      ...conversation,
      isIncognito: false,
      messages: conversation.messages.map((message) => ({
        ...message,
        status: message.status === 'streaming' ? 'aborted' : message.status,
      })),
    }));
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error ?? new Error('IndexedDB request failed.'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('IndexedDB transaction aborted.'));
    transaction.onerror = () =>
      reject(transaction.error ?? new Error('IndexedDB transaction failed.'));
  });
}

export function createIndexedDbWorkspacePersistence(
  factory: IDBFactory | undefined = globalThis.indexedDB,
): WorkspacePersistence {
  if (!factory) {
    return {
      load: async () => {
        throw new LocalPersistenceUnavailableError();
      },
      save: async () => {
        throw new LocalPersistenceUnavailableError();
      },
    };
  }

  let databasePromise: Promise<IDBDatabase> | null = null;
  let writeQueue: Promise<void> = Promise.resolve();

  const openDatabase = (): Promise<IDBDatabase> => {
    if (databasePromise) return databasePromise;

    databasePromise = new Promise((resolve, reject) => {
      const request = factory.open(DATABASE_NAME, DATABASE_VERSION);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(SNAPSHOT_STORE)) {
          request.result.createObjectStore(SNAPSHOT_STORE, { keyPath: 'id' });
        }
      };
      request.onsuccess = () => {
        const database = request.result;
        database.onversionchange = () => {
          database.close();
          databasePromise = null;
        };
        resolve(database);
      };
      request.onerror = () => {
        databasePromise = null;
        reject(
          request.error ?? new Error('Unable to open local workspace storage.'),
        );
      };
      request.onblocked = () => {
        databasePromise = null;
        reject(
          new Error('Local workspace storage upgrade is blocked by another tab.'),
        );
      };
    });

    return databasePromise;
  };

  return {
    async load() {
      const database = await openDatabase();
      const transaction = database.transaction(SNAPSHOT_STORE, 'readonly');
      const done = transactionDone(transaction);
      const snapshotRequest = requestResult<WorkspaceSnapshot | undefined>(
        transaction.objectStore(SNAPSHOT_STORE).get(SNAPSHOT_ID),
      );
      const [snapshot] = await Promise.all([snapshotRequest, done]);

      if (!snapshot) return null;
      if (
        snapshot.schemaVersion !== DATABASE_VERSION ||
        !Array.isArray(snapshot.conversations)
      ) {
        throw new Error(
          'The saved local workspace uses an unsupported storage format.',
        );
      }

      const validConversations = snapshot.conversations.filter(isConversation);
      if (validConversations.length !== snapshot.conversations.length) {
        throw new Error(
          'The saved local workspace contains invalid conversation records.',
        );
      }

      return validConversations;
    },

    save(conversations) {
      const snapshot: WorkspaceSnapshot = {
        id: SNAPSHOT_ID,
        schemaVersion: DATABASE_VERSION,
        updatedAt: new Date().toISOString(),
        conversations: prepareConversationsForLocalStorage(conversations),
      };

      const write = writeQueue
        .catch(() => undefined)
        .then(async () => {
          const database = await openDatabase();
          const transaction = database.transaction(SNAPSHOT_STORE, 'readwrite');
          const done = transactionDone(transaction);
          try {
            transaction.objectStore(SNAPSHOT_STORE).put(snapshot);
          } catch (error) {
            await done.catch(() => undefined);
            throw error;
          }
          await done;
        });

      writeQueue = write;
      return write;
    },
  };
}
