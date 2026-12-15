// Level-9 zlib deflate for the PNG export path (T1 of png-lossless-gains).
// Loaded via dynamic import() from pngExport.ts only, so the fflate code
// ships in its own chunk: the main bundle and Preview first paint never
// download or parse it. Output is zlib/RFC1950 (zlibSync, NOT raw deflate),
// exactly what PNG IDAT requires.
import { zlibSync } from 'fflate';
import type { DeflateFn } from './pngEncode';

// Level 9, mem 8 (~2 MB working memory): the task-authorized setting. fflate
// docs note mem > 8 rarely helps and can hurt, so 8 is the sweet spot.
export const deflateLevel9: DeflateFn = (data: Uint8Array) =>
  Promise.resolve(zlibSync(data, { level: 9, mem: 8 }));
