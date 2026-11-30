import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Conversation } from '../types/workspace';
import { prepareConversationsForLocalStorage, type WorkspacePersistence } from '../storage/IndexedDbWorkspacePersistence';
import { useWorkspaceStore } from '../state/useWorkspaceStore';

describe('useWorkspaceStore', () => {
  beforeEach(() => {
    localStorage.clear();
  });
  it('creates and deletes normal conversations safely, restoring a fresh thread if empty', () => {
    const { result } = renderHook(() => useWorkspaceStore());
    const initialCount = result.current.conversations.length;

    act(() => {
      result.current.createNewThread();
    });

    expect(result.current.conversations.length).toBe(initialCount + 1);
    const createdId = result.current.activeConversationId;

    act(() => {
      result.current.deleteThread(createdId);
    });
    expect(result.current.conversations.length).toBe(initialCount);

    const remainingIds = result.current.conversations.map((item) => item.id);
    for (const id of remainingIds) {
      act(() => {
        result.current.deleteThread(id);
      });
    }

    expect(result.current.conversations.length).toBe(1);
    expect(result.current.conversations[0].title).toBe('New conversation');
  });

  it('isolates Incognito conversations from normal history and wipes them on exit', async () => {
    const { result } = renderHook(() => useWorkspaceStore());

    await act(async () => {
      await result.current.sendMessage('Normal workspace message');
    });

    const normalId = result.current.activeConversationId;
    const normalSnapshot = result.current.conversations.map((c) => ({
      id: c.id,
      messages: [...c.messages],
    }));

    act(() => {
      result.current.enterIncognito();
    });

    expect(result.current.isIncognito).toBe(true);
    expect(result.current.activeConversation?.isIncognito).toBe(true);
    expect(result.current.activeConversation?.messages).toHaveLength(0);

    await act(async () => {
      await result.current.sendMessage('Top secret incognito message');
    });

    expect(result.current.activeConversation?.messages).toHaveLength(2);
    expect(result.current.activeConversation?.messages[0].content).toBe(
      'Top secret incognito message',
    );
    expect(
      result.current.conversations.some((conv) =>
        conv.messages.some((msg) => msg.content.includes('Top secret incognito message')),
      ),
    ).toBe(false);

    act(() => {
      result.current.exitIncognito();
    });

    expect(result.current.isIncognito).toBe(false);
    expect(result.current.incognitoConversation).toBeNull();
    expect(result.current.activeConversationId).toBe(normalId);
    expect(result.current.conversations.map((c) => ({ id: c.id, messages: c.messages }))).toEqual(
      normalSnapshot,
    );

    // Re-entering Incognito must start completely blank with no leaked content
    act(() => {
      result.current.enterIncognito();
    });
    expect(result.current.activeConversation?.messages).toHaveLength(0);
  });

  it('prevents duplicate concurrent submissions and rejects empty messages', async () => {
    const { result } = renderHook(() => useWorkspaceStore());

    await act(async () => {
      const emptyRes = await result.current.sendMessage('   ');
      expect(emptyRes).toEqual({ ok: false, reason: 'empty' });
    });
    expect(result.current.composerError).toBe('Please enter a message before sending.');
    expect(result.current.activeConversation?.messages).toHaveLength(0);

    await act(async () => {
      const firstPromise = result.current.sendMessage('Single message');
      const secondPromise = result.current.sendMessage('Single message');
      const [first, second] = await Promise.all([firstPromise, secondPromise]);
      expect(first).toEqual({ ok: true });
      expect(second).toEqual({ ok: false, reason: 'in-flight' });
    });

    const userMessages =
      result.current.activeConversation?.messages.filter((m) => m.role === 'user') ?? [];
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0].content).toBe('Single message');
  });

  it('switches light and dark themes and updates document root class', () => {
    const { result } = renderHook(() => useWorkspaceStore());
    expect(result.current.theme).toBe('light');
    expect(document.documentElement.classList.contains('dark')).toBe(false);

    act(() => {
      result.current.toggleTheme();
    });
    expect(result.current.theme).toBe('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);

    act(() => {
      result.current.setTheme('light');
    });
    expect(result.current.theme).toBe('light');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
  });

  it('aborts an active Incognito stream cleanly on exit without leaking chunks back', async () => {
    const { result } = renderHook(() => useWorkspaceStore());

    act(() => {
      result.current.enterIncognito();
    });

    let pendingSend!: Promise<unknown>;
    act(() => {
      pendingSend = result.current.sendMessage('Mid-stream incognito question');
    });

    act(() => {
      result.current.exitIncognito();
    });

    await act(async () => {
      await pendingSend;
    });

    expect(result.current.isIncognito).toBe(false);
    expect(result.current.incognitoConversation).toBeNull();
    expect(result.current.isSubmitting).toBe(false);
    expect(
      result.current.conversations.some((c) =>
        c.messages.some((m) => m.content.includes('Mid-stream incognito question')),
      ),
    ).toBe(false);
    expect(result.current.activityLogs).toHaveLength(0);
  });

  it('records real routing traces in Activity Log for normal turns and excludes Incognito turns', async () => {
    const { result } = renderHook(() => useWorkspaceStore());
    expect(result.current.activityLogs).toHaveLength(0);

    await act(async () => {
      await result.current.sendMessage('Write a TypeScript function to sum numbers');
    });

    expect(result.current.activityLogs).toHaveLength(1);
    const entry = result.current.activityLogs[0];
    expect(entry.outcome).toBe('success');
    expect(entry.intent).toBe('code');
    expect(entry.steps.map((s) => s.stage)).toContain('intent');
    expect(entry.steps.map((s) => s.stage)).toContain('complete');

    act(() => {
      result.current.enterIncognito();
    });

    await act(async () => {
      await result.current.sendMessage('Secret incognito prompt');
    });

    // Incognito turns must never create Activity Log entries
    expect(result.current.activityLogs).toHaveLength(1);

    act(() => {
      result.current.clearActivityLogs();
    });
    expect(result.current.activityLogs).toHaveLength(0);
  });

  it('toggles provider availability, updates Ollama configuration safely, and restores active default model', () => {
    const { result } = renderHook(() => useWorkspaceStore());

    expect(
      result.current.availableModels.find((m) => m.id === 'ollama:llama3.2')?.availability,
    ).toBe('disabled');

    act(() => {
      result.current.setProviderEnabled('local-ollama', true);
    });

    expect(
      result.current.availableModels.find((m) => m.id === 'ollama:llama3.2')?.availability,
    ).toBe('active');

    let invalidRes!: { ok: boolean; error?: string };
    act(() => {
      invalidRes = result.current.updateOllamaConfig('ftp://bad-scheme', 'qwen2.5');
    });
    expect(invalidRes.ok).toBe(false);
    expect(result.current.ollamaConfigError).toMatch(/http: or https:/i);

    let validRes!: { ok: boolean; error?: string };
    act(() => {
      result.current.setSelectedModelId('ollama:llama3.2');
      validRes = result.current.updateOllamaConfig('http://localhost:11434/', 'qwen2.5');
    });
    expect(validRes.ok).toBe(true);
    expect(result.current.ollamaConfigError).toBeNull();
    expect(result.current.selectedModelId).toBe('ollama:qwen2.5');
    expect(
      result.current.availableModels.some(
        (m) => m.id === 'ollama:qwen2.5' && m.availability === 'active',
      ),
    ).toBe(true);

    act(() => {
      result.current.setProviderEnabled('local-ollama', false);
    });
    expect(result.current.selectedModelId).toBe('efer-demo-primary');
  });

  it('manages EFER Memory CRUD, blocks saving in Incognito, and toggles active capability modes', async () => {
    const { result } = renderHook(() => useWorkspaceStore());

    let addRes!: { ok: boolean; error?: string };
    act(() => {
      addRes = result.current.addMemory('Use strict TypeScript', 'preference');
    });
    expect(addRes.ok).toBe(true);
    expect(result.current.memories).toHaveLength(1);
    const memId = result.current.memories[0].id;

    act(() => {
      result.current.updateMemory(memId, 'Use strict TypeScript and Vitest', 'style');
    });
    expect(result.current.memories[0].content).toBe('Use strict TypeScript and Vitest');
    expect(result.current.memories[0].category).toBe('style');

    // Toggle per-conversation memory privacy
    const threadId = result.current.activeConversationId;
    expect(result.current.activeConversation?.rememberThisChat).toBeUndefined();
    act(() => {
      result.current.toggleConversationRemember(threadId);
    });
    expect(result.current.activeConversation?.rememberThisChat).toBe(false);

    // Incognito must block saving messages to memory
    act(() => {
      result.current.enterIncognito();
    });
    await act(async () => {
      await result.current.sendMessage('Incognito message not for memory');
    });
    const incMsgId = result.current.activeConversation?.messages[0]?.id ?? '';
    let saveIncRes!: { ok: boolean; error?: string };
    act(() => {
      saveIncRes = result.current.saveMessageToMemory(incMsgId);
    });
    expect(saveIncRes.ok).toBe(false);
    expect(saveIncRes.error).toMatch(/Incognito/i);
    expect(result.current.memories).toHaveLength(1);

    act(() => {
      result.current.exitIncognito();
      result.current.selectCapability('code');
    });
    expect(result.current.activeCapabilityMode).toBe('code');
    expect(result.current.activeView).toEqual({ kind: 'chat' });

    act(() => {
      result.current.deleteMemory(memId);
    });
    expect(result.current.memories).toHaveLength(0);
  });
  it('restores saved normal conversations from local persistence', async () => {
    const restored: Conversation = {
      id: 'restored-thread', title: 'Restored locally', capabilityId: 'general-chat',
      messages: [{ id: 'restored-message', role: 'user', content: 'Saved on this device', timestamp: '2026-11-30T09:00:00.000Z' }],
      createdAt: '2026-11-30T09:00:00.000Z', updatedAt: '2026-11-30T09:00:00.000Z',
    };
    const persistence: WorkspacePersistence = {
      load: vi.fn().mockResolvedValue([restored]),
      save: vi.fn().mockResolvedValue(undefined),
    };
    const { result } = renderHook(() => useWorkspaceStore({ persistence }));
    await waitFor(() => {
      expect(result.current.conversations[0].id).toBe('restored-thread');
      expect(result.current.localPersistenceStatus).toBe('ready');
    });
    expect(result.current.activeConversationId).toBe('restored-thread');
  });

  it('never writes Incognito conversation content to local persistence', async () => {
    const savedSnapshots: Conversation[][] = [];
    const persistence: WorkspacePersistence = {
      load: vi.fn().mockResolvedValue(null),
      save: vi.fn(async (items: Conversation[]) => { savedSnapshots.push(items.map((item) => ({ ...item }))); }),
    };
    const { result } = renderHook(() => useWorkspaceStore({ persistence }));
    await waitFor(() => expect(result.current.localPersistenceStatus).toBe('ready'));
    savedSnapshots.length = 0;
    act(() => result.current.enterIncognito());
    await act(async () => { await result.current.sendMessage('Do not persist this private message'); });
    await new Promise((resolve) => window.setTimeout(resolve, 400));
    expect(savedSnapshots).toHaveLength(0);
    expect(result.current.activeConversation?.isIncognito).toBe(true);
    expect(result.current.conversations.some((conversation) => conversation.messages.some((message) => message.content.includes('Do not persist this private message')))).toBe(false);
  });

  it('reports a local persistence error without crashing the workspace', async () => {
    const persistence: WorkspacePersistence = {
      load: vi.fn().mockRejectedValue(new Error('IndexedDB read failed')),
      save: vi.fn().mockResolvedValue(undefined),
    };
    const { result } = renderHook(() => useWorkspaceStore({ persistence }));
    await waitFor(() => expect(result.current.localPersistenceStatus).toBe('error'));
    expect(result.current.conversations.length).toBeGreaterThan(0);
  });

  it('filters Incognito records and marks interrupted streams aborted before local storage', () => {
    const normal: Conversation = {
      id: 'normal', title: 'Normal', capabilityId: 'general-chat',
      messages: [{ id: 'streaming', role: 'assistant', content: 'Partial answer', timestamp: '2026-11-30T09:00:00.000Z', status: 'streaming' }],
      createdAt: '2026-11-30T09:00:00.000Z', updatedAt: '2026-11-30T09:00:00.000Z',
    };
    const incognito: Conversation = { ...normal, id: 'private', isIncognito: true };
    const stored = prepareConversationsForLocalStorage([normal, incognito]);
    expect(stored.map((item) => item.id)).toEqual(['normal']);
    expect(stored[0].messages[0].status).toBe('aborted');
    expect(stored[0].messages[0].content).toBe('Partial answer');
  });

});
