<p align="center">
  <img src="docs/assets/homebridge-toniebox-logo.png" alt="Homebridge Toniebox" width="260">
</p>

<h1 align="center">Homebridge Toniebox</h1>

<p align="center">
  Bringing Toniebox into Apple Home.
</p>

<p align="center">
  <a href="https://github.com/mitch7391/homebridge-toniebox/actions/workflows/build.yml"><img src="https://github.com/mitch7391/homebridge-toniebox/actions/workflows/build.yml/badge.svg?branch=latest" alt="Build Status"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-blue.svg" alt="License"></a>
  <a href="https://www.paypal.com/donate/?business=FWN5P4BP7NJT4&amp;no_recurring=1&amp;item_name=Shout+me+a+coffee+%3A%29&amp;currency_code=AUD"><img src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-Donate-orange" alt="Buy Me a Coffee"></a>
</p>

> [!IMPORTANT]
> **This plugin is currently under development and is not ready for installation.**
>
> The Homebridge backend, external HomeKit SmartSpeaker, guarded playback controls, native Battery service and native SmartSpeaker volume controls have now been implemented and successfully commissioned against a real Toniebox 2 in a controlled Raspberry Pi environment. Playback and volume commands remain disabled by default while broader functionality, configuration and long-term reliability testing continue. You're welcome to follow along as the project progresses!

**Homebridge Toniebox** is an independent project aiming to bring the Toniebox into the smart home through Homebridge.

The idea is simple: create a reliable, responsive integration that makes the Toniebox feel like a natural part of Apple Home.

From managing playback and volume to checking battery levels or setting a sleep timer, there's plenty of potential to explore.

I've started this project after experimenting with my own Toniebox 2 and discovering just how much functionality is available behind the scenes.

Rather than rushing something out that only works half the time, I'm building the plugin in stages, progressing from a reliable backend and read-only HomeKit presentation to carefully guarded device controls.

## What Can It Do?

The Homebridge plugin currently implements:

- Authorised production Toniebox discovery and backend integration.
- MQTT device-state observation without continuous REST polling.
- An external HomeKit SmartSpeaker reporting Playing, Paused and Stopped, with UNKNOWN/unavailable presentation when appropriate.
- Playback recovery using usable current-session MQTT evidence, including retained snapshots, across ordinary connection replacement and isolated Homebridge restarts.
- Guarded native SmartSpeaker Play/Pause scene actions and a grouped Playback Switch for direct playback control when explicitly enabled.
- Observation-driven playback feedback, bounded physical-state confirmation and availability recovery.
- A native HomeKit Battery service reporting battery percentage, charging status and low-battery warnings.
- Last-known battery percentage retention during applicable device and connection outages, with safeguards against reporting stale charging information as current.
- Independent internal volume telemetry and capability management, including safeguards against stale observations, unsupported device configurations and physical shutdown transitions.
- Guarded internal MQTT volume publishing infrastructure, with independent capability enforcement, bounded acknowledgement handling and credential authority safeguards.
- Native SmartSpeaker volume scene actions with confirmed hardware feedback and guarded combined volume and playback coordination when explicitly authorised.

Increment 8B.3 has completed guarded playback publishing, authorised command coordination and writable HomeKit playback integration. These controls have been physically commissioned using an isolated Homebridge instance and a trusted internal opt-in.

Increment 8B.4 has completed native Battery integration and physical commissioning. Battery information is visible in Apple Home through the grouped Playback Switch presentation, while compatible third-party HomeKit applications such as Eve can also display Battery information when playback commands are disabled.

Playback and volume commands remain disabled by default. Normal Homebridge construction retains read-only SmartSpeaker behaviour and Battery functionality, and general installation is not yet available.

Increment 8B.5 has completed further HomeKit volume presentation research, physical volume-command investigation and the production volume state, capability and guarded publishing foundations.

Native SmartSpeaker volume scene actions and an optional direct volume slider have been demonstrated in isolated presentation laboratories. Guarded volume commands have also been successfully exercised against a physical Toniebox 2.

Guarded production volume publishing, individual and combined command coordination and native SmartSpeaker volume integration are now implemented. Volume-only scenes and combined volume and Resume Audio scenes have been demonstrated on a physical Toniebox 2 through Apple Home. Physical commissioning remains restricted to Levels 4 and 6 (22% and 40%). Optional direct volume controls, headphone status, sleep timer controls, additional device settings and configurable independent Playback Switch presentation remain under development.

Separately, initial research with Toniebox 2 demonstrated these proof-of-concept capabilities:

- **Playback control:** Play, pause and navigate chapters.
- **Volume control:** Adjust the Toniebox volume remotely.
- **Now playing:** Identify the current Tonie and follow playback progress.
- **Battery monitoring:** View battery level and charging status.
- **Headphone information:** Monitor audio-output status.
- **Sleep timer:** View, set and cancel the bedtime timer.
- **Device settings:** Access supported Toniebox configuration options.

These capabilities were initially demonstrated through a separate proof of concept. Play/Pause functionality, Battery monitoring and native SmartSpeaker volume control have subsequently been integrated into the Homebridge plugin, while the remaining capabilities are still under development.

Which capabilities ultimately appear in Apple Home will depend on the accessory design and what HomeKit can sensibly support.

I would much rather provide a handful of well-designed accessories than force everything into unsuitable HomeKit categories.

## Development Progress

The plugin is being developed in smaller increments, with each stage tested and reviewed before moving on.

### ✅ Increment 1 - Foundation (Complete)

The initial Homebridge platform is now in place.

This includes plugin registration, configuration structure, lifecycle handling and automated testing. At this stage, the platform deliberately remained inactive until the underlying integration was ready.

### ✅ Increment 2 - MQTT Parsing and State Management (Complete)

The first Toniebox-specific components are now implemented.

The plugin can interpret seven documented MQTT state topics and maintain a local device-state model, including playback, battery, volume, headphone information and sleep timer state.

This also includes safeguards for retained MQTT messages, reconnecting sessions and stale device information.

### ✅ Increment 3A - Authentication Client (Complete)

The first part of the Tonies Cloud authentication system is now implemented.

A standalone authentication client supports signing in with account credentials and renewing access through refresh tokens. It includes validation of authentication responses, safe handling of token rotation, request timeouts and cancellation, and safeguards against exposing sensitive information.

At the completion of Increment 3A, this was an independent component, not yet connected to the Homebridge platform. It did not automatically sign in, persist tokens or communicate with a Toniebox.

At the completion of Increment 3A, the project passed **68 automated offline tests**, including 34 new tests covering authentication.

### ✅ Increment 3B - Token Lifecycle Management (Complete)

The second part of the Tonies Cloud authentication system is now implemented.

An account-scoped token manager handles authentication tokens in memory, tracks expiry, and coordinates login and token renewal without unnecessary requests. It supports proactive and on-demand renewal, safe refresh-token rotation, and controlled recovery from temporary connection or authentication failures.

The manager also protects against overlapping authentication requests, stale responses, excessive retries and accidental exposure of sensitive information.

Like Increment 3A, this was initially an independent component, not yet connected to Homebridge. It does not persist authentication tokens across restarts.

The project now passes **140 automated offline tests**, including **72 new tests** covering token lifecycle management.

### ✅ Increment 4A - Stateless REST Discovery Client (Complete)

The first part of household and device discovery is now implemented.

A standalone REST client supports retrieving account information, enumerating households and discovering Tonieboxes. It validates responses defensively, preserves valid devices when other records are malformed, and retains unfamiliar device models, generations and capabilities.

The client also identifies ambiguous device routing information, supports request timeouts and cancellation, and provides privacy-safe error handling.

The REST client itself remains stateless, while the separate Increment 4B runner now combines it with token management. At that stage, neither component was connected to Homebridge; automatic discovery and live connectivity followed in Increment 6C.

At the completion of Increment 4A, the project passed **211 automated offline tests**, including **71 new tests** covering REST discovery.

### ✅ Increment 4B - Token-Managed Discovery Orchestration (Complete)

The second part of household and device discovery is now implemented.

A standalone discovery runner brings together the existing token manager and REST discovery client, allowing account information, households and Tonieboxes to be discovered through a coordinated process.

Each discovery run uses a single access token, retrieves household and device information sequentially, and operates within defined time limits. It also handles temporary connection failures conservatively, respects cloud rate limits, and preserves partial discovery results when enumeration cannot be completed.

Additional safeguards protect against overlapping discovery operations, outdated responses, duplicate device identities and ambiguous routing information. Cancellation and shutdown are handled without allowing previous discovery results to affect a new account session.

Increment 4B delivered an independent discovery runner. Homebridge startup integration and accessory publication followed in later increments.

The project now passes **331 automated offline tests**, including **120 new tests** covering discovery orchestration.

This completes Increment 4, establishing the foundation for account-scoped household and device discovery ahead of live MQTT connectivity.

### ✅ Increment 5A - Guarded MQTT Transport and Subscriptions (Complete)

The first part of live MQTT connectivity is now implemented.

A standalone MQTT v5 transport supports authenticated, secure WebSocket connections to Tonies Cloud and subscribes to the seven documented state topics for each approved Toniebox. It validates connection and subscription acknowledgements before reporting readiness, preserves early messages within defined limits, and handles timeouts, cancellation and cleanup.

