// Issue #2194 — `mullion-host` exit codes. Documented in deploy/README.md,
// "Machine-level commands (`mullion-host`)"; a caller (the desktop tray,
// deploy/install.sh) branches on them, so a value never changes meaning.
export const ExitCode = {
  Ok: 0,
  Unexpected: 1,
  BadArguments: 2,
  NotInstalled: 3,
  // pair
  AlreadyPaired: 4,
  InvalidCode: 5,
  RateLimited: 6,
  Network: 7,
  LoginGateway: 8,
  RestartFailed: 9,
  NotAnAgent: 10,
  // update
  NoUpdateTarget: 11,
  UpdateInProgress: 12,
  ReleaseLookupFailed: 13,
  UpdateFailed: 14,
  // agent configure (issue #3855)
  PrimaryChangeRefused: 15,
  // wrapper refresh (issue #3855)
  WrapperNotActive: 16,
  WrapperBuildFailed: 17,
} as const;

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode];
