import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  Cpu,
  Eye,
  EyeOff,
  GitBranch,
  HardDrive,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  isLocalOllamaEndpoint,
  normalizeOllamaBaseUrl,
} from '../../brain/adapters/OllamaAdapter';
import {
  BYOK_CAPABILITY_OPTIONS,
  BYOK_CREDENTIALS_STORAGE_KEY,
  BYOK_PRESETS,
  maskApiKey,
  toByokRegistryModelId,
  type ByokCapabilityTag,
  type ByokConnectionTestInput,
  type ByokPresetId,
  type ByokProviderConfig,
  type ByokProviderDraft,
} from '../../brain/adapters/ClientByokAdapter';
import type { ByokUsageMap } from '../../brain/byokUsageStore';
import { ByokUsageSparkline } from './ByokUsageSparkline';
import { useOptionalToast } from '../../state/ToastContext';
import type { ServerProxyStatus } from '../../brain/adapters/ServerProxyAdapter';
import type { LocalPersistenceStatus } from '../../storage/IndexedDbWorkspacePersistence';
import type {
  FallbackMode,
  ModelDescriptor,
  ProviderHealthStatus,
} from '../../brain/types';

interface SettingsViewProps {
  availableModels: ModelDescriptor[];
  fallbackMode: FallbackMode;
  ollamaBaseUrl: string;
  ollamaModelName: string;
  ollamaConfigError: string | null;
  ollamaHealth: ProviderHealthStatus | null;
  isCheckingOllama: boolean;
  serverProxyStatus: ServerProxyStatus | null;
  isCheckingProxy: boolean;
  proxyAccessToken?: string;
  onUpdateProxyAccessToken?: (token: string) => void;
  localPersistenceStatus?: LocalPersistenceStatus;
  byokProviders?: ByokProviderConfig[];
  byokMigrationWarning?: string | null;
  onDismissByokMigrationWarning?: () => void;
  byokUsage?: ByokUsageMap;
  onAddByokProvider?: (
    draft: ByokProviderDraft,
  ) => { ok: boolean; error?: string; provider?: ByokProviderConfig };
  onUpdateByokProvider?: (
    id: string,
    draft: ByokProviderDraft,
  ) => { ok: boolean; error?: string; provider?: ByokProviderConfig };
  onToggleByokProvider?: (id: string, enabled?: boolean) => void;
  onClearByokProviderKey?: (id: string) => void;
  onClearAllByokCredentials?: () => void;
  onDeleteByokProvider?: (id: string) => void;
  onResetByokUsage?: () => void;
  onTestByokConnection?: (
    input: ByokConnectionTestInput,
  ) => Promise<ProviderHealthStatus>;
  onSetProviderEnabled: (
    providerId: 'mock-demo' | 'local-ollama' | 'server-proxy',
    enabled: boolean,
  ) => void;
  onUpdateOllamaConfig: (
    baseUrl: string,
    modelName: string,
  ) => { ok: boolean; error?: string };
  onTestOllamaConnection: () => Promise<ProviderHealthStatus>;
  onCheckServerProxy: () => Promise<ServerProxyStatus>;
  onChangeFallbackMode: (mode: FallbackMode) => void;
  onSelectModelAndReturn: (modelId: string) => void;
  onBackToChat: () => void;
}

function isProviderActive(
  models: ModelDescriptor[],
  providerId: string,
): boolean {
  return models.some(
    (model) => model.providerId === providerId && model.availability === 'active',
  );
}

type SettingsCapabilityFilterId =
  | 'chat'
  | 'code'
  | 'think'
  | 'local';

interface SettingsCapabilityFilterDef {
  id: SettingsCapabilityFilterId;
  label: string;
  aliases: string[];
}

const SETTINGS_CAPABILITY_FILTERS: SettingsCapabilityFilterDef[] = [
  { id: 'chat', label: 'Chat', aliases: ['chat'] },
  { id: 'code', label: 'Code', aliases: ['code', 'coding'] },
  {
    id: 'think',
    label: 'Think',
    aliases: ['think', 'thinking', 'reason', 'reasoning'],
  },
  { id: 'local', label: 'Local', aliases: ['local', 'offline'] },
];

const EXACT_CAPABILITY_KEYWORD_MAP = new Map<string, SettingsCapabilityFilterId>(
  SETTINGS_CAPABILITY_FILTERS.flatMap((def) =>
    def.aliases.map((alias) => [alias, def.id] as const),
  ),
);

function hasModelCapability(
  model: ModelDescriptor,
  capability: SettingsCapabilityFilterId,
): boolean {
  switch (capability) {
    case 'chat':
      return model.capabilities.chat;
    case 'code':
      return model.capabilities.code;
    case 'think':
      return model.capabilities.reasoning;
    case 'local':
      return model.capabilities.localExecution;
  }
}

function hasByokCapability(
  provider: ByokProviderConfig,
  capability: SettingsCapabilityFilterId,
): boolean {
  if (capability === 'local') {
    return false;
  }
  return provider.capabilities.includes(capability);
}

function getModelCapabilityLabels(models: ModelDescriptor[]): string[] {
  return SETTINGS_CAPABILITY_FILTERS.filter((def) =>
    models.some((model) => hasModelCapability(model, def.id)),
  ).map((def) => def.label);
}