Additional safeguards protect against oversized MQTT packets before decoding, excessive payloads and uncontrolled message buffering. Automatic reconnection, resubscription and command publishing remain disabled.

The transport itself remains standalone and is not connected directly to Homebridge or the token manager. Increment 5B now composes it with the token manager, with Homebridge integration subsequently added in Increment 6C.

The project now passes **432 automated offline tests**, including **101 new tests** covering MQTT transport and subscriptions. Testing also passed on Linux across the supported Node.js versions.

**Diagnostic logging and privacy:** The transport avoids exposing sensitive information in normal diagnostic logs. A known limitation in the underlying MQTT library means dynamically enabled low-level packet tracing may include private connection or device information in process logs. Avoid enabling MQTT packet tracing and review logs before sharing them. An upstream improvement is being tracked in [mqtt-packet issue #165](https://github.com/mqttjs/mqtt-packet/issues/165).

### ✅ Increment 5B - Token-Managed MQTT Lifecycle and Reconnection (Complete)

The second part of MQTT connectivity is now implemented.

A standalone MQTT lifecycle component coordinates the existing token manager and guarded MQTT transport. It acquires usable access tokens for each connection attempt and automatically reconnects after temporary failures using bounded backoff and jitter. The original implementation deliberately avoided restarting healthy MQTT connections solely because an access token was renewed.

Subsequent live commissioning demonstrated that Tonies Cloud could reject an established MQTT connection when its original access credential expired. Increment 7A.2 therefore introduced controlled connection replacement when new access credentials are adopted, superseding that earlier behaviour.

The lifecycle also manages MQTT session generations, protects against stale callbacks and messages, and handles cancellation, shutdown and connection failures conservatively. Definitive MQTT authentication refusal requires attention rather than repeatedly retrying rejected credentials.

Increment 5B delivered an independent backend component; Homebridge integration and accessory publication followed in later increments.

The project now passes **571 automated offline tests**, including **139 new tests** covering MQTT lifecycle management and reconnection. Validation also passed on Linux across the supported Node.js versions and minimum runtimes.

This completes Increment 5, providing the foundation for reliable MQTT connectivity ahead of backend integration.

### ✅ Increment 6A - Device Routing and State Integration (Complete)

The first part of backend integration is now implemented.

A standalone routing and compatibility layer determines which discovered Tonieboxes are eligible for MQTT connectivity. The initial compatibility profile supports Toniebox 2 based on the documented reference-device evidence, while Toniebox Classic and Lite remain unverified and require explicit experimental authorisation before testing.

Route approval validates account identity, household association, device identifiers, MAC addresses and compatibility evidence. Experimental devices are isolated from established production routing to avoid compromising known-good connections.

Route reconciliation also protects existing connections against temporary discovery failures and incomplete metadata. Previously approved devices can retain last-known routing authority when there is no confirmed reason to disconnect them, while explicit restrictions, account invalidation, identity conflicts and authoritative device absence remain effective.

A separate backend-state adapter integrates MQTT lifecycle events with the existing device-state model. It protects against stale sessions and callbacks, preserves valid state across reconnects, and exposes connection and attention-required status for future backend coordination.

Increment 6A delivered standalone components without Homebridge startup or accessory ownership.

The project now passes **775 automated offline tests**, including **204 new tests** covering device routing, compatibility, reconciliation and backend-state integration. Validation also passed on Linux across the supported Node.js versions and minimum runtimes.

Increment 6B subsequently connected these components through an account coordinator, followed by Homebridge platform integration in Increment 6C.

### ✅ Increment 6B - Account Coordination and Lifecycle Management (Complete)

The second part of backend integration is now implemented.

A standalone account coordinator brings together the existing authentication, discovery, routing, MQTT lifecycle and device-state components. It manages account credentials, coordinates discovery and controls authorised MQTT connections without duplicating the responsibilities of the underlying components.

Account-context isolation protects against outdated discovery results, stale MQTT callbacks and credential changes. Previously authorised production connections can remain operational during temporary discovery failures, while confirmed account, routing and compatibility changes invalidate obsolete authority.

The coordinator also preserves cloud rate-limit cooldowns across context replacements and avoids unnecessary MQTT restarts when device routing remains unchanged.

Experimental Toniebox models are managed through separate connections and state adapters, isolated from production devices. A conservative limit of four experimental connections per account prevents uncontrolled resource consumption without arbitrarily selecting devices from an oversized set.

Privacy-safe diagnostics expose connection status, discovery health and conditions requiring attention without revealing account credentials, tokens or private device identifiers.

The coordinator remains independent of Homebridge. Increment 6B itself implemented neither HomeKit accessories nor device commands; the platform subsequently took responsibility for requesting startup discovery.

The project now passes **827 automated offline tests**, including **52 new tests** covering account coordination, credential transitions, discovery recovery, routing lifecycle management and experimental isolation. Validation also passed on Linux across the supported Node.js versions and minimum runtimes.

This completes Increment 6B. Increment 6C subsequently connected the standalone backend to Homebridge, including configuration, startup and shutdown handling.

### ✅ Increment 6C - Homebridge Platform Integration (Complete)

The final part of backend integration is now implemented.

The existing Toniebox account coordinator is now connected to the Homebridge platform lifecycle. The plugin can accept configured Tonies account credentials, initialise the backend after Homebridge finishes launching, and automatically begin device discovery and authorised MQTT connectivity.

Startup remains non-blocking, allowing Homebridge to operate normally while authentication and discovery take place. Missing or invalid credentials leave the backend safely inactive without attempting network communication.

A dedicated platform runtime manages discovery recovery using the coordinator's sanitised recovery advice. Temporary failures are retried using bounded backoff, jitter and existing cloud rate-limit protections. Successful discovery ends the recovery sequence without introducing continuous REST polling.

The integration also provides controlled shutdown, cancellation and protection against stale callbacks or asynchronous operations continuing after the backend has stopped.

Privacy-safe operational logging reports discovery progress, connection status and conditions requiring attention. Production and experimental connectivity are reported independently to avoid misrepresenting healthy connections.

Increment 6C left existing HomeKit accessory behaviour unchanged; it did not create accessories, expose HomeKit controls or publish device commands.

The project now passes **928 automated offline tests**, including **101 new tests across Increment 6C** covering discovery recovery, Homebridge startup, configuration validation, lifecycle management, cancellation, diagnostics and shutdown. Validation also passed on Linux across the supported Node.js versions and minimum runtimes.

This completes Increment 6, establishing the Homebridge backend integration required for future HomeKit accessories and device controls.

Live Tonies Cloud connectivity was subsequently validated through Increment 7A. Further reliability testing and HomeKit accessory development remain necessary before the plugin is suitable for beta use.

### ✅ Increment 7A.1 - Opt-in Commissioning Diagnostics (Complete)

The first part of live backend commissioning introduced a passive, opt-in diagnostic observer for validating the existing integration against real Tonies Cloud connections.

The observer provides privacy-safe summaries of account discovery, household and device coverage, routing eligibility, MQTT session establishments and device-state processing. It distinguishes production and experimental connections, accepted and rejected messages, retained and live updates, and coverage across the seven supported MQTT state categories.

Diagnostic observations are bounded and protected against stale account contexts, expired sessions and observer failures. They do not introduce additional cloud requests, MQTT subscriptions or device commands.

Commissioning diagnostics are disabled in the committed source through `COMMISSIONING_BUILD = false` and can only be enabled in a separately prepared commissioning build.

Increment 7A.1 passed automated offline validation and enabled the first controlled Raspberry Pi commissioning runs.

Those initial live tests successfully established Tonies Cloud connectivity but revealed a reproducible MQTT authentication failure approximately five minutes after connection establishment. Further investigation showed that access credentials were being renewed while the existing MQTT connection continued using its original authentication credentials.

This finding led directly to Increment 7A.2.

### ✅ Increment 7A.2 - MQTT Credential Renewal and Recovery (Complete)

The second part of live backend commissioning addresses the MQTT authentication lifecycle issue identified during Increment 7A.1.

The token manager now tracks revisions of adopted access credentials and provides controlled notifications when credentials change. The MQTT lifecycle uses these revisions to replace established connections proactively, allowing a new connection to authenticate using the updated credential before the previous credential expires.

Connection replacement preserves existing account ownership and authorised device routing while protecting against stale callbacks, obsolete session authority, overlapping connection attempts and reuse of rejected credentials.

The implementation also introduces revision-gated recovery for qualifying broker authentication failures, including post-ready MQTT DISCONNECT reason code 135. Recovery is constrained by existing authentication, retry, cooldown and terminal-attention safeguards rather than repeatedly reconnecting with credentials already known to have been refused.

Additional privacy-safe commissioning observations distinguish credential renewal, proactive connection replacement and recovery activity without exposing authentication tokens or private device identifiers.

#### Live Raspberry Pi commissioning

On 6 November 2026, Increment 7A.2 was tested against the real Tonies Cloud service using an isolated Homebridge instance on a Raspberry Pi running Node.js 24.22.2.

The approximately 30-minute commissioning run recorded:

- **8 successfully established production MQTT sessions.**
- **7 consecutive successful credential-driven connection replacements.**
- **8 access-credential adoption/change observations**, including the initial credential adoption.
- **0 observed lifecycle retry events.**
- **0 terminal authentication attention events.**
- **0 error or warning keyword matches** in the final log screening.

Every observed proactive replacement progressed through connection establishment to MQTT readiness.

The commissioning process exited, its dedicated Homebridge port was released, and the existing production Homebridge service remained active.

The original approximately five-minute authentication failure did not recur during this test.

This satisfies the primary live credential-rotation commissioning objective. It does not establish indefinite reliability or complete coverage of all failure scenarios.

In particular, reactive recovery from broker DISCONNECT reason code 135 has automated offline test coverage but has not been exercised against the live broker. Multi-day unattended stability also remains to be validated.

#### Validation

Increment 7A.2 passed **1,028 automated offline tests** on Windows and Raspberry Pi Linux.

TypeScript type-checking, ESLint and the production build also passed.

GitHub Actions validation completed successfully on:

- Node.js 22.x
- Node.js 24.x
- Minimum supported Node.js 22.10.0
- Minimum supported Node.js 24.0.0

The automated tests use controlled offline fixtures and mocked dependencies. The separate Raspberry Pi commissioning run provides real-world connectivity evidence.

Commissioning diagnostics remain disabled in committed source. At the completion of Increment 7A, the plugin did not create HomeKit accessories or publish device commands.

This completes Increment 7A, establishing a live-validated backend foundation for future HomeKit accessory development.

### ✅ Increment 8A - HomeKit Presentation Research (Complete)

The first stage of HomeKit accessory development is now complete.

Nine isolated synthetic scenarios were developed to investigate how Toniebox functionality could be represented in Apple Home, including speaker presentation, playback control, volume adjustment and battery reporting.

Manual testing with Apple Home, Siri and Eve revealed an important distinction between HomeKit's supported characteristics and the controls Apple's Home app actually exposes. For example, an externally published SmartSpeaker provides a recognisable speaker identity and playback status, but Apple's Home app does not expose usable direct native playback or volume controls. Native playback and volume commands can nevertheless be issued through supported HomeKit scene actions, while a dedicated Playback Switch offers practical direct Play/Pause control in Apple Home and through Siri.

The research established the initial presentation direction:

- **SmartSpeaker:** Speaker identity, playback feedback and native playback and volume scene actions.
- **Playback Switch:** Direct Play/Pause control through Apple Home and Siri.
- **Linked Battery:** Battery level and charging telemetry using genuine device state.

A separate Lightbulb-based volume slider remains a possible future enhancement, **opt-in and disabled by default**, for users who want direct volume adjustment in Apple Home. The regular Speaker was not selected because Apple Home did not expose its volume controls. A combined Speaker/SmartSpeaker arrangement was considered but not tested, as its expected benefit would require a third-party HomeKit app and introduce additional complexity.

The isolated presentation fixture passed **122 automated offline tests**. Findings from the nine scenarios and their limitations are documented in the [HomeKit Presentation Research](experiments/homekit-presentation/FINDINGS.md), separately from the synthetic [fixture and test procedures](experiments/homekit-presentation/README.md).

This completes the presentation research stage, not production HomeKit integration. Increment 8B.1 subsequently established the backend-to-HomeKit contract, Increment 8B.2 introduced the first read-only production accessory, Increment 8B.3C completed guarded playback-control integration, and Increment 8B.4 completed native Battery integration. Other controls and additional services explored here remain planned functionality.

### ✅ Increment 8B.1 - Production HomeKit Integration Contract (Complete)

The first stage of production HomeKit integration is now complete.

The account coordinator now provides a read-only inventory of authorised production Tonieboxes and event-driven notifications for device, routing and connection-state changes.

The integration preserves existing account and MQTT session authority, distinguishes current from last-known routing information, and prevents stale or revoked connections from supplying authoritative updates. Experimental devices remain isolated from production HomeKit presentation.

Increment 8B.1 passed **1,181 automated offline tests**, including **31 new regression tests**. Validation also passed across the supported Node.js 22 and 24 runtimes.

Increment 8B.1 established the interface without publishing accessories or providing physical-device controls. Increment 8B.2 subsequently uses that contract for read-only SmartSpeaker presentation.

### ✅ Increment 8B.2 - External SmartSpeaker Lifecycle and Read-Only Presentation (Complete)

The first production HomeKit accessory is implemented: an externally published, read-only SmartSpeaker for authorised production Tonieboxes. Stable identities use verified account identity and normalised device MAC information, independently of display names. Experimental devices are excluded.

Playing, Paused and confirmed empty playback (Stopped) are presented through HomeKit. Usable current-session retained MQTT evidence, accompanied by connected-online evidence, can initialise and recover playback without another physical interaction. Live observations take precedence over delayed retained history within the same session, and stale sessions cannot restore authority. Retained snapshots remain cloud observations, not proof of liveness.

Physical offline or sustained uncertainty produces UNKNOWN/unavailable playback state rather than fabricated Paused state. A cancellable ten-second grace period preserves the last confirmed presentation during brief transport interruptions. Revocation, shutdown and late callbacks remain guarded; pairing identity is preserved for the same verified account and device. Writable commands, a Playback Switch, battery presentation, volume and other controls remain outside this increment.

**Automated validation:** For implementation commit `16919285f7fb82a2ae208d0fe8b07df3454a58af`, [Validate run #92](https://github.com/mitch7391/homebridge-toniebox/actions/runs/44049453142) passed **1,257 tests in each of four jobs**: Node.js 22.x and 24.x also passed build, typecheck and lint; minimum Node.js 22.10.0 and 24.0.0 passed compiled-output tests. No failures, cancellations, skips or TODOs were reported. Independent final review found no blocking correctness defects.

**Physical commissioning:** The maintainer successfully paired a real Toniebox 2 as an external SmartSpeaker in Apple Home using an isolated Raspberry Pi Homebridge instance. Playing recovered after restart in approximately four seconds; Paused recovered in approximately 2–4 seconds after playback changed while Homebridge was stopped. Live playback changes appeared within approximately two seconds, and figurine removal correctly displayed Stopped. Repeated isolated restarts preserved pairing, and production Homebridge remained unaffected.

Eleven approximately four-minute connection cycles were originally observed, each followed by connection establishment about two seconds later, without retry or attention-required notifications. A subsequent [MQTT logging refinement (PR #18)](https://github.com/mitch7391/homebridge-toniebox/pull/18) corrected the misclassification of healthy proactive credential replacements as connection interruptions. Physical commissioning on 18 November 2026 confirmed three consecutive successful credential replacements, each completing in approximately two seconds. Routine replacements now produce DEBUG diagnostics rather than misleading WARN and repeated INFO messages.

An additional startup observation remains under investigation: when powering on a previously offline Toniebox, physical playback began after approximately four seconds, while Apple Home reported Playing approximately 20–23 seconds after power-on. Restarting the Home app early did not shorten this delay. Once the Toniebox was online, playback changes continued to update within approximately two seconds. The cause of the startup reporting delay has not yet been established.

These are maintainer observations, not CI results or exhaustive physical offline/prolonged-outage testing. Apple Home's display of UNKNOWN may vary. [PR #17](https://github.com/mitch7391/homebridge-toniebox/pull/17) records the fuller commissioning evidence and limitations. General installation and release remain unavailable.

### ✅ Increment 8B.3A - Guarded MQTT Playback Publishing (Complete)

The first stage of production playback-control development is now implemented.

The existing MQTT v5 transport supports guarded publishing of the physically researched Play/Resume and Pause commands. It constructs fixed Toniebox playback-command topics and payloads internally, uses QoS 1 without retained publishing, and requires explicit route-level permission. Command publishing is disabled by default.

Publishing is limited to an established, ready connection and one outstanding operation per transport. A three-second acknowledgement deadline, cancellation, connection-closure handling and reentrancy protections prevent abandoned or outdated operations from remaining active.

MQTT v5 PUBACK handling correlates outgoing publications with their actual broker acknowledgements, including rejection and reason code 16 (No matching subscribers). A successful MQTT.js publish callback alone is not treated as sufficient acknowledgement. Results and diagnostics avoid exposing credentials, private device identifiers, topics or command payloads.

A broker acknowledgement does not prove that the Toniebox executed the requested action. Cancellation cannot retract an already transmitted command, and MQTT QoS 1 does not guarantee exactly-once physical execution. Broker-side delayed delivery and MQTT v5 message expiry remain considerations before physical command commissioning.

**Validation:** The final implementation passed **166 focused MQTT transport tests** and **1,335 automated offline tests** overall, together with ESLint, TypeScript typechecking and the production build. [GitHub Actions validation](https://github.com/mitch7391/homebridge-toniebox/actions/runs/45369353122) passed all four jobs across Node.js 22.x, 24.x and both minimum supported runtimes. The implementation also completed independent static review without identified blocking defects.

The changes are limited to the MQTT transport, its public types and transport regression tests. Existing receive-only subscriptions, authentication, connection lifecycle, account coordination and HomeKit behaviour remain unchanged.

This increment provides transport infrastructure only. No playback commands have been sent to the physical Toniebox using this implementation. Increment 8B.3B will introduce authorised command coordination and fresh physical-state confirmation, followed by writable HomeKit controls in Increment 8B.3C.

### ✅ Increment 8B.3B - Authorised Playback Command Coordination and Physical-State Confirmation (Complete)

The second stage of production playback-control development is now implemented.

The guarded MQTT publishing transport is connected to the MQTT lifecycle and account coordinator through a trusted internal `enablePlaybackCommands: true` opt-in. Normal Homebridge construction does not enable this option, so production operation remains read-only.

The coordinator authorises Play/Pause requests using exact account UUID, route ID and MAC address identity. Commands require current production Toniebox 2 routing authority, a ready MQTT session, connected-online evidence and usable playback state. Experimental devices, last-known routing authority, unsupported models and unknown, empty or inactive playback states cannot authorise commands.

An already-satisfied request can complete without publishing when authoritative current-session live playback state matches the requested action. Otherwise, confirmation requires both a positive MQTT broker acknowledgement and fresh, accepted, non-retained playback-state evidence showing the requested Playing or Paused state. Retained, duplicate, rejected, stale-session and unrelated observations cannot confirm execution. Matching evidence received before PUBACK can be held provisionally, but evidence from before dispatch is not accepted.

A single five-second overall deadline covers publishing and physical-state confirmation, while the transport retains its three-second PUBACK deadline. Only one command per device may remain pending, with no queuing, automatic retry or replay. Requests are cancelled when account, routing or session authority is lost, including credential replacement and shutdown. Failures distinguish commands definitely not dispatched from those with uncertain physical outcomes.

**Validation:** The implementation passed **199 focused MQTT lifecycle tests**, **194 focused account coordinator tests** and **1,394 automated offline tests** overall. ESLint, TypeScript typechecking and the production build passed. [GitHub Actions validation](https://github.com/mitch7391/homebridge-toniebox/actions/runs/45609290976) passed all four jobs across Node.js 22.x, 24.x and both minimum supported runtimes. Independent static review found no blocking correctness defects.

Changes are limited to lifecycle and coordinator implementation, their interfaces and regression tests. The MQTT transport, HomeKit presentation, configuration and dependencies remain unchanged. No physical playback commands were commissioned. Broker-side delayed delivery and MQTT v5 message expiry remain open considerations before live command testing.

Increment 8B.3C subsequently introduced writable HomeKit playback actions and a dedicated Playback Switch using this authorised command path, followed by physical commissioning.

### ✅ Increment 8B.3C - Writable SmartSpeaker Playback Actions and Playback Switch (Complete)

The final stage of guarded playback-control integration is now implemented and physically commissioned.

The external SmartSpeaker supports native HomeKit Play and Pause actions through TargetMediaState. A grouped Playback Switch provides practical direct Play/Pause control in Apple Home. Both control surfaces share the existing authorised command coordinator and per-device pending-operation ownership.

Successful command completion requires authoritative physical-state confirmation or an already-satisfied coordinator result. Commands remain protected against conflicting requests, stale observations, authority loss and shutdown, without introducing command queuing, automatic retries, replay or optimistic physical-state reporting.

#### Commissioning findings and corrections

Physical commissioning identified several differences between backend playback state, command acknowledgement handling and presentation in Apple Home.

**Empty playback and recovery notifications**

Confirmed empty playback now presents the Playback Switch as Off without granting command authority. Explicit recovery notifications restore HomeKit feedback following unavailable states, including recovery to the same characteristic value.

**MQTT acknowledgement handling**

An MQTT acknowledgement correction accepts PUBACK reason code `0x10` (No matching subscribers) as successful broker acknowledgement rather than a publication failure. Fresh physical-state confirmation remains necessary.

This resolved the momentary Playback Switch feedback reversal observed during successful physical commands. Broker acknowledgement alone is never treated as proof that the Toniebox executed the requested action.

**Availability and recovery**

Verified physical offline state now presents the Playback Switch as Off, while commands remain unavailable.

Independent, bounded presentation memory provides a five-second Switch wake grace and a ten-second transport recovery grace for the writable control surfaces. Repeated reads, session replacement and repeated interruptions cannot extend an existing grace deadline.

Cold-start uncertainty and revoked authority remain unavailable rather than fabricating confirmed state. The existing CurrentMediaState projection is preserved, and TargetMediaState recovery notifications explicitly restore characteristic feedback following unavailable states.

The presentation grace periods do not grant command authority or determine how quickly Tonies Cloud reports a physical device state change.

**Empty playback command rejection**

Playback requests without a Tonie present were physically validated as safely rejected, preserving the existing coordinator admission requirements.

#### Validation

The final production implementation, qualified at commit `88663f8`, passed:

- **1,533 automated offline tests**, with no failures, cancellations, skips or TODOs.
- TypeScript compilation, typechecking and ESLint with zero warnings.
- Independent implementation review.
- [GitHub Actions validation](https://github.com/mitch7391/homebridge-toniebox/actions/runs/48061007177) across Node.js 22.x, 24.x and both minimum supported runtimes.
- Exact verification of all 78 compiled production artifacts against the qualified candidate.

#### Physical commissioning

Final production commissioning on 9 December 2026 used an isolated Raspberry Pi Homebridge instance with Node.js 24.22.2 and Homebridge 2.4.0.

The maintainer successfully verified:

- Grouped SmartSpeaker and Playback Switch publication and pairing.
- Local SmartSpeaker and Playback Switch commands.
- Bidirectional playback control and feedback synchronisation.
- Physical playback feedback and Tonie removal.
- Rejection of empty playback commands.
- Physical offline feedback and wake recovery.
- Remote Playback Switch operation.
- Graceful Homebridge restart, backend reconnection and recovery using the existing Apple Home pairing.

Native SmartSpeaker Play and Pause scenes were also physically validated during earlier commissioning. Additional instrumented scene validation and exhaustive physical timeout scenarios were not repeated, with acceptance based on the existing physical evidence and automated regression coverage. Not every originally proposed Siri or automation-preservation scenario was separately verified.

Production Homebridge remained unaffected throughout commissioning. The compiled production implementation remained unchanged, with command activation supplied through a separate trusted registration adapter.

#### Known limitations and deferred work

**Remote SmartSpeaker feedback**

Remote SmartSpeaker feedback can display incorrectly after reopening Apple Home remotely, including showing Not Playing while the Toniebox is physically playing.

This behaviour was independently reproduced outside the Toniebox plugin, including standalone HAP-NodeJS implementations, and was reported in [HAP-NodeJS issue #1183](https://github.com/homebridge/hap-nodejs/issues/1183).

Subsequent native HAP-NodeJS diagnostics confirmed that all six characteristic reads during a reproduced remote presentation failure returned the correct Playing state to the Apple TV Home hub. No playback commands or simulated state transitions occurred during the captured diagnostic window.

On 12 December 2026, the HAP-NodeJS maintainer confirmed that the correct characteristic value was being returned to the Home hub and concluded that the incorrect remote presentation occurs on Apple's side. The issue was closed, with further reporting through Apple's Feedback Assistant recommended.

The precise cause within Apple's HomeKit implementation remains unknown.

Remote Playback Switch operation was successfully commissioned and provides an alternative control surface.

**Physical offline reporting latency**

Physical offline reporting latency varied between approximately four seconds, 15-20 seconds and an initial delay of several minutes. Autonomous recovery was confirmed, but the precise source of the delay remains unverified.

No corresponding backend or presentation warnings were recorded. Production logs do not record individual device-state transitions, so the absence of warnings does not establish where the delay occurred.

**Accessory topology**

Grouped and independent Playback Switch topologies were investigated during commissioning. The remote SmartSpeaker feedback issue occurred with both arrangements.

The original grouped production topology is retained, with configurable independent Switch presentation deferred to a subsequent increment.

**MQTT diagnostic logging**

The MQTT debug-logging privacy limitation remains tracked in [mqtt-packet issue #165](https://github.com/mqttjs/mqtt-packet/issues/165). Avoid enabling low-level MQTT packet tracing and review diagnostic logs before sharing them.

#### Completion and production boundaries

Playback commands remain disabled by default in normal Homebridge construction. Both the coordinator and HomeKit presentation require explicit trusted construction opt-in.

No user-facing command enablement option or general installation release is introduced by this increment.

[PR #22](https://github.com/mitch7391/homebridge-toniebox/pull/22) records the detailed implementation, commissioning investigations, qualification evidence and final acceptance.

This completes Increment 8B.3. Broader HomeKit functionality, configuration and long-term reliability qualification remain outstanding.

### ✅ Increment 8B.4A - Battery Presentation Research (Complete)

The first stage of native Battery integration investigated how battery information could be presented alongside the existing SmartSpeaker and Playback Switch without introducing unnecessary accessories or changing the established accessory identity.

An isolated presentation laboratory evaluated native HomeKit Battery service behaviour in Apple Home and Eve.

The selected presentation retains the existing grouped SmartSpeaker and Playback Switch, with a dedicated Battery service explicitly linked to the Playback Switch when available.

The laboratory confirmed that Apple Home can display battery percentage, charging information and low-battery warnings through this grouped presentation. Battery information is presented through the accessory's details and status rather than as an additional standalone accessory tile.

When the Playback Switch is absent, Apple Home may not visibly expose the Battery service through the standalone SmartSpeaker presentation. This was accepted as a presentation limitation rather than a reason to introduce an artificial Switch or separate Battery accessory.

The selected design preserves the existing accessory identity and provides the foundation for production Battery integration.

### ✅ Increment 8B.4B - Battery Implementation Assessment (Complete)

The second stage of Battery integration assessed the existing MQTT telemetry pipeline, device-state model, account coordinator and HomeKit presentation architecture.

The assessment established that the existing battery telemetry pipeline could be reused without introducing additional MQTT subscriptions, cloud requests, polling, connections or a separate Battery state cache.

The agreed implementation distinguishes between last-known battery percentage and authoritative current charging status:

- Battery percentage is derived from valid device telemetry and rounded to a HomeKit-compatible integer.
- Low-battery status is derived from the displayed percentage using an initial threshold of 20%.
- Last-known battery percentage and its derived low-battery status may remain available during applicable transport interruptions or physical device outages.
- Charging status requires qualifying live telemetry and current device, connection and inventory authority.
- Retained or stale charging observations cannot independently establish current charging status.
- Battery functionality remains independent of playback command enablement.

The assessment also identified the need to preserve live-over-retained battery telemetry precedence and independently handle Battery characteristic availability and recovery.

This established the implementation and regression-testing boundaries for Increment 8B.4C without introducing production source changes during the assessment.

### ✅ Increment 8B.4C - Native Battery Service Implementation and Commissioning (Complete)

Native Battery integration is now implemented and physically commissioned.

The existing Toniebox accessory exposes a dedicated, read-only HomeKit Battery service containing BatteryLevel, ChargingState and StatusLowBattery. The service is linked to the grouped Playback Switch when playback commands are enabled and remains registered when playback commands are disabled.

Existing accessory UUIDs, SmartSpeaker presentation, playback command authority and device routing safeguards are preserved.

#### Battery telemetry and authority

Battery percentage is validated as a finite value between 0% and 100%, inclusive, and rounded to the nearest integer for HomeKit presentation.

Low-battery status is derived from the displayed battery percentage, with the warning activated at or below 20%. The threshold is an initial plugin policy and has not been independently established as identical to the Tonies app's own low-battery threshold.

Last-known valid battery percentage and its derived low-battery status are retained during applicable device and transport outages while eligible accessory ownership remains established.

Charging status is treated differently because a previously reported charging state does not establish whether the device is currently connected to a charger.

Current charging authority requires qualifying live battery telemetry, current inventory authority, a connected MQTT session and suitable current-session online evidence. Retained snapshots, obsolete sessions and telemetry received without the required authority cannot establish or restore current charging status.

Physical offline transitions, transport session changes and inventory authority loss invalidate current charging authority. Recovery requires new qualifying live telemetry rather than reusing stale charging evidence.

Missing or invalid characteristic values are reported as unavailable rather than fabricated battery levels or charging states.

Battery characteristic availability and recovery are handled independently, including recovery to the same previously reported value. Battery notification failures are isolated from sibling Battery characteristics, playback presentation and pending playback commands.

#### Independent review and corrections

The initial implementation underwent independent source-level review, followed by corrective Increment 8B.4C-R1.

The corrective work addressed degraded inventory charging authority, isolated Battery characteristic notification failures from existing playback functionality, and strengthened same-value recovery regression coverage.

All identified engineering, testing and evidence findings were closed before final acceptance.

No additional polling, MQTT subscriptions, connections, command pathways, dependency changes or configuration options were introduced.

#### Validation

The final production implementation, qualified at commit `e8185f8`, passed:

- **599 focused regression tests**.
- **1,582 automated offline tests** overall, with no failures, cancellations, skips or TODOs.
- **49 additional regression tests** relative to the accepted 1,533-test baseline.
- TypeScript compilation, typechecking and ESLint with zero warnings.
- Independent source and qualification evidence review.
- [GitHub Actions validation](https://github.com/mitch7391/homebridge-toniebox/actions/runs/48977257930) across Node.js 22.x, 24.x and both minimum supported runtimes.
- [Post-merge GitHub Actions validation](https://github.com/mitch7391/homebridge-toniebox/actions/runs/49046328237) across all four validation jobs.

The regression coverage includes battery percentage validation, low-battery threshold boundaries, retained telemetry handling, charging authority loss and recovery, account inventory transitions, characteristic fault isolation and preservation of existing playback functionality.

#### Physical commissioning

Physical commissioning on 12–13 December 2026 used isolated Raspberry Pi Homebridge deployments with Node.js 24.22.2, Homebridge 2.4.0 and HAP-NodeJS 2.2.2.

The commands-enabled configuration successfully demonstrated:

- Upgrade of the existing paired Toniebox accessory without re-pairing.
- Native Battery information in Apple Home.
- Battery percentage agreement with the Tonies app.
- Charging and discharging indications following physical charger connection and disconnection.
- Natural low-battery warning activation at 20%.
- Automatic low-battery warning clearance when the percentage increased above 20%.
- Last-known battery information retention during physical offline operation and recovery after waking the Toniebox.
- Existing SmartSpeaker and Playback Switch command and feedback functionality.

Charging-state changes were observed to update almost immediately during physical charger transitions.

The low-battery threshold was exercised naturally using the physical Toniebox rather than injected telemetry.

A separate commands-disabled deployment used the unmodified production entry point. The existing SmartSpeaker remained functional, the optional Playback Switch was correctly absent, and the Battery service remained accessible in Eve. Connecting the charger produced the expected charging indication in Eve.

Production Homebridge remained unaffected throughout commissioning.

#### Known limitations and commissioning observations

**Apple Home Battery presentation**

Apple Home does not visibly expose Battery information through the standalone SmartSpeaker presentation when playback commands are disabled.

The native Battery service remains present and functional, as independently observed through Eve. No artificial Switch or separate accessory is introduced solely to work around Apple's presentation behaviour.

When playback commands are enabled, the grouped Playback Switch provides access to native Battery information in Apple Home.

**Charging indication visibility**

Apple Home occasionally omitted the charging indication during physical commissioning, although explicit charging and non-charging indications were both observed.

The exact cause of the intermittent omission has not been established. The implementation intentionally distinguishes unavailable charging information from an authoritative non-charging state.

Physical offline behaviour was accepted through maintainer observations rather than direct capture of offline HAP characteristic responses. Commands-disabled battery percentage parity and explicit discharging presentation were not separately recorded.

**Intermittent Playback Switch presentation**

An intermittent discrepancy was observed between the Playback Switch tile and its detailed control screen in Apple Home.

The discrepancy could not be reproduced after restarting Apple Home, and subsequent physical playback regression testing passed.

No implementation defect has been established for this observation.

**Laboratory accessory recovery**

An unexpected accessory recovery issue occurred when restoring the commands-enabled laboratory deployment for extended soak testing.

Investigation identified that copying older pairing storage had regressed the HAP configuration version from 4 to 3, despite preserving the existing pairing credentials.

Recovery was achieved by carrying forward the latest paired storage, allowing HAP to advance the configuration version naturally from 4 to 5.

The existing SmartSpeaker, Playback Switch and Battery information recovered successfully without re-pairing, manual HAP storage modification or plugin implementation changes.

This was resolved as a laboratory deployment procedure issue.

#### Completion and production boundaries

Battery telemetry remains read-only and is available independently of playback command enablement.

Playback commands remain disabled by default in normal Homebridge construction, with no user-facing enablement option introduced.

[PR #23](https://github.com/mitch7391/homebridge-toniebox/pull/23) records the detailed implementation, corrective review, validation, physical commissioning and laboratory recovery investigation.

This completes Increment 8B.4.

An isolated commands-enabled Raspberry Pi deployment was retained for extended soak testing during normal household use following completion of Increment 8B.4.

This deployment was subsequently superseded by the qualified Increment 8B.5C.1 implementation, with the previous environment preserved as a rollback baseline.

Long-term reliability qualification remains ongoing and has not yet been established by the completed commissioning tests.

Broader HomeKit functionality, configuration and general installation remain under development.

### ✅ Increment 8B.5A.1 - Volume Presentation Research (Complete)

The first stage of volume-control development investigated how Toniebox volume could be presented and controlled through HomeKit while preserving the existing SmartSpeaker, Playback Switch and Battery integration.

An isolated presentation laboratory confirmed that native SmartSpeaker volume actions can be configured through Apple Home scenes, although Apple Home does not provide a directly accessible native volume slider for this accessory type.

An optional Lightbulb-based volume slider was also successfully demonstrated, providing practical direct volume adjustment in Apple Home.

The selected presentation direction includes:

- Native SmartSpeaker volume actions for HomeKit scenes.
- An optional direct volume slider, disabled by default.
- Independently configurable grouped or separate presentation of the Playback Switch and volume slider.
- Shared device state and command coordination across all enabled control surfaces.
- Preservation of existing accessory identities and Battery integration wherever applicable.

The optional slider introduces a HomeKit presentation limitation: broad lighting commands or scenes may also target its Brightness characteristic. This will require appropriate configuration guidance.

This research established the intended presentation architecture without introducing production volume controls or publishing volume commands to a physical Toniebox.

### ✅ Increment 8B.5A.2 - Physical Volume Telemetry and Command Research (Complete)

The second stage of volume-control development investigated the actual Toniebox 2 volume telemetry, supported volume levels, audio-output state and physical command behaviour.

Passive MQTT observation established the following normal-speaker volume mapping:

| Toniebox volume level | Reported volume |
|---|---:|
| 1 | 6% |
| 2 | 8% |
| 3 | 14% |
| 4 | 22% |
| 5 | 30% |
| 6 | 40% |
| 7 | 50% |
| 8 | 60% |
| 9 | 70% |
| 10 | 80% |
| 11 | 90% |
| 12 | 100% |

These values represent the observed normal-speaker telemetry mapping. They do not independently establish acoustic output levels or the behaviour of every device volume-limit configuration.

The research also identified important distinctions between retained and live volume telemetry, speaker and headphone output, physical shutdown transitions and MQTT credential-driven connection replacement.

#### Guarded physical volume commands

A separate, isolated commissioning implementation exercised guarded MQTT volume commands against the physical Toniebox 2.

Five physical volume commands were successfully confirmed at levels 4 and 6, using both positive broker acknowledgement and fresh matching device telemetry.

The confirmed commands completed in approximately 780 milliseconds on average under the observed commissioning conditions.

Volume adjustment was successfully demonstrated during playing and paused operation, as well as with no Tonie physically attached. The command-time playback state for the empty-device observation was not independently established.

The commissioning implementation also exercised conservative command admission, already-satisfied requests, unavailable state handling and MQTT session recovery.

No automatic command retries or replay were introduced, and the Toniebox's configured volume limits were not modified.

#### Qualification boundaries

All twelve normal-speaker volume levels have been observed through telemetry. However, the guarded physical command commissioning exercised only levels 4 and 6.

The remaining outgoing volume levels, alternative audio-output configurations and broader command interactions require further qualification.

The physical commissioning implementation was deliberately isolated from the production Homebridge plugin. Its successful operation establishes the feasibility of guarded volume control, rather than completion of the production implementation.

### ✅ Increment 8B.5B - Production Volume Architecture and Implementation Assessment (Complete)

The production volume architecture has now been assessed and established using the findings from the presentation laboratory and physical Toniebox commissioning.

The agreed design separates volume telemetry, device capability qualification, command authorisation, MQTT publishing, physical-state confirmation and HomeKit presentation.

This separation allows volume functionality to reuse the existing backend and accessory architecture without introducing unnecessary MQTT subscriptions, cloud polling, independent device connections or duplicated state management.

The production design includes:

- Independent volume capability qualification rather than assuming that playback command support also establishes volume command support.
- Conservative handling of retained, stale, incomplete and malformed volume observations.
- Explicit protection against reusing obsolete volume authority following physical shutdown or connection replacement.
- Guarded volume publishing with bounded command deadlines and fresh physical-state confirmation.
- Shared command coordination across native SmartSpeaker actions and optional direct controls.
- Deterministic conversion between HomeKit percentages and supported Toniebox volume levels.
- Conservative coordination of combined playback and volume requests.
- Preservation of existing Playback and Battery functionality.

The selected volume conversion policy maps requested HomeKit percentages to the highest supported normal-speaker volume level that does not exceed the requested percentage.

For example, a request for 25% selects Toniebox volume level 4, corresponding to the observed 22% volume value.

Requests below the minimum supported volume of 6% will be rejected rather than interpreted as mute, shutdown or another unsupported device operation.

The implementation will distinguish requested volume, selected device level and actual reported volume rather than presenting an unconfirmed requested value as physical device state.

The architecture also establishes progressive physical qualification requirements before broader volume command availability.

This assessment introduced no production implementation changes.

### ✅ Increment 8B.5C.1 - Volume State and Capability Authority (Complete)

The first stage of production volume implementation is now complete.

The existing Toniebox state model, backend-state adapter, routing policy and account coordinator now provide independent volume telemetry and capability authority.

This establishes the internal foundation required for guarded volume commands without introducing a new command publication pathway or HomeKit volume controls.

#### Volume telemetry and authority

The implementation distinguishes between volume telemetry suitable for presentation and stronger evidence suitable for future command admission, suppression and physical-state confirmation.

Volume observations are evaluated using current device ownership, MQTT session authority, audio-output state and ordered observation evidence.

Additional safeguards address:

- Retained and duplicate MQTT observations.
- Incomplete or malformed volume and audio-output telemetry.
- Physical shutdown and subsequent wake recovery.
- Obsolete MQTT sessions and backend ownership.
- Incomplete discovery information and withdrawn device capability.
- Preservation of applicable shutdown restrictions across verified backend ownership replacement.

Last-known routing compatibility cannot independently establish current volume command capability.

Volume capability is evaluated separately from existing playback command authority, and unsupported or insufficiently qualified device configurations cannot grant volume command permission.

The implementation deliberately preserves conservative shutdown recovery behaviour. Positive volume authority is not transferred between backend owners, while applicable negative shutdown restrictions may be retained in memory.

These restrictions are not persisted across Homebridge process restarts. Recovery when qualifying live wake telemetry is missed remains an explicit qualification requirement before general volume control availability.

#### Independent review and corrections

The initial implementation underwent independent source-level review, followed by corrective Increment 8B.5C.1-R1.

The corrective work strengthened ordered invalidation of malformed and incomplete telemetry, duplicate observation handling, device replacement and retirement evidence, and the relationship between approved routing and volume capability.

Additional regression coverage verifies that volume authority cannot be restored through obsolete, insufficient or contradictory evidence.

Existing playback and Battery behaviour remains unchanged.

No additional MQTT subscriptions, cloud polling, dependencies, configuration options or HomeKit services were introduced.

#### Validation

The accepted implementation, qualified at commit `8aa9802`, passed:

- **584 focused regression tests**.
- **612 related regression tests**.
- **1,632 automated offline tests** overall, with no failures, cancellations, skips or TODOs.
- **50 additional regression tests** relative to the accepted 1,582-test baseline.
- TypeScript compilation, typechecking and ESLint with zero warnings.
- Independent source and qualification evidence review.
- GitHub Actions validation.
- Independent Raspberry Pi compilation, typechecking and execution of all **584 focused regression tests**.

The regression coverage includes volume telemetry authority, duplicate observations, malformed feedback, shutdown recovery, routing and capability transitions, backend ownership replacement and preservation of existing Playback and Battery functionality.

#### Physical regression commissioning

Physical regression commissioning on 17 December 2026 used an isolated Raspberry Pi Homebridge deployment with Node.js 24.22.2 and Homebridge 2.4.0.

The existing trusted commands-enabled commissioning adapter was used to exercise the accepted production implementation without introducing user-facing command enablement.

The maintainer successfully verified:

- Preservation of the existing paired Toniebox accessory.
- Existing SmartSpeaker and Playback Switch presentation.
- Physical playback feedback following Tonie placement and removal.
- Pause and resume through both the Playback Switch and SmartSpeaker.
- Synchronisation between the existing playback control surfaces.
- Battery percentage presentation.
- Charging and discharging indications following physical charger connection and disconnection.
- Last-known battery percentage retention during physical shutdown.
- Wake recovery and subsequent playback operation.
- Battery telemetry refresh following wake.

An initial deployment using the standard production entry point correctly omitted the optional Playback Switch. Restoring the existing commands-enabled commissioning adapter recovered the Switch without pairing reset or production implementation changes.

A delayed Playback Switch Off indication was observed during physical shutdown. The delay was not measured or attributed to a particular component, and subsequent wake recovery and playback operation were successful.

Routine credential renewal was not independently established through the normal commissioning logs. No authentication failures, command timeouts, errors or warnings were detected during the log assessment.

Production Homebridge remained unaffected throughout commissioning.

No physical volume commands were issued through this production implementation.

#### Completion and production boundaries

Increment 8B.5C.1 establishes volume state and capability authority only.

Production volume publishing, command coordination and HomeKit volume presentation remain outstanding. Playback commands continue to require the existing trusted internal opt-in.

[PR #24](https://github.com/mitch7391/homebridge-toniebox/pull/24) records the implementation, corrective review, automated qualification and physical regression commissioning.

The qualified commands-enabled Raspberry Pi deployment has been retained as the new active extended soak baseline, superseding the previous Increment 8B.4 deployment.

The previous qualified environment and its pairing storage remain preserved as a rollback baseline.

Long-term reliability qualification remains ongoing.

### ✅ Increment 8B.5C.2 - Guarded MQTT Volume Publishing Transport (Complete)

The guarded production MQTT volume publishing infrastructure is now implemented, building on the independent volume state and capability authority established in Increment 8B.5C.1.

#### Implementation and safeguards

- Immutable internal volume grants bind publication authority to the authorised account, backend owner, device route, compatibility profile and explicitly permitted volume levels.
- Volume capability is enforced independently of playback capability. Unsupported, withdrawn or obsolete authority cannot authorise a new publication.
- The qualified MQTT contract uses `external/toniebox/<MAC>/app-control/volume`, an integer `level` payload, QoS 1, no retain flag and a three-second message expiry.
- Publication uses an absolute deadline and a broker acknowledgement window bounded by three seconds and the remaining command budget. Matching successful acknowledgements and publication callback completion are required.
- Playback and volume share bounded account-level publication capacity. No additional MQTT connections, subscriptions, polling, automatic retries or replay are introduced.
- Credential lifecycle observation and synchronous authority validation protect volume-only operation as well as existing command paths.
- Definitive non-dispatch, uncertain delivery and broker acknowledgement remain distinct outcomes. Broker acknowledgement does not establish physical volume confirmation.

#### Corrective review and qualification

Independent review identified a credential-expiry interval between the preceding authority validation and MQTT invocation. Corrective Increment 8B.5C.2-R1 reproduced the issue under monotonic and wall-clock expiry conditions and reused the existing volume authority validation at the final invocation boundary.

Both reproduced expiry scenarios now prevent MQTT invocation and preserve definitive non-dispatch classification. The original implementation failed both targeted expiry regressions; the corrected implementation passed all four targeted cases.

Qualification completed successfully:

- **1,679 automated offline tests** overall, with no failures, cancellations, skips or TODOs.
- **901 focused regression tests** and **431 related regression tests**.
- **47 additional regression cases** relative to Increment 8B.5C.1.
- Clean compilation, TypeScript typechecking, ESLint with zero warnings and Git whitespace validation.
- GitHub Actions validation passed for the accepted implementation.

#### Completion and production boundaries

Increment 8B.5C.2 establishes guarded volume publishing infrastructure only. Authorised individual volume command coordination, percentage-to-level mapping, physical-state confirmation, combined playback and volume coordination and HomeKit volume presentation remain outstanding.

No new HomeKit controls or configuration options are introduced. Physical qualification of this increment is deferred; no Raspberry Pi deployment or physical volume commands were performed for C.2. The existing qualified Increment 8B.5C.1 soak deployment remains unchanged.

[PR #25](https://github.com/mitch7391/homebridge-toniebox/pull/25) records the implementation, corrective review and automated qualification.

### ✅ Increment 8B.5D.1 - Individual Volume Command Coordination and Physical-State Confirmation (Complete)

Authorised individual volume command coordination is now implemented internally, building on the volume authority and guarded MQTT transport established in C.1 and C.2.

#### Implementation and safeguards

- The trusted internal `requestSpeakerVolume` entry point uses the twelve-level normal-speaker mapping and integer-only floor quantisation. Explicit level permissions are checked after quantisation; outgoing physical qualification remains restricted to Levels 4 and 6.
- Independent volume capability, credentials, speaker state and session authority are validated before command admission and publication.
- Exact eligible live volume pairs can suppress redundant commands. Uncertain delivery prevents suppression using stale evidence.
- Playback and volume share per-device command ownership, while account-level transport capacity is released independently of physical feedback.
- A single absolute five-second deadline bounds the command. Successful broker acknowledgement and eligible post-invocation physical-state confirmation are required for a dispatched command to succeed.
- Provisional pre-acknowledgement feedback, synchronous invalidation, cancellation and obsolete-operation protection preserve command authority and resource release.

#### Qualification

- **1,737 automated offline tests** overall, with no failures, cancellations, skips or TODOs.
- **58 new focused regression cases** and **1,390 related regression tests** passed.
- Three isolated negative controls demonstrated regression sensitivity to post-invocation ordering, broker acknowledgement and uncertain-delivery suppression protection.
- Clean compilation, TypeScript typechecking, ESLint with zero warnings and Git whitespace validation.
- GitHub Actions validation passed for the accepted implementation.

#### Completion and production boundaries

No new HomeKit controls, configuration options, dependencies, MQTT connections, subscriptions or polling are introduced. Existing Playback and Battery behaviour and default-disabled command behaviour remain unchanged.

Physical-state confirmation logic has been qualified offline; no additional Raspberry Pi deployment or physical volume commissioning was performed. The C.1 soak deployment remains active. Combined playback and volume coordination and native HomeKit volume exposure remain outstanding.

[PR #26](https://github.com/mitch7391/homebridge-toniebox/pull/26) records the implementation, review and automated qualification.

### ✅ Increment 8B.5D.2 - Combined Playback and Volume Command Coordination (Complete)

Combined playback and volume command coordination is now implemented internally, building on the individual volume command infrastructure established in D.1.

#### Implementation and safeguards

- Complementary playback and volume intents can be associated within the same HAP collection turn when device, accessory and non-undefined connection identity match.
- Dependent Play requires successful volume confirmation. Invalid, ambiguous, unauthorised or unsuccessful application-visible volume intent prevents dependent Play.
- Combined commands share an absolute five-second deadline, with at least one second remaining before dependent Play admission and publication.
- A bounded priority Pause opportunity supports cancellation of undispatched Play and protects against stale playback-state suppression following potentially invoked opposing commands.
- Volume outcomes remain independent of subsequent Play outcomes, and shared publication capacity is released independently of physical feedback.
- Existing playback-only behaviour is preserved where combined command coordination is not enabled.

#### Qualification

- **1,813 automated offline tests** overall, with no failures, cancellations, skips or TODOs.
- **76 focused regression tests** and **1,466 related regression tests** passed.
- Four isolated negative controls demonstrated regression sensitivity to volume acknowledgement ordering, invalid complementary intent, shared deadlines and priority Pause stale-state protection.
- Regression coverage includes actual installed HAP request dispatch, both characteristic write orders, connection and accessory isolation, callback reentrancy and deadline boundaries.
- Clean compilation, TypeScript typechecking, ESLint with zero warnings and Git whitespace validation.
- GitHub Actions validation passed for the accepted implementation.

#### Completion and production boundaries

Same-turn association does not establish general HomeKit scene causality or guarantee ordering across independent accessories or connections. Requests rejected by HAP before reaching the application cannot participate in application-level coordination. Priority Pause cannot guarantee final physical ordering following an uncertain opposing publication.

No new production HomeKit volume controls or configuration options are introduced. Physical combined-command qualification and validation of the minimum remaining Play lifetime remain outstanding. No additional Raspberry Pi deployment or physical commissioning was performed; the C.1 soak deployment remains unchanged.

[PR #27](https://github.com/mitch7391/homebridge-toniebox/pull/27) records the implementation, review and automated qualification.

### ✅ Increment 8B.5E - Native SmartSpeaker Volume Integration (Complete)

Native volume control is now integrated into the existing external HomeKit SmartSpeaker, using the guarded command infrastructure established in the preceding increments.

#### Implementation and safeguards

- The native Volume characteristic is exposed only when command enablement, trusted volume permission and compatible device capability are established. Existing accessory identity, Playback and Battery services are preserved.
- Volume feedback represents observed hardware percentage rather than an optimistic requested value. Unavailable or obsolete evidence is invalidated, with bounded presentation-only continuity during eligible credential replacement.
- Integer percentage requests use the existing twelve-level floor mapping and explicit level permissions. Successful writes require eligible physical-state confirmation or exact eligible live evidence that the requested hardware level is already satisfied.
- Native Volume and Playback handlers participate in the existing same-turn coordination boundary. Dependent Play is withheld when an associated application-visible volume intent is unsuccessful or invalid.
- Normal Homebridge construction continues to disable commands by default. No optional slider, new user configuration options, dependencies, MQTT connections, subscriptions or polling are introduced.

#### Qualification

- **1,891 automated offline tests** overall, with no failures, cancellations, skips or TODOs.
- **78 new focused regression cases**, **154 combined E and D.2 regression tests** and **1,544 related regression tests** passed.
- Actual installed Homebridge and HAP request dispatch coverage uses the production SmartSpeaker Volume and Playback handlers.
- Four isolated negative controls demonstrated regression sensitivity to final volume reconciliation, combined command ordering, physical confirmation and disabled-command protection.
- Clean compilation, TypeScript typechecking, ESLint with zero warnings and Git whitespace validation.
- GitHub Actions validation passed for the accepted implementation.

#### Physical commissioning and production boundaries

The accepted implementation was commissioned on a real Toniebox 2 using an isolated Raspberry Pi deployment with Homebridge 2.4.0 and HAP-NodeJS 2.2.2. A trusted commissioning adapter explicitly authorised one matched device and outgoing volume Levels 4 and 6 only.

Existing HomeKit pairing, room assignment, Playback and Battery presentation were preserved. Native volume-only scenes and combined custom volume and Resume Audio scenes were demonstrated through Apple Home, with volume changes reflected in the Tonies app. Playback resumed without a perceptible burst at the preceding higher volume in an observed combined scene test. Offline command rejection was also observed.

Exact numerical HomeKit requests and physical command timing were not instrumented. Apple Home's volume slider does not provide precise numerical entry, and a scene may appear inactive when its requested percentage differs from the confirmed discrete hardware percentage. Same-turn coordination does not guarantee ordering across independent HomeKit requests or accessories.

Intermittent No Response and remote SmartSpeaker presentation discrepancies remain soak observations; their causes have not been established. Broader level qualification, missed-wake recovery qualification and extended unattended reliability testing remain outstanding.

E has replaced C.1 as the restricted active soak candidate, with the stopped C.1 runtime and verified storage checkpoint retained for rollback. General volume command exposure and installation remain unavailable.

[PR #28](https://github.com/mitch7391/homebridge-toniebox/pull/28) records the implementation, review and qualification.

## Roadmap

Here's the current plan for development:

- [x] **Increment 1:** Homebridge foundation
- [x] **Increment 2:** MQTT parsing and device-state management
- [x] **Increment 3:** Authentication and token lifecycle
  - [x] **3A:** Stateless authentication client
  - [x] **3B:** Token lifecycle management
- [x] **Increment 4:** Household and device discovery
  - [x] **4A:** Stateless REST discovery client
  - [x] **4B:** Token-managed discovery orchestration
- [x] **Increment 5:** MQTT connectivity and reconnection
  - [x] **5A:** Guarded MQTT transport and subscriptions
  - [x] **5B:** Token-managed connection lifecycle and reconnection
- [x] **Increment 6:** Backend coordination and integration
  - [x] **6A:** Device routing and state integration
  - [x] **6B:** Account coordination and lifecycle management
  - [x] **6C:** Homebridge platform integration
- [x] **Increment 7A:** Live backend commissioning and MQTT reliability
  - [x] **7A.1:** Opt-in commissioning diagnostics
  - [x] **7A.2:** MQTT credential renewal and recovery
- [x] **Increment 8A:** HomeKit presentation research
- [ ] **Increment 8B:** Production HomeKit architecture discovery and accessory integration
  - [x] **8B.1:** Production device inventory and change notifications
  - [x] **8B.2:** External SmartSpeaker lifecycle and read-only presentation
  - [x] **8B.3:** Authorised playback control and HomeKit integration
    - [x] **8B.3A:** Guarded MQTT playback publishing transport
    - [x] **8B.3B:** Authorised command coordination and physical-state confirmation
    - [x] **8B.3B follow-up:** MQTT v5 playback message expiry safeguard
    - [x] **8B.3C:** Writable SmartSpeaker playback actions and Playback Switch
  - [x] **8B.4:** Native Battery telemetry and HomeKit integration
    - [x] **8B.4A:** Battery presentation research
    - [x] **8B.4B:** Battery implementation assessment
    - [x] **8B.4C:** Native Battery service implementation and commissioning
  - [ ] **8B.5:** Native volume control and configurable accessory presentation
    - [x] **8B.5A.1:** Volume presentation research
    - [x] **8B.5A.2:** Physical volume telemetry and command research
    - [x] **8B.5B:** Production volume architecture and implementation assessment
    - [x] **8B.5C.1:** Volume state and capability authority
    - [x] **8B.5C.2:** Guarded MQTT volume publishing transport
    - [x] **8B.5D.1:** Authorised volume command coordination and physical-state confirmation
    - [x] **8B.5D.2:** Combined playback and volume command coordination
    - [x] **8B.5E:** Native SmartSpeaker volume integration
    - [ ] **8B.5F:** Optional volume slider and configurable accessory presentation
    - [ ] **8B.5G:** Progressive physical qualification and extended soak testing
- [ ] **Future:** Beta testing and refinement

Increment 8B remains incomplete. Guarded native SmartSpeaker playback actions and the Playback Switch are implemented and physically commissioned, completing Increment 8B.3. Native Battery telemetry, charging status and low-battery presentation are implemented and physically commissioned, completing Increment 8B.4. Playback commands remain disabled by default in normal Homebridge construction.

Increment 8B.5 is now underway. Volume presentation research, physical volume-command research, production architecture assessment and the volume state, capability, guarded MQTT publishing, individual volume command coordination, combined playback and volume command coordination and native SmartSpeaker volume implementations are complete.

The next stage, Increment 8B.5F, introduces optional direct volume controls and configurable accessory presentation, followed by progressive physical qualification and extended soak testing.

Remaining work also includes configurable Playback Switch presentation, investigation of variable playback-state reporting latency, plugin settings and configuration UI improvements.

Broader functionality and long-term reliability testing remain necessary before beta release. Extended soak testing is ongoing using the restricted Increment 8B.5E implementation, including existing Playback and Battery functionality and native SmartSpeaker volume control.

The roadmap is subject to change as development progresses.

## How Will It Work?

One of the most exciting discoveries during the initial research was that Toniebox 2 can communicate through MQTT, rather than requiring constant requests to check what the device is doing.

That gives us the opportunity to build something much more responsive and efficient.

The broader planned integration combines the following. Guarded MQTT playback and volume publishing and authorised command coordination are now connected to native HomeKit controls through trusted internal opt-ins. Native Battery information is also presented using the existing MQTT telemetry pipeline. Playback and volume commands remain disabled by default, and settings writes are not yet implemented:

- **MQTT** for live device state and commands.
- **REST / GraphQL** for discovering devices, retrieving metadata and changing persistent settings.
- **Local state management** for keeping track of playback, timers and device availability.

The goal is to minimise unnecessary network traffic while keeping the experience in Apple Home responsive and reliable.

## Installation

**Not available yet.**

The plugin has not been published to npm and is not currently suitable for use on a production Homebridge installation.

Installation and configuration instructions will be provided when the integration reaches a usable testing stage.

## Development and Testing

The project currently declares support for the following environments:

| Component | Version |
|---|---|
| Node.js | `^22.10.0 \|\| ^24.0.0` |
| Homebridge | `^1.8.0 \|\| ^2.0.0` |

Node.js 24 is recommended for development. Node.js 22.13.0 or newer is needed for the current ESLint development tooling.

The backend, read-only SmartSpeaker, guarded playback controls, native Battery service and restricted native SmartSpeaker volume controls have been physically commissioned with a real Toniebox 2 in isolated Raspberry Pi environments using Homebridge 2.4.0 and HAP-NodeJS 2.2.2. Playback-control commissioning required explicit trusted command enablement. Battery functionality was commissioned with playback commands both enabled and disabled.

The latest offline-qualified production implementation, Increment 8B.5E, passes **1,891 automated offline tests**. Increment 8B.5D.2 passed **1,813 automated offline tests**. Increment 8B.5D.1 passed **1,737 automated offline tests**. Increment 8B.5C.2 passed **1,679 automated offline tests**. Increment 8B.5C.1 passed **1,632 automated offline tests** and independent Raspberry Pi qualification passed all **584 focused regression tests**, together with compilation and TypeScript typechecking. C.2, D.1 and D.2 did not undergo separate Raspberry Pi or physical-device qualification; their integrated command paths have subsequently been exercised during restricted E commissioning. The E soak deployment is now active.

Separate volume research has demonstrated native HomeKit volume scene actions, optional direct volume presentation and guarded physical Toniebox 2 volume commands.

Production volume state and capability authority, guarded MQTT volume publishing infrastructure, individual volume command coordination with physical-state confirmation logic, and combined playback and volume command coordination are now implemented. Physical regression testing of existing Playback and Battery functionality was completed in C.1. Native SmartSpeaker volume controls have now been integrated and demonstrated through volume-only and combined Resume Audio scenes during restricted E commissioning. Broader physical qualification and optional direct volume controls remain under development.

General installation compatibility, broader HomeKit functionality and long-term unattended reliability remain under development. This does not expand the declared compatibility ranges or establish physical validation across every supported Homebridge version.

### Building from source

Install the development dependencies:

```bash
npm ci --ignore-scripts --no-audit --no-fund
```

Run the validation suite:

```bash
npm run lint
npm run typecheck
npm test
```

Automated GitHub Actions workflows validate the project across Node.js 22 and 24, including minimum supported runtime checks.

Automated tests run offline using synthetic data, controlled fixtures and mocked Homebridge interfaces. No Toniebox hardware, Tonies account or live MQTT connection is required to execute the test suite.

Separate manual commissioning validated the backend against a real Toniebox 2 and Tonies Cloud in Increment 7A, followed by read-only SmartSpeaker presentation in Increment 8B.2, guarded playback controls in Increment 8B.3C and native Battery integration in Increment 8B.4C.

Increment 8B.5A subsequently investigated volume presentation and physically demonstrated guarded volume commands through isolated commissioning implementations. Increment 8B.5C.1 established production volume state and capability authority and successfully completed physical regression testing of existing Playback and Battery functionality. Increment 8B.5C.2 established guarded production MQTT volume publishing infrastructure through offline qualification, without additional physical commissioning. Increment 8B.5D.1 added individual volume command coordination and physical-state confirmation logic through offline qualification, also without additional physical commissioning. Increment 8B.5D.2 added combined playback and volume command coordination through offline qualification, including actual HAP request dispatch regression coverage, without additional physical commissioning.

Increment 8B.5E integrated native SmartSpeaker volume and completed restricted physical commissioning, including volume-only and combined playback and volume scenes, with existing pairing preserved.

These results should not be confused with the automated GitHub Actions tests or interpreted as unrestricted production volume qualification.

### Technical Documentation

Before developing the plugin, I carried out an extensive proof of concept using Toniebox 2 to understand the available functionality and communication protocols.

The results have been documented in the [Toniebox Proof of Concept Handover](docs/toniebox-poc-handover.md).

This provides the technical foundation for future development and helps avoid repeating experiments that have already been completed.

The [Discovery API Evidence](docs/discovery-api-evidence.md) also records the observed REST discovery behaviour, implementation decisions and remaining API uncertainties.

The [HomeKit Presentation Research](experiments/homekit-presentation/FINDINGS.md) records the synthetic A–I accessory experiments, Apple Home/Siri/Eve observations and the initial presentation design chosen ahead of production integration.

Initial development is focused on **Toniebox 2**. Compatibility with other generations will require additional verification.

## Feedback and Contributions

Interested in bringing your Toniebox into Apple Home too?

I'd love to hear your thoughts!

Feel free to ⭐ the repository or watch it to follow development, or [open an issue](https://github.com/mitch7391/homebridge-toniebox/issues) with suggestions, ideas or feedback.

As the integration develops, I'll also be looking for people interested in helping test it with their own Toniebox devices.

Please avoid sharing account credentials, authentication tokens or private device identifiers in issues or diagnostic logs.

## License

This project is licensed under the [Apache License 2.0](LICENSE).

## Disclaimer

Homebridge Toniebox is an independent, unofficial project and is not affiliated with, endorsed by or supported by tonies®.
