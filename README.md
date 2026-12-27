# Visual Kreasi Env Marker

A browser extension by [Visual Kreasi](https://visualkreasi.com/) that puts a colored line and a
label on the websites you choose, so you can always tell **production** from **staging**, **test**
or any other environment, and never try something on production by accident.

- You create the labels: any name (in any language) and any color.
- One click on the toolbar icon labels the site you are on. The line appears right away, no reload.
- The toolbar icon also takes the label's color and first letter.
- No network access, no tracking, no reading of the pages you visit.

![The colored line, the label and the popup on an example site](store/screenshot-1-label-a-site.png)

## How to use

1. Open the website you want to label.
2. Click the **Visual Kreasi Env Marker** icon in the toolbar (a yellow V on a dark square).
3. Click a label, for example **PRODUCTION**.
4. The first time you label a website, your browser asks for permission. Choose **Allow**. The
   permission is only for that website, so the colored line can appear there.

A colored line appears at the top of the page and the label name in the bottom-left corner, now
and every time you open that website again.

To change the label, click the icon and choose another one. To remove it, click the icon and then
**Remove label from this site**.

If you decline the permission, the label is still saved and the toolbar icon still shows it, but
the line does not appear on the page. Click the icon and then **Allow the colored line** to try again.

### Your own labels and colors

Click the icon and then **Edit labels and colors** (or open the extension's options). There you can:

- rename a label (up to 24 characters: letters of any language, numbers, spaces and `. : & # + _ / ( ) -`),
- pick any color,
- add labels (up to 20) and delete them,
- see every labeled website, change its label or remove it.

Changes are saved immediately and appear right away on open pages.

The extension starts with four labels: PRODUCTION (red), STAGING (orange), MIRROR (green) and DEV
(blue), named in your browser's language when a translation exists.

## Install (before it is in the extension stores)

For Chromium-based browsers. The automated tests run on Brave 159.

1. Download or copy this repository.
2. Open `brave://extensions` (Chrome: `chrome://extensions`, Edge: `edge://extensions`).
3. Turn on **Developer mode**.
4. Click **Load unpacked** and choose the `src` folder.
5. Pin **Visual Kreasi Env Marker** to the toolbar (puzzle-piece icon, then the pin).

## Privacy and security

- **No network.** The extension's security policy (`connect-src 'self'`) makes the browser refuse
  every outgoing connection from it. This is tested automatically in `test/e2e.mjs`. The fonts
  and images are inside the extension; nothing is loaded from the internet.
- **No tracking**, no analytics, no remote code.
- **Does not read pages.** On a labeled website a tiny script sends one fixed message,
  `show-marker`. The extension then adds the line and label as a style sheet. Nothing is read from the page.
- **Smallest possible permissions.** When installed, the extension has access to no website.
  Access is asked for one website at a time, only for websites you label, and is removed again when
  you remove the label. Basic permissions: `storage` (your labels), `scripting` (adding the line),
  `activeTab` (reading the address of the current tab when you click the icon), `declarativeContent`
  (coloring the toolbar icon).
- Your labels and labeled websites are stored only in this browser (`chrome.storage.local`),
  at most 500 websites.
- Full privacy policy: [PRIVACY.md](PRIVACY.md).

## Limitations

- The line and label are inside the page. Things that the browser draws on its top layer (a modal
  `<dialog>`, full-screen mode) can cover them. The toolbar icon cannot be covered by a page.
- A label applies to a whole host name (for example `app.example.com`), every path and port.
- Only `http://` and `https://` websites. IPv6 addresses (`[::1]`) cannot be labeled.
- Labels are per browser and are not synced to other devices.
- Firefox is not supported yet: coloring the toolbar icon uses `declarativeContent`, which only
  Chromium-based browsers have.
- The bundled fonts contain Latin letters only. Text in other scripts (for example a label name in
  Japanese) is shown in the system font.

## Translations

The extension text is in `src/_locales/<language>/messages.json` (English and Indonesian now).
To add a language, copy `src/_locales/en/messages.json` into a new folder named with the
[language code](https://developer.chrome.com/docs/extensions/reference/api/i18n#locales) and
translate the `message` values.

## Design

The popup and the settings page use the Visual Kreasi design: colors oldlace `#fef5e4`,
kokushoku `#171412`, mustard `#fda403`, yellowish `#ffcd59`, peach `#f9a18c` and pinky `#f17170`;
Montserrat for headings and IBM Plex Sans for text. The tokens are in `src/theme.css`.
The line and label on labeled websites use the label's own color and the system font, so they
look the same on every website.

## For developers

No dependencies and no build step. The extension code is in `src/`. Tested with Node 24.22.3
and Brave 159 on macOS.

```
npm test                                   # unit tests (node --test)
node test/e2e.mjs "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
node tools/make-icons.mjs "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
node tools/make-store-images.mjs "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
bash tools/package.sh                      # builds dist/visualkreasi-env-marker-<version>.zip
```

`tools/make-icons.mjs` writes `src/icons/default-*.png` from `src/images/mark.svg`.
Store listing text and permission justifications are in `store/listing.md`.

`test/e2e.mjs` starts a headless Chromium-based browser with a temporary profile and checks:
- default labels on install, and an update that keeps the user's labels and sites
- the marker on labeled websites, and plain pages for websites without permission or label
- renaming, recoloring, switching and removing a label on an open page without reload
- non-Latin names
- the settings page: add, invalid name refused, delete a label in use
- restart of the browser
- broken stored data
- the popup on non-web pages and on a web page
- the security policy blocking network access
- the Visual Kreasi icon, logotype, bundled fonts, text contrast of at least 4.5:1, hidden
  elements, and the settings page at 390 px width without sideways scrolling
- the Indonesian text of the popup and the settings page

Recent branded Google Chrome does not accept `--load-extension`; use Brave or Chromium.

## License

Code: MIT, see `LICENSE`. The Visual Kreasi name, logotype and icons are not covered by the MIT
license, and the fonts are under the SIL Open Font License 1.1; see `NOTICE.md`.
