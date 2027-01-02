import { useDashboardStore } from "../../store/index.js";
import { Dropdown, NumberField, Row, Segmented, Slider, Toggle } from "../../ui/primitives.js";
import { SettingsGroup, SettingsMore } from "../../ui/settingsForm.js";
import { SwatchGrid, TerminalPreview } from "../TerminalPreview.js";
import { settingRange } from "../../../../src/shared/settings-rules.js";

const FONT_FAMILY_OPTIONS = [
  { value: "Geist Mono", label: "Geist Mono" },
  { value: "JetBrains Mono", label: "JetBrains Mono" },
  { value: "SF Mono", label: "SF Mono" },
  { value: "Menlo", label: "Menlo" },
  { value: "IBM Plex Mono", label: "IBM Plex Mono" },
];

export function TerminalSection() {
  const { settings, updateSettings, theme } = useDashboardStore();
  const t = settings.terminal;
  return (
    <>
      <SettingsGroup title="Look">
        <Row label="Font" desc="Typeface used in terminal panes." align="start">
          <Dropdown
            value={t.fontFamily}
            onChange={(v) => updateSettings({ terminal: { fontFamily: v } })}
            options={FONT_FAMILY_OPTIONS}
          />
        </Row>
        <Row label="Font size" desc="Text size in terminal panes.">
          <Slider
            {...settingRange("terminal.fontSize")}
            value={t.fontSize}
            format={(v) => `${v}px`}
            onChange={(v) => updateSettings({ terminal: { fontSize: v } })}
          />
        </Row>
        <Row label="Pane padding" desc="Space between the pane edge and the terminal text.">
          <Slider
            {...settingRange("terminal.padding")}
            value={t.padding}
            format={(v) => `${v}px`}
            onChange={(v) => updateSettings({ terminal: { padding: v } })}
          />
        </Row>

        <SettingsMore label="Color scheme">
          <SwatchGrid
            value={t.colorScheme}
            onChange={(v) => updateSettings({ terminal: { colorScheme: v } })}
            theme={theme}
          />
          <TerminalPreview
            schemeId={t.colorScheme}
            fontFamily={t.fontFamily}
            fontSize={t.fontSize}
            cursorStyle={t.cursorStyle}
            theme={theme}
          />
        </SettingsMore>

        <Row label="Cursor style" desc="Shape of the terminal cursor.">
          <Segmented
            value={t.cursorStyle}
            onChange={(v) => updateSettings({ terminal: { cursorStyle: v } })}
            options={[
              { value: "block", label: "Block" },
              { value: "bar", label: "Bar" },
              { value: "underline", label: "Underline" },
            ]}
          />
        </Row>
        <Row label="Cursor blink" desc="Blink the cursor in the focused pane.">
          <Toggle
            on={t.cursorBlink}
            onChange={(v) => updateSettings({ terminal: { cursorBlink: v } })}
          />
        </Row>
      </SettingsGroup>
      <SettingsGroup title="Behavior">
        <Row label="Scrollback" desc="Lines of history kept per pane.">
          <NumberField
            value={t.scrollback}
            {...settingRange("terminal.scrollback")}
            suffix="lines"
            onChange={(v) => updateSettings({ terminal: { scrollback: v } })}
          />
        </Row>
        <Row label="Auto-reconnect" desc="Reconnect automatically when the connection drops.">
          <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
            <NumberField
              value={t.reconnect.maxAttempts}
              {...settingRange("terminal.reconnect.maxAttempts")}
              width={42}
              suffix="max"
              onChange={(v) => updateSettings({ terminal: { reconnect: { maxAttempts: v } } })}
            />
            <Toggle
              on={t.reconnect.enabled}
              onChange={(v) => updateSettings({ terminal: { reconnect: { enabled: v } } })}
            />
          </div>
        </Row>
      </SettingsGroup>
    </>
  );
}
