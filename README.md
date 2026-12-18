<p align="center">
  <img src="public/banner.png" alt="PixelDesign: pixel art, dither and ASCII in your browser" width="100%">
</p>

# PixelDesign: Pixel Art, Dither & ASCII

Turn any image into pixel art, a dithered raster, or ASCII art, right in your browser. Pick a style, an algorithm and a palette, preview it live, and export a PNG (or ASCII `.txt`). No server, no uploads, no tracking: your images never leave your device.

## Features

- Three styles in one editor: **Dither**, **Pixel** and **ASCII**
- Dithering algorithms: Floyd-Steinberg, Atkinson, Stucki, Sierra, Burkes, JJN, Bayer 4x4 and 8x8, blue noise, halftone dots, and plain threshold
- Palettes: Original color (extracted from your image), Mono, Paper, Amber, Cyan, Zine, Game Boy, PICO-8, or your own hex colors
- Optional Sobel ink edge pass, which darkens outlines before conversion
- One-click looks: Duotone screen, Color screen and Photo dither
- Image edits before conversion: crop, rotate, flip, invert, brightness, contrast, saturation and gamma
- Native PNG export at the resolution you choose (up to 4096 px wide), plus ASCII `.txt` export
- English and Spanish interface, full keyboard support, and paste or drop an image anywhere

## Quick start

Requirements: Node 24 or newer.

```bash
git clone https://github.com/Cayetano97/PixelDesign.git
cd PixelDesign
npm install
npm run dev
```

Open the local URL Vite prints in your terminal (usually `http://localhost:5173`), load an image, and start experimenting.

## Usage

1. Add an image: click the chooser, drop a file on the preview, paste with Ctrl/Cmd+V, or try the sample scene.
2. Pick a style at the top of the dock.
   - **Dither**: choose a look, an algorithm and a palette. Width is the output resolution: one dot is one exported pixel.
   - **Pixel**: snaps the image to the palette with no pattern, for chunky pixel art.
   - **ASCII**: renders the image as text characters, exportable as PNG or `.txt`.
3. Adjust the image edits if needed. They apply before conversion, so they change the result.
4. Export the PNG (or the ASCII `.txt`). The preview and the export use the exact same pixels.

## Scripts

| Command            | What it does                        |
| ------------------ | ----------------------------------- |
| `npm run dev`      | Start the local dev server          |
| `npm run build`    | Typecheck and build for production  |
| `npm run preview`  | Preview the production build        |
| `npm test`         | Run the unit and component tests    |
| `npm run test:e2e` | Run the Playwright end to end tests |
| `npm run lint`     | Lint with ESLint                    |
| `npm run format`   | Check formatting with Prettier      |

## How it works

Vite, React and TypeScript. The app shell (`src/App.tsx`) owns the loaded image and the settings, the pixel work runs in a Web Worker (`src/workers/dither.worker.ts`) with the pure math in `src/lib/dither.ts`, and the PNG encoder (`src/lib/pngEncode.ts`) writes an indexed PNG with no extra metadata.

## Privacy

Images are processed in memory and never uploaded. Only your editor settings are stored locally (`localStorage`, key `pixeldesign.settings.v1`). Exports contain pixels only: no watermark, no metadata.

## Limits

- Source images over 4096 px per edge or 15 MB are scaled down automatically, with an on-screen notice.
- Output width goes from 40 to 4096 dots, capped at 16,777,216 dots in total.

## License

MIT. See [LICENSE](LICENSE).
