# Changelog

All notable changes to this project are documented here.

## Unreleased

- Batch each strip's relay and measurement reads into one SSH command per poll.
- Close failed SSH sessions and prevent stale connection events from disrupting a replacement session.
- Add Node.js 26 to the supported engine range and CI matrix.
- Refresh the development lockfile to Homebridge 2.5.1.
- Restore the complete standard Apache License 2.0 text.
- Document the project's maintainer-directed use of OpenAI Codex.

## 1.0.0

- Control and poll individual mPower relays over SSH.
- Publish relays as HomeKit/HAP outlets or lights.
- Publish native Matter outlets or lights with active power, voltage, and current measurements.
- Protect selected loads with monitoring-only `allowControl: false` mode.
- Reconcile renamed and retyped cached accessories.
- Report offline devices and reconnect with exponential backoff.
- Recover cleanly from SSH command timeouts without blocking other strips.
- Log control requests and outcomes by transport.
- Support password and private-key authentication with the legacy algorithms required by mPower hardware.

### Compatibility notes

- Requires Homebridge 2.4 or newer and a supported Node.js 22 or 24 release.
- Apple Home may require its Matter bridge to be removed and re-paired to rediscover newly added Matter capabilities. Re-pairing can reset rooms, scenes, and automations for accessories on that bridge.
