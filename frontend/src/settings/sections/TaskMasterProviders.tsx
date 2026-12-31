// #4952 — Settings → Task Master: the ordered providers and the switch to use
// the next one when one is out.
import { useRef } from "react";
import { useDashboardStore } from "../../store/index.js";
import { usePointerReorder } from "../../hooks/usePointerReorder.js";
import { ChevronDownIcon, CloseIcon, GripIcon } from "../../ui/icons.js";
import { Dropdown, Row, SecondaryButton, Toggle } from "../../ui/primitives.js";
import { AGENT_OPTIONS } from "../agentOptions.js";
import { cliStatus } from "../cliStatus.js";

export function TaskMasterProviders() {
  const { settings, updateSettings, hosts } = useDashboardStore();
  const { providers, providerFallback } = settings.taskMaster;
  const listRef = useRef<HTMLDivElement>(null);
  // One entry turns the switch off on the server too.
  const save = (next: string[]) =>
    updateSettings({
      taskMaster: { providers: next, ...(next.length < 2 && { providerFallback: false }) },
    });
  const move = (from: number, to: number) => {
    const next = [...providers];
    next.splice(to, 0, ...next.splice(from, 1));
    save(next);
  };
  const { dragging, onPointerDown } = usePointerReorder({
    scrollRef: listRef,
    enabled: true,
    onDrop: (from, target) => move(from, target.index),
  });

  const label = (bin: string) => AGENT_OPTIONS.find((o) => o.value === bin)?.label ?? bin;
  // Only said once every host has answered for it: an unread or failed probe
  // may still hide it.
  const onNoHost = (bin: string) =>
    hosts.length > 0 && hosts.every((host) => cliStatus(host, bin, hosts).kind === "not-installed");
  const addable = AGENT_OPTIONS.filter((o) => !providers.includes(o.value));
  const single = providers.length < 2;

  return (
    <>
      <Row
        label="Providers"
        desc="The agents Task Master workers run on, in order. A task uses the first one unless its own card, issue or project names another."
        align="start"
      >
        <div ref={listRef} className="provider-list">
          <ol data-drop-zone="none">
            {providers.map((bin, index) => (
              <li
                key={bin}
                data-drag-id={index}
                className={dragging?.id === index ? "provider-dragging" : undefined}
              >
                <span
                  className="provider-grip"
                  aria-hidden="true"
                  onPointerDown={(e) => onPointerDown(index, e)}
                >
                  <GripIcon size={12} />
                </span>
                <span className="provider-name">
                  {label(bin)}
                  {index === 0 && <span className="provider-note">Default</span>}
                  {onNoHost(bin) && <span className="provider-note warn">On no host</span>}
                </span>
                <SecondaryButton
                  className="provider-up"
                  ariaLabel={`Move ${label(bin)} up`}
                  disabled={index === 0}
                  onClick={() => move(index, index - 1)}
                >
                  <ChevronDownIcon size={12} />
                </SecondaryButton>
                <SecondaryButton
                  ariaLabel={`Move ${label(bin)} down`}
                  disabled={index === providers.length - 1}
                  onClick={() => move(index, index + 1)}
                >
                  <ChevronDownIcon size={12} />
                </SecondaryButton>
                <SecondaryButton
                  ariaLabel={`Remove ${label(bin)}`}
                  disabled={single}
                  onClick={() => save(providers.filter((p) => p !== bin))}
                >
                  <CloseIcon size={12} />
                </SecondaryButton>
              </li>
            ))}
          </ol>
          {addable.length > 0 && (
            <Dropdown
              ariaLabel="Add a provider"
              value=""
              onChange={(bin) => bin && save([...providers, bin])}
              options={[{ value: "", label: "Add a provider…" }, ...addable]}
            />
          )}
        </div>
      </Row>
      <Row
        label="Use the next provider when one is out"
        desc={
          single
            ? "Add a second provider to turn this on."
            : "When a provider's usage limit is over an hour from its reset, a task starts on the next one with a model for its tier. A chosen agent, an exact model and a feature build always wait."
        }
      >
        <Toggle
          on={providerFallback && !single}
          disabled={single}
          onChange={(v) => updateSettings({ taskMaster: { providerFallback: v } })}
        />
      </Row>
    </>
  );
}
