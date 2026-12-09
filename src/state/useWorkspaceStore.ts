import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  createIndexedDbWorkspacePersistence,
  LocalPersistenceUnavailableError,
  type LocalPersistenceStatus,
  type WorkspacePersistence,
} from '../storage/IndexedDbWorkspacePersistence';
import {
  clearByokCredentialsFromStorage,
  CLIENT_BYOK_MODEL_PREFIX,
  CLIENT_BYOK_PROVIDER_ID,
  ClientByokAdapter,
  loadByokProvidersWithMigrationStatus,
  saveByokProvidersToStorage,
  toByokRegistryModelId,
  validateByokDraft,
  type ByokConnectionTestInput,
  type ByokProviderConfig,
  type ByokProviderDraft,
} from '../brain/adapters/ClientByokAdapter';
import {
  incrementByokProviderUsage,
  loadByokUsageFromStorage,
  removeByokProviderUsage,
  saveByokUsageToStorage,
  type ByokUsageMap,
} from '../brain/byokUsageStore';
import {
  isLocalOllamaEndpoint,
  normalizeOllamaBaseUrl,
  OllamaAdapter,
} from '../brain/adapters/OllamaAdapter';
import {
  loadProxyAccessTokenFromSession,
  saveProxyAccessTokenToSession,
  ServerProxyAdapter,
  type ServerProxyStatus,
} from '../brain/adapters/ServerProxyAdapter';
import {
  createInitialConversations,
  EFER_CAPABILITIES,
  EFER_PLANNED_SECTIONS,
} from '../brain/capabilities';
import { createDefaultEferBrain, type EferBrain } from '../brain/eferBrain';
import { canUseRememberedPermission } from '../brain/fallbackPolicy';
import {
  loadMemoriesFromStorage,
  saveMemoriesToStorage,
} from '../brain/memoryStore';
import {
  DEFAULT_DEMO_PRIMARY_MODEL_ID,
  DEFAULT_OLLAMA_MODEL_ID,
} from '../brain/modelRegistry';
import type {
  BrainTraceStep,
  FallbackConsentRequest,
  FallbackDecision,
  FallbackMode,
  MemoryCategory,
  MemoryItem,
  ProviderHealthStatus,
} from '../brain/types';
import type {
  ActivityLogEntry,
  ActiveWorkspaceView,
  CapabilityId,
  ChatMessage,
  Conversation,
  DraftAttachment,
  MessageReaction,
  PendingFallbackConsent,
  PlannedSectionId,
  SendMessageResult,
  ThemeMode,
} from '../types/workspace';

function formatCurrentTime(): string {
  return new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date());
}

function buildConversationTitle(input: string): string {
  const cleaned = input.trim().replace(/\s+/g, ' ');
  if (!cleaned) return 'New conversation';
  return cleaned.length > 42 ? `${cleaned.slice(0, 42)}…` : cleaned;
}

function createIncognitoSession(): Conversation {
  const timestamp = formatCurrentTime();
  return {
    id: `incognito-${Date.now()}`,
    title: 'Incognito Session',
    capabilityId: 'general-chat',
    messages: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    isIncognito: true,
  };
}

export interface WorkspaceStoreOptions {
  brain?: EferBrain;
  persistence?: WorkspacePersistence;
}

/**
 * Workspace store backed by EFER Brain.
 *
 * Persistence & Privacy boundary:
 * - Normal conversation snapshots are stored locally in IndexedDB only.
 * - Incognito sessions, drafts, and provider credentials are never written by IndexedDB persistence.
 * - Normal conversations and Incognito sessions are strictly separated in React state.
 * - Exiting Incognito aborts any active stream and wipes `incognitoConversation`
 *   from memory immediately so no chunks can leak back after exit.
 */
