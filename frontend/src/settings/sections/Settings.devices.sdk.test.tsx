// @vitest-environment jsdom
// Settings -> Devices: the SDK system images section (list, filters,
// install and its license flow) and the New-AVD name validation. Split out
// of Settings.devices.test.tsx (#3699); both run against the fake backend in
// test/devicesBackend.ts.
import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Settings } from "../../Settings.js";
import * as dd from "../../test/dropdown.js";
import { createDevicesBackend, MockWebSocket } from "../../test/devicesBackend.js";

describe("Settings -> Devices (issue #1326)", () => {
  const backend = createDevicesBackend();
  backend.install();

  // ---------------------------------------------------------------------------
  // SDK system images section
  // ---------------------------------------------------------------------------

  it("SDK section shows 'Load available images' button initially", async () => {
    render(<Settings onClose={vi.fn()} initialSection="devices" />);
    expect(
      await screen.findByRole("button", { name: "Load available images" }),
    ).toBeInTheDocument();
  });

  it("clicking 'Load available images' fetches and shows the list with Install/Uninstall buttons", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByRole("button", { name: "Load available images" }));

    // The installed image shows an Uninstall button; filter tabs appear.
    // Match on the row's package path, not "Google APIs" alone — that
    // string is also an <option> in the new variant filter dropdown.
    await waitFor(() => {
      expect(screen.getByText("system-images;android-35;google_apis;x86_64")).toBeInTheDocument();
    });
    expect(screen.getByText("Not installed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Uninstall/ })).toBeInTheDocument();
    expect(screen.getByTitle(/removes this system image from this machine/)).toBeInTheDocument();
  });

  it("shows available images error when the fetch fails", async () => {
    backend.availableImagesShouldFail = true;
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(screen.getByRole("button", { name: "Load available images" }));

    expect(await screen.findByText("sdkmanager not found")).toBeInTheDocument();
  });

  it("filter tabs switch between All / Not installed / Installed", async () => {
    backend.availableImagesDb = [
      {
        packagePath: "system-images;android-35;google_apis;x86_64",
        apiLevel: "35",
        tag: "google_apis",
        tagDisplay: "Google APIs",
        abi: "x86_64",
        installed: true,
      },
      {
        packagePath: "system-images;android-35;google_apis;arm64-v8a",
        apiLevel: "35",
        tag: "google_apis",
        tagDisplay: "Google APIs",
        abi: "arm64-v8a",
        installed: false,
      },
    ];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByRole("button", { name: "Load available images" }));

    // "All" is default — both images visible (wait for the list to load).
    // Assertions key on package paths (unique to the list rows) rather than
    // "Google APIs", which the variant dropdown also renders as an option.
    await waitFor(() => {
      expect(screen.getByText("system-images;android-35;google_apis;x86_64")).toBeInTheDocument();
    });
    expect(screen.getByText("system-images;android-35;google_apis;arm64-v8a")).toBeInTheDocument();

    // "Not installed" filter — only arm64-v8a image remains
    await user.click(screen.getByRole("radio", { name: "Not installed" }));
    await waitFor(() => {
      expect(
        screen.getByText("system-images;android-35;google_apis;arm64-v8a"),
      ).toBeInTheDocument();
      expect(
        screen.queryByText("system-images;android-35;google_apis;x86_64"),
      ).not.toBeInTheDocument();
    });

    // "Installed" filter — only x86_64 image remains
    await user.click(screen.getByRole("radio", { name: "Installed" }));
    await waitFor(() => {
      expect(screen.getByText("system-images;android-35;google_apis;x86_64")).toBeInTheDocument();
      expect(
        screen.queryByText("system-images;android-35;google_apis;arm64-v8a"),
      ).not.toBeInTheDocument();
    });
  });

  // Shared fixture for the variant/API/search filter tests: one Play image,
  // one Google APIs image (different API level), both not installed.
  const twoVariantImages = () => {
    backend.availableImagesDb = [
      {
        packagePath: "system-images;android-36;google_apis_playstore;x86_64",
        apiLevel: "36",
        tag: "google_apis_playstore",
        tagDisplay: "Google Play",
        abi: "x86_64",
        installed: false,
      },
      {
        packagePath: "system-images;android-35;google_apis;x86_64",
        apiLevel: "35",
        tag: "google_apis",
        tagDisplay: "Google APIs",
        abi: "x86_64",
        installed: false,
      },
    ];
  };

  const loadAvailableImages = async (user: ReturnType<typeof userEvent.setup>) => {
    render(<Settings onClose={vi.fn()} initialSection="devices" />);
    await user.click(await screen.findByRole("button", { name: "Load available images" }));
    // Wait on the list row's package path — tagDisplay text also appears in
    // the variant dropdown options, so it can't uniquely identify a row.
    await waitFor(() => {
      expect(
        document.querySelector(".settings-list-row.stacked .settings-list-row-subtitle"),
      ).not.toBeNull();
    });
  };

  it("variant dropdown narrows the list to one image tag", async () => {
    twoVariantImages();
    const user = userEvent.setup();
    await loadAvailableImages(user);

    expect(
      screen.getByText("system-images;android-36;google_apis_playstore;x86_64"),
    ).toBeInTheDocument();
    expect(screen.getByText("system-images;android-35;google_apis;x86_64")).toBeInTheDocument();

    dd.pickDropdownOption(dd.getDropdownByLabel("All variants"), "google_apis_playstore");
    await waitFor(() => {
      expect(
        screen.getByText("system-images;android-36;google_apis_playstore;x86_64"),
      ).toBeInTheDocument();
      expect(
        screen.queryByText("system-images;android-35;google_apis;x86_64"),
      ).not.toBeInTheDocument();
    });

    // Back to all — both rows return.
    dd.pickDropdownOption(dd.getDropdownByLabel("Google Play"), "");
    await waitFor(() => {
      expect(screen.getByText("system-images;android-35;google_apis;x86_64")).toBeInTheDocument();
    });
  });

  it("API dropdown narrows the list to one API level", async () => {
    twoVariantImages();
    const user = userEvent.setup();
    await loadAvailableImages(user);

    // Options are sorted newest-first, so API 36 precedes API 35.
    dd.pickDropdownOption(dd.getDropdownByLabel("All APIs"), "35");
    await waitFor(() => {
      expect(screen.getByText("system-images;android-35;google_apis;x86_64")).toBeInTheDocument();
      expect(
        screen.queryByText("system-images;android-36;google_apis_playstore;x86_64"),
      ).not.toBeInTheDocument();
    });
  });

  it("search input filters over package path and description", async () => {
    twoVariantImages();
    const user = userEvent.setup();
    await loadAvailableImages(user);

    const search = screen.getByLabelText("Filter system images");
    await user.type(search, "playstore");
    await waitFor(() => {
      expect(
        screen.getByText("system-images;android-36;google_apis_playstore;x86_64"),
      ).toBeInTheDocument();
      expect(
        screen.queryByText("system-images;android-35;google_apis;x86_64"),
      ).not.toBeInTheDocument();
    });

    // Clear button restores both rows. Accessible name comes from the
    // aria-label (title alone is inconsistently exposed — Hermes, PR #1386).
    await user.click(screen.getByRole("button", { name: "Clear filter" }));
    await waitFor(() => {
      expect(screen.getByText("system-images;android-35;google_apis;x86_64")).toBeInTheDocument();
    });
  });

  it("empty narrowed-filter state says filters, not 'no images'", async () => {
    twoVariantImages();
    const user = userEvent.setup();
    await loadAvailableImages(user);

    await user.type(screen.getByLabelText("Filter system images"), "does-not-exist");
    expect(await screen.findByText("No images match the current filters.")).toBeInTheDocument();
    expect(screen.queryByText("No system images available.")).not.toBeInTheDocument();
  });

  it("system-image rows stack the package path on its own line", async () => {
    const user = userEvent.setup();
    // Default fixture (single installed google_apis image) is enough —
    // this only asserts the row's stacked DOM shape, not filter content.
    render(<Settings onClose={vi.fn()} initialSection="devices" />);
    await user.click(await screen.findByRole("button", { name: "Load available images" }));

    await waitFor(() => {
      expect(document.querySelectorAll(".settings-list-row.stacked").length).toBeGreaterThanOrEqual(
        1,
      );
    });
    // The full package path is the stacked subtitle — present in the DOM
    // (CSS wraps it to its own line; no JS truncation).
    expect(
      document.querySelector(".settings-list-row.stacked .settings-list-row-subtitle"),
    ).toHaveTextContent("system-images;");
  });

  it("empty filter state shows correct message when no images match", async () => {
    backend.availableImagesDb = [];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByRole("button", { name: "Load available images" }));

    expect(await screen.findByText("No system images available.")).toBeInTheDocument();
  });

  it("installing an image opens the WS connection and shows progress", async () => {
    backend.availableImagesDb = [
      {
        packagePath: "system-images;android-35;google_apis;x86_64",
        apiLevel: "35",
        tag: "google_apis",
        tagDisplay: "Google APIs",
        abi: "x86_64",
        installed: false,
      },
    ];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByRole("button", { name: "Load available images" }));
    await user.click(await screen.findByRole("button", { name: "Install" }));

    // WS should have been created for the install operation
    await waitFor(() => {
      expect(
        MockWebSocket.instances.some((ws) => ws.url.includes("/ws/system-image-install")),
      ).toBe(true);
    });

    // Trigger the WS open and progress
    const installWs = MockWebSocket.instances.find((ws) =>
      ws.url.includes("/ws/system-image-install"),
    )!;
    act(() => installWs.triggerOpen());
    act(() =>
      installWs.triggerMessage(JSON.stringify({ type: "progress", message: "Installing..." })),
    );
    act(() => installWs.triggerMessage(JSON.stringify({ type: "progress", message: "Done." })));

    expect(screen.getByText("Installing...")).toBeInTheDocument();
    expect(screen.getByText("Done.")).toBeInTheDocument();
  });

  it("install done shows completion message", async () => {
    backend.availableImagesDb = [
      {
        packagePath: "system-images;android-35;google_apis;x86_64",
        apiLevel: "35",
        tag: "google_apis",
        tagDisplay: "Google APIs",
        abi: "x86_64",
        installed: false,
      },
    ];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByRole("button", { name: "Load available images" }));
    await user.click(await screen.findByRole("button", { name: "Install" }));

    const installWs = MockWebSocket.instances.find((ws) =>
      ws.url.includes("/ws/system-image-install"),
    )!;
    act(() => installWs.triggerOpen());
    act(() => installWs.triggerMessage(JSON.stringify({ type: "done" })));

    expect(await screen.findByText("Operation complete.")).toBeInTheDocument();
  });

  // Issue #1373 — a successful install must refresh the installed-image list
  // the New-AVD dropdown reads, so a freshly installed image appears without
  // reopening the form. Keep the previously selected image when it's still
  // present; fall back to the first entry when it isn't.
  it("install done refreshes the New-AVD system image dropdown without dropping the selection", async () => {
    backend.availableImagesDb = [
      {
        packagePath: "system-images;android-36;google_apis_playstore;x86_64",
        apiLevel: "36",
        tag: "google_apis_playstore",
        tagDisplay: "Google Play Store",
        abi: "x86_64",
        installed: false,
      },
    ];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await user.click(screen.getByRole("button", { name: "+ New AVD" }));
    await dd.findDropdownByLabel("API 35 — Google APIs (x86_64)"); // form loaded, selection = android-35

    await user.click(screen.getByRole("button", { name: "Load available images" }));
    await user.click(await screen.findByRole("button", { name: "Install" }));
    const installWs = MockWebSocket.instances.find((ws) =>
      ws.url.includes("/ws/system-image-install"),
    )!;
    act(() => installWs.triggerOpen());

    // Backend now has the new image on disk; done triggers the refetch.
    backend.systemImagesDb = [
      ...backend.systemImagesDb,
      {
        packagePath: "system-images;android-36;google_apis_playstore;x86_64",
        apiLevel: "36",
        tagDisplay: "Google Play Store",
        abi: "x86_64",
      },
    ];
    act(() => installWs.triggerMessage(JSON.stringify({ type: "done" })));

    expect(await screen.findByText("Operation complete.")).toBeInTheDocument();
    // Selection kept (still present), new image now offered in the dropdown.
    await waitFor(() => {
      const select = dd.getDropdownByLabel("API 35 — Google APIs (x86_64)");
      const labels = dd.dropdownOptions(select).map((o) => o.label);
      expect(labels).toContainEqual(expect.stringMatching(/API 36 — Google Play Store \(x86_64\)/));
    });
  });

  it("install done falls back to the first image when the previous selection vanished", async () => {
    backend.availableImagesDb = [
      {
        packagePath: "system-images;android-36;google_apis;x86_64",
        apiLevel: "36",
        tag: "google_apis",
        tagDisplay: "Google APIs",
        abi: "x86_64",
        installed: false,
      },
    ];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await user.click(screen.getByRole("button", { name: "+ New AVD" }));
    await dd.findDropdownByLabel("API 35 — Google APIs (x86_64)");

    await user.click(screen.getByRole("button", { name: "Load available images" }));
    await user.click(await screen.findByRole("button", { name: "Install" }));
    const installWs = MockWebSocket.instances.find((ws) =>
      ws.url.includes("/ws/system-image-install"),
    )!;
    act(() => installWs.triggerOpen());

    // Previous selection is no longer installed — only the new image remains.
    backend.systemImagesDb = [
      {
        packagePath: "system-images;android-36;google_apis;x86_64",
        apiLevel: "36",
        tagDisplay: "Google APIs",
        abi: "x86_64",
      },
    ];
    act(() => installWs.triggerMessage(JSON.stringify({ type: "done" })));

    expect(await screen.findByText("Operation complete.")).toBeInTheDocument();
    expect(await dd.findDropdownByLabel("API 36 — Google APIs (x86_64)")).toBeInTheDocument();
  });

  it("empty-state copy points at the SDK system images section when none are installed", async () => {
    backend.systemImagesDb = [];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await user.click(screen.getByRole("button", { name: "+ New AVD" }));

    expect(
      await screen.findByText(/Install one under "SDK system images" below/),
    ).toBeInTheDocument();
    expect(dd.queryDropdownByLabel("API 35 — Google APIs (x86_64)")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create AVD" })).toBeDisabled();
  });

  // A name with spaces (e.g. "Pixel 10 Pro XL") fails AVD_NAME_PATTERN and
  // silently disables Create AVD — surface an inline error that names what's
  // wrong with this value (the Row desc already states the allowed set).
  it("shows an inline AVD-name validation error while the name has disallowed characters", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await user.click(screen.getByRole("button", { name: "+ New AVD" }));
    await dd.findDropdownByLabel("pixel_6");

    const nameInput = screen.getByPlaceholderText("Pixel_8_API_35");
    await user.type(nameInput, "Pixel 10 Pro XL");
    expect(await screen.findByText(/contains space — remove it\./)).toBeInTheDocument();
    expect(nameInput).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "Create AVD" })).toBeDisabled();

    // Clearing back to a valid name hides the error again.
    await user.clear(nameInput);
    await user.type(nameInput, "Pixel_10_Pro_XL");
    await waitFor(() => {
      expect(screen.queryByText(/contains/)).not.toBeInTheDocument();
    });
    expect(nameInput).toHaveAttribute("aria-invalid", "false");
    expect(screen.getByRole("button", { name: "Create AVD" })).toBeEnabled();
  });

  it("names the value when it has no letter or digit", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await user.click(screen.getByRole("button", { name: "+ New AVD" }));
    await dd.findDropdownByLabel("pixel_6");

    // "___" passes AVD_NAME_PATTERN but fails AVD_NAME_HAS_ALPHANUMERIC.
    await user.type(screen.getByPlaceholderText("Pixel_8_API_35"), "___");
    expect(
      await screen.findByText(/“___” needs at least one letter or digit\./),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create AVD" })).toBeDisabled();
  });

  it("empty-state copy points at the cmdline-tools install when no device profiles are known", async () => {
    const user = userEvent.setup();
    backend.deviceProfilesDb = [];
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await user.click(screen.getByRole("button", { name: "+ New AVD" }));

    expect(await screen.findByText(/No device profiles found/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create AVD" })).toBeDisabled();
  });

  it("explains a whitespace-only name instead of silently greying Create AVD", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await user.click(screen.getByRole("button", { name: "+ New AVD" }));
    await dd.findDropdownByLabel("pixel_6");

    const nameInput = screen.getByPlaceholderText("Pixel_8_API_35");
    // Spaces only: trim().length === 0, but the field is non-empty — the
    // same silent grey-out this PR sets out to explain must not reappear.
    await user.type(nameInput, "   ");
    expect(await screen.findByText(/This name is only whitespace/)).toBeInTheDocument();
    expect(nameInput).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("button", { name: "Create AVD" })).toBeDisabled();
  });

  it("labels non-breaking-space culprits by code point so the message isn't blank", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await user.click(screen.getByRole("button", { name: "+ New AVD" }));
    await dd.findDropdownByLabel("pixel_6");

    // U+00A0 fails AVD_NAME_PATTERN; `ch === " "` is false, and HTML would
    // collapse the raw NBSP to a blank — must name it as U+00A0 instead.
    // Escape form keeps an invisible char from being lost to tooling.
    await user.type(screen.getByPlaceholderText("Pixel_8_API_35"), "Pixel\u00a010");
    expect(await screen.findByText(/contains U\+00A0/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create AVD" })).toBeDisabled();
  });

  it("labels zero-width-space (Cf) culprits by code point so the message isn't blank", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await user.click(screen.getByRole("button", { name: "+ New AVD" }));
    await dd.findDropdownByLabel("pixel_6");

    // U+200B is Cf, not WhiteSpace: `ch.trim() === ""` is false, so only
    // the `\p{Cf}` arm labels it — without it the message loses its subject.
    await user.type(screen.getByPlaceholderText("Pixel_8_API_35"), "Pixel\u200b10 Pro");
    expect(await screen.findByText(/contains U\+200B/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create AVD" })).toBeDisabled();
  });

  it("does not show the name validation error while the field is still empty", async () => {
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByText("Create an emulator"));
    await user.click(screen.getByRole("button", { name: "+ New AVD" }));
    await dd.findDropdownByLabel("pixel_6");

    expect(
      screen.queryByText(/contains|needs at least one|is only whitespace/),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create AVD" })).toBeDisabled();
  });

  it("install error shows the error message", async () => {
    backend.availableImagesDb = [
      {
        packagePath: "system-images;android-35;google_apis;x86_64",
        apiLevel: "35",
        tag: "google_apis",
        tagDisplay: "Google APIs",
        abi: "x86_64",
        installed: false,
      },
    ];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByRole("button", { name: "Load available images" }));
    await user.click(await screen.findByRole("button", { name: "Install" }));

    const installWs = MockWebSocket.instances.find((ws) =>
      ws.url.includes("/ws/system-image-install"),
    )!;
    act(() => installWs.triggerOpen());
    act(() =>
      installWs.triggerMessage(JSON.stringify({ type: "error", message: "Package not found" })),
    );

    expect(await screen.findByText("Package not found")).toBeInTheDocument();
  });
  it("license modal appears on license rejection error from install", async () => {
    backend.availableImagesDb = [
      {
        packagePath: "system-images;android-35;google_apis;x86_64",
        apiLevel: "35",
        tag: "google_apis",
        tagDisplay: "Google APIs",
        abi: "x86_64",
        installed: false,
      },
    ];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByRole("button", { name: "Load available images" }));
    await user.click(await screen.findByRole("button", { name: "Install" }));

    // Install WS opens first
    await waitFor(() => {
      expect(
        MockWebSocket.instances.some((ws) => ws.url.includes("/ws/system-image-install")),
      ).toBe(true);
    });
    const installWs = MockWebSocket.instances.find((ws) =>
      ws.url.includes("/ws/system-image-install"),
    )!;
    act(() => installWs.triggerOpen());
    act(() =>
      installWs.triggerMessage(
        JSON.stringify({ type: "error", message: "licenses not accepted", code: "license" }),
      ),
    );

    // License modal should appear after the license-related error
    expect(await screen.findByText("Accept SDK licenses")).toBeInTheDocument();
    expect(screen.getByText(/Some Android SDK packages require accepting/)).toBeInTheDocument();
    expect(screen.getByText(/pending SDK licenses on this machine/)).toBeInTheDocument();
  });

  it("clicking 'Accept licenses' in modal opens the license WS", async () => {
    backend.availableImagesDb = [
      {
        packagePath: "system-images;android-35;google_apis;x86_64",
        apiLevel: "35",
        tag: "google_apis",
        tagDisplay: "Google APIs",
        abi: "x86_64",
        installed: false,
      },
    ];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByRole("button", { name: "Load available images" }));
    await user.click(await screen.findByRole("button", { name: "Install" }));

    // Trigger install WS with license error
    await waitFor(() => {
      expect(
        MockWebSocket.instances.some((ws) => ws.url.includes("/ws/system-image-install")),
      ).toBe(true);
    });
    const installWs = MockWebSocket.instances.find((ws) =>
      ws.url.includes("/ws/system-image-install"),
    )!;
    act(() => installWs.triggerOpen());
    act(() =>
      installWs.triggerMessage(
        JSON.stringify({
          type: "error",
          message: "Accept? (y/N): licenses not accepted",
          code: "license",
        }),
      ),
    );
    await screen.findByText("Accept SDK licenses");

    await user.click(screen.getByRole("button", { name: "Accept licenses" }));

    // License WS should have been created for the license operation
    await waitFor(() => {
      expect(MockWebSocket.instances.some((ws) => ws.url.includes("/ws/sdk-licenses"))).toBe(true);
    });

    const licenseWs = MockWebSocket.instances.find((ws) => ws.url.includes("/ws/sdk-licenses"))!;
    act(() => licenseWs.triggerOpen());
    expect(licenseWs.sent).toEqual([JSON.stringify({ type: "accept-licenses" })]);
  });

  it("license accept done closes modal and triggers install retry", async () => {
    backend.availableImagesDb = [
      {
        packagePath: "system-images;android-35;google_apis;x86_64",
        apiLevel: "35",
        tag: "google_apis",
        tagDisplay: "Google APIs",
        abi: "x86_64",
        installed: false,
      },
    ];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByRole("button", { name: "Load available images" }));
    await user.click(await screen.findByRole("button", { name: "Install" }));

    // Trigger install WS with license error
    await waitFor(() => {
      expect(
        MockWebSocket.instances.some((ws) => ws.url.includes("/ws/system-image-install")),
      ).toBe(true);
    });
    const installWs = MockWebSocket.instances.find((ws) =>
      ws.url.includes("/ws/system-image-install"),
    )!;
    act(() => installWs.triggerOpen());
    act(() =>
      installWs.triggerMessage(
        JSON.stringify({ type: "error", message: "license acceptance required", code: "license" }),
      ),
    );
    await screen.findByText("Accept SDK licenses");

    await user.click(screen.getByRole("button", { name: "Accept licenses" }));

    const licenseWs = MockWebSocket.instances.find((ws) => ws.url.includes("/ws/sdk-licenses"))!;
    act(() => licenseWs.triggerOpen());
    act(() => licenseWs.triggerMessage(JSON.stringify({ type: "done" })));

    // Modal should close, license WS done triggers install retry
    await waitFor(() => {
      expect(screen.queryByText("Accept SDK licenses")).not.toBeInTheDocument();
    });

    // A second install WS should have been created for the retry
    await waitFor(() => {
      const installWsInstances = MockWebSocket.instances.filter((ws) =>
        ws.url.includes("/ws/system-image-install"),
      );
      expect(installWsInstances.length).toBe(2);
    });
  });

  it("non-license install error does not open the license modal", async () => {
    backend.availableImagesDb = [
      {
        packagePath: "system-images;android-35;google_apis;x86_64",
        apiLevel: "35",
        tag: "google_apis",
        tagDisplay: "Google APIs",
        abi: "x86_64",
        installed: false,
      },
    ];
    const user = userEvent.setup();
    render(<Settings onClose={vi.fn()} initialSection="devices" />);

    await user.click(await screen.findByRole("button", { name: "Load available images" }));
    await user.click(await screen.findByRole("button", { name: "Install" }));

    // Trigger install WS with a non-license error
    await waitFor(() => {
      expect(
        MockWebSocket.instances.some((ws) => ws.url.includes("/ws/system-image-install")),
      ).toBe(true);
    });
    const installWs = MockWebSocket.instances.find((ws) =>
      ws.url.includes("/ws/system-image-install"),
    )!;
    act(() => installWs.triggerOpen());
    act(() =>
      installWs.triggerMessage(
        JSON.stringify({ type: "error", message: "Package not found in repository" }),
      ),
    );

    // No license modal should appear for a non-license error
    await waitFor(() => {
      expect(screen.queryByText("Accept SDK licenses")).not.toBeInTheDocument();
    });
  });
});
