// Download helper shared by the code-split export path.
//
// Export is deliberately native: the PNG holds exactly the dithered raster,
// one dot per pixel, at the width the user chose. Upscaling in index space
// would only replicate blocks and add no detail, so the resolution control
// (width) is the single source of export quality.

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}