export function useWorkspaceStore(options: WorkspaceStoreOptions = {}) {
  const brainRef = useRef<EferBrain | null>(null);
  if (!brainRef.current) {
    brainRef.current = options.brain ?? createDefaultEferBrain();
  }
  const brain = brainRef.current;

  const [theme, setTheme] = useState<ThemeMode>('light');
  const [conversations, setConversations] = useState<Conversation[]>(() =>
    createInitialConversations(),
  );
  const initialConversationsRef = useRef<Conversation[]>(conversations);
  const persistenceRef = useRef<WorkspacePersistence | null>(null);
  if (!persistenceRef.current) {
    persistenceRef.current =
      options.persistence ?? createIndexedDbWorkspacePersistence();
  }
  const hasHydratedWorkspaceRef = useRef<boolean>(false);
  const persistenceLoadBlockedRef = useRef<boolean>(false);
  const lastSavedConversationsRef = useRef<Conversation[] | null>(null);
  const pendingSaveConversationsRef = useRef<Conversation[] | null>(null);
  const saveTimeoutRef = useRef<number | null>(null);
  const [localPersistenceStatus, setLocalPersistenceStatus] =
    useState<LocalPersistenceStatus>('loading');
  const localPersistenceStatusRef = useRef<LocalPersistenceStatus>('loading');
  const updateLocalPersistenceStatus = useCallback((next: LocalPersistenceStatus) => {
    localPersistenceStatusRef.current = next;
    setLocalPersistenceStatus(next);
  }, []);
  const [activeConversationId, setActiveConversationId] = useState<string>('thread-new-1');
  const [incognitoConversation, setIncognitoConversation] = useState<Conversation | null>(null);
  const [activeView, setActiveView] = useState<ActiveWorkspaceView>({ kind: 'chat' });
  const [activeCapabilityMode, setActiveCapabilityMode] =
    useState<CapabilityId>('general-chat');

  const [isDesktopSidebarOpen, setIsDesktopSidebarOpen] = useState<boolean>(true);
  const [isMobileDrawerOpen, setIsMobileDrawerOpen] = useState<boolean>(false);

  const [composerText, setComposerText] = useState<string>('');
  const [composerError, setComposerError] = useState<string | null>(null);
  const [workspaceNotice, setWorkspaceNotice] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [selectedStarterId, setSelectedStarterId] = useState<string | null>(null);
  const [composerFocusTick, setComposerFocusTick] = useState<number>(0);

  const [draftAttachments, setDraftAttachments] = useState<DraftAttachment[]>([]);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);

  const [selectedModelId, setSelectedModelId] = useState<string>(
    () => brain.models.getDefaultModel()?.id ?? DEFAULT_DEMO_PRIMARY_MODEL_ID,
  );
  const [modelsVersion, setModelsVersion] = useState<number>(0);
  const [fallbackMode, setFallbackModeState] = useState<FallbackMode>(() =>
    brain.getFallbackMode(),
  );
  const [pendingFallback, setPendingFallback] = useState<PendingFallbackConsent | null>(null);
  const [activityLogs, setActivityLogs] = useState<ActivityLogEntry[]>([]);
  const [memories, setMemories] = useState<MemoryItem[]>(() => loadMemoriesFromStorage());

  const [ollamaBaseUrl, setOllamaBaseUrl] = useState<string>(() => {
    const adapter = brain.adapters.get('local-ollama');
    return adapter instanceof OllamaAdapter ? adapter.getBaseUrl() : 'http://localhost:11434';
  });
  const [ollamaModelName, setOllamaModelName] = useState<string>(() =>
    DEFAULT_OLLAMA_MODEL_ID.replace(/^ollama:/, ''),
  );
  const [ollamaConfigError, setOllamaConfigError] = useState<string | null>(null);
  const [ollamaHealth, setOllamaHealth] = useState<ProviderHealthStatus | null>(null);
  const [isCheckingOllama, setIsCheckingOllama] = useState<boolean>(false);

  const [serverProxyStatus, setServerProxyStatus] = useState<ServerProxyStatus | null>(null);
  const [isCheckingProxy, setIsCheckingProxy] = useState<boolean>(false);
  const [proxyAccessToken, setProxyAccessToken] = useState<string>(() =>
    loadProxyAccessTokenFromSession(),
  );
  const initialByokRef = useRef<{
    providers: ByokProviderConfig[];
    warning: string | null;
  } | null>(null);
  if (!initialByokRef.current) {
    const adapter = brain.adapters.get(CLIENT_BYOK_PROVIDER_ID);
    if (adapter instanceof ClientByokAdapter) {
      const result = adapter.getProvidersWithMigrationStatus();
      initialByokRef.current = {
        providers: result.providers,
        warning: result.warning ?? adapter.getLastMigrationWarning(),
      };
    } else {
      const result = loadByokProvidersWithMigrationStatus();
      initialByokRef.current = {
        providers: result.providers,
        warning: result.warning ?? null,
      };
    }
  }
  const [byokProviders, setByokProviders] = useState<ByokProviderConfig[]>(
    () => initialByokRef.current?.providers ?? [],
  );
  const [byokMigrationWarning, setByokMigrationWarning] = useState<string | null>(
    () => initialByokRef.current?.warning ?? null,
  );
  const [byokUsage, setByokUsage] = useState<ByokUsageMap>(() =>
    loadByokUsageFromStorage(),
  );

  const isIncognito = incognitoConversation !== null;

  const submissionLockRef = useRef<boolean>(false);
  const composerTextRef = useRef<string>(composerText);
  const draftAttachmentsRef = useRef<DraftAttachment[]>(draftAttachments);
  const conversationsRef = useRef<Conversation[]>(conversations);
  const incognitoRef = useRef<Conversation | null>(incognitoConversation);
  const activeConversationIdRef = useRef<string>(activeConversationId);
  const selectedModelIdRef = useRef<string>(selectedModelId);
  const isIncognitoRef = useRef<boolean>(isIncognito);
  const memoriesRef = useRef<MemoryItem[]>(memories);
  const activeCapabilityModeRef = useRef<CapabilityId>(activeCapabilityMode);
  const byokProvidersRef = useRef<ByokProviderConfig[]>(byokProviders);
  const isMountedRef = useRef<boolean>(true);
  const idSequenceRef = useRef<number>(0);
  const activeAbortControllerRef = useRef<AbortController | null>(null);
  const pendingFallbackResolverRef = useRef<((decision: FallbackDecision) => void) | null>(
    null,
  );
  const pendingConsentRequestRef = useRef<FallbackConsentRequest | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      activeAbortControllerRef.current?.abort();
      activeAbortControllerRef.current = null;
      pendingFallbackResolverRef.current = null;
      pendingConsentRequestRef.current = null;
      for (const att of draftAttachmentsRef.current) {
        if (att.previewUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) {
          URL.revokeObjectURL(att.previewUrl);
        }
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const persistence = persistenceRef.current;
    if (!persistence) return undefined;

    void persistence
      .load()
      .then(async (savedConversations) => {
        if (cancelled) return;
        if (savedConversations && savedConversations.length > 0) {
          const current = conversationsRef.current;
          if (current === initialConversationsRef.current) {
            conversationsRef.current = savedConversations;
            lastSavedConversationsRef.current = savedConversations;
            setConversations(savedConversations);
            if (activeConversationIdRef.current === 'thread-new-1') {
              activeConversationIdRef.current = savedConversations[0].id;
              setActiveConversationId(savedConversations[0].id);
            }
          } else {
            const currentIds = new Set(current.map((item) => item.id));
            const merged = [
              ...current,
              ...savedConversations.filter((item) => !currentIds.has(item.id)),
            ];
            conversationsRef.current = merged;
            setConversations(merged);
          }
          hasHydratedWorkspaceRef.current = true;
          if (isMountedRef.current) {
            updateLocalPersistenceStatus('ready');
          }
          return;
        }

        hasHydratedWorkspaceRef.current = true;
        try {
          if (isMountedRef.current) {
            updateLocalPersistenceStatus('saving');
          }
          await persistence.save(conversationsRef.current);
          lastSavedConversationsRef.current = conversationsRef.current;
          if (!cancelled && isMountedRef.current) {
            updateLocalPersistenceStatus('ready');
          }
        } catch {
          if (!cancelled && isMountedRef.current) {
            updateLocalPersistenceStatus('error');
          }
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        const isUnavailable = error instanceof LocalPersistenceUnavailableError;
        persistenceLoadBlockedRef.current = !isUnavailable;
        hasHydratedWorkspaceRef.current = true;
        if (isMountedRef.current) {
          updateLocalPersistenceStatus(
            isUnavailable ? 'unavailable' : 'error',
          );
        }
      });

    return () => {
      cancelled = true;
    };
  }, [updateLocalPersistenceStatus]);

  useEffect(() => {
    draftAttachmentsRef.current = draftAttachments;
  }, [draftAttachments]);

  useEffect(() => {
    memoriesRef.current = memories;
    saveMemoriesToStorage(memories);
  }, [memories]);

  useEffect(() => {
    saveByokUsageToStorage(byokUsage);
  }, [byokUsage]);

  useEffect(() => {
    activeCapabilityModeRef.current = activeCapabilityMode;
  }, [activeCapabilityMode]);

  useEffect(() => {
    composerTextRef.current = composerText;
  }, [composerText]);

  useEffect(() => {
    conversationsRef.current = conversations;
  }, [conversations]);

  useEffect(() => {
    if (
      !hasHydratedWorkspaceRef.current ||
      persistenceLoadBlockedRef.current ||
      isIncognito ||
      localPersistenceStatusRef.current === 'unavailable'
    ) {
      return undefined;
    }
    if (conversations === lastSavedConversationsRef.current) {
      return undefined;
    }
    const persistence = persistenceRef.current;
    if (!persistence) return undefined;

    const flushSave = (target: Conversation[]) => {
      if (isIncognitoRef.current) return;
      pendingSaveConversationsRef.current = null;
      if (saveTimeoutRef.current !== null) {
        window.clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
      }
      if (isMountedRef.current) {
        updateLocalPersistenceStatus('saving');
      }
      void persistence
        .save(target)
        .then(() => {
          lastSavedConversationsRef.current = target;
          if (isMountedRef.current) {
            updateLocalPersistenceStatus('ready');
          }
        })
        .catch(() => {
          if (isMountedRef.current) {
            updateLocalPersistenceStatus('error');
          }
        });
    };

    pendingSaveConversationsRef.current = conversations;
    saveTimeoutRef.current = window.setTimeout(() => {
      const pending = pendingSaveConversationsRef.current;
      if (pending) {
        flushSave(pending);
      }
    }, 350);

    const handlePageHide = () => {
      const pending = pendingSaveConversationsRef.current;
      if (pending && !isIncognitoRef.current) {
        flushSave(pending);
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        handlePageHide();
      }
    };

    window.addEventListener('pagehide', handlePageHide);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      if (saveTimeoutRef.current !== null) {
        window.clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
      }
      window.removeEventListener('pagehide', handlePageHide);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [conversations, isIncognito, updateLocalPersistenceStatus]);

  useEffect(() => {
    incognitoRef.current = incognitoConversation;
  }, [incognitoConversation]);

  useEffect(() => {
    activeConversationIdRef.current = activeConversationId;
  }, [activeConversationId]);

  useEffect(() => {
    selectedModelIdRef.current = selectedModelId;
  }, [selectedModelId]);

  useEffect(() => {
    isIncognitoRef.current = isIncognito;
  }, [isIncognito]);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
  }, [theme]);

  const activeConversation = useMemo(() => {
    if (incognitoConversation) return incognitoConversation;
    return conversations.find((item) => item.id === activeConversationId) ?? null;
  }, [incognitoConversation, conversations, activeConversationId]);

  const availableModels = useMemo(() => {
    void modelsVersion;
    return brain.listModels();
  }, [brain, modelsVersion]);

  const activeCapability = useMemo(
    () =>
      EFER_CAPABILITIES.find(
        (cap) =>
          cap.id ===
          (activeView.kind === 'planned-capability'
            ? activeView.capabilityId
            : 'general-chat'),
      ) ?? EFER_CAPABILITIES[0],
    [activeView],
  );

  const activePlannedSection = useMemo(
    () =>
      activeView.kind === 'planned-section'
        ? EFER_PLANNED_SECTIONS.find((sec) => sec.id === activeView.sectionId) ?? null
        : null,
    [activeView],
  );

  const setFallbackMode = useCallback(
    (mode: FallbackMode) => {
      brain.setFallbackMode(mode);
      setFallbackModeState(mode);
    },
    [brain],
  );

  const selectModel = useCallback((modelId: string) => {
    selectedModelIdRef.current = modelId;
    setSelectedModelId(modelId);
  }, []);

  const setProviderEnabled = useCallback(
    (providerId: 'mock-demo' | 'local-ollama' | 'server-proxy', enabled: boolean) => {
      brain.models.setProviderAvailability(providerId, enabled ? 'active' : 'disabled');
      setModelsVersion((prev) => prev + 1);

      const currentModel = brain.models.getModel(selectedModelIdRef.current);
      if (!currentModel || currentModel.availability !== 'active') {
        const nextDefault = brain.models.getDefaultModel()?.id ?? DEFAULT_DEMO_PRIMARY_MODEL_ID;
        selectedModelIdRef.current = nextDefault;
        setSelectedModelId(nextDefault);
      }
    },
    [brain],
  );

  const updateOllamaConfig = useCallback(
    (rawBaseUrl: string, rawModelName: string): { ok: boolean; error?: string } => {
      let normalizedUrl: string;
      try {
        normalizedUrl = normalizeOllamaBaseUrl(rawBaseUrl);
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : 'Please enter a valid http:// or https:// Ollama endpoint URL.';
        setOllamaConfigError(message);
        return { ok: false, error: message };
      }

      const cleanModelName = rawModelName.trim().replace(/^ollama:/i, '');
      if (!cleanModelName) {
        const message = 'Please specify a local Ollama model name (for example: llama3.2).';
        setOllamaConfigError(message);
        return { ok: false, error: message };
      }

      const adapter = brain.adapters.get('local-ollama');
      if (adapter instanceof OllamaAdapter) {
        adapter.setBaseUrl(normalizedUrl);
      }

      const existingOllamaModels = brain.models
        .listModels()
        .filter((model) => model.providerId === 'local-ollama');
      const currentAvailability =
        existingOllamaModels[0]?.availability === 'active' ? 'active' : 'disabled';
      const nextModelId = `ollama:${cleanModelName}`;
      const wasSelected = existingOllamaModels.some(
        (model) => model.id === selectedModelIdRef.current,
      );

      for (const existing of existingOllamaModels) {
        if (existing.id !== nextModelId) {
          brain.models.removeModel(existing.id);
        }
      }

      const isLocalEndpoint = isLocalOllamaEndpoint(normalizedUrl);
      brain.models.upsertModel({
        id: nextModelId,
        providerId: 'local-ollama',
        displayName: `Ollama · ${cleanModelName}`,
        shortDescription: isLocalEndpoint
          ? `Local Ollama runtime at ${normalizedUrl}.`
          : `Remote Ollama endpoint at ${normalizedUrl}.`,
        capabilities: {
          chat: true,
          streaming: true,
          code: true,
          reasoning: true,
          vision: false,
          localExecution: isLocalEndpoint,
        },
        contextWindowTokens: 8192,
        privacyTier: isLocalEndpoint ? 'local-device' : 'remote-endpoint',
        availability: currentAvailability,
      });

      if (wasSelected) {
        selectedModelIdRef.current = nextModelId;
        setSelectedModelId(nextModelId);
      }

      setOllamaBaseUrl(normalizedUrl);
      setOllamaModelName(cleanModelName);
      setOllamaConfigError(null);
      setOllamaHealth(null);
      setModelsVersion((prev) => prev + 1);
      return { ok: true };
    },
    [brain],
  );

  const testOllamaConnection = useCallback(async (): Promise<ProviderHealthStatus> => {
    setIsCheckingOllama(true);
    try {
      const adapter = brain.adapters.get('local-ollama');
      if (!(adapter instanceof OllamaAdapter)) {
        const status: ProviderHealthStatus = {
          providerId: 'local-ollama',
          healthy: false,
          detail: 'Local Ollama adapter is not registered.',
        };
        if (isMountedRef.current) setOllamaHealth(status);
        return status;
      }
      const status = await adapter.checkHealth();
      if (isMountedRef.current) setOllamaHealth(status);
      return status;
    } finally {
      if (isMountedRef.current) setIsCheckingOllama(false);
    }
  }, [brain]);

  const updateProxyAccessToken = useCallback(
    (nextToken: string) => {
      const cleaned = nextToken.replace(/[\u0000-\u001f\u007f]/g, '').trim();
      saveProxyAccessTokenToSession(cleaned);
      const adapter = brain.adapters.get('server-proxy');
      if (adapter instanceof ServerProxyAdapter) {
        adapter.setAccessToken(cleaned);
      }
      setProxyAccessToken(cleaned);
    },
    [brain],
  );

  const checkServerProxy = useCallback(async (): Promise<ServerProxyStatus> => {
    setIsCheckingProxy(true);
    try {
      const adapter = brain.adapters.get('server-proxy');
      if (!(adapter instanceof ServerProxyAdapter)) {
        const status: ServerProxyStatus = {
          reachable: false,
          configured: { gemini: false, groq: false, openrouter: false },
          detail: 'Server Proxy adapter is not registered.',
        };
        if (isMountedRef.current) setServerProxyStatus(status);
        return status;
      }
      const status = await adapter.inspectProxyProviders();
      if (isMountedRef.current) setServerProxyStatus(status);
      return status;
    } finally {
      if (isMountedRef.current) setIsCheckingProxy(false);
    }
  }, [brain]);

  const syncByokList = useCallback(
    (nextProviders: ByokProviderConfig[]) => {
      const adapter = brain.adapters.get(CLIENT_BYOK_PROVIDER_ID);
      let writeResult;
      if (adapter instanceof ClientByokAdapter) {
        writeResult = adapter.setProviders(nextProviders);
        adapter.syncModelsToRegistry(brain.models);
      } else {
        writeResult = saveByokProvidersToStorage(nextProviders);
      }
      if (!writeResult.ok && writeResult.error) {
        setByokMigrationWarning(writeResult.error);
      } else if (writeResult.ok) {
        setByokMigrationWarning(null);
      }
      byokProvidersRef.current = nextProviders;
      setByokProviders(nextProviders);
      setModelsVersion((prev) => prev + 1);

      const currentModel = brain.models.getModel(selectedModelIdRef.current);
      if (!currentModel || currentModel.availability !== 'active') {
        const nextDefault =
          brain.models.getDefaultModel()?.id ?? DEFAULT_DEMO_PRIMARY_MODEL_ID;
        selectedModelIdRef.current = nextDefault;
        setSelectedModelId(nextDefault);
      }
    },
    [brain],
  );

  const addByokProvider = useCallback(
    (
      draft: ByokProviderDraft,
    ): {
      ok: boolean;
      error?: string;
      provider?: ByokProviderConfig;
      registryModelId?: string;
    } => {
      const validation = validateByokDraft(draft);
      if (!validation.ok) {
        return { ok: false, error: validation.error };
      }

      idSequenceRef.current += 1;
      const now = new Date().toISOString();
      const provider: ByokProviderConfig = {
        id: `custom-${Date.now()}-${idSequenceRef.current}`,
        presetId: draft.presetId,
        displayName: validation.cleanName,
        baseUrl: validation.normalizedBaseUrl,
        modelId: validation.cleanModelId,
        apiKey: validation.cleanApiKey,
        capabilities: validation.tags,
        enabled: draft.enabled !== false,
        rememberKeyOnDevice: draft.rememberKeyOnDevice === true,
        createdAt: now,
        updatedAt: now,
      };

      const next = [...byokProvidersRef.current, provider];
      syncByokList(next);
      return {
        ok: true,
        provider,
        registryModelId: toByokRegistryModelId(provider.id),
      };
    },
    [syncByokList],
  );

  const updateByokProvider = useCallback(
    (
      id: string,
      draft: ByokProviderDraft,
    ): { ok: boolean; error?: string; provider?: ByokProviderConfig } => {
      const validation = validateByokDraft(draft);
      if (!validation.ok) {
        return { ok: false, error: validation.error };
      }

      let updatedProvider: ByokProviderConfig | undefined;
      const now = new Date().toISOString();
      const next = byokProvidersRef.current.map((item) => {
        if (item.id !== id) return item;
        const hadNoKey = item.apiKey.trim().length === 0;
        updatedProvider = {
          ...item,
          presetId: draft.presetId,
          displayName: validation.cleanName,
          baseUrl: validation.normalizedBaseUrl,
          modelId: validation.cleanModelId,
          apiKey: validation.cleanApiKey,
          capabilities: validation.tags,
          enabled: draft.enabled ?? (hadNoKey ? true : item.enabled),
          rememberKeyOnDevice:
            draft.rememberKeyOnDevice !== undefined
              ? draft.rememberKeyOnDevice
              : item.rememberKeyOnDevice === true,
          updatedAt: now,
        };
        return updatedProvider;
      });

      if (!updatedProvider) {
        return { ok: false, error: 'Custom API entry could not be found.' };
      }

      syncByokList(next);
      return { ok: true, provider: updatedProvider };
    },
    [syncByokList],
  );

  const toggleByokProvider = useCallback(
    (id: string, enabled?: boolean) => {
      const now = new Date().toISOString();
      const next = byokProvidersRef.current.map((item) => {
        if (item.id !== id) return item;
        const desired = enabled !== undefined ? enabled : !item.enabled;
        const hasKey = item.apiKey.trim().length > 0;
        return {
          ...item,
          enabled: hasKey ? desired : false,
          updatedAt: now,
        };
      });
      syncByokList(next);
    },
    [syncByokList],
  );

  const clearByokProviderKey = useCallback(
    (id: string) => {
      const now = new Date().toISOString();
      const next = byokProvidersRef.current.map((item) =>
        item.id === id
          ? {
              ...item,
              apiKey: '',
              enabled: false,
              rememberKeyOnDevice: false,
              updatedAt: now,
            }
          : item,
      );
      syncByokList(next);
    },
    [syncByokList],
  );

  const clearAllByokCredentials = useCallback(() => {
    const now = new Date().toISOString();
    const next = byokProvidersRef.current.map((item) => ({
      ...item,
      apiKey: '',
      enabled: false,
      rememberKeyOnDevice: false,
      updatedAt: now,
    }));
    clearByokCredentialsFromStorage();
    updateProxyAccessToken('');
    syncByokList(next);
  }, [syncByokList, updateProxyAccessToken]);

  const deleteByokProvider = useCallback(
    (id: string) => {
      const next = byokProvidersRef.current.filter((item) => item.id !== id);
      syncByokList(next);
      setByokUsage((prev) => removeByokProviderUsage(prev, id));
    },
    [syncByokList],
  );

  const resetByokUsage = useCallback(() => {
    setByokUsage({});
  }, []);

  const testByokConnection = useCallback(
    async (input: ByokConnectionTestInput): Promise<ProviderHealthStatus> => {
      const adapter = brain.adapters.get(CLIENT_BYOK_PROVIDER_ID);
      if (adapter instanceof ClientByokAdapter) {
        return adapter.testConnection(input);
      }
      const fallbackAdapter = new ClientByokAdapter();
      return fallbackAdapter.testConnection(input);
    },
    [brain],
  );

  const stopGeneration = useCallback(() => {
    activeAbortControllerRef.current?.abort();
    activeAbortControllerRef.current = null;
    pendingFallbackResolverRef.current = null;
    pendingConsentRequestRef.current = null;
    setPendingFallback(null);
  }, []);

  const resolveFallbackConsent = useCallback(
    (decision: FallbackDecision) => {
      const activeRequest = pendingConsentRequestRef.current;
      const effectiveDecision: FallbackDecision =
        decision === 'always-allow'
          ? activeRequest && canUseRememberedPermission(activeRequest)
            ? 'always-allow'
            : 'allow-once'
          : decision;
      if (effectiveDecision === 'always-allow') {
        brain.setFallbackMode('always-allow');
        setFallbackModeState('always-allow');
      }
      const resolver = pendingFallbackResolverRef.current;
      pendingFallbackResolverRef.current = null;
      pendingConsentRequestRef.current = null;
      setPendingFallback(null);
      resolver?.(effectiveDecision);
    },
    [brain],
  );

  const toggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'light' ? 'dark' : 'light'));
  }, []);

  const clearDraftAttachments = useCallback(() => {
    for (const att of draftAttachmentsRef.current) {
      if (att.previewUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) {
        URL.revokeObjectURL(att.previewUrl);
      }
    }
    draftAttachmentsRef.current = [];
    setDraftAttachments([]);
    setAttachmentError(null);
  }, []);

  const removeDraftAttachment = useCallback((attachmentId: string) => {
    const removed = draftAttachmentsRef.current.find(
      (item) => item.id === attachmentId,
    );
    if (removed?.previewUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) {
      URL.revokeObjectURL(removed.previewUrl);
    }
    const next = draftAttachmentsRef.current.filter(
      (item) => item.id !== attachmentId,
    );
    draftAttachmentsRef.current = next;
    setDraftAttachments(next);
    setAttachmentError(null);
  }, []);

  const addFileAttachments = useCallback(async (files: FileList | File[]) => {
    const fileArray = Array.from(files);
    if (fileArray.length === 0) return;

    setAttachmentError(null);
    const existingCount = draftAttachmentsRef.current.length;
    if (existingCount >= 3) {
      setAttachmentError('Up to 3 attachments can be included per prompt.');
      return;
    }

    const slotsRemaining = 3 - existingCount;
    const accepted: DraftAttachment[] = [];

    for (const file of fileArray.slice(0, slotsRemaining)) {
      const lowerName = file.name.toLowerCase();
      const isImage =
        file.type.startsWith('image/') ||
        /\.(png|jpe?g|webp|gif)$/i.test(lowerName);

      if (isImage) {
        if (file.size > 2 * 1024 * 1024) {
          setAttachmentError(`${file.name} exceeds the 2 MB local image preview limit.`);
          continue;
        }
        const previewUrl =
          typeof URL !== 'undefined' && URL.createObjectURL
            ? URL.createObjectURL(file)
            : undefined;
        idSequenceRef.current += 1;
        accepted.push({
          id: `att-${Date.now()}-${idSequenceRef.current}`,
          kind: 'image',
          name: file.name,
          mimeType: file.type || 'image/png',
          sizeBytes: file.size,
          previewUrl,
        });
        continue;
      }

      const safeName = file.name.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 180) || 'attachment';

      if (file.size > 100 * 1024) {
        setAttachmentError(`${safeName} exceeds the 100 KB local text document limit.`);
        continue;
      }

      try {
        const textContent = await file.text();
        if (textContent.includes('\u0000')) {
          setAttachmentError(`${safeName} appears to be a binary file and cannot be read as text.`);
          continue;
        }
        idSequenceRef.current += 1;
        accepted.push({
          id: `att-${Date.now()}-${idSequenceRef.current}`,
          kind: 'file',
          name: safeName,
          mimeType: file.type || 'text/plain',
          sizeBytes: file.size,
          textContent,
        });
      } catch {
        setAttachmentError(`Could not read ${safeName} as UTF-8 text.`);
      }
    }

    if (accepted.length > 0 && isMountedRef.current) {
      const next = [...draftAttachmentsRef.current, ...accepted].slice(0, 3);
      draftAttachmentsRef.current = next;
      setDraftAttachments(next);
    }
  }, []);

  const enterIncognito = useCallback(() => {
    stopGeneration();
    clearDraftAttachments();
    const freshIncognito = createIncognitoSession();
    incognitoRef.current = freshIncognito;
    setIncognitoConversation(freshIncognito);
    composerTextRef.current = '';
    setComposerText('');
    setComposerError(null);
    setSelectedStarterId(null);
    setWorkspaceNotice(null);
    setActiveView({ kind: 'chat' });
    setIsMobileDrawerOpen(false);
  }, [clearDraftAttachments, stopGeneration]);

  const exitIncognito = useCallback(() => {
    stopGeneration();
    clearDraftAttachments();
    incognitoRef.current = null;
    setIncognitoConversation(null);
    composerTextRef.current = '';
    setComposerText('');
    setComposerError(null);
    setSelectedStarterId(null);
    setWorkspaceNotice(
      'Exited Incognito mode. Temporary session messages were cleared from app memory.',
    );
    setActiveView({ kind: 'chat' });
    setIsMobileDrawerOpen(false);
  }, [clearDraftAttachments, stopGeneration]);

  const toggleIncognito = useCallback(() => {
    if (isIncognitoRef.current) {
      exitIncognito();
    } else {
      enterIncognito();
    }
  }, [enterIncognito, exitIncognito]);

  const createNewThread = useCallback(() => {
    stopGeneration();
    if (isIncognitoRef.current) {
      const freshIncognito = createIncognitoSession();
      incognitoRef.current = freshIncognito;
      setIncognitoConversation(freshIncognito);
      composerTextRef.current = '';
      setComposerText('');
      setComposerError(null);
      setWorkspaceNotice(null);
      setSelectedStarterId(null);
      setActiveView({ kind: 'chat' });
      setIsMobileDrawerOpen(false);
      return;
    }

    const timestamp = formatCurrentTime();
    idSequenceRef.current += 1;
    const newId = `thread-${Date.now()}-${idSequenceRef.current}`;
    const nextConversation: Conversation = {
      id: newId,
      title: 'New conversation',
      capabilityId: 'general-chat',
      messages: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    setConversations((prev) => [nextConversation, ...prev]);
    setActiveConversationId(newId);
    setActiveView({ kind: 'chat' });
    setComposerError(null);
    setWorkspaceNotice(null);
    setSelectedStarterId(null);
    setIsMobileDrawerOpen(false);
  }, [stopGeneration]);

  const selectThread = useCallback(
    (threadId: string) => {
      stopGeneration();
      if (isIncognitoRef.current) {
        incognitoRef.current = null;
        setIncognitoConversation(null);
        composerTextRef.current = '';
        setComposerText('');
      }
      setActiveConversationId(threadId);
      setActiveView({ kind: 'chat' });
      setComposerError(null);
      setWorkspaceNotice(null);
      setIsMobileDrawerOpen(false);
    },
    [stopGeneration],
  );

  const deleteThread = useCallback(
    (threadId: string) => {
      if (threadId === activeConversationIdRef.current) {
        stopGeneration();
      }
      const current = conversationsRef.current;
      const remaining = current.filter((item) => item.id !== threadId);

      if (remaining.length === 0) {
        const timestamp = formatCurrentTime();
        idSequenceRef.current += 1;
        const fallbackId = `thread-${Date.now()}-${idSequenceRef.current}`;
        const fresh: Conversation = {
          id: fallbackId,
          title: 'New conversation',
          capabilityId: 'general-chat',
          messages: [],
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        conversationsRef.current = [fresh];
        setConversations([fresh]);
        activeConversationIdRef.current = fallbackId;
        setActiveConversationId(fallbackId);
        return;
      }

      conversationsRef.current = remaining;
      setConversations(remaining);
      if (activeConversationIdRef.current === threadId) {
        const nextActiveId = remaining[0].id;
        activeConversationIdRef.current = nextActiveId;
        setActiveConversationId(nextActiveId);
      }
    },
    [stopGeneration],
  );

  const selectCapability = useCallback((capabilityId: CapabilityId) => {
    if (capabilityId === 'memory') {
      setActiveView({ kind: 'memory' });
    } else if (
      capabilityId === 'general-chat' ||
      capabilityId === 'code' ||
      capabilityId === 'documents' ||
      capabilityId === 'voice'
    ) {
      activeCapabilityModeRef.current = capabilityId;
      setActiveCapabilityMode(capabilityId);
      setActiveView({ kind: 'chat' });
    } else {
      setActiveView({ kind: 'planned-capability', capabilityId });
    }
    setIsMobileDrawerOpen(false);
  }, []);

  const selectPlannedSection = useCallback((sectionId: PlannedSectionId) => {
    if (sectionId === 'activity') {
      setActiveView({ kind: 'activity' });
    } else if (sectionId === 'settings') {
      setActiveView({ kind: 'settings' });
    } else if (sectionId === 'memory') {
      setActiveView({ kind: 'memory' });
    } else {
      setActiveView({ kind: 'planned-section', sectionId });
    }
    setIsMobileDrawerOpen(false);
  }, []);

  const clearActivityLogs = useCallback(() => {
    setActivityLogs([]);
  }, []);

  const addMemory = useCallback(
    (
      rawContent: string,
      category: MemoryCategory = 'fact',
      sourceConversationId?: string,
    ): { ok: boolean; error?: string } => {
      const cleaned = rawContent.trim();
      if (!cleaned) {
        return { ok: false, error: 'Memory note cannot be empty.' };
      }
      idSequenceRef.current += 1;
      const now = formatCurrentTime();
      const item: MemoryItem = {
        id: `mem-${Date.now()}-${idSequenceRef.current}`,
        category,
        content: cleaned.slice(0, 600),
        createdAt: now,
        updatedAt: now,
        sourceConversationId,
      };
      setMemories((prev) => [item, ...prev]);
      return { ok: true };
    },
    [],
  );

  const updateMemory = useCallback(
    (id: string, rawContent: string, category: MemoryCategory): { ok: boolean; error?: string } => {
      const cleaned = rawContent.trim();
      if (!cleaned) {
        return { ok: false, error: 'Memory note cannot be empty.' };
      }
      const now = formatCurrentTime();
      setMemories((prev) =>
        prev.map((item) =>
          item.id === id
            ? { ...item, content: cleaned.slice(0, 600), category, updatedAt: now }
            : item,
        ),
      );
      return { ok: true };
    },
    [],
  );

  const deleteMemory = useCallback((id: string) => {
    setMemories((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const clearMemories = useCallback(() => {
    setMemories([]);
  }, []);

  const toggleConversationRemember = useCallback((threadId: string) => {
    setConversations((prev) =>
      prev.map((thread) =>
        thread.id === threadId
          ? {
              ...thread,
              rememberThisChat: thread.rememberThisChat === false ? true : false,
            }
          : thread,
      ),
    );
  }, []);

  const saveMessageToMemory = useCallback(
    (messageId: string): { ok: boolean; error?: string } => {
      if (isIncognitoRef.current) {
        return {
          ok: false,
          error: 'Incognito messages cannot be saved to EFER Memory.',
        };
      }
      const conv = conversationsRef.current.find(
        (c) => c.id === activeConversationIdRef.current,
      );
      const msg = conv?.messages.find((m) => m.id === messageId);
      if (!msg || !msg.content.trim()) {
        return { ok: false, error: 'Message could not be found.' };
      }
      return addMemory(msg.content.trim().slice(0, 400), 'fact', conv?.id);
    },
    [addMemory],
  );

  const populateStarterPrompt = useCallback((starterId: string, prompt: string) => {
    setSelectedStarterId(starterId);
    composerTextRef.current = prompt;
    setComposerText(prompt);
    setComposerError(null);
    setActiveView({ kind: 'chat' });
    setComposerFocusTick((tick) => tick + 1);
  }, []);

  const clearAndFocusComposer = useCallback(() => {
    composerTextRef.current = '';
    setComposerText('');
    setComposerError(null);
    setSelectedStarterId(null);
    setActiveView({ kind: 'chat' });
    setIsMobileDrawerOpen(false);
    setComposerFocusTick((tick) => tick + 1);
  }, []);

  const updateComposerText = useCallback(
    (value: string) => {
      composerTextRef.current = value;
      setComposerText(value);
      if (composerError && value.trim().length > 0) {
        setComposerError(null);
      }
    },
    [composerError],
  );

  const runBrainStream = useCallback(
    async (params: {
      requestId: string;
      inIncognito: boolean;
      targetIncognitoId: string | null;
      targetConversationId: string;
      assistantMessageId: string;
      contextMessages: ChatMessage[];
      rememberThisChat: boolean;
      capabilityMode: CapabilityId;
    }): Promise<SendMessageResult> => {
      const {
        requestId,
        inIncognito,
        targetIncognitoId,
        targetConversationId,
        assistantMessageId,
        contextMessages,
        rememberThisChat,
        capabilityMode,
      } = params;

      const controller = new AbortController();
      activeAbortControllerRef.current = controller;

      const patchTargetMessage = (
        updater: (msg: ChatMessage) => ChatMessage,
      ) => {
        if (inIncognito) {
          setIncognitoConversation((prev) => {
            if (!prev || prev.id !== targetIncognitoId) return prev;
            return {
              ...prev,
              updatedAt: formatCurrentTime(),
              messages: prev.messages.map((m) =>
                m.id === assistantMessageId ? updater(m) : m,
              ),
            };
          });
          return;
        }

        setConversations((prev) =>
          prev.map((thread) => {
            if (thread.id !== targetConversationId) return thread;
            return {
              ...thread,
              updatedAt: formatCurrentTime(),
              messages: thread.messages.map((m) =>
                m.id === assistantMessageId ? updater(m) : m,
              ),
            };
          }),
        );
      };

      const requestConsentFromUi = (
        consentRequest: FallbackConsentRequest,
        signal?: AbortSignal,
      ): Promise<FallbackDecision> => {
        if (signal?.aborted) {
          return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
        }
        return new Promise<FallbackDecision>((resolve, reject) => {
          const onAbort = () => {
            pendingFallbackResolverRef.current = null;
            pendingConsentRequestRef.current = null;
            if (isMountedRef.current) {
              setPendingFallback(null);
            }
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          };

          signal?.addEventListener('abort', onAbort, { once: true });

          pendingConsentRequestRef.current = consentRequest;
          pendingFallbackResolverRef.current = (decision) => {
            signal?.removeEventListener('abort', onAbort);
            resolve(decision);
          };

          if (isMountedRef.current) {
            setPendingFallback({
              requestId: consentRequest.requestId,
              fromModelName: consentRequest.fromModel.displayName,
              toModelName: consentRequest.toModel.displayName,
              fromProviderId: consentRequest.fromModel.providerId,
              toProviderId: consentRequest.toModel.providerId,
              fromPrivacyTier: consentRequest.fromModel.privacyTier,
              toPrivacyTier: consentRequest.toModel.privacyTier,
              isIncognito: consentRequest.isIncognito,
              canAlwaysAllow: canUseRememberedPermission(consentRequest),
              reason: consentRequest.reason,
              errorCode: consentRequest.errorCode,
            });
          }
        });
      };

      let streamedText = '';
      const traceSteps: BrainTraceStep[] = [];
      let currentIntent: ActivityLogEntry['intent'] = 'general';
      let activeModelIdUsed = selectedModelIdRef.current;
      let activeProviderUsed = 'mock-demo';
      let fallbackWasUsed = false;
      let capturedFallbackReason: string | undefined;
      const runStartedAt = Date.now();

      const recordActivity = (entry: Omit<ActivityLogEntry, 'id' | 'timestamp'>) => {
        if (inIncognito || !isMountedRef.current) return;
        const fullEntry: ActivityLogEntry = {
          ...entry,
          id: `activity-${entry.requestId}`,
          timestamp: formatCurrentTime(),
        };
        setActivityLogs((prev) => [fullEntry, ...prev].slice(0, 100));
      };

      try {
        for await (const event of brain.streamTurn({
          requestId,
          modelId: selectedModelIdRef.current,
          messages: contextMessages,
          isIncognito: inIncognito,
          requiredCapability: capabilityMode === 'code' ? 'code' : undefined,
          capabilityMode,
          memories: inIncognito ? [] : memoriesRef.current,
          rememberThisChat: inIncognito ? false : rememberThisChat,
          signal: controller.signal,
          onFallbackConsent: requestConsentFromUi,
        })) {
          if (event.type === 'trace') {
            if (!inIncognito) {
              traceSteps.push(event.step);
              patchTargetMessage((msg) => ({
                ...msg,
                agentSteps: [...traceSteps],
              }));
              if (event.step.stage === 'intent') {
                const match = /"([^"]+)"/.exec(event.step.detail);
                if (
                  match &&
                  (match[1] === 'general' ||
                    match[1] === 'code' ||
                    match[1] === 'reasoning' ||
                    match[1] === 'writing')
                ) {
                  currentIntent = match[1];
                }
              }
            }
          } else if (event.type === 'start') {
            activeModelIdUsed = event.modelId;
            activeProviderUsed = event.providerId;
            if (
              !inIncognito &&
              isMountedRef.current &&
              event.providerId === CLIENT_BYOK_PROVIDER_ID &&
              event.modelId.startsWith(CLIENT_BYOK_MODEL_PREFIX)
            ) {
              const byokId = event.modelId.slice(CLIENT_BYOK_MODEL_PREFIX.length);
              if (byokId) {
                setByokUsage((prev) => incrementByokProviderUsage(prev, byokId));
              }
            }
            const activeModel = brain.models.getModel(event.modelId);
            patchTargetMessage((msg) => ({
              ...msg,
              modelId: event.modelId,
              modelName: activeModel?.displayName ?? event.modelId,
              providerId: event.providerId,
            }));
          } else if (event.type === 'delta') {
            streamedText += event.text;
            const snapshot = streamedText;
            patchTargetMessage((msg) => ({
              ...msg,
              content: snapshot,
              status: 'streaming',
            }));
          } else if (event.type === 'fallback-switched') {
            streamedText = '';
            activeModelIdUsed = event.toModelId;
            fallbackWasUsed = true;
            capturedFallbackReason = event.reason;
            const nextModel = brain.models.getModel(event.toModelId);
            patchTargetMessage((msg) => ({
              ...msg,
              content: '',
              modelId: event.toModelId,
              modelName: nextModel?.displayName ?? event.toModelId,
              isFallback: true,
              fallbackReason: event.reason,
              status: 'streaming',
            }));
          } else if (event.type === 'complete') {
            const finalModel = brain.models.getModel(event.metadata.modelId);
            const finalModelName = finalModel?.displayName ?? event.metadata.modelId;
            patchTargetMessage((msg) => ({
              ...msg,
              content: event.fullText,
              status: 'complete',
              modelId: event.metadata.modelId,
              modelName: finalModelName,
              providerId: event.metadata.providerId,
              isFallback: event.metadata.fallbackUsed,
              fallbackReason: event.metadata.fallbackReason,
              latencyMs: event.metadata.latencyMs,
            }));
            recordActivity({
              requestId,
              intent: event.metadata.intent,
              modelId: event.metadata.modelId,
              modelName: finalModelName,
              providerId: event.metadata.providerId,
              outcome: event.metadata.fallbackUsed ? 'fallback' : 'success',
              latencyMs: event.metadata.latencyMs,
              fallbackUsed: event.metadata.fallbackUsed,
              fallbackReason: event.metadata.fallbackReason,
              steps: traceSteps,
            });
            return { ok: true };
          } else if (event.type === 'error') {
            const isAborted = event.error.code === 'ABORTED';
            const errModelId = event.error.modelId ?? activeModelIdUsed;
            const errModel = brain.models.getModel(errModelId);
            patchTargetMessage((msg) => ({
              ...msg,
              status: isAborted ? 'aborted' : 'error',
              errorCode: event.error.code,
              errorMessage: isAborted ? undefined : event.error.message,
              content: isAborted
                ? streamedText || 'Generation stopped before completion.'
                : streamedText,
            }));
            recordActivity({
              requestId,
              intent: currentIntent,
              modelId: errModelId,
              modelName: errModel?.displayName ?? errModelId,
              providerId: event.error.providerId ?? activeProviderUsed,
              outcome: isAborted ? 'aborted' : 'error',
              latencyMs: Math.max(0, Date.now() - runStartedAt),
              fallbackUsed: fallbackWasUsed,
              fallbackReason: capturedFallbackReason,
              errorCode: event.error.code,
              steps: traceSteps,
            });
            return { ok: false, reason: isAborted ? 'aborted' : 'error' };
          }
        }

        return { ok: true };
      } finally {
        if (activeAbortControllerRef.current === controller) {
          activeAbortControllerRef.current = null;
        }
        pendingFallbackResolverRef.current = null;
        pendingConsentRequestRef.current = null;
        if (isMountedRef.current) {
          setPendingFallback(null);
        }
      }
    },
    [brain],
  );

  const sendMessage = useCallback(
    async (rawContent?: string): Promise<SendMessageResult> => {
      if (submissionLockRef.current) {
        return { ok: false, reason: 'in-flight' };
      }

      const sourceText = rawContent !== undefined ? rawContent : composerTextRef.current;
      const trimmedText = sourceText.trim();
      const pendingAttachments = rawContent !== undefined ? [] : draftAttachmentsRef.current;

      if (!trimmedText && pendingAttachments.length === 0) {
        setComposerError('Please enter a message before sending.');
        return { ok: false, reason: 'empty' };
      }

      const content =
        trimmedText ||
        `Please review the attached file(s): ${pendingAttachments.map((a) => a.name).join(', ')}`;

      if (content.length > 8000) {
        setComposerError(
          'Message is too long for in-memory workspace (max 8,000 characters).',
        );
        return { ok: false, reason: 'too-long' };
      }

      const attachmentContextParts = pendingAttachments.map((att) => {
        if (att.kind === 'file' && att.textContent !== undefined) {
          return `[Attached File: ${att.name} (${att.sizeBytes} bytes)]\n${att.textContent}`;
        }
        return `[Attached Image: ${att.name} (${att.mimeType}, ${att.sizeBytes} bytes)]`;
      });

      const brainContent =
        attachmentContextParts.length > 0
          ? `${content}\n\n${attachmentContextParts.join('\n\n')}`
          : undefined;

      submissionLockRef.current = true;
      setIsSubmitting(true);
      setComposerError(null);
      setWorkspaceNotice(null);

      try {
        const timestamp = formatCurrentTime();
        idSequenceRef.current += 1;
        const seq = idSequenceRef.current;
        const inIncognito = isIncognitoRef.current;
        const capabilityMode = activeCapabilityModeRef.current;
        const selectedModel =
          brain.models.getModel(selectedModelIdRef.current) ??
          brain.models.getDefaultModel();

        const userMessage: ChatMessage = {
          id: `msg-user-${Date.now()}-${seq}`,
          role: 'user',
          content,
          brainContent,
          attachments:
            pendingAttachments.length > 0
              ? pendingAttachments.map((att) => ({
                  name: att.name,
                  kind: att.kind,
                  sizeBytes: att.sizeBytes,
                }))
              : undefined,
          timestamp,
          status: 'complete',
        };

        const assistantMessage: ChatMessage = {
          id: `msg-assistant-${Date.now()}-${seq}`,
          role: 'assistant',
          content: '',
          timestamp,
          status: 'streaming',
          modelId: selectedModel?.id,
          modelName: selectedModel?.displayName,
          providerId: selectedModel?.providerId,
        };

        let contextMessages: ChatMessage[] = [];
        let targetIncognitoId: string | null = null;
        const targetConversationId = activeConversationIdRef.current;
        let rememberThisChat = !inIncognito;

        if (inIncognito) {
          const base = incognitoRef.current ?? createIncognitoSession();
          targetIncognitoId = base.id;
          rememberThisChat = false;
          contextMessages = [...base.messages, userMessage];
          const updatedSession: Conversation = {
            ...base,
            messages: [...base.messages, userMessage, assistantMessage],
            updatedAt: timestamp,
          };
          incognitoRef.current = updatedSession;
          setIncognitoConversation(updatedSession);
        } else {
          const existing = conversationsRef.current.find(
            (item) => item.id === targetConversationId,
          );
          rememberThisChat = existing?.rememberThisChat !== false;
          contextMessages = existing ? [...existing.messages, userMessage] : [userMessage];

          setConversations((prev) => {
            const exists = prev.some((item) => item.id === targetConversationId);
            if (!exists) {
              const fresh: Conversation = {
                id: targetConversationId,
                title: buildConversationTitle(content),
                capabilityId: capabilityMode,
                messages: [userMessage, assistantMessage],
                createdAt: timestamp,
                updatedAt: timestamp,
                rememberThisChat: true,
              };
              return [fresh, ...prev];
            }

            return prev.map((thread) => {
              if (thread.id !== targetConversationId) return thread;
              const isFirstUserMessage = !thread.messages.some(
                (m) => m.role === 'user' && !m.isPreviewSample,
              );
              return {
                ...thread,
                title:
                  thread.title === 'New conversation' && isFirstUserMessage
                    ? buildConversationTitle(content)
                    : thread.title,
                messages: [...thread.messages, userMessage, assistantMessage],
                updatedAt: timestamp,
              };
            });
          });
        }

        composerTextRef.current = '';
        setComposerText('');
        if (rawContent === undefined) {
          clearDraftAttachments();
        }
        setSelectedStarterId(null);
        setActiveView({ kind: 'chat' });

        return await runBrainStream({
          requestId: `req-${Date.now()}-${seq}`,
          inIncognito,
          targetIncognitoId,
          targetConversationId,
          assistantMessageId: assistantMessage.id,
          contextMessages,
          rememberThisChat,
          capabilityMode,
        });
      } finally {
        submissionLockRef.current = false;
        if (isMountedRef.current) {
          setIsSubmitting(false);
        }
      }
    },
    [brain, clearDraftAttachments, runBrainStream],
  );

  const toggleMessageReaction = useCallback(
    (messageId: string, emoji: MessageReaction) => {
      const updateReactions = (messages: ChatMessage[]) =>
        messages.map((msg) => {
          if (msg.id !== messageId) return msg;
          const existing = msg.reactions ?? [];
          const hasReaction = existing.includes(emoji);
          const nextReactions = hasReaction
            ? existing.filter((item) => item !== emoji)
            : [...existing, emoji];
          return {
            ...msg,
            reactions: nextReactions,
          };
        });

      if (isIncognitoRef.current) {
        setIncognitoConversation((prev) =>
          prev ? { ...prev, messages: updateReactions(prev.messages) } : prev,
        );
        return;
      }

      const targetThreadId = activeConversationIdRef.current;
      setConversations((prev) =>
        prev.map((thread) => {
          if (thread.id !== targetThreadId) return thread;
          return {
            ...thread,
            messages: updateReactions(thread.messages),
          };
        }),
      );
    },
    [],
  );

  const deleteMessage = useCallback(
    (messageId: string) => {
      const timestamp = formatCurrentTime();
      if (isIncognitoRef.current) {
        setIncognitoConversation((prev) =>
          prev
            ? {
                ...prev,
                messages: prev.messages.filter((msg) => msg.id !== messageId),
                updatedAt: timestamp,
              }
            : prev,
        );
        return;
      }

      const targetThreadId = activeConversationIdRef.current;
      setConversations((prev) =>
        prev.map((thread) => {
          if (thread.id !== targetThreadId) return thread;
          return {
            ...thread,
            messages: thread.messages.filter((msg) => msg.id !== messageId),
            updatedAt: timestamp,
          };
        }),
      );
    },
    [],
  );

  const regenerateMessage = useCallback(
    async (messageId: string): Promise<SendMessageResult> => {
      if (submissionLockRef.current) {
        return { ok: false, reason: 'in-flight' };
      }

      const inIncognito = isIncognitoRef.current;
      const currentConversation = inIncognito
        ? incognitoRef.current
        : conversationsRef.current.find(
            (item) => item.id === activeConversationIdRef.current,
          ) ?? null;

      if (!currentConversation) {
        return { ok: false, reason: 'error' };
      }

      const targetIndex = currentConversation.messages.findIndex(
        (msg) => msg.id === messageId,
      );
      if (targetIndex === -1 || currentConversation.messages[targetIndex].role === 'user') {
        return { ok: false, reason: 'error' };
      }

      submissionLockRef.current = true;
      setIsSubmitting(true);

      try {
        const timestamp = formatCurrentTime();
        idSequenceRef.current += 1;
        const seq = idSequenceRef.current;
        const contextMessages = currentConversation.messages.slice(0, targetIndex);
        const selectedModel =
          brain.models.getModel(selectedModelIdRef.current) ??
          brain.models.getDefaultModel();

        const resetMessage = (msg: ChatMessage): ChatMessage => {
          if (msg.id !== messageId) return msg;
          return {
            ...msg,
            role: 'assistant',
            content: '',
            timestamp,
            reactions: [],
            regenerationCount: (msg.regenerationCount ?? 0) + 1,
            status: 'streaming',
            modelId: selectedModel?.id,
            modelName: selectedModel?.displayName,
            providerId: selectedModel?.providerId,
            isFallback: false,
            fallbackReason: undefined,
            errorCode: undefined,
            errorMessage: undefined,
            agentSteps: undefined,
          };
        };

        if (inIncognito) {
          setIncognitoConversation((prev) =>
            prev
              ? {
                  ...prev,
                  updatedAt: timestamp,
                  messages: prev.messages.map(resetMessage),
                }
              : prev,
          );
        } else {
          const targetId = currentConversation.id;
          setConversations((prev) =>
            prev.map((thread) =>
              thread.id === targetId
                ? {
                    ...thread,
                    updatedAt: timestamp,
                    messages: thread.messages.map(resetMessage),
                  }
                : thread,
            ),
          );
        }

        return await runBrainStream({
          requestId: `regen-${Date.now()}-${seq}`,
          inIncognito,
          targetIncognitoId: inIncognito ? currentConversation.id : null,
          targetConversationId: currentConversation.id,
          assistantMessageId: messageId,
          contextMessages,
          rememberThisChat: inIncognito
            ? false
            : currentConversation.rememberThisChat !== false,
          capabilityMode: activeCapabilityModeRef.current,
        });
      } finally {
        submissionLockRef.current = false;
        if (isMountedRef.current) {
          setIsSubmitting(false);
        }
      }
    },
    [brain, runBrainStream],
  );

  return {
    localPersistenceStatus,
    theme,
    setTheme,
    toggleTheme,
    conversations,
    activeConversation,
    activeConversationId,
    incognitoConversation,
    activeView,
    activeCapability,
    activeCapabilityMode,
    activePlannedSection,
    isDesktopSidebarOpen,
    setIsDesktopSidebarOpen,
    isMobileDrawerOpen,
    setIsMobileDrawerOpen,
    composerText,
    updateComposerText,
    composerError,
    setComposerError,
    draftAttachments,
    attachmentError,
    addFileAttachments,
    removeDraftAttachment,
    clearDraftAttachments,
    workspaceNotice,
    setWorkspaceNotice,
    isSubmitting,
    selectedStarterId,
    composerFocusTick,
    isIncognito,
    availableModels,
    selectedModelId,
    setSelectedModelId: selectModel,
    setProviderEnabled,
    ollamaBaseUrl,
    ollamaModelName,
    ollamaConfigError,
    ollamaHealth,
    isCheckingOllama,
    updateOllamaConfig,
    testOllamaConnection,
    serverProxyStatus,
    isCheckingProxy,
    proxyAccessToken,
    updateProxyAccessToken,
    checkServerProxy,
    byokProviders,
    byokMigrationWarning,
    dismissByokMigrationWarning: () => setByokMigrationWarning(null),
    byokUsage,
    addByokProvider,
    updateByokProvider,
    toggleByokProvider,
    clearByokProviderKey,
    clearAllByokCredentials,
    deleteByokProvider,
    resetByokUsage,
    testByokConnection,
    fallbackMode,
    setFallbackMode,
    pendingFallback,
    resolveFallbackConsent,
    stopGeneration,
    activityLogs,
    clearActivityLogs,
    memories,
    addMemory,
    updateMemory,
    deleteMemory,
    clearMemories,
    saveMessageToMemory,
    toggleConversationRemember,
    enterIncognito,
    exitIncognito,
    toggleIncognito,
    createNewThread,
    selectThread,
    deleteThread,
    selectCapability,
    selectPlannedSection,
    populateStarterPrompt,
    clearAndFocusComposer,
    sendMessage,
    toggleMessageReaction,
    deleteMessage,
    regenerateMessage,
  };
}
