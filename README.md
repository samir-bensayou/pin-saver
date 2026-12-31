# 📌 Pin Saver – Pinterest Downloader

![Version](https://img.shields.io/badge/version-1.2.0-blue)
![Manifest V3](https://img.shields.io/badge/Manifest-V3-green)
![Chrome](https://img.shields.io/badge/Chrome-116%2B-yellow)
![Stars](https://img.shields.io/github/stars/samir-bensayou/pin-saver?style=social)

**Download Pinterest videos and images with one click — or grab a whole board in bulk from the side panel.**

No accounts, no watermarks, no third-party servers: everything runs locally in your browser.

⭐ If Pin Saver saves you time, a star helps other people find it!

## ✨ Features

- **One-click download** — a download button appears on pins, for both videos and images, in the best available quality
- **Bulk download** — open the side panel, pick pins (or select all), and download them together, with auto-scroll to load more
- **Filter** — show only images or only videos
- **Progress you can control** — live download progress with **Cancel** and **Retry**
- **Skip already downloaded** *(new in v1.2.0)* — a local history remembers what you saved, bulk runs skip duplicates automatically, and saved pins get a green **Saved** badge. Clicking a single pin always re-downloads it, and you can clear the history anytime
- **Tidy files** — everything lands in `Downloads/Pinterest`, named by pin id

## 🚀 Install

### Chrome Web Store (recommended)

[**Install Pin Saver from the Chrome Web Store**](https://chromewebstore.google.com/detail/pin-saver-%E2%80%93-pinterest-dow/hiihjadofidheifmkoofghpmdckcjjhb)

### From source (developer mode)

1. Clone or download this repository:
   ```
   git clone https://github.com/samir-bensayou/pin-saver.git
   ```
2. Open `chrome://extensions` and enable **Developer mode** (top right).
3. Click **Load unpacked** and select the `pin-saver` folder.
4. Open Pinterest and start saving pins. After pulling updates, click the reload icon on the extension card.

## 🖱️ How to use

1. **Single pin:** hover a pin and click the Pin Saver download button.
2. **Bulk:** click the Pin Saver toolbar icon to open the side panel, select the pins you want (or *Select all*), then hit **Download**.
3. Turn on **Skip already downloaded** in the side panel if you revisit the same boards often — duplicates are skipped and counted in the result summary.

## 🔒 Privacy

Pin Saver runs entirely in your browser. It only talks to Pinterest itself to resolve the original media files, stores your download history locally (`chrome.storage`), and collects **no analytics and no personal data**.

## 🛠️ Tech

- Manifest V3 service worker (`background.js`)
- Content script for on-pin buttons (`content.js`)
- Media resolver for original-quality video/image URLs (`resolver.js`)
- Side panel UI (`sidepanel.html` / `sidepanel.js`)

## 📦 Version

Current version: **1.2.0** — adds *Skip already downloaded* with local history, Saved badges, and clear-history.

---

Made by [Samir Bensayou](https://github.com/samir-bensayou). Issues and feature requests are welcome!

## License

[MIT](LICENSE)
