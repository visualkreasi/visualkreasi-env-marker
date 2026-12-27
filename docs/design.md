# Visual Kreasi Env Marker design

## Goal

Anyone, including people who are not technical, marks the website they are on with a label they
choose (name and color). From then on that website always shows the label, so production is never
mistaken for a test environment. Published by Visual Kreasi for many people worldwide: safe, light,
no tracking, translatable.

## Not goals

Syncing between devices, team lists from a server, Firefox (this version).

## Approaches considered

1. **Page script + style sheet inserted by the extension (chosen).** A one-line script registered
   only for labeled websites sends a fixed message when the page starts loading. The background
   inserts the marker CSS, built from the user's label, with `scripting.insertCSS` and origin `USER`.
   This allows any name and color.
2. **Static CSS files per environment.** CSS only, no script in pages, but names and colors are
   fixed in files. Rejected because names and colors must be free.
3. **Toolbar icon only.** No permission prompt, but easy to miss. Kept as a second signal, not the only one.

## Decisions

- A label applies to a whole host, pattern `*://host/*`. Strict host validation (`src/rules.js`).
- Label names: 1–24 characters, letters and digits of any script and `. : & # + _ / ( ) -`.
  Quotes, backslashes, angle brackets and control characters are rejected. In the CSS the name is
  written with every non-ASCII-alphanumeric character escaped, so it cannot end the CSS string.
- The page script reads nothing. The background checks the sender (this extension, top frame,
  known document) and takes the host from the sender's address, never from the message.
- CSS inserted with origin `USER`: its `!important` rules win over the page's `!important` rules.
- Site permission is optional and requested per host inside the user's click. Saving starts at the
  same moment, so the label is kept even if the permission prompt closes the popup. The background
  applies the marker as soon as permission is granted.
- Open tabs are updated without reload: the background keeps, in session storage, the exact CSS
  inserted per tab (removing CSS requires the same text), and swaps it when labels or marks change.
- When a host is unlabeled, the background removes the marker from its open tabs, then the permission.
- Registrations are rebuilt on install, update, browser start and every change; tests showed they
  cannot be relied on to survive a restart.
- Extension pages have CSP `connect-src 'self'`: no outgoing connections (tested with a positive control).
- Text through `chrome.i18n` (`_locales`), English default; right-to-left languages get `dir` set.
- No dependencies, no build step.

## Visual design

- Popup and settings page follow the Visual Kreasi website: tokens in `src/theme.css`
  (oldlace background, kokushoku text, mustard accents and focus ring, pill buttons, cards with
  1.5rem radius), Montserrat 600/900 for headings, IBM Plex Sans 400/600 for text.
- Fonts are bundled as WOFF2 (Latin subset, SIL OFL 1.1), because the CSP blocks network loads
  and a privacy tool must not contact a font server.
- Secondary text uses `#5c544c` instead of the website's muted `#8a8178`: `#8a8178` on oldlace
  is below the 4.5:1 contrast needed for small text. `test/e2e.mjs` measures the contrast of
  every visible text and fails below 4.5:1 (proven by running it with `#8a8178`).
- The on-page line and label, and their previews, keep the label's own color and the system font:
  they must look the same on every website and must not depend on fonts in the page.
- The default label colors stay red, orange, green and blue: they are a safety signal
  (red = production), not decoration.
- Default icon: the Visual Kreasi mark (mustard V on a kokushoku rounded square), rendered from
  `src/images/mark.svg` by `tools/make-icons.mjs`.
