# Mobile accessibility follow-up and production handoff

## Purpose

This handoff covers three issues observed in the latest production mobile
receipts. Treat them as release blockers for the next Comprosody/Agentic
Reader production update. The goal is a usable small-screen writing and
recording experience, including when the iOS keyboard is visible.

The public product entry point is the authenticated Readings origin:

`https://readings-production.up.railway.app/studio/`

Comprosody remains a private Railway service behind that route. Do not create
or test against a public Comprosody domain.

## Observed problems

### 1. The recording-options close action is clipped

The mobile `Recording options` panel anchors above the recording dock and has
an overflow-scrolling outer container. In the keyboard-height receipt, the
panel's `Done` action is at the bottom edge and is visibly clipped.

The current mobile panel is in `src/index.css` under `@media (max-width:
900px)`. Its maximum height is calculated from the visual viewport, but that
single scroll container also contains the heading, three option controls, and
the close action. A 430 px visual viewport cannot show all of those elements
at once.

**Required result**

- `Done` is always entirely visible and tappable, including in a 430 px
  visual viewport with the iOS keyboard open.
- The action must have a 48 px minimum hit area and must not require the user
  to scroll before it can be reached.
- If vertical space is insufficient, only the options list may scroll. Keep
  the heading and close action in persistent panel header/footer areas.
- The panel, including border and shadow-safe content, stays inside the
  visual viewport and clear of the dock and safe-area inset.
- Escape and `Done` both close the panel and return focus to `Recording
  options`.

**Recommended implementation shape**

Split the current panel into header, scrollable options body, and footer. Use
a bounded grid or flex column on the panel, give only the body
`overflow-y: auto`, and reserve the footer's 48 px target plus padding before
computing the body height. Do not solve this by merely increasing the panel's
outer height: the keyboard viewport is the constraint.

## 2. The mobile microphone collides with the recording status

In the same keyboard-height layout, the centered microphone shares the bottom
band with `Ready - Private - Whisper`. The microphone visually intrudes on the
status, especially its provider text.

The relevant rules are `record-control`, `recording-microphone-control`, and
`recording-state-text` in `src/index.css`. Keyboard-open rules currently set a
100 px dock, a 56 px microphone, and a bottom-aligned status without reserving
a separate text row.

**Required result**

- The microphone, status, and settings trigger occupy separate visual space.
- There is at least 8 px vertical clearance between the microphone control's
  outer bounds and the status text's bounds at every supported phone width.
- The microphone stays fully inside the dock, remains at least 48 by 48 px,
  and neither it nor the settings trigger overlaps the status or each other.
- The solution works at 320, 375, 390, and 430 CSS px widths, in portrait,
  with normal and keyboard-open visual viewports.

**Recommended implementation shape**

Give the keyboard-open dock an explicit control row and status row, with
enough total height for the microphone's outer ring, the status line, gaps,
and safe-area padding. Position the microphone inside the control row rather
than independently over the full dock. Update the options-panel height
calculation to use the revised dock height.

## 3. The mobile login view becomes too large when an input is focused

The login page has two related small-screen problems:

1. The wordmark and top spacing make the first actionable field feel too far
   down the page.
2. Auth inputs do not declare a 16 px font size. On iOS, text inputs smaller
   than 16 px can trigger automatic browser zoom on focus, making the next
   step hard to reach.

The Readings login markup is `public/login.html`; its styles are in
`public/styles.css`. The mobile heading currently reaches 58 px at widths of
430 px and below, while the inputs inherit a smaller text size.

**Required result**

- Set every login, registration, and reset input to at least 16 px rendered
  text on phone layouts so focusing a field does not cause iOS Safari to zoom.
- Do not disable pinch zoom or use restrictive viewport settings to mask this
  issue.
- Reduce the phone wordmark and top spacing so the first field and submit
  action are comfortably reachable without a large introductory dead zone.
- Preserve the requested hierarchy: `Comprosody` first, with `Agentic Reader
  \\ Vocal Notes` as the smaller subtitle.
- With the keyboard open, keep the focused input, error/status message, and
  submit action in the visual viewport. Do not regress 44 px or larger auth
  touch targets.

**Recommended implementation shape**

At the phone breakpoint, use a calmer heading range such as 38-46 px rather
than the current maximum 58 px, reduce the initial form padding and brand
margin, and explicitly set `.login-form input { font-size: 16px; }`. Verify
the result in Safari rather than relying on Chromium emulation alone.

