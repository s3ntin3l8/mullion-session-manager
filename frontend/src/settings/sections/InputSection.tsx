import { DEFAULT_VOICE_CHORD } from "../../api/index.js";
import { useDashboardStore } from "../../store/index.js";
import { Dropdown, Row, Toggle } from "../../ui/primitives.js";
import { SettingsGroup, SettingsMore } from "../../ui/settingsForm.js";
import { KeyChordField } from "../KeyChordField.js";
import { ShortcutList } from "../ShortcutList.js";

// Voice dictation language options — a short curated list (the languages
// Claude Code's own /voice dictation documents supporting), plus "Browser
// default" (empty string, falls back to navigator.language at dictation
// start — see voice/useVoiceDictation.ts's resolveLang). Not exhaustive:
// the underlying Web Speech engine accepts any BCP-47 tag, this is just
// what's worth a menu entry rather than free text.
const DICTATION_LANGUAGES: Array<{ value: string; label: string }> = [
  { value: "", label: "Browser default" },
  { value: "en-US", label: "English (US)" },
  { value: "en-GB", label: "English (UK)" },
  { value: "de-DE", label: "German" },
  { value: "es-ES", label: "Spanish" },
  { value: "fr-FR", label: "French" },
  { value: "ja-JP", label: "Japanese" },
];

export function InputSection() {
  const { settings, updateSettings } = useDashboardStore();
  const t = settings.terminal;
  return (
    <>
      <SettingsGroup title="Clipboard and keys">
        <Row label="Copy on select" desc="Selecting text copies it to the clipboard.">
          <Toggle
            on={t.copyOnSelect}
            onChange={(v) => updateSettings({ terminal: { copyOnSelect: v } })}
          />
        </Row>
        <Row
          label="Paste on right-click"
          desc="Right-click pastes the clipboard into the terminal."
        >
          <Toggle
            on={t.pasteOnRightClick}
            onChange={(v) => updateSettings({ terminal: { pasteOnRightClick: v } })}
          />
        </Row>
        <Row
          label="Allow programs to set the clipboard"
          desc="Let terminal programs copy to your clipboard, for example Claude Code's copy command."
        >
          <Toggle
            on={t.clipboardWrite}
            onChange={(v) => updateSettings({ terminal: { clipboardWrite: v } })}
          />
        </Row>
        <SettingsMore
          label="Clipboard shortcuts"
          desc="Optional shortcuts for copy and paste. Ctrl+Insert and Shift+Insert (Cmd+C and Cmd+V on macOS) always work."
        >
          <Row
            label={<span className="settings-kbd-chip">Ctrl + V</span>}
            desc="Paste. Replaces the terminal's own use of Ctrl+V (for example, Visual Block in Vim)."
            ariaLabel="Paste (Ctrl + V)"
          >
            <Toggle
              on={t.clipboardKeys.ctrlV}
              onChange={(v) => updateSettings({ terminal: { clipboardKeys: { ctrlV: v } } })}
            />
          </Row>
          <Row
            label={<span className="settings-kbd-chip">Ctrl + C</span>}
            desc="Copy the selection. Still interrupts the running program when nothing is selected."
            ariaLabel="Copy (Ctrl + C)"
          >
            <Toggle
              on={t.clipboardKeys.ctrlC}
              onChange={(v) => updateSettings({ terminal: { clipboardKeys: { ctrlC: v } } })}
            />
          </Row>
        </SettingsMore>
        <SettingsMore
          label="Key conflicts"
          desc="When on, the terminal receives the shortcut instead of the browser."
        >
          {/* The visible label here is the key chip, not the setting's name — so
          the accessible name spells both out (WCAG 2.5.3 wants the visible
          text to be contained in the accessible name). */}
          <Row
            label={<span className="settings-kbd-chip">Ctrl + R</span>}
            desc="Reverse search"
            ariaLabel="Reverse search (Ctrl + R)"
          >
            <Toggle
              on={t.keyCapture.ctrlR}
              onChange={(v) => updateSettings({ terminal: { keyCapture: { ctrlR: v } } })}
            />
          </Row>
          <Row
            label={<span className="settings-kbd-chip">Ctrl + L</span>}
            desc="Clear screen"
            ariaLabel="Clear screen (Ctrl + L)"
          >
            <Toggle
              on={t.keyCapture.ctrlL}
              onChange={(v) => updateSettings({ terminal: { keyCapture: { ctrlL: v } } })}
            />
          </Row>
          <Row
            label={<span className="settings-kbd-chip">Ctrl + K</span>}
            desc="Delete to end of line. Off: Ctrl+K in a terminal opens the command palette. On: it goes to the terminal."
            ariaLabel="Delete to end of line (Ctrl + K)"
          >
            <Toggle
              on={t.keyCapture.ctrlK}
              onChange={(v) => updateSettings({ terminal: { keyCapture: { ctrlK: v } } })}
            />
          </Row>
        </SettingsMore>
        <SettingsMore label="Keyboard shortcuts">
          <ShortcutList voiceHotkey={t.voice.hotkey} />
        </SettingsMore>
      </SettingsGroup>
      <SettingsGroup
        title="Voice dictation"
        desc="Talk instead of typing. Your words are inserted into the prompt, never sent automatically. Requires HTTPS and a browser with speech recognition (not available in Firefox)."
      >
        <Row label="Enable dictation" desc="Show a microphone button in terminal panes.">
          <Toggle
            on={t.voice.enabled}
            onChange={(v) => updateSettings({ terminal: { voice: { enabled: v } } })}
            ariaLabel="Enable dictation"
          />
        </Row>
        <Row
          label="Dictation hotkey"
          desc="Hold a key combination to talk, instead of using the microphone button."
        >
          <Toggle
            on={t.voice.hotkeyEnabled}
            onChange={(v) => updateSettings({ terminal: { voice: { hotkeyEnabled: v } } })}
            ariaLabel="Dictation hotkey"
          />
        </Row>
        <Row label="Hotkey" desc="Click, then press the key combination you want to use.">
          <KeyChordField
            value={t.voice.hotkey}
            defaultValue={DEFAULT_VOICE_CHORD}
            onChange={(hotkey) => updateSettings({ terminal: { voice: { hotkey } } })}
            disabled={!t.voice.hotkeyEnabled}
          />
        </Row>
        <Row label="Dictation language" desc="The language you speak.">
          <Dropdown
            options={DICTATION_LANGUAGES}
            value={t.voice.lang}
            onChange={(v) => updateSettings({ terminal: { voice: { lang: v } } })}
          />
        </Row>
        <Row
          label="Share microphone with CLIs"
          desc="Lets Claude Code's and agy's own dictation use the microphone of the browser you work in, on Linux hosts over HTTPS or localhost. Applies to newly started sessions."
        >
          <Toggle
            on={t.voice.hostMicrophone}
            onChange={(v) => updateSettings({ terminal: { voice: { hostMicrophone: v } } })}
            ariaLabel="Share microphone with CLIs"
          />
        </Row>
      </SettingsGroup>
    </>
  );
}
