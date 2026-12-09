import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BYOK_CREDENTIALS_STORAGE_KEY,
  BYOK_STORAGE_KEY,
} from '../brain/adapters/ClientByokAdapter';
import { BYOK_USAGE_STORAGE_KEY } from '../brain/byokUsageStore';
import { App } from '../App';
import { scanForSecrets } from '../components/chat/Composer';

describe('EFER AI App integration', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  it('disables Send for empty drafts and submits valid text once', async () => {
    const user = userEvent.setup();
    render(<App />);

    const input = screen.getByPlaceholderText('Ask anything...');
    const sendBtn = screen.getByRole('button', { name: 'Send message' });
    expect(sendBtn).toBeDisabled();

    await user.type(input, '   ');
    expect(sendBtn).toBeDisabled();

    await user.clear(input);
    await user.type(input, 'Hello EFER workspace');
    expect(sendBtn).toBeEnabled();

    await user.click(sendBtn);

    await waitFor(() => {
      expect(
        within(screen.getByRole('main')).getByText('Hello EFER workspace'),
      ).toBeInTheDocument();
    });
    expect(input).toHaveValue('');
  });

  it('detects API keys and passwords in scanForSecrets and shows pre-send warning dialog', async () => {
    expect(scanForSecrets('my key is sk-test1234567890')).toContain('API Key (sk-...)');
    expect(scanForSecrets('groq: gsk_abcdefghij1234')).toContain('Groq API Key (gsk-/gsk_)');
    expect(scanForSecrets('hf_abcdefghijklmnop12')).toContain('Hugging Face Token (hf_...)');
    expect(scanForSecrets('pplx-abcdefghijklmnop12')).toContain('Perplexity API Key (pplx-...)');
    expect(scanForSecrets('xai-abcdefghijklmnop12')).toContain('xAI API Key (xai-...)');
    expect(scanForSecrets('password=supersecret')).toContain('Password or Credential Assignment');
    expect(scanForSecrets('Explain photosynthesis in three steps.')).toEqual([]);

    const user = userEvent.setup();
    render(<App />);

    const input = screen.getByPlaceholderText('Ask anything...');
    await user.type(input, 'Here is my key sk-proj-1234567890abcd');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByText(/Possible API key or password detected/i)).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Redact Secrets' }));
    expect(input).toHaveValue('Here is my key [REDACTED]');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('enforces Incognito UI isolation, disables export, and wipes messages on exit', async () => {
    const user = userEvent.setup();
    render(<App />);

    const incognitoBtn = screen.getByRole('button', { name: 'Enable incognito mode' });
    await user.click(incognitoBtn);

    expect(incognitoBtn).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Export conversation' })).toBeDisabled();
    expect(
      screen.getByText(/Does not prevent browser, network, OS, or external speech\/AI provider logging/i),
    ).toBeInTheDocument();

    const input = screen.getByPlaceholderText('Ask anything...');
    await user.type(input, 'Ephemeral private question');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() => {
      expect(screen.getByText('Ephemeral private question')).toBeInTheDocument();
      expect(
        within(screen.getByRole('main')).getByText(/Processed your prompt in local Demo mode/i),
      ).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: /Agent Steps/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Exit incognito mode' }));

    expect(screen.queryByText('Ephemeral private question')).not.toBeInTheDocument();
    expect(
      screen.getByText(/Exited Incognito mode\. Temporary session messages were cleared/i),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export conversation' })).toBeEnabled();
  });

  it('toggles Write/Preview tabs with accessible ARIA attributes and switches themes', async () => {
    const user = userEvent.setup();
    render(<App />);

    const writeTab = screen.getByRole('tab', { name: 'Write' });
    const previewTab = screen.getByRole('tab', { name: 'Preview' });
    expect(writeTab).toHaveAttribute('aria-selected', 'true');
    expect(previewTab).toHaveAttribute('aria-selected', 'false');

    const input = screen.getByPlaceholderText('Ask anything...');
    await user.type(input, '**Bold heading**');
    await user.click(previewTab);

    expect(previewTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Bold heading').tagName).toBe('STRONG');

    const themeToggle = screen.getByRole('button', { name: 'Switch to dark mode' });
    await user.click(themeToggle);
    expect(document.documentElement.classList.contains('dark')).toBe(true);
  });

  it('handles unsupported voice input gracefully without blocking text input', async () => {
    const user = userEvent.setup();
    render(<App />);

    const voiceButton = screen.getByRole('button', { name: 'Voice input' });
    await user.click(voiceButton);

    expect(
      screen.getByText(/Web Speech API SpeechRecognition\) is not supported in this browser/i),
    ).toBeInTheDocument();

    const input = screen.getByPlaceholderText('Ask anything...');
    await user.type(input, 'Typing still works cleanly');
    expect(input).toHaveValue('Typing still works cleanly');
  });

  it('opens and dismisses mobile navigation drawer with Escape and restores focus', async () => {
    const user = userEvent.setup();
    render(<App />);

    const openBtn = screen.getByRole('button', { name: 'Open navigation menu' });
    await user.click(openBtn);
    const drawer = screen.getByRole('dialog', { name: 'Navigation menu' });
    expect(drawer).toHaveAttribute('aria-modal', 'true');

    await waitFor(() => {
      expect(within(drawer).getByRole('button', { name: 'Close navigation menu' })).toHaveFocus();
    });

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Navigation menu' })).not.toBeInTheDocument();

    await waitFor(() => {
      expect(openBtn).toHaveFocus();
    });
  });

  it('streams Demo responses and prompts FallbackConsentCard before switching models', async () => {
    const user = userEvent.setup();
    render(<App />);

    const input = screen.getByPlaceholderText('Ask anything...');
    await user.type(input, 'Check [[demo:rate-limit] fallback handling');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    const consentDialog = await screen.findByRole('alertdialog');
    expect(
      within(consentDialog).getByText(/Switch to EFER Demo · Fast Fallback\?/i),
    ).toBeInTheDocument();

    await user.click(within(consentDialog).getByRole('button', { name: 'Allow Once' }));

    await waitFor(
      () => {
        expect(
          within(screen.getByRole('main')).getByText(/Processed your prompt in local Demo mode/i),
        ).toBeInTheDocument();
      },
      { timeout: 3000 },
    );
    expect(
      within(screen.getByRole('main')).getByText(/Fallback used/i),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole('main')).getAllByText(/EFER Demo · Fast Fallback/i).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it('opens Activity Log view, inspects recorded routing trace, filters categories, and clears log', async () => {
    const user = userEvent.setup();
    render(<App />);

    const input = screen.getByPlaceholderText('Ask anything...');
    await user.type(input, 'Write a TypeScript interface');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(
      () => {
        expect(
          within(screen.getByRole('main')).getByText(/Processed your prompt in local Demo mode/i),
        ).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Stop generation' })).not.toBeInTheDocument();
      },
      { timeout: 3000 },
    );

    await user.click(screen.getByRole('button', { name: /Activity Log/i }));

    const heading = await screen.findByRole('heading', { name: 'Activity Log' });
    expect(heading).toBeInTheDocument();

    expect(await screen.findByText('intent:code')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Trace \(/i }));
    expect(screen.getByText(/Classified intent as "code"/i)).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /Fallback/i }));
    expect(screen.getByText(/No fallback entries recorded/i)).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: /^All/i }));
    await user.click(screen.getByRole('button', { name: 'Clear Log' }));
    expect(screen.getByText(/No EFER Brain activity recorded yet/i)).toBeInTheDocument();
    expect(
      within(screen.getByRole('region', { name: 'Notifications' })).getByText('Activity log cleared.'),
    ).toBeInTheDocument();
  });

  it('opens Settings & Providers, toggles Local Ollama into Composer, and updates fallback policy', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole('button', { name: /Settings & Providers/i }));

    expect(
      await screen.findByRole(
        'heading',
        { level: 2, name: 'Settings & Providers' },
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
    expect(await screen.findByText(/Browser BYOK & Server Proxy Boundary/i)).toBeInTheDocument();

    const ollamaSwitch = screen.getByRole('switch', { name: 'Enable Local Ollama' });
    expect(ollamaSwitch).toHaveAttribute('aria-checked', 'false');
    await user.click(ollamaSwitch);
    expect(ollamaSwitch).toHaveAttribute('aria-checked', 'true');

    const modelInput = screen.getByLabelText('Local Model Name');
    await user.clear(modelInput);
    await user.type(modelInput, 'mistral');
    await user.click(screen.getByRole('button', { name: 'Save Ollama Config' }));
    expect(screen.getByText(/Saved Ollama endpoint and local model name/i)).toBeInTheDocument();

    const alwaysAllowRadio = screen.getByRole('radio', { name: /Always allow/i });
    await user.click(alwaysAllowRadio);
    expect(alwaysAllowRadio).toHaveAttribute('aria-checked', 'true');
    expect(
      within(screen.getByRole('region', { name: 'Notifications' })).getByText(
        /Fallback policy set to Always allow/i,
      ),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Use in Chat' }));
    const modelBtn = screen.getByRole('button', { name: 'Select model and fallback mode' });
    expect(modelBtn).toHaveTextContent('Ollama · mistral');
  });

  it('adds, tests, masks, toggles, and uses a Custom API (BYOK) in Settings & Composer', async () => {
    const user = userEvent.setup();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: 'pong' } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    try {
      render(<App />);

      await user.click(screen.getByRole('button', { name: /Settings & Providers/i }));
      expect(await screen.findByText(/Your Custom APIs \(BYOK\)/i)).toBeInTheDocument();

      await user.click(screen.getByRole('button', { name: /Add Custom API/i }));

      const byokForm = screen.getByRole('form', { name: 'Custom API configuration' });
      const presetSelect = within(byokForm).getByLabelText('Quick Preset');
      expect(
        within(presetSelect).getByRole('option', { name: /Anthropic/i }),
      ).toBeDisabled();
      expect(
        within(presetSelect).getByRole('option', { name: /Google Gemini/i }),
      ).toBeDisabled();
      await user.selectOptions(presetSelect, 'groq');
      expect(within(byokForm).getByLabelText('Base URL')).toHaveValue(
        'https://api.groq.com/openai/v1',
      );

      await user.type(within(byokForm).getByLabelText('Display Name'), 'My Groq Key');
      await user.type(within(byokForm).getByLabelText('Model ID'), 'llama-3.3-70b-versatile');

      const keyInput = within(byokForm).getByLabelText('API Key');
      expect(keyInput).toHaveAttribute('type', 'password');
      await user.type(keyInput, 'gsk_demo_secret_89a2');
      await user.click(within(byokForm).getByRole('button', { name: 'Show API key' }));
      expect(keyInput).toHaveAttribute('type', 'text');

      const tagGroup = within(byokForm).getByRole('group', { name: 'Capability tags' });
      expect(within(tagGroup).getByRole('button', { name: 'Think' })).toBeInTheDocument();
      expect(within(tagGroup).queryByRole('button', { name: 'Image' })).not.toBeInTheDocument();
      expect(within(tagGroup).queryByRole('button', { name: 'Video' })).not.toBeInTheDocument();
      expect(within(tagGroup).queryByRole('button', { name: 'Audio' })).not.toBeInTheDocument();

      const rememberCheckbox = within(byokForm).getByRole('checkbox', {
        name: /Remember API key on this device/i,
      });
      expect(rememberCheckbox).not.toBeChecked();

      await user.click(within(byokForm).getByRole('button', { name: 'Think' }));

      await user.click(within(byokForm).getByRole('button', { name: 'Test Connection' }));
      expect(await within(byokForm).findByText('Connected')).toBeInTheDocument();

      await user.click(within(byokForm).getByRole('button', { name: 'Save Custom API' }));

      const savedList = screen.getByRole('list', { name: 'Saved custom APIs' });
      expect(within(savedList).getByText('My Groq Key')).toBeInTheDocument();
      expect(within(savedList).getByText(/••••89a2/)).toBeInTheDocument();
      expect(within(savedList).getByText(/Session only/i)).toBeInTheDocument();
      expect(within(savedList).getByText('Think')).toBeInTheDocument();
      expect(localStorage.getItem(BYOK_STORAGE_KEY)).toContain('My Groq Key');
      expect(localStorage.getItem(BYOK_STORAGE_KEY)).not.toContain('gsk_demo_secret_89a2');
      expect(sessionStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toContain('gsk_demo_secret_89a2');
      expect(localStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toBeNull();

      const byokSwitch = within(savedList).getByRole('switch', {
        name: 'Toggle My Groq Key',
      });
      expect(byokSwitch).toHaveAttribute('aria-checked', 'true');

      await user.click(within(savedList).getByRole('button', { name: 'Use in Chat' }));
      const modelBtn = screen.getByRole('button', { name: 'Select model and fallback mode' });
      expect(modelBtn).toHaveTextContent('My Groq Key');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('supports Remember API key on this device opt-in, Clear API key, and Clear all saved credentials', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole('button', { name: /Settings & Providers/i }));

    // Add first BYOK provider with "Remember API key on this device" checked
    await user.click(screen.getByRole('button', { name: /Add Custom API/i }));
    let form = screen.getByRole('form', { name: 'Custom API configuration' });
    await user.selectOptions(within(form).getByLabelText('Quick Preset'), 'openai');
    await user.type(within(form).getByLabelText('Display Name'), 'Remembered OpenAI');
    await user.type(within(form).getByLabelText('Model ID'), 'gpt-4o-mini');
    await user.type(within(form).getByLabelText('API Key'), 'sk-device-key-4444');
    await user.click(
      within(form).getByRole('checkbox', { name: /Remember API key on this device/i }),
    );
    await user.click(within(form).getByRole('button', { name: 'Save Custom API' }));

    expect(localStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toContain('sk-device-key-4444');
    expect(sessionStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toBeNull();

    // Add second BYOK provider using default sessionStorage
    await user.click(screen.getByRole('button', { name: /Add Custom API/i }));
    form = screen.getByRole('form', { name: 'Custom API configuration' });
    await user.selectOptions(within(form).getByLabelText('Quick Preset'), 'groq');
    await user.type(within(form).getByLabelText('Display Name'), 'Session Groq');
    await user.type(within(form).getByLabelText('Model ID'), 'llama-3.3-70b-versatile');
    await user.type(within(form).getByLabelText('API Key'), 'gsk-session-key-9999');
    await user.click(within(form).getByRole('button', { name: 'Save Custom API' }));

    expect(sessionStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toContain('gsk-session-key-9999');

    // Clear API key for Remembered OpenAI only
    const savedList = screen.getByRole('list', { name: 'Saved custom APIs' });
    const openAiCard = within(savedList)
      .getByText('Remembered OpenAI')
      .closest('li') as HTMLElement;
    await user.click(within(openAiCard).getByRole('button', { name: 'Clear API key' }));

    expect(within(openAiCard).getByText(/Key cleared \(inactive\)/i)).toBeInTheDocument();
    expect(
      within(openAiCard).getByRole('switch', { name: 'Toggle Remembered OpenAI' }),
    ).toBeDisabled();
    expect(localStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toContain('gsk-session-key-9999');

    // Clear all saved credentials wipes remaining session key while keeping provider entries
    await user.click(screen.getByRole('button', { name: 'Clear all saved credentials' }));
    expect(sessionStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(BYOK_CREDENTIALS_STORAGE_KEY)).toBeNull();

    const refreshedList = screen.getByRole('list', { name: 'Saved custom APIs' });
    expect(within(refreshedList).getByText('Remembered OpenAI')).toBeInTheDocument();
    expect(within(refreshedList).getByText('Session Groq')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Clear all saved credentials' }),
    ).not.toBeInTheDocument();
  }, 15000);

  it('displays a recovery warning in Settings and preserves legacy BYOK keys if credential migration fails', async () => {
    localStorage.setItem(
      BYOK_STORAGE_KEY,
      JSON.stringify([
        {
          id: 'legacy-protect',
          presetId: 'groq',
          displayName: 'Protected Legacy Key',
          baseUrl: 'https://api.groq.com/openai/v1',
          modelId: 'llama-3.3-70b-versatile',
          apiKey: 'gsk_legacy_preserved_7777',
          capabilities: ['chat'],
          enabled: true,
        },
      ]),
    );

    const setItemSpy = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(function (this: Storage, key: string) {
        if (this === sessionStorage && key === BYOK_CREDENTIALS_STORAGE_KEY) {
          throw new DOMException('QuotaExceededError', 'QuotaExceededError');
        }
      });

    try {
      const user = userEvent.setup();
      render(<App />);

      await user.click(screen.getByRole('button', { name: /Settings & Providers/i }));
      expect(await screen.findByText(/Credential storage recovery notice/i)).toBeInTheDocument();
      expect(localStorage.getItem(BYOK_STORAGE_KEY)).toContain('gsk_legacy_preserved_7777');
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it('filters saved BYOK providers and local models in Settings & Providers by name or capability tag', async () => {
    localStorage.setItem(
      BYOK_STORAGE_KEY,
      JSON.stringify([
        {
          id: 'byok-groq-think',
          presetId: 'groq',
          displayName: 'Groq Reasoning',
          baseUrl: 'https://api.groq.com/openai/v1',
          modelId: 'deepseek-r1-distill-llama-70b',
          apiKey: 'gsk_test_1111',
          capabilities: ['chat', 'think'],
          enabled: true,
          createdAt: '2026-11-28T00:00:00.000Z',
          updatedAt: '2026-11-28T00:00:00.000Z',
        },
        {
          id: 'byok-deepseek-coder',
          presetId: 'deepseek',
          displayName: 'DeepSeek Coder',
          baseUrl: 'https://api.deepseek.com/v1',
          modelId: 'deepseek-coder',
          apiKey: 'sk_test_2222',
          capabilities: ['chat', 'code', 'image', 'video'],
          enabled: true,
          createdAt: '2026-11-28T00:00:00.000Z',
          updatedAt: '2026-11-28T00:00:00.000Z',
        },
      ]),
    );

    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole('button', { name: /Settings & Providers/i }));

    const searchInput = await screen.findByLabelText(
      'Search saved BYOK providers and local models',
    );
    const savedList = screen.getByRole('list', { name: 'Saved custom APIs' });
    expect(within(savedList).getByText('Groq Reasoning')).toBeInTheDocument();
    expect(within(savedList).getByText('DeepSeek Coder')).toBeInTheDocument();
    // Unsupported media capability tags are stripped cleanly from legacy configs
    expect(within(savedList).queryByText('Image')).not.toBeInTheDocument();
    expect(within(savedList).queryByText('Video')).not.toBeInTheDocument();
    expect(screen.getByText('Local Ollama')).toBeInTheDocument();

    // Filter by capability tag: code -> DeepSeek Coder matches, Groq Reasoning does not
    await user.type(searchInput, 'code');
    expect(within(savedList).queryByText('Groq Reasoning')).not.toBeInTheDocument();
    expect(within(savedList).getByText('DeepSeek Coder')).toBeInTheDocument();

    // Clear and filter by local execution capability: local -> hides BYOK, keeps Local Ollama
    await user.click(screen.getByRole('button', { name: 'Clear model search' }));
    await user.type(searchInput, 'local');
    expect(screen.getByText('Local Ollama')).toBeInTheDocument();
    expect(screen.queryByText('Server Proxy (/api/*)')).not.toBeInTheDocument();
    expect(screen.getByText(/No saved custom APIs match/i)).toBeInTheDocument();

    // Clear and filter by capability tag shared across BYOK + local: think
    await user.clear(searchInput);
    await user.type(searchInput, 'think');
    const updatedSavedList = screen.getByRole('list', { name: 'Saved custom APIs' });
    expect(within(updatedSavedList).getByText('Groq Reasoning')).toBeInTheDocument();
    expect(within(updatedSavedList).queryByText('DeepSeek Coder')).not.toBeInTheDocument();
    expect(screen.getByText('Local Ollama')).toBeInTheDocument();

    // Clear restores all providers cleanly
    await user.click(screen.getByRole('button', { name: 'Clear model search' }));
    expect(
      within(screen.getByRole('list', { name: 'Saved custom APIs' })).getByText('DeepSeek Coder'),
    ).toBeInTheDocument();
    expect(screen.getByText('EFER Demo Provider')).toBeInTheDocument();
  });

  it('auto-suggests capability tags and strictly filters models by capability in Settings & Providers', async () => {
    localStorage.setItem(
      BYOK_STORAGE_KEY,
      JSON.stringify([
        {
          id: 'byok-code-notes',
          presetId: 'openai',
          displayName: 'Code Notes',
          baseUrl: 'https://api.openai.com/v1',
          modelId: 'gpt-4o-mini',
          apiKey: 'sk-test-notes',
          capabilities: ['chat'],
          enabled: true,
          createdAt: '2026-11-28T00:00:00.000Z',
          updatedAt: '2026-11-28T00:00:00.000Z',
        },
        {
          id: 'byok-code-assistant',
          presetId: 'deepseek',
          displayName: 'Code Assistant',
          baseUrl: 'https://api.deepseek.com/v1',
          modelId: 'deepseek-coder',
          apiKey: 'sk-test-coder',
          capabilities: ['chat', 'code'],
          enabled: true,
          createdAt: '2026-11-28T00:00:00.000Z',
          updatedAt: '2026-11-28T00:00:00.000Z',
        },
        {
          id: 'byok-think-studio',
          presetId: 'groq',
          displayName: 'Think Studio',
          baseUrl: 'https://api.groq.com/openai/v1',
          modelId: 'deepseek-r1-distill-llama-70b',
          apiKey: 'gsk_test_think',
          capabilities: ['chat', 'think'],
          enabled: true,
          createdAt: '2026-11-28T00:00:00.000Z',
          updatedAt: '2026-11-28T00:00:00.000Z',
        },
      ]),
    );

    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole('button', { name: /Settings & Providers/i }));

    const searchInput = await screen.findByLabelText(
      'Search saved BYOK providers and local models',
    );
    const savedList = screen.getByRole('list', { name: 'Saved custom APIs' });

    const filterGroup = screen.getByRole('group', {
      name: 'Filter providers by capability tag',
    });
    expect(within(filterGroup).queryByRole('button', { name: 'Image' })).not.toBeInTheDocument();
    expect(within(filterGroup).queryByRole('button', { name: 'Video' })).not.toBeInTheDocument();
    expect(within(filterGroup).queryByRole('button', { name: 'Audio' })).not.toBeInTheDocument();

    // Typing "code" strictly filters by code capability (excludes "Code Notes" whose name contains "Code" without code capability)
    await user.type(searchInput, 'code');
    expect(within(savedList).getByText('Code Assistant')).toBeInTheDocument();
    expect(within(savedList).queryByText('Code Notes')).not.toBeInTheDocument();
    expect(within(savedList).queryByText('Think Studio')).not.toBeInTheDocument();

    // Clear and type prefix "loc" to trigger Local capability auto-suggestion
    await user.click(screen.getByRole('button', { name: 'Clear model search' }));
    await user.type(searchInput, 'loc');

    const suggestionList = await screen.findByRole('listbox', {
      name: 'Capability tag suggestions',
    });
    const localOption = within(suggestionList).getByRole('option', { name: /Local/i });
    await user.click(localOption);

    // Selecting suggestion activates the Local filter button, clears "loc", and hides non-local providers
    expect(
      within(filterGroup).getByRole('button', { name: 'Local' }),
    ).toHaveAttribute('aria-pressed', 'true');
    expect(searchInput).toHaveValue('');

    expect(screen.getByText(/No saved custom APIs match/i)).toBeInTheDocument();
    expect(screen.getByText('Local Ollama')).toBeInTheDocument();
    expect(screen.getByText('EFER Demo Provider')).toBeInTheDocument();
    expect(screen.queryByText('Server Proxy (/api/*)')).not.toBeInTheDocument();

    // Reset restores all custom and modular providers
    await user.click(screen.getByRole('button', { name: 'Reset' }));
    expect(
      within(screen.getByRole('list', { name: 'Saved custom APIs' })).getByText('Code Notes'),
    ).toBeInTheDocument();
    expect(screen.getByText('Server Proxy (/api/*)')).toBeInTheDocument();
  });


  it('opens Memory Controls, adds/searches/deletes saved memories, and enforces per-chat privacy switch', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole('button', { name: /Memory Controls/i }));

    expect(
      await screen.findByRole('heading', { level: 2, name: 'Memory Controls' }),
    ).toBeInTheDocument();

    const memoryInput = screen.getByLabelText('Add a saved preference or fact');
    await user.type(memoryInput, 'Always format outputs with clear checklists.');
    await user.click(screen.getByRole('button', { name: 'Save Memory' }));

    expect(
      await screen.findByText('Always format outputs with clear checklists.'),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole('region', { name: 'Notifications' })).getByText('Memory updated'),
    ).toBeInTheDocument();

    const rememberSwitch = screen.getByRole('switch', { name: 'Remember this chat' });
    expect(rememberSwitch).toHaveAttribute('aria-checked', 'true');
    await user.click(rememberSwitch);
    expect(rememberSwitch).toHaveAttribute('aria-checked', 'false');

    const searchInput = screen.getByLabelText('Search saved memories');
    await user.type(searchInput, 'unmatched-term');
    expect(screen.getByText(/No memories match your search filter/i)).toBeInTheDocument();

    await user.clear(searchInput);
    await user.click(screen.getByRole('button', { name: 'Delete memory' }));
    expect(screen.getByText(/No saved memories yet/i)).toBeInTheDocument();
  });

  it('shows Conversation exported toast notification and allows dismissing it', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole('button', { name: 'Export conversation' }));
    await user.click(screen.getByRole('menuitem', { name: /Markdown/i }));

    const notifications = screen.getByRole('region', { name: 'Notifications' });
    expect(within(notifications).getByText('Conversation exported')).toBeInTheDocument();
    expect(within(notifications).getByText(/Downloaded Markdown \(\.md\) file/i)).toBeInTheDocument();

    await user.click(within(notifications).getByRole('button', { name: 'Dismiss notification' }));
    expect(screen.queryByRole('region', { name: 'Notifications' })).not.toBeInTheDocument();
  });

  it('attaches a local text file in Composer and sends it into the thread', async () => {
    const user = userEvent.setup();
    render(<App />);

    const fileInput = screen.getByLabelText('Attach text document') as HTMLInputElement;
    const sampleFile = new File(['Hello from local README snippet'], 'notes.txt', {
      type: 'text/plain',
    });
    await user.upload(fileInput, sampleFile);

    expect(await screen.findByText('notes.txt')).toBeInTheDocument();

    const sendBtn = screen.getByRole('button', { name: 'Send message' });
    expect(sendBtn).toBeEnabled();
    await user.click(sendBtn);

    await waitFor(() => {
      const main = screen.getByRole('main');
      expect(within(main).getByText(/Please review the attached file\(s\): notes\.txt/i)).toBeInTheDocument();
      expect(within(main).getByText('notes.txt')).toBeInTheDocument();
    });
  });

  it('blocks unsafe javascript: links, avoids duplicate h1 inside Markdown preview, and provides skip link', async () => {
    const user = userEvent.setup();
    render(<App />);

    const skipLink = screen.getByRole('link', { name: 'Skip to main content' });
    expect(skipLink).toHaveAttribute('href', '#efer-main-content');
    expect(screen.getByRole('main')).toHaveAttribute('id', 'efer-main-content');
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);

    const input = screen.getByPlaceholderText('Ask anything...');
    fireEvent.change(input, {
      target: {
        value:
          '# Section Title\n\n[Click XSS](javascript:alert(1)) and [Creds](https://user:pass@example.com) and [Safe](https://example.com)',
      },
    });
    await user.click(screen.getByRole('tab', { name: 'Preview' }));

    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 3, name: 'Section Title' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Click XSS' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Creds' })).not.toBeInTheDocument();
    const safeLink = screen.getByRole('link', { name: 'Safe' });
    expect(safeLink).toHaveAttribute('href', 'https://example.com');
    expect(safeLink).toHaveAttribute('rel', 'noopener noreferrer nofollow');
  });

  it('tracks messages sent per BYOK provider (excluding Incognito), renders usage bar & sparkline, and supports resetting counts', async () => {
    localStorage.setItem(
      BYOK_STORAGE_KEY,
      JSON.stringify([
        {
          id: 'byok-groq-usage',
          presetId: 'groq',
          displayName: 'Primary Groq',
          baseUrl: 'https://api.groq.com/openai/v1',
          modelId: 'llama-3.3-70b-versatile',
          apiKey: 'gsk_usage_1111',
          capabilities: ['chat', 'code'],
          enabled: true,
          createdAt: '2026-11-28T00:00:00.000Z',
          updatedAt: '2026-11-28T00:00:00.000Z',
        },
        {
          id: 'byok-deepseek-usage',
          presetId: 'deepseek',
          displayName: 'Secondary DeepSeek',
          baseUrl: 'https://api.deepseek.com/v1',
          modelId: 'deepseek-chat',
          apiKey: 'sk-deepseek-2222',
          capabilities: ['chat'],
          enabled: true,
          createdAt: '2026-11-28T00:00:00.000Z',
          updatedAt: '2026-11-28T00:00:00.000Z',
        },
      ]),
    );

    const sseBody =
      'data: {"choices":[{"delta":{"content":"Tracked BYOK reply."}}]}\n\n' +
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
      'data: [DONE]\n\n';

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      () =>
        Promise.resolve(
          new Response(sseBody, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          }),
        ),
    );

    try {
      const user = userEvent.setup();
      render(<App />);

      // Select Primary Groq in Composer model popover and send one normal message
      await user.click(
        screen.getByRole('button', { name: 'Select model and fallback mode' }),
      );
      await user.click(screen.getByRole('menuitemradio', { name: /Primary Groq/i }));

      const input = screen.getByPlaceholderText('Ask anything...');
      await user.type(input, 'Count this BYOK prompt');
      await user.click(screen.getByRole('button', { name: 'Send message' }));

      await waitFor(() => {
        expect(
          within(screen.getByRole('main')).getByText('Tracked BYOK reply.'),
        ).toBeInTheDocument();
      });

      // Switch to Incognito and send another message via Primary Groq: must NOT count toward persistent usage
      await user.click(screen.getByRole('button', { name: /Incognito/i }));
      const incognitoInput = screen.getByPlaceholderText('Ask anything...');
      await user.type(incognitoInput, 'Incognito secret prompt');
      await user.click(screen.getByRole('button', { name: 'Send message' }));

      await waitFor(() => {
        expect(
          within(screen.getByRole('main')).getByText('Tracked BYOK reply.'),
        ).toBeInTheDocument();
      });
      await user.click(screen.getByRole('button', { name: 'Exit' }));

      // Open Settings & Providers and inspect usage counts, progress bars, and 7-day sparklines
      await user.click(screen.getByRole('button', { name: /Settings & Providers/i }));

      const savedList = await screen.findByRole('list', { name: 'Saved custom APIs' });
      expect(screen.getByText(/1 message sent/i)).toBeInTheDocument();

      const groqCard = within(savedList)
        .getByText('Primary Groq')
        .closest('li') as HTMLElement;
      expect(within(groqCard).getByText('100% share')).toBeInTheDocument();
      expect(
        within(groqCard).getByRole('progressbar', {
          name: 'Usage bar for Primary Groq: 1 message',
        }),
      ).toHaveAttribute('aria-valuenow', '1');
      expect(within(groqCard).getByText('7-Day Activity')).toBeInTheDocument();
      const groqSparkline = within(groqCard).getByRole('img', {
        name: '7-Day Activity sparkline for Primary Groq',
      });
      expect(groqSparkline).toBeInTheDocument();
      expect(groqSparkline.querySelector('.recharts-wrapper')).not.toBeNull();
      expect(
        within(groqCard).getByText('7-day total: 1 message'),
      ).toBeInTheDocument();

      const deepseekCard = within(savedList)
        .getByText('Secondary DeepSeek')
        .closest('li') as HTMLElement;
      expect(within(deepseekCard).getByText('0% share')).toBeInTheDocument();
      expect(
        within(deepseekCard).getByRole('progressbar', {
          name: 'Usage bar for Secondary DeepSeek: 0 messages',
        }),
      ).toHaveAttribute('aria-valuenow', '0');

      expect(localStorage.getItem(BYOK_USAGE_STORAGE_KEY)).toContain('byok-groq-usage');

      // Reset usage counts
      await user.click(screen.getByRole('button', { name: 'Reset counts' }));
      expect(screen.getByText(/0 messages sent/i)).toBeInTheDocument();
      expect(localStorage.getItem(BYOK_USAGE_STORAGE_KEY)).toBeNull();
      expect(
        within(screen.getByRole('region', { name: 'Notifications' })).getByText(
          'Usage cleared',
        ),
      ).toBeInTheDocument();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('respects prefers-reduced-motion when auto-scrolling conversation threads', async () => {
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === '(prefers-reduced-motion: reduce)',
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    const scrollIntoViewSpy = vi
      .spyOn(Element.prototype, 'scrollIntoView')
      .mockImplementation(() => {});

    try {
      const user = userEvent.setup();
      render(<App />);

      const input = screen.getByPlaceholderText('Ask anything...');
      await user.type(input, 'Check reduced motion scrolling');
      await user.click(screen.getByRole('button', { name: 'Send message' }));

      await waitFor(() => {
        expect(scrollIntoViewSpy).toHaveBeenCalledWith(
          expect.objectContaining({ behavior: 'auto' }),
        );
      });
    } finally {
      scrollIntoViewSpy.mockRestore();
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
  });

  it('requires inline confirmation before saving a remote Ollama endpoint in Settings', async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole('button', { name: /Settings & Providers/i }));
    const urlInput = await screen.findByLabelText('Ollama Endpoint URL');
    await user.clear(urlInput);
    await user.type(urlInput, 'https://remote-ollama.example.com');
    await user.click(screen.getByRole('button', { name: 'Save Ollama Config' }));

    const confirmDialog = screen.getByRole('alertdialog');
    expect(within(confirmDialog).getByText(/Non-localhost Ollama endpoint detected/i)).toBeInTheDocument();

    // Cancel leaves endpoint untouched
    await user.click(within(confirmDialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.queryByText(/Saved Ollama endpoint and local model name/i)).not.toBeInTheDocument();

    // Confirm saves remote endpoint
    await user.click(screen.getByRole('button', { name: 'Save Ollama Config' }));
    await user.click(screen.getByRole('button', { name: 'Confirm Remote Endpoint' }));
    expect(screen.getByText(/Saved Ollama endpoint and local model name/i)).toBeInTheDocument();
  });

  it('renders local GhostSuggestion with Tab acceptance and collapsed-by-default completed AgentSteps', async () => {
    const user = userEvent.setup();
    render(<App />);

    const input = screen.getByPlaceholderText('Ask anything...');
    await user.type(input, 'Explain photosynthesis');

    expect(screen.getByText('Local suggestion')).toBeInTheDocument();
    await user.keyboard('{Tab}');
    expect(input).toHaveValue('Explain photosynthesis step by step, using a simple example.');

    await user.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(
      () => {
        expect(
          within(screen.getByRole('main')).getByText(/Processed your prompt in local Demo mode/i),
        ).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Stop generation' })).not.toBeInTheDocument();
      },
      { timeout: 3000 },
    );

    const agentStepsBtn = await screen.findByRole('button', { name: /Agent Steps/i });
    expect(agentStepsBtn).toHaveAttribute('aria-expanded', 'false');

    await user.click(agentStepsBtn);
    expect(agentStepsBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/Understanding your request/i)).toBeInTheDocument();
  });
});