## Deliverables

1. A Comprosody change that restructures the mobile recording-options panel
   so its close action is never clipped.
2. A Comprosody mobile dock layout that separates microphone, status, and
   settings control without reducing touch targets.
3. A Readings auth-layout change that prevents iOS focus zoom and reduces
   unnecessary login-screen scale.
4. Automated coverage for all three changes.
5. Fresh production receipts for Chrome, Firefox, and iPhone WebKit/Safari
   behavior, with the mobile keyboard state included where supported.

## Test and acceptance checklist

### Comprosody

- Extend `test/e2e/accessibility.spec.mjs` to open recording options with a
  simulated 430 px visual viewport. Assert the close action's complete rect
  is inside the viewport and it can be clicked without scrolling.
- Assert the options body, not the panel footer, is the only scrollable
  region when the viewport is short.
- Assert microphone, status, and settings trigger rectangles do not overlap;
  require at least 8 px microphone-to-status clearance.
- Keep axe checks enabled for the open panel and keyboard-open dock. Run the
  checks in Chromium, Firefox, and the `webkit-phone` project.
- Preserve and run `src/mobileTouchTargets.test.ts`,
  `src/accessibilityPreferences.test.ts`, and
  `src/lib/visualViewport.test.ts`.

### Readings

- Extend `test/e2e/accessibility.spec.mjs` or
  `test/e2e/mobile-repair-sidecar.spec.mjs` with a phone login case.
- In WebKit/Safari, focus username and password fields and assert visual
  viewport scale remains `1`; also assert the focused input and submit button
  remain visible after keyboard appearance.
- Assert computed mobile auth-input font size is at least 16 px and that the
  brand, first field, and submit action have no horizontal overflow at 320,
  375, 390, and 430 px widths.
- Re-run the existing login error/focus recovery accessibility coverage.

### Required production proof

- Screenshot each final state at a 393 x 430 visual viewport: keyboard-open
  caret, microphone/status/settings geometry, and recording-options footer.
- Capture a normal and focused mobile login screenshot. The focused version
  must prove no automatic scale change and show a usable next action.
- Run axe on login correction, library organizer, keyboard-open note, and
  open recording options. Resolve all WCAG A/AA violations.
- Inspect screenshots manually for clipped borders, text, shadows, and
  controls; geometry assertions alone are insufficient.

## Production release expectations

1. Work from the current canonical branches, not a stale local branch. Keep
   unrelated changes out of the handoff PR.
2. Run the full unit, server, lint, build, audit, and Playwright suites before
   requesting review. Treat browser-specific skips as valid only when they are
   deliberately scoped and documented.
3. Open a focused PR with the three deliverables, the affected breakpoints,
   before/after screenshots, and exact test output.
4. Merge into canonical `main`, then deploy the merged Comprosody revision to
   Railway service `7478128c-ec7a-4a56-8792-6b0c8f553e39` in project
   `5e926a4d-70e5-43db-93b8-7dff05639ce6`, environment
   `13d6e83e-cd1e-4fee-9766-b189a71d3812`.
5. If Readings auth styles change, deploy its service
   `aaf1bdc9-8b1a-4e15-a1c8-c1e7e4fcaccc` too. Update any static asset cache
   version as part of that change so mobile browsers receive the new CSS.
6. Wait for Railway's terminal `SUCCESS` state and inspect bounded startup
   logs. Do not infer success from upload completion.
7. Verify the live experience through the authenticated public Readings
   origin at `/studio/`, including the private gateway's health route. Never
   expose `COMPROSODY_API_KEY`, provider credentials, or a direct service
   domain in client code, screenshots, logs, or this document.
8. Re-run the Chrome and Firefox production journeys after deployment. A
   Firefox pass does not replace Chrome evidence, and desktop emulation does
   not replace iPhone/WebKit coverage.

See `docs/DEPLOYMENT.md` for the private-gateway contract and environment
requirements. The service deploy must retain that boundary.

## Completion bar

This handoff is complete only when the live production receipts show all of
the following at once: an unclipped `Done` action, no microphone/status
collision, no iOS auth-focus zoom, keyboard-visible next steps, zero relevant
axe violations, and a successful deployment readback from the authenticated
public product path.