function matchesSearchTerms(
  fields: Array<string | undefined | null>,
  terms: string[],
): boolean {
  if (terms.length === 0) return true;
  const haystack = fields
    .filter((value): value is string => Boolean(value && value.trim().length > 0))
    .join(' ')
    .toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

function parseProviderSearchQuery(
  rawQuery: string,
  selectedCapabilities: SettingsCapabilityFilterId[],
): {
  requiredCapabilities: SettingsCapabilityFilterId[];
  textTerms: string[];
} {
  const requiredSet = new Set<SettingsCapabilityFilterId>(selectedCapabilities);
  const textTerms: string[] = [];
  const rawTokens = rawQuery
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  for (const token of rawTokens) {
    const cleanToken = token.replace(/^(?:tag:|#)/, '');
    const exactCapability = EXACT_CAPABILITY_KEYWORD_MAP.get(cleanToken);
    if (exactCapability) {
      requiredSet.add(exactCapability);
    } else if (cleanToken) {
      textTerms.push(cleanToken);
    }
  }

  return {
    requiredCapabilities: Array.from(requiredSet),
    textTerms,
  };
}

export function SettingsView({
  availableModels,
  fallbackMode,
  ollamaBaseUrl,
  ollamaModelName,
  ollamaConfigError,
  ollamaHealth,
  isCheckingOllama,
  serverProxyStatus,
  isCheckingProxy,
  proxyAccessToken = '',
  onUpdateProxyAccessToken,
  localPersistenceStatus = 'ready',
  byokProviders = [],
  byokMigrationWarning = null,
  onDismissByokMigrationWarning,
  byokUsage = {},
  onAddByokProvider,
  onUpdateByokProvider,
  onToggleByokProvider,
  onClearByokProviderKey,
  onClearAllByokCredentials,
  onDeleteByokProvider,
  onResetByokUsage,
  onTestByokConnection,
  onSetProviderEnabled,
  onUpdateOllamaConfig,
  onTestOllamaConnection,
  onCheckServerProxy,
  onChangeFallbackMode,
  onSelectModelAndReturn,
  onBackToChat,
}: SettingsViewProps) {
  const toast = useOptionalToast();
  const [draftOllamaUrl, setDraftOllamaUrl] = useState(ollamaBaseUrl);
  const [draftOllamaModel, setDraftOllamaModel] = useState(ollamaModelName);
  const [ollamaSavedNotice, setOllamaSavedNotice] = useState<string | null>(null);
  const [pendingRemoteOllama, setPendingRemoteOllama] = useState<{
    baseUrl: string;
    modelName: string;
  } | null>(null);
  const [draftProxyToken, setDraftProxyToken] = useState(proxyAccessToken);
  const [showProxyToken, setShowProxyToken] = useState(false);

  const defaultPreset = BYOK_PRESETS[0];
  const [isByokFormOpen, setIsByokFormOpen] = useState(false);
  const [editingByokId, setEditingByokId] = useState<string | null>(null);
  const [byokPresetId, setByokPresetId] = useState<ByokPresetId>(defaultPreset.id);
  const [byokDisplayName, setByokDisplayName] = useState('');
  const [byokBaseUrl, setByokBaseUrl] = useState(defaultPreset.defaultBaseUrl);
  const [byokModelId, setByokModelId] = useState('');
  const [byokApiKey, setByokApiKey] = useState('');
  const [byokRememberOnDevice, setByokRememberOnDevice] = useState(false);
  const [showByokKey, setShowByokKey] = useState(false);
  const [byokCapabilities, setByokCapabilities] = useState<ByokCapabilityTag[]>([
    'chat',
    'code',
  ]);
  const [byokFormError, setByokFormError] = useState<string | null>(null);
  const [byokTestStatus, setByokTestStatus] =
    useState<ProviderHealthStatus | null>(null);
  const [isTestingByok, setIsTestingByok] = useState(false);
  const [modelSearchQuery, setModelSearchQuery] = useState('');
  const [selectedCapabilityFilters, setSelectedCapabilityFilters] = useState<
    SettingsCapabilityFilterId[]
  >([]);
  const [isSearchFocused, setIsSearchFocused] = useState(false);
  const [highlightedSuggestionIndex, setHighlightedSuggestionIndex] = useState(0);

  useEffect(() => {
    setDraftOllamaUrl(ollamaBaseUrl);
    setDraftOllamaModel(ollamaModelName);
  }, [ollamaBaseUrl, ollamaModelName]);

  useEffect(() => {
    setDraftProxyToken(proxyAccessToken);
  }, [proxyAccessToken]);

  const demoEnabled = isProviderActive(availableModels, 'mock-demo');
  const ollamaEnabled = isProviderActive(availableModels, 'local-ollama');
  const proxyEnabled = isProviderActive(availableModels, 'server-proxy');

  const demoModels = useMemo(
    () => availableModels.filter((m) => m.providerId === 'mock-demo'),
    [availableModels],
  );
  const ollamaModels = useMemo(
    () => availableModels.filter((m) => m.providerId === 'local-ollama'),
    [availableModels],
  );
  const proxyModels = useMemo(
    () =>
      availableModels.filter(
        (m) => m.providerId === 'server-proxy' && m.availability !== 'planned',
      ),
    [availableModels],
  );

  const ollamaDescriptor = ollamaModels[0];
  const proxyDescriptor =
    proxyModels.find((m) => m.availability === 'active') ?? proxyModels[0];
  const ggufPlanned = availableModels.find(
    (model) => model.providerId === 'local-gguf',
  );

  const { requiredCapabilities, textTerms } = useMemo(
    () => parseProviderSearchQuery(modelSearchQuery, selectedCapabilityFilters),
    [modelSearchQuery, selectedCapabilityFilters],
  );

  const isFilteringActive =
    requiredCapabilities.length > 0 || textTerms.length > 0;

  const lastQueryToken = useMemo(() => {
    const trimmed = modelSearchQuery.trimStart();
    if (!trimmed || /\s$/.test(trimmed)) return '';
    const parts = trimmed.toLowerCase().split(/\s+/);
    const rawLast = parts[parts.length - 1] ?? '';
    return rawLast.replace(/^(?:tag:|#)/, '');
  }, [modelSearchQuery]);

  const capabilitySuggestions = useMemo(() => {
    if (!lastQueryToken) return [];
    return SETTINGS_CAPABILITY_FILTERS.filter(
      (def) =>
        !selectedCapabilityFilters.includes(def.id) &&
        (def.id.startsWith(lastQueryToken) ||
          def.label.toLowerCase().startsWith(lastQueryToken) ||
          def.aliases.some((alias) => alias.startsWith(lastQueryToken))),
    ).map((def) => {
      const byokMatches = byokProviders.filter((p) =>
        hasByokCapability(p, def.id),
      ).length;
      const modularGroups: ModelDescriptor[][] = [
        demoModels,
        ollamaModels,
        proxyModels,
        ...(ggufPlanned ? [[ggufPlanned]] : []),
      ];
      const modularMatches = modularGroups.filter((group) =>
        group.some((m) => hasModelCapability(m, def.id)),
      ).length;
      return {
        ...def,
        matchCount: byokMatches + modularMatches,
      };
    });
  }, [
    byokProviders,
    demoModels,
    ggufPlanned,
    lastQueryToken,
    ollamaModels,
    proxyModels,
    selectedCapabilityFilters,
  ]);

  const isSuggestionsVisible =
    isSearchFocused && capabilitySuggestions.length > 0;

  useEffect(() => {
    setHighlightedSuggestionIndex(0);
  }, [lastQueryToken, capabilitySuggestions.length]);

  const toggleCapabilityFilter = (capId: SettingsCapabilityFilterId) => {
    setSelectedCapabilityFilters((prev) =>
      prev.includes(capId)
        ? prev.filter((item) => item !== capId)
        : [...prev, capId],
    );
  };

  const applyCapabilitySuggestion = (capId: SettingsCapabilityFilterId) => {
    setSelectedCapabilityFilters((prev) =>
      prev.includes(capId) ? prev : [...prev, capId],
    );
    setModelSearchQuery((prev) => {
      const parts = prev.trim().split(/\s+/).filter(Boolean);
      if (parts.length <= 1) return '';
      parts.pop();
      return parts.join(' ');
    });
  };

  const clearAllModelFilters = () => {
    setModelSearchQuery('');
    setSelectedCapabilityFilters([]);
  };

  const filteredByokProviders = useMemo(() => {
    if (!isFilteringActive) return byokProviders;
    return byokProviders.filter((provider) => {
      if (
        !requiredCapabilities.every((cap) => hasByokCapability(provider, cap))
      ) {
        return false;
      }
      const presetLabel =
        BYOK_PRESETS.find((preset) => preset.id === provider.presetId)?.label ??
        'Custom';
      const capabilityLabels = provider.capabilities.map(
        (tag) => BYOK_CAPABILITY_OPTIONS.find((opt) => opt.id === tag)?.label ?? tag,
      );
      return matchesSearchTerms(
        [
          provider.displayName,
          provider.modelId,
          provider.presetId,
          presetLabel,
          provider.baseUrl,
          provider.enabled ? 'active enabled' : 'inactive disabled',
          ...provider.capabilities,
          ...capabilityLabels,
        ],
        textTerms,
      );
    });
  }, [byokProviders, isFilteringActive, requiredCapabilities, textTerms]);

  const showDemoCard = useMemo(() => {
    const capableModels = demoModels.filter((m) =>
      requiredCapabilities.every((cap) => hasModelCapability(m, cap)),
    );
    if (capableModels.length === 0) return false;
    return matchesSearchTerms(
      [
        'EFER Demo Provider',
        'mock-demo',
        'demo',
        demoEnabled ? 'enabled active' : 'disabled',
        ...getModelCapabilityLabels(capableModels),
        ...capableModels.flatMap((m) => [m.displayName, m.id]),
      ],
      textTerms,
    );
  }, [demoEnabled, demoModels, requiredCapabilities, textTerms]);

  const showOllamaCard = useMemo(() => {
    const capableModels = ollamaModels.filter((m) =>
      requiredCapabilities.every((cap) => hasModelCapability(m, cap)),
    );
    if (capableModels.length === 0) return false;
    return matchesSearchTerms(
      [
        'Local Ollama',
        'local-ollama',
        'ollama',
        ollamaModelName,
        draftOllamaModel,
        ollamaBaseUrl,
        ollamaEnabled ? 'enabled active' : 'disabled',
        ...getModelCapabilityLabels(capableModels),
        ...capableModels.flatMap((m) => [m.displayName, m.id]),
      ],
      textTerms,
    );
  }, [
    draftOllamaModel,
    ollamaBaseUrl,
    ollamaEnabled,
    ollamaModelName,
    ollamaModels,
    requiredCapabilities,
    textTerms,
  ]);

  const showProxyCard = useMemo(() => {
    const capableModels = proxyModels.filter((m) =>
      requiredCapabilities.every((cap) => hasModelCapability(m, cap)),
    );
    if (capableModels.length === 0) return false;
    return matchesSearchTerms(
      [
        'Server Proxy',
        'server-proxy',
        '/api/chat',
        'proxy',
        proxyEnabled ? 'enabled active' : 'disabled',
        ...getModelCapabilityLabels(capableModels),
        ...capableModels.flatMap((m) => [m.displayName, m.id]),
      ],
      textTerms,
    );
  }, [proxyEnabled, proxyModels, requiredCapabilities, textTerms]);

  const showGgufCard = useMemo(() => {
    if (!ggufPlanned) return false;
    if (!requiredCapabilities.every((cap) => hasModelCapability(ggufPlanned, cap))) {
      return false;
    }
    return matchesSearchTerms(
      [
        ggufPlanned.displayName,
        ggufPlanned.id,
        'local-gguf',
        'gguf',
        'wasm',
        'roadmap',
        ...getModelCapabilityLabels([ggufPlanned]),
      ],
      textTerms,
    );
  }, [ggufPlanned, requiredCapabilities, textTerms]);

  const totalModularCount = ggufPlanned ? 4 : 3;
  const visibleModularCount =
    Number(showDemoCard) +
    Number(showOllamaCard) +
    Number(showProxyCard) +
    Number(showGgufCard);

  const { totalByokMessages, maxByokMessages, hasAnySavedByokKeys } = useMemo(() => {
    let total = 0;
    let max = 0;
    let hasKeys = false;
    for (const provider of byokProviders) {
      if (provider.apiKey.trim().length > 0) {
        hasKeys = true;
      }
      const count = byokUsage[provider.id]?.totalMessages ?? 0;
      total += count;
      if (count > max) max = count;
    }
    return {
      totalByokMessages: total,
      maxByokMessages: max,
      hasAnySavedByokKeys: hasKeys,
    };
  }, [byokProviders, byokUsage]);

  const handleToggleProvider = (
    providerId: 'mock-demo' | 'local-ollama' | 'server-proxy',
    label: string,
    nextEnabled: boolean,
  ) => {
    onSetProviderEnabled(providerId, nextEnabled);
    toast?.showToast({
      title: 'Settings saved',
      message: `${label} ${nextEnabled ? 'enabled' : 'disabled'}.`,
      variant: 'info',
      dedupeKey: `provider-${providerId}`,
    });
  };

  const commitOllamaConfig = (targetUrl: string, targetModel: string) => {
    setPendingRemoteOllama(null);
    const result = onUpdateOllamaConfig(targetUrl, targetModel);
    if (result.ok) {
      if (toast) {
        toast.showToast({
          title: 'Settings saved',
          message: 'Saved Ollama endpoint and local model name.',
          variant: 'success',
          dedupeKey: 'ollama-config',
        });
      } else {
        setOllamaSavedNotice('Saved Ollama endpoint and local model name.');
      }
    }
  };

  const handleSaveOllama = (event: React.FormEvent) => {
    event.preventDefault();
    setOllamaSavedNotice(null);
    let normalized: string;
    try {
      normalized = normalizeOllamaBaseUrl(draftOllamaUrl);
    } catch {
      commitOllamaConfig(draftOllamaUrl, draftOllamaModel);
      return;
    }

    if (!draftOllamaModel.trim()) {
      commitOllamaConfig(normalized, draftOllamaModel);
      return;
    }

    if (!isLocalOllamaEndpoint(normalized)) {
      setPendingRemoteOllama({ baseUrl: normalized, modelName: draftOllamaModel });
      return;
    }

    commitOllamaConfig(normalized, draftOllamaModel);
  };

  const handleTestOllama = async () => {
    const status = await onTestOllamaConnection();
    toast?.showToast({
      title: status.healthy ? 'Ollama reachable' : 'Ollama unreachable',
      message: status.detail,
      variant: status.healthy ? 'success' : 'warning',
      dedupeKey: 'ollama-health',
    });
  };

  const handleCheckProxy = async () => {
    const status = await onCheckServerProxy();
    toast?.showToast({
      title: status.reachable ? 'Server proxy ready' : 'Server proxy unavailable',
      message: status.detail,
      variant: status.reachable ? 'success' : 'info',
      dedupeKey: 'proxy-status',
    });
  };

  const handleFallbackChange = (mode: FallbackMode) => {
    onChangeFallbackMode(mode);
    toast?.showToast({
      title: 'Settings saved',
      message: `Fallback policy set to ${mode === 'always-allow' ? 'Always allow' : 'Ask first'}.`,
      variant: 'success',
      dedupeKey: 'fallback-policy',
    });
  };

  const selectedPreset =
    BYOK_PRESETS.find((preset) => preset.id === byokPresetId) ?? BYOK_PRESETS[0];

  const resetByokForm = () => {
    const preset = BYOK_PRESETS[0];
    setEditingByokId(null);
    setByokPresetId(preset.id);
    setByokDisplayName('');
    setByokBaseUrl(preset.defaultBaseUrl);
    setByokModelId('');
    setByokApiKey('');
    setByokRememberOnDevice(false);
    setShowByokKey(false);
    setByokCapabilities(['chat', 'code']);
    setByokFormError(null);
    setByokTestStatus(null);
  };

  const openAddByokForm = () => {
    resetByokForm();
    setIsByokFormOpen(true);
  };

  const openEditByokForm = (provider: ByokProviderConfig) => {
    const supportedTags = provider.capabilities.filter((tag) =>
      BYOK_CAPABILITY_OPTIONS.some(
        (opt) => opt.id === tag && opt.supportedInBrowserAdapter,
      ),
    );
    setEditingByokId(provider.id);
    setByokPresetId(provider.presetId);
    setByokDisplayName(provider.displayName);
    setByokBaseUrl(provider.baseUrl);
    setByokModelId(provider.modelId);
    setByokApiKey(provider.apiKey);
    setByokRememberOnDevice(Boolean(provider.rememberKeyOnDevice));
    setShowByokKey(false);
    setByokCapabilities(supportedTags.length > 0 ? supportedTags : ['chat']);
    setByokFormError(null);
    setByokTestStatus(null);
    setIsByokFormOpen(true);
  };

  const handlePresetChange = (nextPresetId: ByokPresetId) => {
    const nextPreset =
      BYOK_PRESETS.find((item) => item.id === nextPresetId) ?? BYOK_PRESETS[0];
    setByokPresetId(nextPresetId);
    setByokBaseUrl(nextPreset.defaultBaseUrl);
    setByokTestStatus(null);
    setByokFormError(null);
  };

  const handleToggleByokTag = (tag: ByokCapabilityTag) => {
    setByokCapabilities((prev) => {
      if (prev.includes(tag)) {
        if (prev.length === 1) return prev;
        return prev.filter((item) => item !== tag);
      }
      return [...prev, tag];
    });
  };

  const handleTestByok = async () => {
    if (!onTestByokConnection) return;
    setIsTestingByok(true);
    setByokFormError(null);
    try {
      const status = await onTestByokConnection({
        presetId: byokPresetId,
        baseUrl: byokBaseUrl,
        modelId: byokModelId,
        apiKey: byokApiKey,
      });
      setByokTestStatus(status);
    } finally {
      setIsTestingByok(false);
    }
  };

  const handleSaveByokSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    setByokFormError(null);
    const draft: ByokProviderDraft = {
      presetId: byokPresetId,
      displayName: byokDisplayName,
      baseUrl: byokBaseUrl,
      modelId: byokModelId,
      apiKey: byokApiKey,
      capabilities: byokCapabilities,
      rememberKeyOnDevice: byokRememberOnDevice,
    };

    if (editingByokId && onUpdateByokProvider) {
      const res = onUpdateByokProvider(editingByokId, draft);
      if (!res.ok) {
        setByokFormError(res.error ?? 'Unable to update custom API.');
        return;
      }
      setIsByokFormOpen(false);
      resetByokForm();
      toast?.showToast({
        title: 'Settings saved',
        message: `Updated custom API "${draft.displayName.trim()}".`,
        variant: 'success',
        dedupeKey: 'byok-save',
      });
      return;
    }

    if (onAddByokProvider) {
      const res = onAddByokProvider(draft);
      if (!res.ok) {
        setByokFormError(res.error ?? 'Unable to save custom API.');
        return;
      }
      setIsByokFormOpen(false);
      resetByokForm();
      toast?.showToast({
        title: 'Settings saved',
        message: `Added custom API "${draft.displayName.trim()}".`,
        variant: 'success',
        dedupeKey: 'byok-save',
      });
    }
  };

  return (
    <div className="flex-1 overflow-y-auto overscroll-contain px-3.5 sm:px-screen py-5 sm:py-8">
      <div className="max-w-3xl mx-auto space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="inline-flex items-center gap-2 text-xs font-mono text-text-secondary">
              <Settings className="w-3.5 h-3.5 text-accent" aria-hidden="true" />
              <span>Providers &amp; Fallback</span>
            </div>
            <h2 className="text-xl sm:text-2xl font-semibold text-text-primary tracking-tight">
              Settings &amp; Providers
            </h2>
            <p className="text-xs sm:text-sm text-text-secondary">
              Configure custom browser BYOK keys, local Ollama connectivity, server-side proxy
              status, and fallback permission rules.
            </p>
          </div>

          <button
            type="button"
            onClick={onBackToChat}
            className="inline-flex items-center gap-1.5 h-9 px-3 rounded-card bg-accent hover:bg-accent-hover text-accent-text text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Back to Chat</span>
          </button>
        </div>

        <section
          aria-labelledby="efer-local-storage-heading"
          className="flex items-start gap-3 p-4 rounded-card bg-card-subtle border border-border text-xs text-text-secondary leading-relaxed"
        >
          <HardDrive className="w-4 h-4 text-accent mt-0.5 shrink-0" aria-hidden="true" />
          <div className="space-y-1 min-w-0">
            <p
              id="efer-local-storage-heading"
              className="font-semibold text-text-primary"
            >
              Local conversation storage
            </p>
            <p>
              {localPersistenceStatus === 'loading'
                ? 'Loading saved local conversations from browser IndexedDB…'
                : localPersistenceStatus === 'saving'
                  ? 'Saving normal conversations locally in browser IndexedDB…'
                  : localPersistenceStatus === 'ready'
                    ? 'Normal conversations are saved on this device in browser IndexedDB.'
                    : localPersistenceStatus === 'unavailable'
                      ? 'IndexedDB is unavailable here. Conversations remain in memory and may be lost when this page closes.'
                      : 'A local save or restore failed. Your current session remains available, but recent changes may not survive a refresh.'}
            </p>
            <p className="text-[11px] text-text-secondary">
              Local-only and not encrypted by EFER AI · Incognito chats and API keys are excluded ·
              Browser data can be cleared from browser settings.
            </p>
          </div>
          <span className="ml-auto shrink-0 text-[10px] font-mono font-medium uppercase tracking-wide text-text-secondary">
            {localPersistenceStatus === 'ready' ? 'On device' : localPersistenceStatus}
          </span>
        </section>

        <div className="flex items-start gap-3 p-4 rounded-card bg-card-subtle border border-border text-xs text-text-secondary leading-relaxed">
          <ShieldCheck className="w-4 h-4 text-accent mt-0.5 shrink-0" aria-hidden="true" />
          <div className="space-y-1 min-w-0">
            <p className="font-semibold text-text-primary">
              Browser BYOK &amp; Server Proxy Boundary
            </p>
            <p className="break-words">
              Provider config metadata lives in{' '}
              <code className="font-mono text-text-primary break-all">localStorage</code>{' '}
              (<code className="font-mono text-text-primary break-all">efer-byok-providers-v1</code>), while
              API keys are separated into{' '}
              <code className="font-mono text-text-primary break-all">sessionStorage</code>{' '}
              (<code className="font-mono text-text-primary break-all">{BYOK_CREDENTIALS_STORAGE_KEY}</code>)
              by default and clear when the tab closes unless you opt into{' '}
              <span className="font-medium text-text-primary">
                Remember API key on this device
              </span>
              . Requests go directly from your browser with redirects blocked—never through{' '}
              <code className="font-mono text-text-primary">/api/chat</code> or{' '}
              <code className="font-mono text-text-primary">server.js</code>. Browser storage is
              not a secure vault: shared devices, XSS, malicious extensions, or same-origin scripts
              can read stored keys. Server Proxy keys remain strictly in backend environment variables.
            </p>
          </div>
        </div>

        <div className="space-y-2.5">
          <div className="relative">
            <label htmlFor="efer-settings-model-search" className="sr-only">
              Search saved BYOK providers and local models
            </label>
            <div className="flex items-center gap-2 h-10 px-3 rounded-[12px] bg-card border border-border focus-within:border-accent transition-colors">
              <Search className="w-4 h-4 text-text-secondary shrink-0" aria-hidden="true" />
              <input
                id="efer-settings-model-search"
                type="search"
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={isSuggestionsVisible}
                aria-controls="efer-capability-suggestions"
                aria-activedescendant={
                  isSuggestionsVisible && capabilitySuggestions[highlightedSuggestionIndex]
                    ? `efer-capability-suggestion-${capabilitySuggestions[highlightedSuggestionIndex].id}`
                    : undefined
                }
                value={modelSearchQuery}
                onFocus={() => setIsSearchFocused(true)}
                onBlur={() => setIsSearchFocused(false)}
                onChange={(event) => {
                  setModelSearchQuery(event.target.value);
                  setIsSearchFocused(true);
                }}
                onKeyDown={(event) => {
                  if (!isSuggestionsVisible) {
                    if (event.key === 'Escape' && modelSearchQuery) {
                      event.preventDefault();
                      setModelSearchQuery('');
                    }
                    return;
                  }
                  if (event.key === 'ArrowDown') {
                    event.preventDefault();
                    setHighlightedSuggestionIndex(
                      (prev) => (prev + 1) % capabilitySuggestions.length,
                    );
                  } else if (event.key === 'ArrowUp') {
                    event.preventDefault();
                    setHighlightedSuggestionIndex(
                      (prev) =>
                        (prev - 1 + capabilitySuggestions.length) %
                        capabilitySuggestions.length,
                    );
                  } else if (event.key === 'Enter') {
                    const selectedSuggestion =
                      capabilitySuggestions[highlightedSuggestionIndex];
                    if (selectedSuggestion) {
                      event.preventDefault();
                      applyCapabilitySuggestion(selectedSuggestion.id);
                    }
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    setIsSearchFocused(false);
                  }
                }}
                placeholder="Search saved BYOK providers or local models by name or capability (e.g. code, think, local)..."
                className="flex-1 min-w-0 h-full bg-transparent text-xs sm:text-sm text-text-primary placeholder:text-placeholder focus:outline-none"
              />
              {modelSearchQuery.trim().length > 0 && (
                <button
                  type="button"
                  aria-label="Clear model search"
                  onClick={() => setModelSearchQuery('')}
                  className="inline-flex items-center justify-center w-6 h-6 rounded-[7px] text-text-secondary hover:text-text-primary hover:bg-card-subtle transition-colors shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              )}
            </div>

            {isSuggestionsVisible && (
              <div
                id="efer-capability-suggestions"
                role="listbox"
                aria-label="Capability tag suggestions"
                className="mt-1.5 p-1.5 rounded-[12px] bg-card border border-border shadow-md space-y-0.5"
              >
                <div className="px-2 py-1 text-[11px] font-medium text-text-secondary">
                  Capability suggestions
                </div>
                {capabilitySuggestions.map((suggestion, index) => {
                  const isHighlighted = index === highlightedSuggestionIndex;
                  return (
                    <button
                      id={`efer-capability-suggestion-${suggestion.id}`}
                      key={suggestion.id}
                      type="button"
                      role="option"
                      aria-selected={isHighlighted}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => applyCapabilitySuggestion(suggestion.id)}
                      className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[8px] text-xs text-left transition-colors ${
                        isHighlighted
                          ? 'bg-accent-soft text-text-primary'
                          : 'text-text-secondary hover:bg-card-subtle hover:text-text-primary'
                      }`}
                    >
                      <span>
                        Filter by capability:{' '}
                        <span className="font-semibold text-text-primary">
                          {suggestion.label}
                        </span>
                      </span>
                      <span className="text-[11px] font-mono tabular-nums text-text-secondary whitespace-nowrap shrink-0">
                        {suggestion.matchCount}{' '}
                        {suggestion.matchCount === 1 ? 'provider' : 'providers'}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="group"
              aria-label="Filter providers by capability tag"
              className="flex flex-wrap items-center gap-1.5"
            >
              <button
                type="button"
                aria-pressed={selectedCapabilityFilters.length === 0}
                onClick={() => setSelectedCapabilityFilters([])}
                className={`min-h-9 sm:min-h-0 sm:h-7 px-3 sm:px-2.5 rounded-[9px] border text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent ${
                  selectedCapabilityFilters.length === 0
                    ? 'bg-accent-soft border-accent text-text-primary'
                    : 'bg-card border-border text-text-secondary hover:text-text-primary'
                }`}
              >
                All
              </button>
              {SETTINGS_CAPABILITY_FILTERS.map((cap) => {
                const isSelected = selectedCapabilityFilters.includes(cap.id);
                return (
                  <button
                    key={cap.id}
                    type="button"
                    aria-pressed={isSelected}
                    onClick={() => toggleCapabilityFilter(cap.id)}
                    className={`min-h-9 sm:min-h-0 sm:h-7 px-3 sm:px-2.5 rounded-[9px] border text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent ${
                      isSelected
                        ? 'bg-accent-soft border-accent text-text-primary'
                        : 'bg-card border-border text-text-secondary hover:text-text-primary'
                    }`}
                  >
                    {cap.label}
                  </button>
                );
              })}
            </div>

            {isFilteringActive && (
              <div className="flex items-center gap-2 text-[11px] font-mono tabular-nums text-text-secondary">
                <span>
                  {filteredByokProviders.length}/{byokProviders.length} custom ·{' '}
                  {visibleModularCount}/{totalModularCount} modular
                </span>
                <button
                  type="button"
                  onClick={clearAllModelFilters}
                  className="text-accent hover:underline font-sans font-medium whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
                >
                  Reset
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Custom APIs (BYOK) Manager */}
        <section aria-labelledby="efer-byok-heading" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <KeyRound className="w-4 h-4 text-accent shrink-0" aria-hidden="true" />
                <h3
                  id="efer-byok-heading"
                  className="text-sm font-semibold text-text-primary"
                >
                  Your Custom APIs (BYOK)
                </h3>
                <span className="text-xs text-text-secondary font-mono tabular-nums">
                  {byokProviders.filter((p) => p.enabled).length} active
                  {byokProviders.length > 0 && (
                    <>
                      {' · '}
                      {totalByokMessages} {totalByokMessages === 1 ? 'message' : 'messages'} sent
                    </>
                  )}
                </span>
                {totalByokMessages > 0 && onResetByokUsage && (
                  <button
                    type="button"
                    onClick={() => {
                      onResetByokUsage();
                      toast?.showToast({
                        title: 'Usage cleared',
                        message: 'Custom API message counts were reset.',
                        variant: 'info',
                        dedupeKey: 'byok-usage-reset',
                      });
                    }}
                    className="text-xs font-medium text-accent hover:underline whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
                  >
                    Reset counts
                  </button>
                )}
                {hasAnySavedByokKeys && onClearAllByokCredentials && (
                  <button
                    type="button"
                    onClick={() => {
                      onClearAllByokCredentials();
                      if (isByokFormOpen) {
                        setByokApiKey('');
                        setByokRememberOnDevice(false);
                      }
                      toast?.showToast({
                        title: 'Credentials cleared',
                        message: 'All saved BYOK API keys were cleared from browser storage.',
                        variant: 'info',
                        dedupeKey: 'byok-clear-all-keys',
                      });
                    }}
                    className="text-xs font-medium text-danger hover:underline whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
                  >
                    Clear all saved credentials
                  </button>
                )}
              </div>
              <p className="text-xs text-text-secondary">
                Connect OpenAI-compatible endpoints directly from your browser when supported by
                the provider&apos;s CORS policy.
              </p>
            </div>

            {!isByokFormOpen ? (
              <button
                type="button"
                onClick={openAddByokForm}
                className="inline-flex items-center gap-1.5 h-9 px-3 rounded-[10px] bg-accent hover:bg-accent-hover text-accent-text text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Add Custom API</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setIsByokFormOpen(false);
                  resetByokForm();
                }}
                className="inline-flex items-center gap-1.5 h-9 px-3 rounded-[10px] border border-border bg-card text-xs font-medium text-text-secondary hover:text-text-primary transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Cancel</span>
              </button>
            )}
          </div>

          {byokMigrationWarning && (
            <div
              role="alert"
              className="flex items-start justify-between gap-3 p-3.5 rounded-card bg-warning/10 border border-warning/40 text-xs text-text-primary leading-relaxed"
            >
              <div className="flex items-start gap-2.5 min-w-0">
                <AlertCircle className="w-4 h-4 text-warning mt-0.5 shrink-0" aria-hidden="true" />
                <div className="space-y-0.5">
                  <p className="font-semibold text-text-primary">
                    Credential storage recovery notice
                  </p>
                  <p className="text-text-secondary">{byokMigrationWarning}</p>
                </div>
              </div>
              {onDismissByokMigrationWarning && (
                <button
                  type="button"
                  onClick={onDismissByokMigrationWarning}
                  aria-label="Dismiss credential migration warning"
                  className="inline-flex items-center justify-center w-7 h-7 rounded-[8px] text-text-secondary hover:text-text-primary hover:bg-card transition-colors shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {isByokFormOpen && (
            <form
              aria-label="Custom API configuration"
              onSubmit={handleSaveByokSubmit}
              className="p-4 rounded-card bg-card border border-border space-y-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-semibold text-text-primary">
                  {editingByokId ? 'Edit Custom API' : 'Add Custom API'}
                </h4>
                <span className="text-[11px] font-mono text-text-secondary">
                  Config in localStorage · Key in sessionStorage by default
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1">
                  <label
                    htmlFor="efer-byok-preset"
                    className="block text-xs font-medium text-text-secondary"
                  >
                    Quick Preset
                  </label>
                  <div className="relative">
                    <select
                      id="efer-byok-preset"
                      value={byokPresetId}
                      onChange={(event) =>
                        handlePresetChange(event.target.value as ByokPresetId)
                      }
                      className="w-full h-9 pl-2.5 pr-8 rounded-[10px] bg-bg border border-border text-xs text-text-primary appearance-none focus:outline-none focus:border-accent"
                    >
                      {BYOK_PRESETS.map((preset) => (
                        <option
                          key={preset.id}
                          value={preset.id}
                          disabled={!preset.supportedInBrowser}
                        >
                          {preset.label}
                        </option>
                      ))}
                    </select>
                    <ChevronDown
                      className="w-3.5 h-3.5 text-text-secondary pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2"
                      aria-hidden="true"
                    />
                  </div>
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="efer-byok-name"
                    className="block text-xs font-medium text-text-secondary"
                  >
                    Display Name
                  </label>
                  <input
                    id="efer-byok-name"
                    type="text"
                    value={byokDisplayName}
                    onChange={(event) => {
                      setByokDisplayName(event.target.value);
                      setByokFormError(null);
                    }}
                    placeholder="My Groq Key"
                    className="w-full h-9 px-3 rounded-[10px] bg-bg border border-border text-xs text-text-primary placeholder:text-placeholder focus:outline-none focus:border-accent"
                  />
                </div>

                <div className="sm:col-span-2 space-y-1">
                  <label
                    htmlFor="efer-byok-url"
                    className="block text-xs font-medium text-text-secondary"
                  >
                    Base URL
                  </label>
                  <input
                    id="efer-byok-url"
                    type="url"
                    value={byokBaseUrl}
                    onChange={(event) => {
                      setByokBaseUrl(event.target.value);
                      setByokTestStatus(null);
                      setByokFormError(null);
                    }}
                    placeholder="https://api.openai.com/v1"
                    className="w-full h-9 px-3 rounded-[10px] bg-bg border border-border text-xs font-mono text-text-primary placeholder:text-placeholder focus:outline-none focus:border-accent"
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="efer-byok-model"
                    className="block text-xs font-medium text-text-secondary"
                  >
                    Model ID
                  </label>
                  <input
                    id="efer-byok-model"
                    type="text"
                    value={byokModelId}
                    onChange={(event) => {
                      setByokModelId(event.target.value);
                      setByokTestStatus(null);
                      setByokFormError(null);
                    }}
                    placeholder={selectedPreset.defaultModelPlaceholder}
                    className="w-full h-9 px-3 rounded-[10px] bg-bg border border-border text-xs font-mono text-text-primary placeholder:text-placeholder focus:outline-none focus:border-accent"
                  />
                </div>

                <div className="space-y-1">
                  <label
                    htmlFor="efer-byok-key"
                    className="block text-xs font-medium text-text-secondary"
                  >
                    API Key
                  </label>
                  <div className="flex items-center h-9 rounded-[10px] bg-bg border border-border focus-within:border-accent overflow-hidden">
                    <input
                      id="efer-byok-key"
                      type={showByokKey ? 'text' : 'password'}
                      autoComplete="off"
                      spellCheck={false}
                      value={byokApiKey}
                      onChange={(event) => {
                        setByokApiKey(event.target.value);
                        setByokTestStatus(null);
                        setByokFormError(null);
                      }}
                      placeholder="Paste provider API key"
                      className="flex-1 min-w-0 h-full px-3 bg-transparent text-xs font-mono text-text-primary placeholder:text-placeholder focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => setShowByokKey((prev) => !prev)}
                      aria-label={showByokKey ? 'Hide API key' : 'Show API key'}
                      className="inline-flex items-center justify-center w-9 h-full text-text-secondary hover:text-text-primary transition-colors focus-visible:outline-2 focus-visible:outline-accent shrink-0"
                    >
                      {showByokKey ? (
                        <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
                      ) : (
                        <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                </div>
              </div>

              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-text-secondary">
                  Capability Tags
                </span>
                <div
                  role="group"
                  aria-label="Capability tags"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {BYOK_CAPABILITY_OPTIONS.filter(
                    (tag) => tag.supportedInBrowserAdapter,
                  ).map((tag) => {
                    const isSelected = byokCapabilities.includes(tag.id);
                    return (
                      <button
                        key={tag.id}
                        type="button"
                        aria-pressed={isSelected}
                        onClick={() => handleToggleByokTag(tag.id)}
                        className={`h-7 px-2.5 rounded-pill border text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent ${
                          isSelected
                            ? 'bg-accent-soft border-accent text-text-primary'
                            : 'bg-bg border-border text-text-secondary hover:text-text-primary'
                        }`}
                      >
                        {tag.label}
                      </button>
                    );
                  })}
                </div>
                <p className="text-[11px] text-text-secondary">
                  Browser BYOK currently supports text streaming (Chat, Code, Think). Image, video,
                  and audio generation endpoints are not implemented yet.
                </p>
              </div>

              <div className="p-3 rounded-[10px] bg-bg border border-border space-y-1">
                <label
                  htmlFor="efer-byok-remember"
                  className="inline-flex items-center gap-2 text-xs font-medium text-text-primary cursor-pointer"
                >
                  <input
                    id="efer-byok-remember"
                    type="checkbox"
                    checked={byokRememberOnDevice}
                    onChange={(event) => setByokRememberOnDevice(event.target.checked)}
                    className="w-3.5 h-3.5 accent-accent rounded border-border"
                  />
                  <span>Remember API key on this device</span>
                </label>
                <p className="text-[11px] text-text-secondary leading-relaxed pl-5">
                  Keys default to <code className="font-mono text-text-primary">sessionStorage</code>{' '}
                  ({BYOK_CREDENTIALS_STORAGE_KEY}) and clear when this tab closes. Enabling this
                  persists the key in <code className="font-mono text-text-primary">localStorage</code>{' '}
                  across restarts—less private on shared devices, and browser storage is not a secure
                  vault against XSS or extensions.
                </p>
              </div>

              {byokFormError && (
                <div role="alert" className="flex items-start gap-2 text-xs text-danger">
                  <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                  <span>{byokFormError}</span>
                </div>
              )}

              {byokTestStatus && (
                <div
                  role="status"
                  className="flex flex-wrap items-center gap-2 text-xs"
                >
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[8px] border font-medium ${
                      byokTestStatus.healthy
                        ? 'bg-success/10 border-success/40 text-success'
                        : 'bg-danger/10 border-danger/40 text-danger'
                    }`}
                  >
                    {byokTestStatus.healthy ? (
                      <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    ) : (
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    )}
                    <span>{byokTestStatus.healthy ? 'Connected' : 'Error'}</span>
                  </span>
                  <span className="text-text-secondary">{byokTestStatus.detail}</span>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <button
                  type="button"
                  disabled={isTestingByok || !onTestByokConnection}
                  onClick={() => {
                    void handleTestByok();
                  }}
                  className="inline-flex items-center gap-1.5 h-9 px-3 rounded-[10px] border border-border bg-bg hover:border-accent disabled:opacity-55 text-xs font-medium text-text-primary transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${isTestingByok ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>{isTestingByok ? 'Testing…' : 'Test Connection'}</span>
                </button>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setIsByokFormOpen(false);
                      resetByokForm();
                    }}
                    className="inline-flex items-center h-9 px-3 rounded-[10px] border border-border bg-card-subtle text-xs font-medium text-text-secondary hover:text-text-primary transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-[10px] bg-accent hover:bg-accent-hover text-accent-text text-xs font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                  >
                    <span>{editingByokId ? 'Update Custom API' : 'Save Custom API'}</span>
                  </button>
                </div>
              </div>
            </form>
          )}

          {byokProviders.length === 0 ? (
            <div className="p-4 rounded-card bg-card border border-border text-xs text-text-secondary leading-relaxed">
              No custom APIs saved yet. Click{' '}
              <span className="font-medium text-text-primary">+ Add Custom API</span> to connect
              OpenAI, Groq, OpenRouter, DeepSeek, Together AI, Fal.ai, or any custom
              OpenAI-compatible endpoint.
            </div>
          ) : filteredByokProviders.length === 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-3 p-4 rounded-card bg-card border border-border text-xs text-text-secondary">
              <span>
                No saved custom APIs match the current filter.
              </span>
              <button
                type="button"
                onClick={clearAllModelFilters}
                className="inline-flex items-center h-8 px-2.5 rounded-[9px] border border-border bg-card-subtle text-xs font-medium text-text-primary hover:border-accent transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
              >
                Clear filters
              </button>
            </div>
          ) : (
            <ul className="space-y-2.5" aria-label="Saved custom APIs">
              {filteredByokProviders.map((provider) => {
                const presetLabel =
                  BYOK_PRESETS.find((p) => p.id === provider.presetId)?.label ?? 'Custom';
                const registryModelId = toByokRegistryModelId(provider.id);
                const hasKey = provider.apiKey.trim().length > 0;
                const providerUsage = byokUsage[provider.id];
                const messageCount = providerUsage?.totalMessages ?? 0;
                const sharePercent =
                  totalByokMessages > 0
                    ? Math.round((messageCount / totalByokMessages) * 100)
                    : 0;
                const barWidthPercent =
                  maxByokMessages > 0 && messageCount > 0
                    ? Math.max(8, Math.round((messageCount / maxByokMessages) * 100))
                    : 0;
                return (
                  <li
                    key={provider.id}
                    className="p-4 rounded-card bg-card border border-border space-y-2.5"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
                          <span className="text-sm font-semibold text-text-primary">
                            {provider.displayName}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>{presetLabel}</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono text-text-primary">{provider.modelId}</span>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] font-mono text-text-secondary">
                          <span className="truncate max-w-[260px] sm:max-w-md">
                            {provider.baseUrl}
                          </span>
                          <span aria-hidden="true">·</span>
                          {hasKey ? (
                            <span>
                              Key {maskApiKey(provider.apiKey)} (
                              {provider.rememberKeyOnDevice ? 'Remembered on device' : 'Session only'})
                            </span>
                          ) : (
                            <span className="text-warning">Key cleared (inactive)</span>
                          )}
                          <span aria-hidden="true">·</span>
                          <span>{provider.enabled && hasKey ? 'Active' : 'Inactive'}</span>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          role="switch"
                          disabled={!hasKey}
                          aria-checked={provider.enabled && hasKey}
                          aria-label={`Toggle ${provider.displayName}`}
                          title={
                            hasKey
                              ? undefined
                              : 'Re-enter an API key in Edit to activate this provider'
                          }
                          onClick={() => {
                            if (!onToggleByokProvider || !hasKey) return;
                            const nextState = !provider.enabled;
                            onToggleByokProvider(provider.id, nextState);
                            toast?.showToast({
                              title: 'Settings saved',
                              message: `${provider.displayName} ${nextState ? 'activated' : 'paused'}.`,
                              variant: 'info',
                              dedupeKey: `byok-toggle-${provider.id}`,
                            });
                          }}
                          className={`h-8 px-2.5 rounded-[10px] border text-xs font-medium whitespace-nowrap shrink-0 transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-accent ${
                            provider.enabled && hasKey
                              ? 'bg-accent-soft border-accent text-text-primary'
                              : 'bg-card-subtle border-border text-text-secondary hover:text-text-primary'
                          }`}
                        >
                          {provider.enabled && hasKey ? 'Active' : 'Inactive'}
                        </button>

                        {provider.enabled && hasKey && (
                          <button
                            type="button"
                            onClick={() => onSelectModelAndReturn(registryModelId)}
                            className="inline-flex items-center h-8 px-2.5 rounded-[10px] bg-accent-soft border border-accent text-xs font-medium text-text-primary hover:bg-accent hover:text-accent-text transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
                          >
                            Use in Chat
                          </button>
                        )}

                        {hasKey && onClearByokProviderKey && (
                          <button
                            type="button"
                            onClick={() => {
                              onClearByokProviderKey(provider.id);
                              if (editingByokId === provider.id) {
                                setByokApiKey('');
                                setByokRememberOnDevice(false);
                              }
                              toast?.showToast({
                                title: 'API key cleared',
                                message: `Cleared API key for "${provider.displayName}".`,
                                variant: 'info',
                                dedupeKey: `byok-clear-key-${provider.id}`,
                              });
                            }}
                            className="inline-flex items-center h-8 px-2.5 rounded-[10px] border border-border bg-card-subtle text-xs font-medium text-text-secondary hover:text-danger hover:border-danger/40 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
                          >
                            Clear API key
                          </button>
                        )}

                        <button
                          type="button"
                          aria-label={`Edit ${provider.displayName}`}
                          onClick={() => openEditByokForm(provider)}
                          className="inline-flex items-center justify-center w-9 h-9 sm:w-8 sm:h-8 rounded-[9px] border border-border bg-card-subtle text-text-secondary hover:text-text-primary hover:border-accent transition-colors focus-visible:outline-2 focus-visible:outline-accent"
                        >
                          <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>

                        <button
                          type="button"
                          aria-label={`Delete ${provider.displayName}`}
                          onClick={() => {
                            if (!onDeleteByokProvider) return;
                            onDeleteByokProvider(provider.id);
                            if (editingByokId === provider.id) {
                              setIsByokFormOpen(false);
                              resetByokForm();
                            }
                            toast?.showToast({
                              title: 'Settings saved',
                              message: `Removed custom API "${provider.displayName}".`,
                              variant: 'info',
                              dedupeKey: 'byok-delete',
                            });
                          }}
                          className="inline-flex items-center justify-center w-9 h-9 sm:w-8 sm:h-8 rounded-[9px] border border-border bg-card-subtle text-text-secondary hover:text-danger hover:border-danger/40 transition-colors focus-visible:outline-2 focus-visible:outline-accent"
                        >
                          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {provider.capabilities.map((tag) => {
                        const label =
                          BYOK_CAPABILITY_OPTIONS.find((opt) => opt.id === tag)?.label ?? tag;
                        return (
                          <span
                            key={`${provider.id}-${tag}`}
                            className="inline-flex items-center px-2 py-0.5 rounded-pill bg-card-subtle border border-border text-[11px] font-medium text-text-secondary"
                          >
                            {label}
                          </span>
                        );
                      })}
                    </div>

                    <div className="pt-2.5 border-t border-border/70 flex flex-wrap items-center justify-between gap-3">
                      <div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
                        <span>Messages sent</span>
                        <span className="font-mono tabular-nums font-semibold text-text-primary">
                          {messageCount}
                        </span>
                        {totalByokMessages > 0 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums">
                              {sharePercent}% share
                            </span>
                          </>
                        )}
                      </div>

                      <div className="flex items-center gap-3 shrink-0">
                        <svg
                          width={96}
                          height={6}
                          viewBox="0 0 96 6"
                          role="progressbar"
                          aria-label={`Usage bar for ${provider.displayName}: ${messageCount} ${
                            messageCount === 1 ? 'message' : 'messages'
                          }`}
                          aria-valuenow={messageCount}
                          aria-valuemin={0}
                          aria-valuemax={Math.max(1, maxByokMessages)}
                          className="shrink-0"
                        >
                          <rect
                            x={0}
                            y={0}
                            width={96}
                            height={6}
                            rx={3}
                            fill="var(--efer-card-subtle)"
                          />
                          {barWidthPercent > 0 && (
                            <rect
                              x={0}
                              y={0}
                              width={Math.round((barWidthPercent / 100) * 96)}
                              height={6}
                              rx={3}
                              fill="var(--efer-accent)"
                            />
                          )}
                        </svg>

                        <ByokUsageSparkline
                          providerName={provider.displayName}
                          usage={providerUsage}
                        />
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section aria-labelledby="efer-providers-heading" className="space-y-3">
          <div className="flex items-baseline justify-between gap-2">
            <h3
              id="efer-providers-heading"
              className="text-sm font-semibold text-text-primary"
            >
              Modular Provider Adapters
            </h3>
            <span className="text-xs text-text-secondary font-mono tabular-nums">
              {availableModels.filter((m) => m.availability === 'active').length} active models
            </span>
          </div>

          {/* 1. EFER Demo Provider */}
          {showDemoCard && (
            <div className="p-4 rounded-card bg-card border border-border space-y-3">
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
                  <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-text-primary">
                    <Cpu className="w-4 h-4 text-accent shrink-0" aria-hidden="true" />
                    <span>EFER Demo Provider</span>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono">mock-demo</span>
                  <span aria-hidden="true">·</span>
                  <span>{demoEnabled ? 'Enabled' : 'Disabled'}</span>
                </div>
                <p className="text-xs text-text-secondary leading-relaxed">
                  Local simulated streaming adapter for testing prompts, intent classification,
                  stop/abort, and fallback consent without external network traffic.
                </p>
                <p className="text-[11px] font-mono text-text-secondary">
                  Capabilities: {getModelCapabilityLabels(demoModels).join(' · ')}
                </p>
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={demoEnabled}
                aria-label="Enable EFER Demo Provider"
                onClick={() =>
                  handleToggleProvider('mock-demo', 'EFER Demo Provider', !demoEnabled)
                }
                className={`h-8 px-3 rounded-[10px] border text-xs font-medium whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-accent ${
                  demoEnabled
                    ? 'bg-accent-soft border-accent text-text-primary'
                    : 'bg-card-subtle border-border text-text-secondary hover:text-text-primary'
                }`}
              >
                {demoEnabled ? 'Enabled' : 'Enable'}
              </button>
            </div>
            </div>
          )}

          {/* 2. Local Ollama */}
          {showOllamaCard && (
            <div className="p-4 rounded-card bg-card border border-border space-y-3.5">
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
                  <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-text-primary">
                    <HardDrive className="w-4 h-4 text-accent shrink-0" aria-hidden="true" />
                    <span>Local Ollama</span>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono">local-ollama</span>
                  <span aria-hidden="true">·</span>
                  <span>{ollamaEnabled ? 'Enabled' : 'Disabled'}</span>
                </div>
                <p className="text-xs text-text-secondary leading-relaxed">
                  Connects directly from your browser to a local Ollama daemon over HTTP/HTTPS
                  (requires <code className="font-mono text-text-primary">OLLAMA_ORIGINS</code>{' '}
                  CORS permission on the device running Ollama).
                </p>
                <p className="text-[11px] font-mono text-text-secondary">
                  Capabilities: {getModelCapabilityLabels(ollamaModels).join(' · ')}
                </p>
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={ollamaEnabled}
                aria-label="Enable Local Ollama"
                onClick={() =>
                  handleToggleProvider('local-ollama', 'Local Ollama', !ollamaEnabled)
                }
                className={`h-8 px-3 rounded-[10px] border text-xs font-medium whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-accent ${
                  ollamaEnabled
                    ? 'bg-accent-soft border-accent text-text-primary'
                    : 'bg-card-subtle border-border text-text-secondary hover:text-text-primary'
                }`}
              >
                {ollamaEnabled ? 'Enabled' : 'Enable'}
              </button>
            </div>

            <form
              onSubmit={handleSaveOllama}
              className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1"
            >
              <div className="space-y-1">
                <label
                  htmlFor="efer-ollama-url"
                  className="block text-xs font-medium text-text-secondary"
                >
                  Ollama Endpoint URL
                </label>
                <input
                  id="efer-ollama-url"
                  type="url"
                  value={draftOllamaUrl}
                  onChange={(event) => {
                    setDraftOllamaUrl(event.target.value);
                    setOllamaSavedNotice(null);
                    setPendingRemoteOllama(null);
                  }}
                  placeholder="http://localhost:11434"
                  className="w-full h-9 px-3 rounded-[10px] bg-bg border border-border text-xs font-mono text-text-primary placeholder:text-placeholder focus:outline-none focus:border-accent"
                />
              </div>

              <div className="space-y-1">
                <label
                  htmlFor="efer-ollama-model"
                  className="block text-xs font-medium text-text-secondary"
                >
                  Local Model Name
                </label>
                <input
                  id="efer-ollama-model"
                  type="text"
                  value={draftOllamaModel}
                  onChange={(event) => {
                    setDraftOllamaModel(event.target.value);
                    setOllamaSavedNotice(null);
                    setPendingRemoteOllama(null);
                  }}
                  placeholder="llama3.2"
                  className="w-full h-9 px-3 rounded-[10px] bg-bg border border-border text-xs font-mono text-text-primary placeholder:text-placeholder focus:outline-none focus:border-accent"
                />
              </div>

              <div className="sm:col-span-2 flex flex-wrap items-center gap-2">
                <button
                  type="submit"
                  className="inline-flex items-center gap-1.5 h-9 px-3 rounded-[10px] border border-border bg-card-subtle hover:border-accent text-xs font-medium text-text-primary transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <span>Save Ollama Config</span>
                </button>
                <button
                  type="button"
                  disabled={isCheckingOllama}
                  onClick={() => {
                    void handleTestOllama();
                  }}
                  className="inline-flex items-center gap-1.5 h-9 px-3 rounded-[10px] border border-border bg-bg hover:border-accent disabled:opacity-55 text-xs font-medium text-text-primary transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${isCheckingOllama ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>{isCheckingOllama ? 'Testing…' : 'Test Connection'}</span>
                </button>

                {ollamaEnabled && ollamaDescriptor && (
                  <button
                    type="button"
                    onClick={() => onSelectModelAndReturn(ollamaDescriptor.id)}
                    className="inline-flex items-center gap-1.5 h-9 px-3 rounded-[10px] bg-accent-soft border border-accent text-xs font-medium text-text-primary hover:bg-accent hover:text-accent-text transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
                  >
                    <span>Use in Chat</span>
                  </button>
                )}
              </div>
            </form>

            {pendingRemoteOllama && (
              <div
                role="alertdialog"
                aria-labelledby="efer-remote-ollama-title"
                aria-describedby="efer-remote-ollama-desc"
                className="p-3 rounded-[10px] bg-warning/10 border border-warning/40 space-y-2.5 text-xs"
              >
                <div className="flex items-start gap-2">
                  <ShieldAlert className="w-4 h-4 text-warning mt-0.5 shrink-0" aria-hidden="true" />
                  <div className="space-y-1 min-w-0">
                    <p
                      id="efer-remote-ollama-title"
                      className="font-semibold text-text-primary"
                    >
                      Non-localhost Ollama endpoint detected
                    </p>
                    <p
                      id="efer-remote-ollama-desc"
                      className="text-text-secondary leading-relaxed break-words"
                    >
                      <code className="font-mono text-text-primary break-all">
                        {pendingRemoteOllama.baseUrl}
                      </code>{' '}
                      is not on localhost. Prompts sent to this endpoint leave your device and will
                      be classified under the <span className="font-mono">remote-endpoint</span>{' '}
                      privacy boundary.
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setPendingRemoteOllama(null)}
                    className="h-8 px-3 rounded-[9px] border border-border bg-card text-xs font-medium text-text-secondary hover:text-text-primary transition-colors focus-visible:outline-2 focus-visible:outline-accent"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      commitOllamaConfig(
                        pendingRemoteOllama.baseUrl,
                        pendingRemoteOllama.modelName,
                      )
                    }
                    className="h-8 px-3 rounded-[9px] bg-accent hover:bg-accent-hover text-accent-text text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-accent"
                  >
                    Confirm Remote Endpoint
                  </button>
                </div>
              </div>
            )}

            {ollamaConfigError && (
              <div
                role="alert"
                className="flex items-start gap-2 text-xs text-danger"
              >
                <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                <span>{ollamaConfigError}</span>
              </div>
            )}

            {ollamaSavedNotice && !ollamaConfigError && (
              <div
                role="status"
                className="flex items-center gap-2 text-xs text-success"
              >
                <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
                <span>{ollamaSavedNotice}</span>
              </div>
            )}

            {ollamaHealth && (
              <div
                role="status"
                className={`flex items-start gap-2 text-xs ${
                  ollamaHealth.healthy ? 'text-success' : 'text-danger'
                }`}
              >
                {ollamaHealth.healthy ? (
                  <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                ) : (
                  <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
                )}
                <span>{ollamaHealth.detail}</span>
              </div>
            )}
          </div>
          )}

          {/* 3. Server Proxy */}
          {showProxyCard && (
            <div className="p-4 rounded-card bg-card border border-border space-y-3">
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
                  <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-text-primary">
                    <Server className="w-4 h-4 text-accent shrink-0" aria-hidden="true" />
                    <span>Server Proxy (/api/*)</span>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono">server-proxy</span>
                  <span aria-hidden="true">·</span>
                  <span>{proxyEnabled ? 'Enabled' : 'Disabled'}</span>
                </div>
                <p className="text-xs text-text-secondary leading-relaxed">
                  Routes prompts through same-origin <code className="font-mono text-text-primary">/api/chat</code>{' '}
                  when hosted with a backend server holding environment API keys. Static-only
                  deployments report no backend without failing.
                </p>
                <p className="text-[11px] font-mono text-text-secondary">
                  Capabilities: {getModelCapabilityLabels(proxyModels).join(' · ')}
                </p>
              </div>

              <button
                type="button"
                role="switch"
                aria-checked={proxyEnabled}
                aria-label="Enable Server Proxy"
                onClick={() =>
                  handleToggleProvider('server-proxy', 'Server Proxy', !proxyEnabled)
                }
                className={`h-8 px-3 rounded-[10px] border text-xs font-medium whitespace-nowrap shrink-0 transition-colors focus-visible:outline-2 focus-visible:outline-accent ${
                  proxyEnabled
                    ? 'bg-accent-soft border-accent text-text-primary'
                    : 'bg-card-subtle border-border text-text-secondary hover:text-text-primary'
                }`}
              >
                {proxyEnabled ? 'Enabled' : 'Enable'}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={isCheckingProxy}
                onClick={() => {
                  void handleCheckProxy();
                }}
                className="inline-flex items-center gap-1.5 h-9 px-3 rounded-[10px] border border-border bg-bg hover:border-accent disabled:opacity-55 text-xs font-medium text-text-primary transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
              >
                <RefreshCw
                  className={`w-3.5 h-3.5 ${isCheckingProxy ? 'animate-spin' : ''}`}
                  aria-hidden="true"
                />
                <span>{isCheckingProxy ? 'Checking…' : 'Check Proxy Status'}</span>
              </button>

              {proxyEnabled && proxyDescriptor && (
                <button
                  type="button"
                  onClick={() => onSelectModelAndReturn(proxyDescriptor.id)}
                  className="inline-flex items-center gap-1.5 h-9 px-3 rounded-[10px] bg-accent-soft border border-accent text-xs font-medium text-text-primary hover:bg-accent hover:text-accent-text transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
                >
                  <span>Use in Chat</span>
                </button>
              )}
            </div>

            {onUpdateProxyAccessToken && (
              <div className="pt-1 space-y-1.5">
                <label
                  htmlFor="efer-proxy-passcode"
                  className="block text-xs font-medium text-text-secondary"
                >
                  Server Proxy Access Passcode (optional, session-only)
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex-1 min-w-[200px] flex items-center h-9 rounded-[10px] bg-bg border border-border focus-within:border-accent overflow-hidden">
                    <input
                      id="efer-proxy-passcode"
                      type={showProxyToken ? 'text' : 'password'}
                      autoComplete="off"
                      spellCheck={false}
                      value={draftProxyToken}
                      onChange={(event) => setDraftProxyToken(event.target.value)}
                      placeholder="Matches EFER_PROXY_ACCESS_TOKEN if configured"
                      className="flex-1 min-w-0 h-full px-3 bg-transparent text-xs font-mono text-text-primary placeholder:text-placeholder focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => setShowProxyToken((prev) => !prev)}
                      aria-label={showProxyToken ? 'Hide proxy passcode' : 'Show proxy passcode'}
                      className="inline-flex items-center justify-center w-9 h-full text-text-secondary hover:text-text-primary transition-colors focus-visible:outline-2 focus-visible:outline-accent shrink-0"
                    >
                      {showProxyToken ? (
                        <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
                      ) : (
                        <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      onUpdateProxyAccessToken(draftProxyToken);
                      toast?.showToast({
                        title: 'Settings saved',
                        message: draftProxyToken.trim()
                          ? 'Saved server proxy passcode in sessionStorage for this tab.'
                          : 'Cleared server proxy passcode from sessionStorage.',
                        variant: 'success',
                        dedupeKey: 'proxy-passcode',
                      });
                    }}
                    className="inline-flex items-center h-9 px-3 rounded-[10px] border border-border bg-card-subtle hover:border-accent text-xs font-medium text-text-primary transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
                  >
                    Save Passcode
                  </button>
                </div>
                <p className="text-[11px] text-text-secondary">
                  Stored in <code className="font-mono text-text-primary">sessionStorage</code> only
                  and cleared automatically when the tab closes or when all credentials are cleared.
                </p>
              </div>
            )}

            {serverProxyStatus && (
              <div role="status" className="space-y-1.5 text-xs">
                <div
                  className={`flex items-start gap-2 ${
                    serverProxyStatus.reachable && !serverProxyStatus.accessBlockedUnconfigured
                      ? 'text-text-primary'
                      : 'text-text-secondary'
                  }`}
                >
                  {serverProxyStatus.reachable && !serverProxyStatus.accessBlockedUnconfigured ? (
                    <CheckCircle2
                      className="w-4 h-4 text-success mt-0.5 shrink-0"
                      aria-hidden="true"
                    />
                  ) : (
                    <AlertCircle
                      className="w-4 h-4 text-warning mt-0.5 shrink-0"
                      aria-hidden="true"
                    />
                  )}
                  <span>{serverProxyStatus.detail}</span>
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pl-6 text-text-secondary font-mono">
                  <span>Gemini: Deferred</span>
                  <span>
                    Groq: {serverProxyStatus.configured.groq ? 'Configured' : 'Not set'}
                  </span>
                  <span>
                    OpenRouter:{' '}
                    {serverProxyStatus.configured.openrouter ? 'Configured' : 'Not set'}
                  </span>
                  {serverProxyStatus.authRequired && <span>Auth: Passcode required</span>}
                </div>
              </div>
            )}
          </div>
          )}

          {/* 4. Planned Local GGUF WASM */}
          {showGgufCard && ggufPlanned && (
            <div className="p-4 rounded-card bg-card-subtle border border-border space-y-1 opacity-85">
              <div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
                <span className="text-sm font-semibold text-text-primary">
                  {ggufPlanned.displayName}
                </span>
                <span aria-hidden="true">·</span>
                <span className="font-mono">Roadmap</span>
              </div>
              <p className="text-xs text-text-secondary">{ggufPlanned.shortDescription}</p>
              <p className="text-[11px] font-mono text-text-secondary">
                Capabilities: {getModelCapabilityLabels([ggufPlanned]).join(' · ')}
              </p>
            </div>
          )}

          {visibleModularCount === 0 && (
            <div className="flex flex-wrap items-center justify-between gap-3 p-4 rounded-card bg-card border border-border text-xs text-text-secondary">
              <span>
                No local or built-in providers match the current filter.
              </span>
              <button
                type="button"
                onClick={clearAllModelFilters}
                className="inline-flex items-center h-8 px-2.5 rounded-[9px] border border-border bg-card-subtle text-xs font-medium text-text-primary hover:border-accent transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-accent"
              >
                Clear filters
              </button>
            </div>
          )}
        </section>

        {/* Fallback Permission Policy */}
        <section
          aria-labelledby="efer-fallback-heading"
          className="p-4 rounded-card bg-card border border-border space-y-3"
        >
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <GitBranch className="w-4 h-4 text-accent shrink-0" aria-hidden="true" />
              <h3
                id="efer-fallback-heading"
                className="text-sm font-semibold text-text-primary"
              >
                Fallback Permission Policy
              </h3>
            </div>
            <p className="text-xs text-text-secondary leading-relaxed">
              Controls what EFER Brain does when the selected model encounters a rate limit,
              endpoint error, or unavailable backend and an alternative active model exists.
            </p>
          </div>

          <div
            role="radiogroup"
            aria-label="Fallback permission policy"
            className="grid grid-cols-1 sm:grid-cols-2 gap-2.5"
          >
            <button
              type="button"
              role="radio"
              aria-checked={fallbackMode === 'ask-first'}
              onClick={() => handleFallbackChange('ask-first')}
              className={`p-3 rounded-[12px] border text-left space-y-1 transition-colors focus-visible:outline-2 focus-visible:outline-accent ${
                fallbackMode === 'ask-first'
                  ? 'bg-accent-soft border-accent text-text-primary'
                  : 'bg-bg border-border text-text-secondary hover:text-text-primary'
              }`}
            >
              <div className="text-xs font-semibold text-text-primary">Ask first</div>
              <p className="text-xs text-text-secondary leading-snug">
                Show the inline consent card before switching to another provider or model.
              </p>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={fallbackMode === 'always-allow'}
              onClick={() => handleFallbackChange('always-allow')}
              className={`p-3 rounded-[12px] border text-left space-y-1 transition-colors focus-visible:outline-2 focus-visible:outline-accent ${
                fallbackMode === 'always-allow'
                  ? 'bg-accent-soft border-accent text-text-primary'
                  : 'bg-bg border-border text-text-secondary hover:text-text-primary'
              }`}
            >
              <div className="text-xs font-semibold text-text-primary">Always allow</div>
              <p className="text-xs text-text-secondary leading-snug">
                Automatically switch to the next eligible active model on failure.
              </p>
            </button>
          </div>
        </section>

        {/* Privacy Boundaries */}
        <section
          aria-labelledby="efer-privacy-heading"
          className="p-4 rounded-card bg-card-subtle border border-border space-y-2"
        >
          <div className="flex items-center gap-2">
            <EyeOff className="w-4 h-4 text-accent shrink-0" aria-hidden="true" />
            <h3
              id="efer-privacy-heading"
              className="text-sm font-semibold text-text-primary"
            >
              Privacy &amp; Routing Boundaries
            </h3>
          </div>
          <ul className="space-y-1.5 text-xs text-text-secondary list-disc pl-5 leading-relaxed">
            <li>
              Incognito sessions live exclusively in temporary RAM, block exports, and never record
              Activity Log traces.
            </li>
            <li>
              Enabling Local Ollama sends prompts only to your configured device endpoint over
              HTTP/HTTPS.
            </li>
            <li>
              Custom BYOK APIs store non-secret provider metadata in{' '}
              <code className="font-mono text-text-primary break-all">localStorage</code> (
              <code className="font-mono text-text-primary break-all">efer-byok-providers-v1</code>) and
              keep API keys in <code className="font-mono text-text-primary break-all">sessionStorage</code> (
              <code className="font-mono text-text-primary break-all">{BYOK_CREDENTIALS_STORAGE_KEY}</code>)
              by default unless you explicitly enable &ldquo;Remember API key on this device&rdquo;
              (<code className="font-mono text-text-primary break-all">localStorage</code>). Requests go
              directly from your browser with redirects rejected (
              <code className="font-mono text-text-primary">redirect: &apos;error&apos;</code>) and
              never pass keys through{' '}
              <code className="font-mono text-text-primary">/api/chat</code> or{' '}
              <code className="font-mono text-text-primary">server.js</code>. Browser storage is
              isolated by origin/profile but is not a secure vault—XSS, malicious extensions, or
              same-origin scripts may read stored keys.
            </li>
            <li>
              Enabling Server Proxy transmits prompts to your backend{' '}
              <code className="font-mono text-text-primary">/api/chat</code> route and any upstream
              provider configured there.
            </li>
          </ul>
        </section>
      </div>
    </div>
  );
}

export default SettingsView;
