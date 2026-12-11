import { t } from './i18n.ts';

const keyNames = [
  'Space',
  'Enter',
  'Escape',
  'Tab',
  'Backspace',
  'Delete',
  'Insert',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Minus',
  'Equal',
  'BracketLeft',
  'BracketRight',
  'Backslash',
  'Semicolon',
  'Quote',
  'Backquote',
  'Comma',
  'Period',
  'Slash',
  'NumpadAdd',
  'NumpadSubtract',
  'NumpadMultiply',
  'NumpadDivide',
  'NumpadDecimal',
  'NumpadEnter',
];

const aliases: Record<string, string> = {
  cmd: 'Super',
  command: 'Super',
  meta: 'Super',
  super: 'Super',
  ctrl: 'Control',
  control: 'Control',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
  esc: 'Escape',
  return: 'Enter',
  spacebar: 'Space',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
};

function normalize(shortcut: string): string {
  if (shortcut.length > 100) throw new Error(t('hotkeys.tooLong'));
  const modifiers = new Set<string>();
  let key = '';
  for (const raw of shortcut.split('+')) {
    const part = raw.trim().toLowerCase();
    const platformModifier = /^(commandorcontrol|cmdorctrl|cmdorcontrol|commandorctrl)$/.test(part)
      ? /Mac|iPhone|iPad/.test(navigator.platform)
        ? 'Super'
        : 'Control'
      : undefined;
    const name =
      platformModifier ??
      (Object.hasOwn(aliases, part) ? aliases[part] : undefined) ??
      keyNames.find((name) => name.toLowerCase() === part) ??
      (/^(key)?[a-z]$/.test(part) ? `Key${part.at(-1)!.toUpperCase()}` : undefined) ??
      (/^(digit)?[0-9]$/.test(part) ? `Digit${part.at(-1)!}` : undefined) ??
      (/^f([1-9]|1[0-9]|2[0-4])$/.test(part) ? part.toUpperCase() : undefined) ??
      (/^numpad[0-9]$/.test(part) ? `Numpad${part.at(-1)!}` : undefined);
    if (!name) throw new Error(t('hotkeys.unknownKey', { key: raw.trim() }));
    if (['Control', 'Alt', 'Shift', 'Super'].includes(name)) modifiers.add(name);
    else if (key) throw new Error(t('hotkeys.oneKey'));
    else key = name;
  }
  if (!key) throw new Error(t('hotkeys.needKey'));
  return [
    ...['Control', 'Alt', 'Shift', 'Super'].filter((modifier) => modifiers.has(modifier)),
    key,
  ].join('+');
}

/** Validate an edit before changing the registered or persisted bindings. */
export function validateHotkey(
  action: string,
  binding: string,
  bindings: Record<string, string>,
): void {
  if (!binding.trim()) return;
  const shortcut = normalize(binding);
  for (const [id, value] of Object.entries(bindings)) {
    if (id === action || !value.trim()) continue;
    let other: string;
    try {
      other = normalize(value);
    } catch {
      continue;
    }
    if (shortcut === other) throw new Error(t('hotkeys.duplicate', { action: id, binding }));
  }
}

function editing(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    (target.matches('input, textarea, select') ||
      (target as HTMLElement).isContentEditable ||
      !!target.closest('[role="combobox"], [role="listbox"]'))
  );
}

/** Shortcuts belong to the focused application window, never the OS. */
export class Hotkeys {
  private bindings = new Map<string, string>();
  private pressed = new Map<string, string>();
  private destroyed = false;
  private run: (action: string, pressed: boolean) => void;
  private onError: (message: string) => void;

  constructor(run: (action: string, pressed: boolean) => void, onError: (message: string) => void) {
    this.run = run;
    this.onError = onError;
    window.addEventListener('keydown', this.keydown);
    window.addEventListener('keyup', this.keyup);
    window.addEventListener('blur', this.blur);
  }

  private keydown = (event: KeyboardEvent) => {
    if (
      this.destroyed ||
      event.repeat ||
      event.isComposing ||
      event.defaultPrevented ||
      document.hidden ||
      !document.hasFocus() ||
      editing(event.target) ||
      (typeof document.querySelector === 'function' &&
        document.querySelector('[data-studio-modal="true"]'))
    )
      return;
    // Keep Space/Enter activation working for focused controls.
    if (
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      ['Space', 'Enter'].includes(event.code) &&
      event.target instanceof Element &&
      event.target.closest('button, a[href], summary, [role="button"]')
    )
      return;
    const shortcut = [
      event.ctrlKey && 'Control',
      event.altKey && 'Alt',
      event.shiftKey && 'Shift',
      event.metaKey && 'Super',
      event.code,
    ]
      .filter(Boolean)
      .join('+');
    const action = this.bindings.get(shortcut);
    if (action && !this.pressed.has(shortcut)) {
      event.preventDefault();
      this.pressed.set(shortcut, action);
      this.run(action, true);
    }
  };

  private releasePressed(shortcut: string) {
    const action = this.pressed.get(shortcut);
    this.pressed.delete(shortcut);
    if (action) this.run(action, false);
  }

  private keyup = (event: KeyboardEvent) => {
    for (const shortcut of this.pressed.keys()) {
      const parts = shortcut.split('+');
      if (
        parts.at(-1) === event.code ||
        (parts.includes('Control') && !event.ctrlKey) ||
        (parts.includes('Alt') && !event.altKey) ||
        (parts.includes('Shift') && !event.shiftKey) ||
        (parts.includes('Super') && !event.metaKey)
      )
        this.releasePressed(shortcut);
    }
  };

  private blur = () => {
    for (const shortcut of this.pressed.keys()) this.releasePressed(shortcut);
  };

  private release() {
    this.blur();
    this.bindings.clear();
  }

  async set(bindings: Record<string, string>): Promise<void> {
    if (this.destroyed) return;
    this.release();
    for (const [action, raw] of Object.entries(bindings)) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      let shortcut: string;
      try {
        shortcut = normalize(raw);
      } catch (error) {
        this.onError(
          t('hotkeys.invalid', {
            action,
            message: error instanceof Error ? error.message : String(error),
          }),
        );
        continue;
      }
      const previous = this.bindings.get(shortcut);
      if (previous) {
        this.onError(t('hotkeys.conflict', { action, previous, binding: raw }));
        continue;
      }
      this.bindings.set(shortcut, action);
    }
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    window.removeEventListener('keydown', this.keydown);
    window.removeEventListener('keyup', this.keyup);
    window.removeEventListener('blur', this.blur);
    this.release();
  }
}
