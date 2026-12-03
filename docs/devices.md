# Android secure windows

The device panel shows a notice when the focused Android window uses `FLAG_SECURE`.
The protected part of the screen appears black. Press Back or interact with the
emulator's own window or the physical device.

Decision: Use the emulator's host capture (`adb emu screenrecord screenshot`)
for a screenshot action when a nearly black Android capture has a secure
focused window. This command sees the secure window on Android API 35 with
emulator 37.1.11. The emulator's gRPC `getScreenshot` also sees it, but Mullion
uses the console because gRPC needs `-grpc` and JWT at launch. On a physical
device, the screenshot stays black and includes a note about the protection.

When signing in to Google in an emulator, choose the password option. The
hybrid passkey flow needs Bluetooth, and secure sign-in screens appear black
in the device panel.
